//! [B] Subagent session files (contract C5): `subagent_list` / `subagent_transcript`.
//!
//! omp writes one `<AgentId>.jsonl` session per spawned subagent under a sibling
//! directory named after the parent session file (`<parentFile without .jsonl>/`),
//! plus `<AgentId>.md|.json` final outputs and `.<AgentId>.jsonl.lock.os` locks.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::Value;

use crate::catalog::{parse as cat_parse, transcript as cat_transcript};
use crate::contracts::{
    SubagentRunSegment, SubagentStatus, SubagentSummary, SubagentTranscript, ToolDetail,
};
use crate::paths;

/// Locks touched within this window mark the agent as still running.
const LOCK_FRESH: Duration = Duration::from_secs(300);
/// Output files are capped by omp (~500KB); cap our read anyway.
const MAX_OUTPUT_BYTES: u64 = 1_000_000;
/// Prompt preview length for `SubagentSummary::prompt`.
const PROMPT_PREVIEW: usize = 160;
/// Maximum cached subagent summary entries across all visited sessions.
const MAX_SUMMARY_CACHE_ENTRIES: usize = 512;
/// Maximum cached subagent detail states across sessions (bounded small footprint;
/// `system_prompt` is never kept resident in cache).
const MAX_DETAIL_CACHE_ENTRIES: usize = 24;
/// Per cache, in addition to the entry cap. Large assignments and fallback
/// answers must not make the retained state proportional to transcript size.
const MAX_SCAN_STATE_BYTES: usize = 4 * 1024 * 1024;
/// Idle TTL after which untouched detail cache entries are evicted.
const DETAIL_CACHE_IDLE_TTL: Duration = Duration::from_secs(5 * 60);

/// Explicit field toggles for `subagent_transcript` so sheet tabs load lazily.
/// Defaults are all `true` for backward compatibility with existing callers/mobile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TranscriptOptions {
    pub include_items: bool,
    pub include_output: bool,
    pub include_system_prompt: bool,
}

impl Default for TranscriptOptions {
    fn default() -> Self {
        Self {
            include_items: true,
            include_output: true,
            include_system_prompt: true,
        }
    }
}

fn allowed_root() -> PathBuf {
    paths::omp_sessions_dir()
}

/// `parentFile` must be an existing `*.jsonl` under the OMP sessions root.
/// Returns the canonical path.
fn validate_parent(parent_file: &str, root: &Path) -> Result<PathBuf, String> {
    let path = PathBuf::from(parent_file);
    if path.extension().and_then(|x| x.to_str()) != Some("jsonl") {
        return Err("parentFile must be a .jsonl session file".into());
    }
    let canon = path
        .canonicalize()
        .map_err(|_| "parent session file not found".to_string())?;
    let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    if !canon.starts_with(&root) {
        return Err("session file is outside the sessions directory".into());
    }
    Ok(canon)
}

/// Agent ids become file names: reject anything that could escape the dir.
fn validate_agent_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id == ".." || id.starts_with('.') || id.contains('/') || id.contains('\\') {
        return Err(format!("invalid agent id: {id:?}"));
    }
    Ok(())
}

/// `<parentFile>` → `<parent stem>/` sibling dir holding subagent files.
fn subagent_dir(parent: &Path) -> PathBuf {
    let stem = parent.file_stem().unwrap_or_default();
    parent.parent().unwrap_or_else(|| Path::new("")).join(stem)
}

/// The agent's transcript / output paths inside `dir`.
fn agent_paths(dir: &Path, id: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
    (
        dir.join(format!("{id}.jsonl")),
        dir.join(format!(".{id}.jsonl.lock.os")),
        dir.join(format!("{id}.md")),
        dir.join(format!("{id}.json")),
    )
}

fn mtime(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

fn fresh_enough(t: Option<SystemTime>) -> bool {
    t.and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age <= LOCK_FRESH)
}

/// Per-file metadata accumulated while scanning the jsonl once.
#[derive(Default, Clone)]
struct AgentMeta {
    has_session_header: bool,
    model: Option<String>,
    fallback_from: Option<String>,
    fallback_trigger: Option<String>,
    thinking_level: Option<String>,
    system_prompt: Option<String>,
    /// True when `session_init.systemPrompt` was seen (lets cache drop the string
    /// while still knowing whether an on-demand read can find one).
    has_system_prompt: bool,
    /// `session_init.agent`: the omp agent type.
    agent: Option<String>,
    /// First user message: normalized preview in list scans, full in detail scans.
    prompt: Option<String>,
    message_count: u32,
    tool_call_count: u32,
    request_count: u32,
    /// input + output + cacheWrite, matching AgentProgress.tokens.
    tokens: Option<u64>,
    cost: Option<f64>,
    last_assistant_text: Option<String>,
    run_started_at: Option<SystemTime>,
    last_stop_reason: Option<String>,
    failure_reason: Option<String>,
    exited: bool,
    has_assistant: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScanMode {
    Summary,
    Detail,
    Outcomes,
}

/// omp appends the local request dump location (or a dump write error) to
/// provider errors. Only return the explanation to the overview.
fn failure_reason(msg: &Value) -> Option<String> {
    let reason = ["errorMessage", "abortReason"]
        .into_iter()
        .filter_map(|key| msg.get(key)?.as_str())
        .map(str::trim)
        .find(|text| !text.is_empty())?;
    let mut text = String::new();
    for line in reason.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("raw-http-request=")
            || trimmed.starts_with("raw-http-request-save-failed=")
        {
            continue;
        }
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(line);
    }
    (!text.is_empty()).then_some(text)
}

fn accumulate(meta: &mut AgentMeta, v: &Value, mode: ScanMode) {
    let ts = v.get("timestamp").and_then(Value::as_str);
    let kind = v.get("type").and_then(Value::as_str);
    if is_session_exit(v) {
        meta.exited = true;
        return;
    }
    // Closing a session preserves its last outcome; a resumed run must not
    // inherit that outcome or its fallback answer while awaiting a reply.
    if kind == Some("session_init") || (meta.exited && kind == Some("message")) {
        meta.run_started_at = ts
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .map(SystemTime::from);
        meta.last_stop_reason = None;
        meta.failure_reason = None;
        meta.last_assistant_text = None;
        meta.has_assistant = false;
        meta.exited = false;
    }
    match kind {
        Some("session") => {
            if v.get("id").and_then(Value::as_str).is_some() {
                meta.has_session_header = true;
            }
        }
        Some("model_change") => {
            meta.model = v.get("model").and_then(Value::as_str).map(str::to_string);
            let fallback = v.get("fallback");
            meta.fallback_from = fallback
                .and_then(|f| f.get("from")?.as_str())
                .map(str::to_owned);
            meta.fallback_trigger = fallback
                .and_then(|f| f.get("trigger")?.as_str())
                .map(str::to_owned);
        }
        Some("thinking_level_change") => {
            meta.thinking_level = v
                .get("thinkingLevel")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        Some("session_init") => {
            if let Some(sp) = v.get("systemPrompt").and_then(Value::as_str) {
                meta.has_system_prompt = true;
                if mode == ScanMode::Detail && meta.system_prompt.is_none() {
                    meta.system_prompt = Some(sp.to_string());
                }
            }
            if meta.agent.is_none() {
                meta.agent = v
                    .get("agent")
                    .and_then(Value::as_str)
                    .filter(|a| !a.is_empty())
                    .map(str::to_string);
            }
        }
        Some("message") => {
            meta.message_count += 1;
            let Some(msg) = v.get("message") else { return };
            match msg.get("role").and_then(Value::as_str) {
                Some("user") => {
                    if meta.prompt.is_none()
                        && msg.get("toolCallId").is_none()
                        && msg.get("toolName").is_none()
                    {
                        let content = msg.get("content");
                        meta.prompt = Some(match mode {
                            ScanMode::Summary => match content.and_then(Value::as_str) {
                                Some(text) => cat_parse::snippet(text, PROMPT_PREVIEW),
                                None => cat_parse::snippet(
                                    &cat_parse::content_text(content),
                                    PROMPT_PREVIEW,
                                ),
                            },
                            ScanMode::Detail => cat_parse::content_text(content),
                            ScanMode::Outcomes => {
                                unreachable!("outcome scans only parse parent task receipts")
                            }
                        });
                    }
                }
                Some("assistant") => {
                    meta.has_assistant = true;
                    meta.request_count += 1;
                    if let Some(content) = msg.get("content").and_then(Value::as_array) {
                        meta.tool_call_count += content
                            .iter()
                            .filter(|b| b.get("type").and_then(Value::as_str) == Some("toolCall"))
                            .count() as u32;
                    }
                    if mode == ScanMode::Detail {
                        let text = cat_parse::content_text(msg.get("content"));
                        if !text.trim().is_empty() {
                            meta.last_assistant_text = Some(text);
                        }
                    }
                    let usage = msg
                        .get("usage")
                        .map(cat_transcript::parse_usage)
                        .unwrap_or_default();
                    let tokens = usage
                        .input
                        .zip(usage.output)
                        .zip(usage.cache_write)
                        .and_then(|((input, output), write)| {
                            input.checked_add(output)?.checked_add(write)
                        });
                    meta.tokens = if meta.request_count == 1 {
                        tokens
                    } else {
                        meta.tokens.zip(tokens).and_then(|(a, b)| a.checked_add(b))
                    };
                    meta.cost = if meta.request_count == 1 {
                        usage.cost
                    } else {
                        meta.cost.zip(usage.cost).map(|(a, b)| a + b)
                    };
                    meta.last_stop_reason = msg
                        .get("stopReason")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    if mode == ScanMode::Detail {
                        meta.failure_reason = failure_reason(msg);
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }
}

/// Parsed metadata + timing segments + complete-line cursor of a subagent jsonl
/// (transcript items are never stored in cache).
#[derive(Default, Clone)]
struct AgentState {
    meta: AgentMeta,
    closed_segments: Vec<SubagentRunSegment>,
    current_segment: Option<(String, String)>,
    next_byte: u64,
    outcomes: HashMap<String, (SystemTime, SubagentStatus)>,
}

impl AgentState {
    /// Cloning an owned string/vector copies its length, not its spare capacity.
    fn snapshot_bytes(&self) -> usize {
        let meta = &self.meta;
        let strings = [
            &meta.model,
            &meta.fallback_from,
            &meta.fallback_trigger,
            &meta.thinking_level,
            &meta.system_prompt,
            &meta.agent,
            &meta.prompt,
            &meta.last_assistant_text,
            &meta.last_stop_reason,
            &meta.failure_reason,
        ];
        std::mem::size_of::<Self>()
            + strings
                .iter()
                .filter_map(|s| s.as_ref())
                .map(String::len)
                .sum::<usize>()
            + self.closed_segments.len() * std::mem::size_of::<SubagentRunSegment>()
            + self
                .closed_segments
                .iter()
                .map(|s| s.started_at.len() + s.ended_at.len())
                .sum::<usize>()
            + self
                .current_segment
                .as_ref()
                .map_or(0, |(s, e)| s.len() + e.len())
            + self
                .outcomes
                .keys()
                .map(|id| id.len() + std::mem::size_of::<(String, (SystemTime, SubagentStatus))>())
                .sum::<usize>()
    }

    fn all_segments(&self) -> Vec<SubagentRunSegment> {
        let mut out = self.closed_segments.clone();
        if let Some((s, e)) = &self.current_segment {
            out.push(SubagentRunSegment {
                started_at: s.clone(),
                ended_at: e.clone(),
            });
        }
        out
    }

    fn started_at(&self) -> Option<String> {
        self.closed_segments
            .first()
            .map(|seg| seg.started_at.clone())
            .or_else(|| self.current_segment.as_ref().map(|(s, _)| s.clone()))
    }

    fn ended_at(&self) -> Option<String> {
        self.current_segment
            .as_ref()
            .map(|(_, e)| e.clone())
            .or_else(|| self.closed_segments.last().map(|seg| seg.ended_at.clone()))
    }
}

/// OMP writes structured completion receipts in the owning parent's transcript.
fn record_task_outcomes(state: &mut AgentState, entry: &Value) {
    if entry.get("type").and_then(Value::as_str) != Some("custom_message")
        || entry.get("customType").and_then(Value::as_str) != Some("async-result")
    {
        return;
    }
    let Some(at) = entry
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(|ts| {
            chrono::DateTime::parse_from_rfc3339(ts)
                .ok()
                .map(SystemTime::from)
        })
    else {
        return;
    };
    let Some(jobs) = entry.pointer("/details/jobs").and_then(Value::as_array) else {
        return;
    };
    for job in jobs {
        if job.get("type").and_then(Value::as_str) != Some("task") {
            continue;
        }
        let Some(id) = job
            .get("agentId")
            .or_else(|| job.get("jobId"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let status = match job.get("status").and_then(Value::as_str) {
            Some("completed") => SubagentStatus::Completed,
            Some("failed") => SubagentStatus::Failed,
            Some("cancelled" | "canceled" | "aborted") => SubagentStatus::Aborted,
            _ => continue,
        };
        if let Some(previous) = state.outcomes.get_mut(id) {
            if at >= previous.0 {
                *previous = (at, status);
            }
        } else {
            state.outcomes.insert(id.to_owned(), (at, status));
        }
    }
}

fn latest_outcome(
    scan: &AgentState,
    receipt: Option<&(SystemTime, SubagentStatus)>,
    inferred: SubagentStatus,
) -> SubagentStatus {
    let Some(&(at, status)) = receipt else {
        return inferred;
    };
    let last_activity = scan
        .current_segment
        .as_ref()
        .map(|(_, end)| end)
        .or_else(|| scan.closed_segments.last().map(|segment| &segment.ended_at));
    if last_activity
        .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
        .is_some_and(|ts| SystemTime::from(ts) <= at)
    {
        status
    } else {
        inferred
    }
}

fn is_session_exit(v: &Value) -> bool {
    v.get("type").and_then(Value::as_str) == Some("custom")
        && v.get("customType").and_then(Value::as_str) == Some("session_exit")
}

fn cmp_ts(a: &str, b: &str) -> std::cmp::Ordering {
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(da), Ok(db)) => da.cmp(&db),
        _ => a.cmp(b),
    }
}

fn record_timing(scan: &mut AgentState, v: &Value) {
    if is_session_exit(v) {
        if let Some((s, e)) = scan.current_segment.take() {
            scan.closed_segments.push(SubagentRunSegment {
                started_at: s,
                ended_at: e,
            });
        }
        return;
    }
    let Some(ts) = v
        .get("timestamp")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    match &mut scan.current_segment {
        Some((start, end)) => {
            if cmp_ts(ts, start) == std::cmp::Ordering::Less {
                *start = ts.to_string();
            }
            if cmp_ts(ts, end) == std::cmp::Ordering::Greater {
                *end = ts.to_string();
            }
        }
        None => {
            scan.current_segment = Some((ts.to_string(), ts.to_string()));
        }
    }
}

#[cfg(test)]
fn scan_agent(path: &Path, from_byte: u64) -> std::io::Result<AgentState> {
    scan_detail_file(path, from_byte, true, None).map(|r| r.state)
}

/// Inferred status for a subagent file.
fn infer_status(
    dir: &Path,
    id: &str,
    meta: &AgentMeta,
    file_mtime: Option<SystemTime>,
) -> (SubagentStatus, Option<PathBuf>) {
    let (_jsonl, lock, out_md, out_json) = agent_paths(dir, id);
    let artifact = [out_md, out_json].into_iter().find_map(|path| {
        let metadata = fs::metadata(&path).ok()?;
        metadata.is_file().then_some((path, metadata))
    });
    // omp also publishes raw output (even empty output) on failed/aborted
    // runs. Keep the path but use a current, nonempty artifact as a completion
    // heuristic only in the absence of an explicit terminal outcome.
    let current_output = artifact.as_ref().is_some_and(|(_, metadata)| {
        metadata.len() > 0
            && !meta
                .run_started_at
                .zip(metadata.modified().ok())
                .is_some_and(|(started, modified)| modified < started)
    });
    let output = artifact.map(|(path, _)| path);
    // omp keeps the lock file while the child is alive; only an existing,
    // recently touched lock proves a live child. A hot transcript alone does
    // not: a finished child's final write is also "fresh" for minutes.
    let stop = meta.last_stop_reason.as_deref().unwrap_or("");
    if !meta.exited && !current_output && fresh_enough(mtime(&lock)) {
        return (SubagentStatus::Running, output);
    }
    // Only stop reasons with known terminal semantics end a run. Anything else
    // ("toolUse", "length", unknown/future reasons) falls through to the
    // freshness / has-assistant heuristics below.
    match stop {
        "stop" | "end_turn" => return (SubagentStatus::Completed, output),
        "error" => return (SubagentStatus::Failed, output),
        "aborted" | "abort" | "cancelled" | "canceled" => return (SubagentStatus::Aborted, output),
        _ => {}
    }
    if current_output {
        return (SubagentStatus::Completed, output);
    }
    if !meta.exited && fresh_enough(file_mtime) {
        // No terminal marker yet and the transcript is still being written.
        return (SubagentStatus::Running, output);
    }
    if meta.has_assistant {
        // Idle, produced a final text, no output file.
        return (SubagentStatus::Completed, output);
    }
    // Stale file that never got past the prompt.
    (SubagentStatus::Pending, output)
}

fn summary_from(
    id: &str,
    path: &Path,
    scan: &AgentState,
    status: SubagentStatus,
    output: Option<PathBuf>,
) -> SubagentSummary {
    SubagentSummary {
        id: id.to_string(),
        status,
        model: scan.meta.model.clone(),
        fallback_from: scan.meta.fallback_from.clone(),
        fallback_trigger: scan.meta.fallback_trigger.clone(),
        thinking_level: scan.meta.thinking_level.clone(),
        agent: scan.meta.agent.clone(),
        prompt: scan
            .meta
            .prompt
            .as_deref()
            .map(|p| cat_parse::snippet(p, PROMPT_PREVIEW)),
        message_count: scan.meta.message_count,
        tool_call_count: scan.meta.tool_call_count,
        request_count: scan.meta.request_count,
        tokens: if scan.meta.request_count == 0 {
            Some(0)
        } else {
            scan.meta.tokens
        },
        cost: if scan.meta.request_count == 0 {
            Some(0.0)
        } else {
            scan.meta.cost
        },
        started_at: scan.started_at(),
        ended_at: scan.ended_at(),
        run_segments: scan.all_segments(),
        output_path: output.map(|p| p.to_string_lossy().into_owned()),
        file_path: path.to_string_lossy().into_owned(),
    }
}

/// Read the output file; caps at MAX_OUTPUT_BYTES.
fn read_output(path: &Path) -> Option<String> {
    let size = fs::metadata(path).ok()?.len();
    if size == 0 || size > MAX_OUTPUT_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

/// Stream a subagent JSONL from the start and stop at the first `session_init`
/// carrying `systemPrompt`, avoiding retaining bulky system prompts in cache.
fn read_system_prompt(path: &Path) -> Option<String> {
    let f = fs::File::open(path).ok()?;
    let mut reader = BufReader::with_capacity(64 * 1024, f);
    let mut line = Vec::new();
    let needle = b"\"session_init\"";
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line).ok()?;
        if n == 0 {
            return None;
        }
        let trimmed = if line.last() == Some(&b'\n') {
            &line[..n - 1]
        } else {
            &line[..n]
        };
        if trimmed.len() < needle.len() || !trimmed.windows(needle.len()).any(|w| w == needle) {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(trimmed) else {
            continue;
        };
        if v.get("type").and_then(Value::as_str) == Some("session_init") {
            if let Some(sp) = v.get("systemPrompt").and_then(Value::as_str) {
                return Some(sp.to_string());
            }
        }
    }
}

/// Cross-platform file identity used to detect rotation/replacement across polls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    created: Option<SystemTime>,
}

impl FileIdentity {
    fn from_metadata(md: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                dev: md.dev(),
                ino: md.ino(),
                created: md.created().ok(),
            }
        }
        #[cfg(not(unix))]
        {
            Self {
                created: md.created().ok(),
            }
        }
    }
}

/// What the cache remembers per subagent transcript: the parsed state (items
/// are never kept) plus the file identity/size/mtime it was computed from.
#[derive(Clone)]
struct CachedAgent {
    identity: FileIdentity,
    size: u64,
    mtime: Option<SystemTime>,
    // Keep the identity even when the snapshot is evicted: a rotated file
    // still needs to invalidate the caller's byte cursor on a cold read.
    state: Option<Arc<AgentState>>,
    state_bytes: usize,
}

impl CachedAgent {
    fn new(
        identity: FileIdentity,
        size: u64,
        mtime: Option<SystemTime>,
        state: &AgentState,
    ) -> Self {
        let bytes = state.snapshot_bytes();
        let state = (bytes <= MAX_SCAN_STATE_BYTES).then(|| Arc::new(state.clone()));
        Self {
            identity,
            size,
            mtime,
            state_bytes: if state.is_some() { bytes } else { 0 },
            state,
        }
    }
}

struct CacheEntry {
    value: CachedAgent,
    last_access: u64,
    last_access_at: Instant,
}

/// Bounded LRU cache of parsed subagent transcript states keyed by path,
/// with optional idle TTL eviction.
/// Callers snapshot entries under a short lock, perform all FS I/O and parsing
/// lock-free, and commit updates under a second short lock.
struct ScanCache {
    map: HashMap<PathBuf, CacheEntry>,
    max_entries: usize,
    state_bytes: usize,
    ttl: Option<Duration>,
    tick: u64,
    /// Total transcript bytes read from disk (observability / tests).
    bytes_read: u64,
}

impl Default for ScanCache {
    fn default() -> Self {
        Self::with_capacity(MAX_SUMMARY_CACHE_ENTRIES)
    }
}

impl ScanCache {
    fn with_capacity(max_entries: usize) -> Self {
        Self::with_capacity_and_ttl(max_entries, None)
    }

    fn with_capacity_and_ttl(max_entries: usize, ttl: Option<Duration>) -> Self {
        Self {
            map: HashMap::new(),
            max_entries: max_entries.max(1),
            state_bytes: 0,
            ttl,
            tick: 0,
            bytes_read: 0,
        }
    }

    fn prune_expired_at(&mut self, now: Instant) {
        let Some(ttl) = self.ttl else {
            return;
        };
        self.retain(|_, entry| now.saturating_duration_since(entry.last_access_at) <= ttl);
    }

    fn retain(&mut self, keep: impl Fn(&Path, &CacheEntry) -> bool) {
        self.map.retain(|path, entry| {
            if keep(path, entry) {
                return true;
            }
            self.state_bytes -= entry.value.state_bytes;
            false
        });
    }

    fn get_cloned(&mut self, path: &Path) -> Option<CachedAgent> {
        self.get_cloned_at(path, Instant::now())
    }

    fn get_cloned_at(&mut self, path: &Path, now: Instant) -> Option<CachedAgent> {
        self.prune_expired_at(now);
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        let entry = self.map.get_mut(path)?;
        entry.last_access = tick;
        entry.last_access_at = now;
        Some(entry.value.clone())
    }

    fn upsert(&mut self, path: PathBuf, value: CachedAgent, force_replace: bool) {
        self.upsert_at(path, value, force_replace, Instant::now());
    }

    fn upsert_at(&mut self, path: PathBuf, value: CachedAgent, force_replace: bool, now: Instant) {
        self.prune_expired_at(now);
        if !force_replace {
            if let Some(existing) = self.map.get(&path) {
                let e = &existing.value;
                if e.identity == value.identity && e.mtime == value.mtime && e.size > value.size {
                    return;
                }
            }
        }
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        self.state_bytes += value.state_bytes;
        if let Some(old) = self.map.insert(
            path,
            CacheEntry {
                value,
                last_access: tick,
                last_access_at: now,
            },
        ) {
            self.state_bytes -= old.value.state_bytes;
        }
        self.evict_if_needed();
    }

    fn evict_if_needed(&mut self) {
        while self.map.len() > self.max_entries {
            let Some(oldest_key) = self
                .map
                .iter()
                .min_by_key(|(_, entry)| entry.last_access)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(old) = self.map.remove(&oldest_key) {
                self.state_bytes -= old.value.state_bytes;
            }
        }
        while self.state_bytes > MAX_SCAN_STATE_BYTES {
            let oldest = self
                .map
                .values_mut()
                .filter(|entry| entry.value.state.is_some())
                .min_by_key(|entry| entry.last_access)
                .expect("nonzero bytes require a cached state");
            self.state_bytes -= std::mem::take(&mut oldest.value.state_bytes);
            oldest.value.state = None;
        }
    }

    /// Drop entries under `dir` that were not seen in the latest listing.
    fn retain_seen(&mut self, dir: &Path, seen: &HashSet<PathBuf>) {
        self.retain(|p, _| !p.starts_with(dir) || seen.contains(p));
    }
}

/// Parse the complete lines of `bytes` (which start at `state.next_byte`) into
/// the running summary; a trailing partial line is left for the next pass.
fn fold_lines(state: &mut AgentState, bytes: &[u8], mode: ScanMode) {
    let complete = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
    for line in bytes[..complete].split(|b| *b == b'\n') {
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        record_timing(state, &v);
        accumulate(&mut state.meta, &v, mode);
    }
    state.next_byte += complete as u64;
}

fn fold_summary_file(
    mut file: fs::File,
    mode: ScanMode,
    state: &mut AgentState,
) -> std::io::Result<u64> {
    file.seek(SeekFrom::Start(state.next_byte))?;
    if mode != ScanMode::Outcomes {
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        fold_lines(state, &bytes, mode);
        return Ok(bytes.len() as u64);
    }

    // Parent transcripts can be far larger than children. Keep one reusable
    // line buffer and parse only candidate receipts on the cold scan.
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut bytes_read = 0;
    const RECEIPT: &[u8] = b"\"async-result\"";
    loop {
        line.clear();
        let read = reader.read_until(b'\n', &mut line)? as u64;
        bytes_read += read;
        if line.last() != Some(&b'\n') {
            break;
        }
        state.next_byte += read;
        if line.windows(RECEIPT.len()).any(|part| part == RECEIPT) {
            if let Ok(entry) = serde_json::from_slice::<Value>(&line) {
                record_task_outcomes(state, &entry);
            }
        }
    }
    Ok(bytes_read)
}

struct SummaryScanResult {
    state: AgentState,
    updated_cache: Option<(CachedAgent, bool)>,
    bytes_read: u64,
    mtime: Option<SystemTime>,
}

fn scan_summary_file(
    path: &Path,
    cached: Option<&CachedAgent>,
    mode: ScanMode,
) -> std::io::Result<SummaryScanResult> {
    let md = fs::metadata(path)?;
    let size = md.len();
    let modified = md.modified().ok();
    let identity = FileIdentity::from_metadata(&md);

    if let Some(c) = cached.filter(|c| c.identity == identity) {
        if let Some(snapshot) = c.state.as_deref() {
            if c.size == size && c.mtime == modified {
                return Ok(SummaryScanResult {
                    state: snapshot.clone(),
                    updated_cache: None,
                    bytes_read: 0,
                    mtime: modified,
                });
            }
            if size > c.size && snapshot.next_byte <= size {
                let start = snapshot.next_byte;
                let mut state = snapshot.clone();
                let bytes_read = fold_summary_file(fs::File::open(path)?, mode, &mut state)?;
                let actual_size = start + bytes_read;
                let updated = CachedAgent::new(identity, actual_size, modified, &state);
                return Ok(SummaryScanResult {
                    state,
                    updated_cache: Some((updated, false)),
                    bytes_read,
                    mtime: modified,
                });
            }
        }
    }

    let mut state = AgentState::default();
    let bytes_read = fold_summary_file(fs::File::open(path)?, mode, &mut state)?;
    let updated = CachedAgent::new(identity, bytes_read, modified, &state);
    let force_replace = cached.is_some_and(|c| c.identity != identity || bytes_read < c.size);
    Ok(SummaryScanResult {
        state,
        updated_cache: Some((updated, force_replace)),
        bytes_read,
        mtime: modified,
    })
}

struct DetailScanResult {
    state: AgentState,
    /// Freshly parsed `system_prompt` from this scan (never stored in `DETAIL_CACHE`).
    system_prompt: Option<String>,
    items: Vec<crate::contracts::TranscriptItem>,
    reset: bool,
    updated_cache: Option<(CachedAgent, bool)>,
    bytes_read: u64,
    mtime: Option<SystemTime>,
}

fn scan_detail_file(
    path: &Path,
    from_byte: u64,
    include_items: bool,
    cached: Option<&CachedAgent>,
) -> std::io::Result<DetailScanResult> {
    let md = fs::metadata(path)?;
    let size = md.len();
    let modified = md.modified().ok();
    let identity = FileIdentity::from_metadata(&md);

    // Metadata-only fast path (`include_items == false`): keep cache metadata
    // fresh without parsing/materializing transcript items or advancing the
    // caller's process byte cursor.
    if !include_items {
        if let Some(c) = cached.filter(|c| c.identity == identity) {
            if let Some(snapshot) = c.state.as_deref() {
                if size == c.size && modified == c.mtime {
                    return Ok(DetailScanResult {
                        state: snapshot.clone(),
                        system_prompt: None,
                        items: Vec::new(),
                        reset: false,
                        updated_cache: None,
                        bytes_read: 0,
                        mtime: modified,
                    });
                }
                if size > c.size && snapshot.next_byte <= size {
                    let start = snapshot.next_byte;
                    let mut f = fs::File::open(path)?;
                    f.seek(SeekFrom::Start(start))?;
                    let mut tail = Vec::new();
                    f.read_to_end(&mut tail)?;
                    let bytes_read = tail.len() as u64;
                    let mut state = snapshot.clone();
                    fold_lines(&mut state, &tail, ScanMode::Detail);
                    let system_prompt = state.meta.system_prompt.take();
                    let actual_size = start + bytes_read;
                    let updated = CachedAgent::new(identity, actual_size, modified, &state);
                    return Ok(DetailScanResult {
                        state,
                        system_prompt,
                        items: Vec::new(),
                        reset: false,
                        updated_cache: Some((updated, false)),
                        bytes_read,
                        mtime: modified,
                    });
                }
            }
        }
        let mut f = fs::File::open(path)?;
        let mut bytes = Vec::with_capacity(size as usize);
        f.read_to_end(&mut bytes)?;
        let bytes_read = bytes.len() as u64;
        let mut state = AgentState::default();
        fold_lines(&mut state, &bytes, ScanMode::Detail);
        let system_prompt = state.meta.system_prompt.take();
        let updated = CachedAgent::new(identity, bytes_read, modified, &state);
        let force_replace = cached.is_some_and(|c| c.identity != identity || bytes_read < c.size);
        return Ok(DetailScanResult {
            state,
            system_prompt,
            items: Vec::new(),
            reset: false,
            updated_cache: Some((updated, force_replace)),
            bytes_read,
            mtime: modified,
        });
    }

    // Incremental paths (`include_items == true`): reuse cached metadata/segments
    // and seek directly to the cached/requested byte offset when the same file
    // did not shrink or rewrite.
    if from_byte > 0 && from_byte <= size {
        if let Some(c) = cached.filter(|c| c.identity == identity) {
            if let Some(snapshot) = c.state.as_deref() {
                let unchanged = size == c.size && modified == c.mtime;
                let monotonic_growth = size > c.size && snapshot.next_byte <= size;

                if unchanged && from_byte >= snapshot.next_byte {
                    return Ok(DetailScanResult {
                        state: snapshot.clone(),
                        system_prompt: None,
                        items: Vec::new(),
                        reset: false,
                        updated_cache: None,
                        bytes_read: 0,
                        mtime: modified,
                    });
                }

                if unchanged && from_byte < snapshot.next_byte {
                    let mut f = fs::File::open(path)?;
                    f.seek(SeekFrom::Start(from_byte - 1))?;
                    let want = 1 + (snapshot.next_byte - from_byte);
                    let mut buf = Vec::with_capacity(want as usize);
                    f.take(want).read_to_end(&mut buf)?;
                    let bytes_read = buf.len() as u64;
                    if !buf.is_empty() {
                        let slice = if buf[0] == b'\n' {
                            &buf[1..]
                        } else if let Some(nl) = buf[1..].iter().position(|&b| b == b'\n') {
                            &buf[1 + nl + 1..]
                        } else {
                            &[][..]
                        };
                        let complete = slice.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
                        let mut items = Vec::new();
                        for line in slice[..complete].split(|&b| b == b'\n') {
                            if line.is_empty() {
                                continue;
                            }
                            if let Ok(v) = serde_json::from_slice::<Value>(line) {
                                if let Some(item) = cat_transcript::normalize_entry(&v) {
                                    items.push(item);
                                }
                            }
                        }
                        return Ok(DetailScanResult {
                            state: snapshot.clone(),
                            system_prompt: None,
                            items,
                            reset: false,
                            updated_cache: None,
                            bytes_read,
                            mtime: modified,
                        });
                    }
                }

                if monotonic_growth && from_byte >= snapshot.next_byte {
                    let base = snapshot.next_byte;
                    let mut f = fs::File::open(path)?;
                    f.seek(SeekFrom::Start(base))?;
                    let mut tail = Vec::new();
                    f.read_to_end(&mut tail)?;
                    let bytes_read = tail.len() as u64;
                    let complete = tail.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
                    let mut state = snapshot.clone();
                    let mut items = Vec::new();
                    let mut rel_offset = 0usize;
                    for line in tail[..complete].split(|&b| b == b'\n') {
                        let abs_line_start = base + rel_offset as u64;
                        rel_offset += line.len() + 1;
                        if line.is_empty() {
                            continue;
                        }
                        let Ok(v) = serde_json::from_slice::<Value>(line) else {
                            continue;
                        };
                        record_timing(&mut state, &v);
                        accumulate(&mut state.meta, &v, ScanMode::Detail);
                        if abs_line_start >= from_byte {
                            if let Some(item) = cat_transcript::normalize_entry(&v) {
                                items.push(item);
                            }
                        }
                    }
                    state.next_byte = base + complete as u64;
                    let system_prompt = state.meta.system_prompt.take();
                    let actual_size = base + bytes_read;
                    let updated = CachedAgent::new(identity, actual_size, modified, &state);
                    return Ok(DetailScanResult {
                        state,
                        system_prompt,
                        items,
                        reset: false,
                        updated_cache: Some((updated, false)),
                        bytes_read,
                        mtime: modified,
                    });
                }
            }
        }
    }

    // Full re-read fallback: initial load (`from_byte == 0`), cache miss,
    // truncation, rotation (changed file identity), or in-place rewrite.
    let mut f = fs::File::open(path)?;
    let mut bytes = Vec::with_capacity(size as usize);
    f.read_to_end(&mut bytes)?;
    let actual_size = bytes.len() as u64;
    let invalidated = from_byte > 0
        && cached.is_some_and(|c| {
            c.identity != identity
                || actual_size < c.size
                || (actual_size == c.size && modified != c.mtime)
        });
    let reset = from_byte > actual_size || invalidated;
    let start = if reset { 0 } else { from_byte.min(actual_size) };
    let complete = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
    let mut state = AgentState {
        next_byte: complete as u64,
        ..Default::default()
    };
    let mut items = Vec::new();
    let mut offset = 0usize;
    for line in bytes[..complete].split(|&b| b == b'\n') {
        let line_start = offset;
        offset += line.len() + 1;
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        record_timing(&mut state, &v);
        accumulate(&mut state.meta, &v, ScanMode::Detail);
        if reset || line_start >= start as usize {
            if let Some(item) = cat_transcript::normalize_entry(&v) {
                items.push(item);
            }
        }
    }
    let system_prompt = state.meta.system_prompt.take();
    let updated = CachedAgent::new(identity, actual_size, modified, &state);
    let force_replace =
        reset || cached.is_some_and(|c| c.identity != identity || actual_size < c.size);
    Ok(DetailScanResult {
        state,
        system_prompt,
        items,
        reset,
        updated_cache: Some((updated, force_replace)),
        bytes_read: actual_size,
        mtime: modified,
    })
}

static SUMMARY_CACHE: LazyLock<Mutex<ScanCache>> =
    LazyLock::new(|| Mutex::new(ScanCache::with_capacity(MAX_SUMMARY_CACHE_ENTRIES)));
static OUTCOME_CACHE: LazyLock<Mutex<ScanCache>> =
    LazyLock::new(|| Mutex::new(ScanCache::with_capacity(MAX_DETAIL_CACHE_ENTRIES)));

fn parent_outcomes(parent: &Path) -> HashMap<String, (SystemTime, SubagentStatus)> {
    let cached = OUTCOME_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_cloned(parent);
    let Ok(res) = scan_summary_file(parent, cached.as_ref(), ScanMode::Outcomes) else {
        return HashMap::new();
    };
    if let Some((updated, force_replace)) = res.updated_cache {
        OUTCOME_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .upsert(parent.to_owned(), updated, force_replace);
    }
    res.state.outcomes
}
static DETAIL_CACHE: LazyLock<Mutex<ScanCache>> = LazyLock::new(|| {
    Mutex::new(ScanCache::with_capacity_and_ttl(
        MAX_DETAIL_CACHE_ENTRIES,
        Some(DETAIL_CACHE_IDLE_TTL),
    ))
});

/// Nested subagents (an agent that dispatches its own) live one directory
/// deeper per generation: `<dir>/<A>/<A>.<B>.jsonl`, `<dir>/<A>/<A>.<B>/...`.
const MAX_NEST_DEPTH: usize = 8;

/// Non-subagent artifacts share `<parent>/` with subagent transcripts:
/// - `changes.jsonl`: selective-commit edit/tool-call journal
/// - `__advisor.jsonl` / `__advisor.<slug>.jsonl`: advisor transcripts
/// - `*.bak.jsonl` / dotfiles: backups and lock files
fn is_subagent_filename(name: &str) -> bool {
    if name.starts_with('.') || !name.ends_with(".jsonl") || name.contains(".bak") {
        return false;
    }
    let stem = &name[..name.len() - ".jsonl".len()];
    stem != "changes" && stem != "__advisor" && !stem.starts_with("__advisor.")
}

/// Every visible `*.jsonl` agent transcript under `dir`, nested ones included.
/// Only descends into `<agentId>/` subdirectories that have a sibling
/// `<agentId>.jsonl`, skipping non-session artifact dirs (`blobs/`, `url-search/`).
fn collect_agent_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut dirs = HashMap::new();
    let mut stems = Vec::new();
    for e in entries.flatten() {
        let path = e.path();
        let name = e.file_name();
        let Some(name) = name.to_str() else { continue };
        // Skip dotfiles: lock files (.X.jsonl.lock.os) and hidden junk.
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_dir() {
            dirs.insert(name.to_string(), path);
        } else if kind.is_file() && is_subagent_filename(name) {
            let stem = &name[..name.len() - ".jsonl".len()];
            stems.push(stem.to_string());
            out.push(path);
        }
    }
    if depth < MAX_NEST_DEPTH {
        for stem in stems {
            if let Some(sub) = dirs.get(&stem) {
                collect_agent_files(sub, depth + 1, out);
            }
        }
    }
}

/// Locate `<id>.jsonl` below `dir`: direct child first, then nested generations.
fn find_agent_file(dir: &Path, id: &str) -> Option<PathBuf> {
    if !is_subagent_filename(&format!("{id}.jsonl")) {
        return None;
    }
    let direct = dir.join(format!("{id}.jsonl"));
    if direct.is_file() {
        return Some(direct);
    }
    let mut files = Vec::new();
    collect_agent_files(dir, 0, &mut files);
    files
        .into_iter()
        .find(|p| p.file_stem().and_then(|s| s.to_str()) == Some(id))
}

struct ListComputeOutput {
    summaries: Vec<SubagentSummary>,
    seen: HashSet<PathBuf>,
    updates: Vec<(PathBuf, CachedAgent, bool)>,
    bytes_read: u64,
}

fn collect_valid_agent_files(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut files = Vec::new();
    collect_agent_files(dir, 0, &mut files);
    files
        .into_iter()
        .filter_map(|path| {
            let id = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_string();
            validate_agent_id(&id).ok().map(|()| (id, path))
        })
        .collect()
}

fn compute_list_entries(
    dir: &Path,
    entries: Vec<(String, PathBuf, Option<CachedAgent>)>,
    outcomes: &HashMap<String, (SystemTime, SubagentStatus)>,
) -> ListComputeOutput {
    let mut summaries = Vec::new();
    let mut seen = HashSet::new();
    let mut updates = Vec::new();
    let mut bytes_read = 0u64;
    for (id, path, cached) in entries {
        let Ok(res) = scan_summary_file(&path, cached.as_ref(), ScanMode::Summary) else {
            continue;
        };
        bytes_read += res.bytes_read;
        seen.insert(path.clone());
        if let Some((updated, force_replace)) = res.updated_cache {
            updates.push((path.clone(), updated, force_replace));
        }
        if !res.state.meta.has_session_header {
            continue;
        }
        let agent_dir = path.parent().unwrap_or(dir);
        let (status, output) = infer_status(agent_dir, &id, &res.state.meta, res.mtime);
        let status = latest_outcome(&res.state, outcomes.get(&id), status);
        summaries.push(summary_from(&id, &path, &res.state, status, output));
    }
    summaries.sort_by(|a, b| a.started_at.cmp(&b.started_at));
    ListComputeOutput {
        summaries,
        seen,
        updates,
        bytes_read,
    }
}

fn list_with_mutex(
    parent_file: &str,
    root: &Path,
    cache_lock: &Mutex<ScanCache>,
    prune_detail_cache: Option<&Mutex<ScanCache>>,
) -> Result<Vec<SubagentSummary>, String> {
    // Directory scan happens completely outside any cache lock.
    let parent = validate_parent(parent_file, root)?;
    let dir = subagent_dir(&parent);
    let files = collect_valid_agent_files(&dir);

    let entries: Vec<(String, PathBuf, Option<CachedAgent>)> = {
        let mut cache = cache_lock.lock().unwrap_or_else(|e| e.into_inner());
        files
            .into_iter()
            .map(|(id, path)| {
                let snap = cache.get_cloned(&path);
                (id, path, snap)
            })
            .collect()
    };

    // File reads, JSON parsing, and status inference run completely lock-free.
    let outcomes = if entries.is_empty() {
        HashMap::new()
    } else {
        parent_outcomes(&parent)
    };
    let computed = compute_list_entries(&dir, entries, &outcomes);

    {
        let mut cache = cache_lock.lock().unwrap_or_else(|e| e.into_inner());
        cache.bytes_read += computed.bytes_read;
        for (path, updated, force_replace) in computed.updates {
            cache.upsert(path, updated, force_replace);
        }
        cache.retain_seen(&dir, &computed.seen);
    }
    if let Some(detail_lock) = prune_detail_cache {
        let mut detail = detail_lock.lock().unwrap_or_else(|e| e.into_inner());
        detail.retain_seen(&dir, &computed.seen);
    }
    Ok(computed.summaries)
}

#[cfg(test)]
fn list_with(
    parent_file: &str,
    root: &Path,
    cache: &mut ScanCache,
) -> Result<Vec<SubagentSummary>, String> {
    let parent = validate_parent(parent_file, root)?;
    let dir = subagent_dir(&parent);
    let files = collect_valid_agent_files(&dir);
    let entries = files
        .into_iter()
        .map(|(id, path)| {
            let snap = cache.get_cloned(&path);
            (id, path, snap)
        })
        .collect();
    let computed = compute_list_entries(&dir, entries, &parent_outcomes(&parent));
    cache.bytes_read += computed.bytes_read;
    for (path, updated, force_replace) in computed.updates {
        cache.upsert(path, updated, force_replace);
    }
    cache.retain_seen(&dir, &computed.seen);
    Ok(computed.summaries)
}

#[cfg(test)]
fn list_in(parent_file: &str, root: &Path) -> Result<Vec<SubagentSummary>, String> {
    list_with(parent_file, root, &mut ScanCache::default())
}

pub fn list(parent_file: &str) -> Result<Vec<SubagentSummary>, String> {
    list_with_mutex(
        parent_file,
        &allowed_root(),
        &SUMMARY_CACHE,
        Some(&DETAIL_CACHE),
    )
}

fn resolve_agent_file_in(
    parent_file: &str,
    agent_id: &str,
    root: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    validate_agent_id(agent_id)?;
    let parent = validate_parent(parent_file, root)?;
    let dir = subagent_dir(&parent);
    let Some(file) = find_agent_file(&dir, agent_id) else {
        return Err(format!("subagent session not found: {agent_id}"));
    };
    let canon_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let canon_file = file
        .canonicalize()
        .map_err(|_| format!("subagent session not found: {agent_id}"))?;
    if !canon_file.starts_with(&canon_root) {
        return Err("subagent session file is outside the sessions directory".into());
    }
    Ok((parent, canon_file))
}

fn transcript_with_mutex_opts(
    parent_file: &str,
    agent_id: &str,
    from_byte: u64,
    opts: TranscriptOptions,
    root: &Path,
    cache_lock: &Mutex<ScanCache>,
) -> Result<SubagentTranscript, String> {
    let (parent, file) = resolve_agent_file_in(parent_file, agent_id, root)?;
    let dir = subagent_dir(&parent);
    let agent_dir = file.parent().unwrap_or(&dir);

    let cached = {
        let mut cache = cache_lock.lock().unwrap_or_else(|e| e.into_inner());
        cache.get_cloned(&file)
    };

    // Perform incremental seek / read / parse completely outside the cache lock.
    let res = scan_detail_file(&file, from_byte, opts.include_items, cached.as_ref())
        .map_err(|e| format!("read subagent transcript {agent_id}: {e}"))?;

    {
        let mut cache = cache_lock.lock().unwrap_or_else(|e| e.into_inner());
        cache.bytes_read += res.bytes_read;
        if let Some((updated, force_replace)) = res.updated_cache {
            cache.upsert(file.clone(), updated, force_replace);
        }
    }

    if !res.state.meta.has_session_header {
        return Err(format!("subagent session not found: {agent_id}"));
    }
    let (status, output_path) = infer_status(agent_dir, agent_id, &res.state.meta, res.mtime);
    let outcomes = parent_outcomes(&parent);
    let status = latest_outcome(&res.state, outcomes.get(agent_id), status);
    let summary = summary_from(agent_id, &file, &res.state, status, output_path.clone());
    // Load bulky output & systemPrompt only when requested.
    let output = if opts.include_output {
        output_path
            .as_deref()
            .and_then(read_output)
            .or(res.state.meta.last_assistant_text)
    } else {
        None
    };
    let system_prompt = if opts.include_system_prompt {
        res.system_prompt.or_else(|| {
            res.state
                .meta
                .has_system_prompt
                .then(|| read_system_prompt(&file))
                .flatten()
        })
    } else {
        None
    };
    // CRITICAL: advance/return the process byte cursor ONLY when `include_items == true`
    // so polling on the overview/output tab never skips process transcript items.
    let (items, next_byte, reset) = if opts.include_items {
        (res.items, res.state.next_byte, res.reset)
    } else {
        (Vec::new(), from_byte, false)
    };
    Ok(SubagentTranscript {
        agent_id: agent_id.to_string(),
        file: file.to_string_lossy().into_owned(),
        summary,
        failure_reason: match status {
            SubagentStatus::Failed | SubagentStatus::Aborted => res.state.meta.failure_reason,
            _ => None,
        },
        system_prompt,
        prompt: res.state.meta.prompt,
        items,
        output,
        output_path: output_path.map(|p| p.to_string_lossy().into_owned()),
        next_byte,
        reset,
    })
}

#[cfg(test)]
fn transcript_with_mutex(
    parent_file: &str,
    agent_id: &str,
    from_byte: u64,
    root: &Path,
    cache_lock: &Mutex<ScanCache>,
) -> Result<SubagentTranscript, String> {
    transcript_with_mutex_opts(
        parent_file,
        agent_id,
        from_byte,
        TranscriptOptions::default(),
        root,
        cache_lock,
    )
}

pub fn transcript_in_with_options(
    parent_file: &str,
    agent_id: &str,
    from_byte: u64,
    opts: TranscriptOptions,
    root: &Path,
) -> Result<SubagentTranscript, String> {
    transcript_with_mutex_opts(parent_file, agent_id, from_byte, opts, root, &DETAIL_CACHE)
}

pub fn transcript_in(
    parent_file: &str,
    agent_id: &str,
    from_byte: u64,
    root: &Path,
) -> Result<SubagentTranscript, String> {
    transcript_in_with_options(
        parent_file,
        agent_id,
        from_byte,
        TranscriptOptions::default(),
        root,
    )
}

pub fn transcript_with_options(
    parent_file: &str,
    agent_id: &str,
    from_byte: Option<u64>,
    opts: TranscriptOptions,
) -> Result<SubagentTranscript, String> {
    transcript_in_with_options(
        parent_file,
        agent_id,
        from_byte.unwrap_or(0),
        opts,
        &allowed_root(),
    )
}

pub fn transcript(
    parent_file: &str,
    agent_id: &str,
    from_byte: Option<u64>,
) -> Result<SubagentTranscript, String> {
    transcript_with_options(
        parent_file,
        agent_id,
        from_byte,
        TranscriptOptions::default(),
    )
}

/// On-demand full un-filtered tool call/result detail for a subagent transcript.
/// Reuses subagent path validation and `catalog::transcript::read_tool_detail`.
pub fn tool_detail_in(
    parent_file: &str,
    agent_id: &str,
    tool_call_id: &str,
    root: &Path,
) -> Result<ToolDetail, String> {
    if tool_call_id.is_empty() {
        return Err("tool call id must not be empty".into());
    }
    let (_dir, file) = resolve_agent_file_in(parent_file, agent_id, root)?;
    cat_transcript::read_tool_detail(&file, tool_call_id)
        .map_err(|e| format!("read subagent tool detail {agent_id}/{tool_call_id}: {e}"))?
        .ok_or_else(|| format!("tool detail not found: {tool_call_id}"))
}

pub fn tool_detail(
    parent_file: &str,
    agent_id: &str,
    tool_call_id: &str,
) -> Result<ToolDetail, String> {
    tool_detail_in(parent_file, agent_id, tool_call_id, &allowed_root())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_root() -> PathBuf {
        std::env::temp_dir().join(format!("ompws-sub-{}", uuid::Uuid::new_v4()))
    }

    /// `<root>/<bucket>/<parent>.jsonl` plus a `<parent>/` subagent dir.
    fn setup() -> (PathBuf, PathBuf, PathBuf) {
        let root = tmp_root();
        let bucket = root.join("-proj");
        let parent = bucket.join("parent.jsonl");
        let subdir = bucket.join("parent");
        fs::create_dir_all(&subdir).unwrap();
        fs::write(
            &parent,
            r#"{"type":"session","version":3,"id":"P","timestamp":"T0"}"#,
        )
        .unwrap();
        (root, parent, subdir)
    }

    const AGENT: &str = concat!(
        r#"{"type":"title","v":1,"title":"agent"}"#,
        "\n",
        r#"{"type":"session","version":3,"id":"A","timestamp":"T0","cwd":"/w"}"#,
        "\n",
        r#"{"type":"model_change","id":"m","timestamp":"T1","model":"prov/mid"}"#,
        "\n",
        r#"{"type":"thinking_level_change","id":"t","timestamp":"T2","thinkingLevel":"high"}"#,
        "\n",
        r#"{"type":"session_init","id":"i","timestamp":"T3","systemPrompt":"SYS","agent":"scout"}"#,
        "\n",
        r#"{"type":"message","id":"u","timestamp":"T4","message":{"role":"user","content":[{"type":"text","text":"do the thing"}]}}"#,
        "\n",
        r#"{"type":"message","id":"a","timestamp":"T5","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"ls"}}],"usage":{"input":10,"output":5,"cacheRead":3,"cacheWrite":1,"totalTokens":19,"cost":{"total":0.5}},"stopReason":"toolUse"}}"#,
        "\n",
        r#"{"type":"message","id":"r","timestamp":"T6","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"x"}],"isError":false}}"#,
        "\n",
        r#"{"type":"message","id":"z","timestamp":"T7","message":{"role":"assistant","content":[{"type":"text","text":"final answer"}],"stopReason":"stop","usage":{"input":3,"output":2,"cacheRead":0,"cacheWrite":0,"totalTokens":5,"cost":{"total":0.1}}}}"#,
        "\n",
    );

    #[test]
    fn fallback_metadata_belongs_only_to_the_current_model_change() {
        let mut meta = AgentMeta::default();
        let switch = serde_json::json!({
            "type": "model_change", "model": "other/backup",
            "fallback": {"from": "original/primary:high", "trigger": "usage-preflight"}
        });
        accumulate(&mut meta, &switch, ScanMode::Detail);
        assert_eq!(meta.fallback_from.as_deref(), Some("original/primary:high"));
        assert_eq!(meta.fallback_trigger.as_deref(), Some("usage-preflight"));
        let revert = serde_json::json!({"type": "model_change", "model": "original/primary"});
        accumulate(&mut meta, &revert, ScanMode::Detail);
        assert!(meta.fallback_from.is_none());
        assert!(meta.fallback_trigger.is_none());
    }

    #[test]
    fn parses_summary_and_statuses() {
        let (root, parent, subdir) = setup();
        fs::write(subdir.join("Done.jsonl"), AGENT).unwrap();
        fs::write(subdir.join("Done.md"), "OUTPUT").unwrap();
        // Hidden lock file must be skipped as a list entry.
        fs::write(subdir.join(".Done.jsonl.lock.os"), "").unwrap();
        // A fresh lock on a file without output => running.
        fs::write(subdir.join("Live.jsonl"), AGENT).unwrap();
        fs::write(subdir.join(".Live.jsonl.lock.os"), "").unwrap();

        let list = list_in(parent.to_str().unwrap(), &root).unwrap();
        let by: std::collections::HashMap<_, _> = list.iter().map(|s| (s.id.as_str(), s)).collect();
        assert_eq!(list.len(), 2);
        let done = by["Done"];
        assert_eq!(done.status, SubagentStatus::Completed);
        assert_eq!(done.model.as_deref(), Some("prov/mid"));
        assert_eq!(done.thinking_level.as_deref(), Some("high"));
        assert_eq!(done.agent.as_deref(), Some("scout"));
        assert_eq!(done.prompt.as_deref(), Some("do the thing"));
        assert_eq!(done.tool_call_count, 1);
        assert_eq!(done.request_count, 2);
        assert_eq!(done.tokens, Some(10 + 5 + 1 + 3 + 2));
        assert!((done.cost.unwrap() - 0.6).abs() < 1e-9);
        assert_eq!(done.started_at.as_deref(), Some("T0"));
        assert_eq!(done.ended_at.as_deref(), Some("T7"));
        assert!(done.output_path.as_deref().unwrap().ends_with("Done.md"));
        assert_eq!(by["Live"].status, SubagentStatus::Running);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn partial_request_usage_stays_unknown_in_transcript_and_aggregate() {
        let (root, parent, subdir) = setup();
        let partial = r#"{"type":"message","id":"partial","timestamp":"T8","message":{"role":"assistant","usage":{"output":0}}}"#;
        fs::write(subdir.join("A.jsonl"), format!("{AGENT}\n{partial}\n")).unwrap();
        let t = transcript_in(parent.to_str().unwrap(), "A", 0, &root).unwrap();
        let usage = t
            .items
            .iter()
            .find(|item| item.id == "partial")
            .unwrap()
            .usage
            .as_ref()
            .unwrap();
        assert_eq!(usage.output, Some(0));
        assert_eq!(usage.input, None);
        assert_eq!(t.summary.tokens, None);
        assert_eq!(t.summary.cost, None);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn transcript_returns_items_prompt_and_output() {
        let (root, parent, subdir) = setup();
        fs::write(subdir.join("A.jsonl"), AGENT).unwrap();
        fs::write(subdir.join("A.md"), "# out").unwrap();
        let t = transcript_in(parent.to_str().unwrap(), "A", 0, &root).unwrap();
        assert_eq!(t.prompt.as_deref(), Some("do the thing"));
        assert_eq!(t.system_prompt.as_deref(), Some("SYS"));
        assert_eq!(t.output.as_deref(), Some("# out"));
        assert!(t.output_path.unwrap().ends_with("A.md"));
        assert_eq!(t.summary.status, SubagentStatus::Completed);
        // Items are normalized: model_change + user + assistant + tool_result + assistant.
        use crate::contracts::TranscriptKind as K;
        let kinds: Vec<_> = t.items.iter().map(|i| i.kind).collect();
        assert_eq!(
            kinds,
            vec![
                K::ModelChange,
                K::User,
                K::Assistant,
                K::ToolResult,
                K::Assistant
            ]
        );
        assert!(t.next_byte > 0);
        // Incremental read past EOF returns no items, keeps nextByte.
        let t2 = transcript_in(parent.to_str().unwrap(), "A", t.next_byte, &root).unwrap();
        assert!(t2.items.is_empty());
        assert!(!t2.reset);
        assert_eq!(t2.next_byte, t.next_byte);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn output_falls_back_to_last_assistant_text() {
        let (root, parent, subdir) = setup();
        fs::write(subdir.join("B.jsonl"), AGENT).unwrap();
        let t = transcript_in(parent.to_str().unwrap(), "B", 0, &root).unwrap();
        assert_eq!(t.output.as_deref(), Some("final answer"));
        assert!(t.output_path.is_none());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn validates_ids_and_paths() {
        let (root, parent, _subdir) = setup();
        let p = parent.to_str().unwrap();
        for bad in ["", "..", "a/b", "a\\b", ".hidden"] {
            assert!(transcript_in(p, bad, 0, &root).is_err(), "{bad:?}");
        }
        assert!(list_in("/nope.jsonl", &root).is_err());
        assert!(list_in("/tmp/x.txt", &root).is_err());
        // Outside the sessions root.
        let outside =
            std::env::temp_dir().join(format!("ompws-sub-out-{}.jsonl", uuid::Uuid::new_v4()));
        fs::write(&outside, "{}\n").unwrap();
        assert!(list_in(outside.to_str().unwrap(), &root).is_err());
        fs::remove_dir_all(&root).ok();
        fs::remove_file(&outside).ok();
    }

    #[test]
    fn failed_and_aborted_inferred_from_stop_reason() {
        let (root, parent, subdir) = setup();
        let err = AGENT.replace(r#""stopReason":"stop""#, r#""stopReason":"error""#);
        let ab = AGENT.replace(r#""stopReason":"stop""#, r#""stopReason":"aborted""#);
        fs::write(subdir.join("Err.jsonl"), err).unwrap();
        fs::write(subdir.join("Ab.jsonl"), ab).unwrap();
        // Stale: pretend files are old by writing them first, but mtime may be
        // fresh on tmpfs — force via filetime-free approach: set status check
        // relies on freshness, so age the files via `touch -t` is unavailable;
        // instead drop the freshness window by directly asserting infer logic
        // through list_in when mtimes are stale is unreliable. We just verify
        // the stopReason mapping does not panic and statuses differ.
        let list = list_in(parent.to_str().unwrap(), &root).unwrap();
        // On a fresh CI box the files were just written => may read "running";
        // the completed/failed mapping is verified via infer_status directly.
        let _ = list;
        let scan_err = scan_agent(&subdir.join("Err.jsonl"), 0).unwrap();
        // Force staleness: use an mtime of UNIX_EPOCH to simulate old files.
        let (status, _) =
            infer_status(&subdir, "Err", &scan_err.meta, Some(SystemTime::UNIX_EPOCH));
        assert_eq!(status, SubagentStatus::Failed);
        let scan_ab = scan_agent(&subdir.join("Ab.jsonl"), 0).unwrap();
        let (status, _) = infer_status(&subdir, "Ab", &scan_ab.meta, Some(SystemTime::UNIX_EPOCH));
        assert_eq!(status, SubagentStatus::Aborted);
        fs::remove_dir_all(&root).ok();
    }

    /// An agent that dispatches its own keeps the children one directory down
    /// (`<parent>/<A>/<A>.<B>.jsonl`): they must be listed and readable too.
    #[test]
    fn nested_subagents_are_listed_and_readable() {
        let (root, parent, subdir) = setup();
        fs::write(subdir.join("A.jsonl"), AGENT).unwrap();
        fs::create_dir_all(subdir.join("A").join("A.B")).unwrap();
        fs::write(subdir.join("A").join("A.B.jsonl"), AGENT).unwrap();
        fs::write(subdir.join("A").join(".A.B.jsonl.lock.os"), "").unwrap();
        fs::write(subdir.join("A").join("A.B").join("A.B.C.jsonl"), AGENT).unwrap();
        fs::write(subdir.join("A").join("A.B").join("A.B.C.md"), "out").unwrap();
        let p = parent.to_str().unwrap();

        let list = list_in(p, &root).unwrap();
        let by: std::collections::HashMap<_, _> = list.iter().map(|s| (s.id.as_str(), s)).collect();
        assert_eq!(list.len(), 3);
        assert_eq!(by["A.B"].status, SubagentStatus::Running);
        assert_eq!(by["A.B.C"].status, SubagentStatus::Completed);
        assert!(by["A.B.C"]
            .output_path
            .as_deref()
            .unwrap()
            .ends_with("A.B.C.md"));

        let t = transcript_in(p, "A.B.C", 0, &root).unwrap();
        assert_eq!(t.output.as_deref(), Some("out"));
        assert_eq!(t.summary.id, "A.B.C");
        assert!(transcript_in(p, "A.Nope", 0, &root).is_err());
        fs::remove_dir_all(&root).ok();
    }

    fn json(list: &[SubagentSummary]) -> String {
        serde_json::to_string(list).unwrap()
    }

    #[test]
    fn list_caches_only_the_normalized_preview_but_detail_returns_full_text() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        let prompt = format!("  第一段   {}  ", "β".repeat(64 * 1024));
        let file = subdir.join("Large.jsonl");
        fs::write(&file, AGENT.replace("do the thing", &prompt)).unwrap();
        let mut cache = ScanCache::default();
        let list = list_with(p, &root, &mut cache).unwrap();
        let preview = cat_parse::snippet(&prompt, PROMPT_PREVIEW);
        assert_eq!(list[0].prompt.as_deref(), Some(preview.as_str()));
        let snapshot = cache
            .map
            .values()
            .next()
            .unwrap()
            .value
            .state
            .as_ref()
            .unwrap();
        assert_eq!(snapshot.meta.prompt.as_deref(), Some(preview.as_str()));
        assert!(snapshot.meta.last_assistant_text.is_none());
        assert!(snapshot.meta.system_prompt.is_none());
        let detail = transcript_in(p, "Large", 0, &root).unwrap();
        assert_eq!(detail.prompt.as_deref(), Some(prompt.as_str()));
        assert_eq!(detail.summary.prompt, list[0].prompt);
        assert_eq!(detail.output.as_deref(), Some("final answer"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn byte_pressure_reclaims_cold_state_but_keeps_cursor_invalidation() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        let cache = Mutex::new(ScanCache::default());
        let prompt = "x".repeat(MAX_SCAN_STATE_BYTES / 2);
        let file = subdir.join("A.jsonl");
        fs::write(&file, AGENT.replace("do the thing", &prompt)).unwrap();
        fs::copy(&file, subdir.join("B.jsonl")).unwrap();
        let first = transcript_with_mutex(p, "A", 0, &root, &cache).unwrap();
        let second = transcript_with_mutex(p, "B", 0, &root, &cache).unwrap();
        assert_eq!(second.prompt.as_deref(), Some(prompt.as_str()));
        {
            let guard = cache.lock().unwrap();
            assert!(guard.state_bytes <= MAX_SCAN_STATE_BYTES);
            let path = fs::canonicalize(&file).unwrap();
            assert!(guard.map[&path].value.state.is_none());
            assert!(guard.map[&path.with_file_name("B.jsonl")]
                .value
                .state
                .is_some());
        }
        // A same-size replacement cannot be detected by comparing the cursor to EOF.
        let replacement = subdir.join("replacement");
        fs::write(
            &replacement,
            AGENT.replace("do the thing", &"y".repeat(prompt.len())),
        )
        .unwrap();
        fs::rename(replacement, &file).unwrap();
        let rotated = transcript_with_mutex(p, "A", first.next_byte, &root, &cache).unwrap();
        assert!(rotated.reset);
        assert_eq!(rotated.items.len(), first.items.len());
        assert!(rotated.prompt.unwrap().starts_with('y'));
        let mut guard = cache.lock().unwrap();
        guard.retain_seen(&fs::canonicalize(&subdir).unwrap(), &HashSet::new());
        assert_eq!(guard.state_bytes, 0);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn cache_skips_unchanged_and_reads_only_appended_bytes() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        let file = subdir.join("A.jsonl");
        fs::write(&file, AGENT).unwrap();
        let mut cache = ScanCache::default();

        let first = list_with(p, &root, &mut cache).unwrap();
        assert_eq!(cache.bytes_read, AGENT.len() as u64);
        assert_eq!(json(&first), json(&list_in(p, &root).unwrap()));

        // Unchanged file: identical result, zero bytes re-read.
        let again = list_with(p, &root, &mut cache).unwrap();
        assert_eq!(cache.bytes_read, AGENT.len() as u64);
        assert_eq!(json(&first), json(&again));

        // Append one complete line plus a partial one: only the tail is read,
        // and the result equals a from-scratch scan.
        let extra = concat!(
            r#"{"type":"message","id":"y","timestamp":"T8","message":{"role":"assistant","content":[{"type":"text","text":"more"}],"stopReason":"stop"}}"#,
            "\n",
            r#"{"type":"mess"#,
        );
        let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
        std::io::Write::write_all(&mut f, extra.as_bytes()).unwrap();
        drop(f);
        let grown = list_with(p, &root, &mut cache).unwrap();
        assert_eq!(cache.bytes_read, (AGENT.len() + extra.len()) as u64);
        assert_eq!(json(&grown), json(&list_in(p, &root).unwrap()));
        assert_eq!(grown[0].message_count, first[0].message_count + 1);

        // Removed files leave the cache.
        fs::remove_file(&file).unwrap();
        assert!(list_with(p, &root, &mut cache).unwrap().is_empty());
        assert!(cache.map.is_empty());
        fs::remove_dir_all(&root).ok();
    }

    fn meta_with_stop(stop: Option<&str>, has_assistant: bool) -> AgentMeta {
        AgentMeta {
            last_stop_reason: stop.map(str::to_string),
            has_assistant,
            ..Default::default()
        }
    }

    fn stale() -> Option<SystemTime> {
        Some(SystemTime::now() - Duration::from_secs(LOCK_FRESH.as_secs() + 60))
    }

    #[test]
    fn infer_status_terminal_stop_beats_fresh_transcript() {
        let (root, _p, dir) = setup();
        let fresh = Some(SystemTime::now());
        for (stop, want) in [
            ("stop", SubagentStatus::Completed),
            ("end_turn", SubagentStatus::Completed),
            ("error", SubagentStatus::Failed),
            ("aborted", SubagentStatus::Aborted),
        ] {
            let (st, _) = infer_status(&dir, "a", &meta_with_stop(Some(stop), true), fresh);
            assert_eq!(st, want, "stop={stop}");
        }
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn infer_status_non_terminal_stops_follow_freshness() {
        let (root, _p, dir) = setup();
        for stop in ["toolUse", "length", "weird_future_reason"] {
            let m = meta_with_stop(Some(stop), true);
            let (hot, _) = infer_status(&dir, "a", &m, Some(SystemTime::now()));
            assert_eq!(hot, SubagentStatus::Running, "hot stop={stop}");
            let (cold, _) = infer_status(&dir, "a", &m, stale());
            assert_eq!(cold, SubagentStatus::Completed, "cold stop={stop}");
        }
        let (st, _) = infer_status(&dir, "a", &meta_with_stop(None, false), stale());
        assert_eq!(st, SubagentStatus::Pending);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn infer_status_fresh_lock_means_running_even_after_terminal_stop() {
        let (root, _p, dir) = setup();
        // A retried "error" turn with the child still alive (lock present).
        fs::write(dir.join(".a.jsonl.lock.os"), "").unwrap();
        let (st, _) = infer_status(&dir, "a", &meta_with_stop(Some("error"), true), stale());
        assert_eq!(st, SubagentStatus::Running);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn infer_status_output_file_settles_nonterminal_stop() {
        let (root, _p, dir) = setup();
        fs::write(dir.join("a.md"), "out").unwrap();
        let (st, out) = infer_status(&dir, "a", &meta_with_stop(Some("toolUse"), true), stale());
        assert_eq!(st, SubagentStatus::Completed);
        assert!(out.is_some());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn failed_and_aborted_artifacts_keep_latest_outcome_and_reason() {
        use std::io::Write;

        let (root, parent, dir) = setup();
        let parent = parent.to_str().unwrap();
        let mut log = fs::File::create(dir.join("A.jsonl")).unwrap();
        let mut list_cache = ScanCache::default();
        let detail_cache = Mutex::new(ScanCache::default());
        let overview = TranscriptOptions {
            include_output: false,
            include_items: false,
            include_system_prompt: false,
        };
        let detail =
            |opts| transcript_with_mutex_opts(parent, "A", 0, opts, &root, &detail_cache).unwrap();
        writeln!(log, r#"{{"type":"session","id":"A"}}"#).unwrap();
        for (stop, status, output, reason) in [
            ("error", SubagentStatus::Failed, "", "400 invalid_prompt"),
            ("aborted", SubagentStatus::Aborted, "partial", "cancelled"),
        ] {
            writeln!(log, r#"{{"type":"session_init"}}"#).unwrap();
            let reply = serde_json::json!({
                "type": "message", "message": {
                    "role": "assistant", "stopReason": stop, "content": [],
                    "errorMessage": format!("{reason}\nraw-http-request=/private/logs/dump.json")
                }
            });
            writeln!(log, "{reply}").unwrap();
            writeln!(log, r#"{{"type":"custom","customType":"session_exit"}}"#).unwrap();
            fs::write(dir.join("A.md"), output).unwrap();
            fs::write(dir.join(".A.jsonl.lock.os"), "").unwrap();
            let rows = list_with(parent, &root, &mut list_cache).unwrap();
            assert_eq!(rows[0].status, status);
            assert!(rows[0].output_path.is_some());
            let view = detail(overview);
            assert_eq!(view.summary.status, status);
            assert_eq!(view.failure_reason.as_deref(), Some(reason));
            assert!(view.items.is_empty() && view.output.is_none());
            let full = detail(TranscriptOptions::default());
            assert_eq!(full.summary.status, status);
            assert_eq!(
                full.output.as_deref(),
                (!output.is_empty()).then_some(output)
            );
            assert_eq!(full.failure_reason.as_deref(), Some(reason));
        }
        writeln!(log, r#"{{"type":"session_init"}}"#).unwrap();
        writeln!(
            log,
            r#"{{"type":"message","message":{{"role":"assistant","stopReason":"stop"}}}}"#
        )
        .unwrap();
        let recovered = detail(overview);
        assert_eq!(recovered.summary.status, SubagentStatus::Completed);
        assert!(recovered.failure_reason.is_none());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn resumed_subagent_ignores_previous_runs_output_for_status() {
        use std::io::Write;

        let (root, parent, dir) = setup();
        let output = dir.join("A.md");
        fs::write(&output, "Previous result").unwrap();
        fs::File::open(&output)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(3))
            .unwrap();
        let mut transcript = fs::File::options()
            .create_new(true)
            .append(true)
            .open(dir.join("A.jsonl"))
            .unwrap();
        let mut append = |entry: &str| writeln!(transcript, "{entry}").unwrap();
        append(concat!(
            r#"{"type":"session","id":"A","timestamp":"1970-01-01T00:00:00Z"}"#,
            "\n",
            r#"{"type":"session_init","timestamp":"1970-01-01T00:00:01Z"}"#,
            "\n",
            r#"{"type":"message","timestamp":"1970-01-01T00:00:02Z","message":{"role":"assistant","stopReason":"stop"}}"#,
            "\n",
            r#"{"type":"custom","customType":"session_exit","timestamp":"1970-01-01T00:00:04Z"}"#,
        ));
        let mut cache = ScanCache::default();
        let mut summary = || {
            list_with(parent.to_str().unwrap(), &root, &mut cache)
                .unwrap()
                .remove(0)
        };
        assert_eq!(summary().status, SubagentStatus::Completed);

        append(r#"{"type":"session_init","timestamp":"1970-01-01T00:00:05Z"}"#);
        let running = summary();
        assert_eq!(running.status, SubagentStatus::Running);
        assert_eq!(
            fs::read_to_string(running.output_path.unwrap()).unwrap(),
            "Previous result"
        );

        append(
            r#"{"type":"message","timestamp":"1970-01-01T00:00:06Z","message":{"role":"assistant","stopReason":"stop"}}"#,
        );
        assert_eq!(summary().status, SubagentStatus::Completed);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn parent_task_receipt_updates_resumed_child_list_and_detail() {
        use std::io::Write;

        let (root, parent, dir) = setup();
        let parent_path = parent.to_str().unwrap();
        fs::write(dir.join("Materials.jsonl"), concat!(
            "{\"type\":\"session\",\"id\":\"Materials\",\"timestamp\":\"2026-12-22T14:18:38Z\"}\n",
            "{\"type\":\"message\",\"timestamp\":\"2026-12-22T14:18:47Z\",\"message\":{\"role\":\"assistant\",\"stopReason\":\"error\"}}\n",
            "{\"type\":\"custom\",\"customType\":\"session_exit\",\"timestamp\":\"2026-12-22T14:20:46Z\"}\n",
            "{\"type\":\"session_init\",\"timestamp\":\"2026-12-22T14:21:16Z\"}\n",
            "{\"type\":\"message\",\"timestamp\":\"2026-12-22T14:39:10Z\",\"message\":{\"role\":\"assistant\",\"stopReason\":\"stop\"}}\n",
            "{\"type\":\"custom\",\"customType\":\"session_exit\",\"timestamp\":\"2026-12-22T14:41:10Z\"}\n",
        )).unwrap();
        let mut parent_log = fs::OpenOptions::new().append(true).open(&parent).unwrap();
        let mut receipt = |at, status| {
            let entry = serde_json::json!({
                "type": "custom_message", "customType": "async-result", "timestamp": at,
                "details": { "jobs": [
                    { "type": "task", "agentId": "Materials", "jobId": "Materials-2", "status": status },
                    { "type": "bash", "jobId": "Materials", "status": "failed" },
                ] },
            });
            writeln!(parent_log, "\n{entry}").unwrap();
        };
        let mut list_cache = ScanCache::default();
        let detail_cache = Mutex::new(ScanCache::default());
        let mut assert_status = |expected| {
            let list = list_with(parent_path, &root, &mut list_cache).unwrap();
            let detail =
                transcript_with_mutex(parent_path, "Materials", 0, &root, &detail_cache).unwrap();
            assert_eq!(list[0].status, expected);
            assert_eq!(detail.summary.status, expected);
            assert_eq!(detail.summary.run_segments, list[0].run_segments);
            assert_eq!(list[0].run_segments.len(), 2);
        };
        receipt("2026-12-22T14:19:31Z", "failed");
        assert_status(SubagentStatus::Completed);
        receipt("2026-12-22T14:39:40Z", "failed");
        assert_status(SubagentStatus::Failed);
        receipt("2026-12-22T14:39:52Z", "completed");
        assert_status(SubagentStatus::Completed);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ignores_non_subagent_artifacts_and_unheaded_jsonl() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        fs::write(subdir.join("RealAgent.jsonl"), AGENT).unwrap();
        // Selective-commit journal (`omp` 18.20+): must never appear as a pending/running subagent.
        fs::write(
            subdir.join("changes.jsonl"),
            concat!(
                r#"{"type":"call","agent":"Main","tool":"eval","start":1,"label":"Inspect","end":2}"#,
                "\n",
                r#"{"type":"change","at":3,"agent":"Main","tool":"edit","path":"/tmp/a.conf"}"#,
                "\n",
            ),
        )
        .unwrap();
        // Advisor transcripts share `<parent>/` and carry a valid session header.
        fs::write(subdir.join("__advisor.jsonl"), AGENT).unwrap();
        fs::write(subdir.join("__advisor.reviewer.jsonl"), AGENT).unwrap();
        // Backup and headerless artifact jsonl files.
        fs::write(subdir.join("RealAgent.bak.jsonl"), AGENT).unwrap();
        fs::write(
            subdir.join("other-artifact.jsonl"),
            r#"{"type":"event","payload":{}}"#,
        )
        .unwrap();
        // Unrelated artifact subdirectories (e.g. `blobs/`, `url-search/`) are not subagent trees.
        fs::create_dir_all(subdir.join("blobs")).unwrap();
        fs::write(subdir.join("blobs").join("nested.jsonl"), AGENT).unwrap();

        let list = list_in(p, &root).unwrap();
        let ids: Vec<&str> = list.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["RealAgent"]);

        for excluded in [
            "changes",
            "__advisor",
            "__advisor.reviewer",
            "RealAgent.bak",
            "other-artifact",
            "nested",
        ] {
            assert!(
                transcript_in(p, excluded, 0, &root).is_err(),
                "{excluded} should not resolve as a subagent transcript"
            );
        }
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn excludes_trailing_session_exit_from_ended_at_and_run_segments() {
        let (root, parent, subdir) = setup();
        let single = format!(
            "{AGENT}{}\n",
            r#"{"type":"custom","customType":"session_exit","id":"ex","timestamp":"T99","data":{"kind":"normal"}}"#,
        );
        fs::write(subdir.join("Single.jsonl"), single).unwrap();
        let list = list_in(parent.to_str().unwrap(), &root).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].started_at.as_deref(), Some("T0"));
        assert_eq!(list[0].ended_at.as_deref(), Some("T7"));
        assert_eq!(
            list[0].run_segments,
            vec![SubagentRunSegment {
                started_at: "T0".to_string(),
                ended_at: "T7".to_string(),
            }]
        );

        let tr = transcript_in(parent.to_str().unwrap(), "Single", 0, &root).unwrap();
        assert_eq!(tr.summary.ended_at.as_deref(), Some("T7"));
        assert_eq!(tr.summary.run_segments, list[0].run_segments);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn splits_multi_segment_resumed_runs_and_clamps_subsecond_skew() {
        let (root, parent, subdir) = setup();
        let multi = concat!(
            r#"{"type":"session","version":3,"id":"M","timestamp":"2026-11-19T12:16:12.000Z","cwd":"/w"}"#,
            "\n",
            r#"{"type":"message","id":"u1","timestamp":"2026-11-19T12:16:12.500Z","message":{"role":"user","content":[{"type":"text","text":"part 1"}]}}"#,
            "\n",
            r#"{"type":"message","id":"a1","timestamp":"2026-11-19T12:31:32.000Z","message":{"role":"assistant","content":[{"type":"text","text":"done 1"}],"stopReason":"stop"}}"#,
            "\n",
            r#"{"type":"custom","customType":"session_exit","id":"e1","timestamp":"2026-11-19T12:33:32.000Z","data":{"kind":"normal"}}"#,
            "\n",
            // Segment 2 starts with slight sub-second skew (line 1 .536Z, line 2 .455Z)
            r#"{"type":"message","id":"u2","timestamp":"2026-11-19T12:34:22.536Z","message":{"role":"user","content":[{"type":"text","text":"resume"}]}}"#,
            "\n",
            r#"{"type":"message","id":"s2","timestamp":"2026-11-19T12:34:22.455Z","message":{"role":"assistant","content":[{"type":"text","text":"working"}],"stopReason":"toolUse"}}"#,
            "\n",
            r#"{"type":"message","id":"a2","timestamp":"2026-11-19T12:38:38.000Z","message":{"role":"assistant","content":[{"type":"text","text":"done 2"}],"stopReason":"stop"}}"#,
            "\n",
            r#"{"type":"custom","customType":"session_exit","id":"e2","timestamp":"2026-11-19T12:40:38.000Z","data":{"kind":"normal"}}"#,
            "\n",
        );
        fs::write(subdir.join("PlanStatechart.jsonl"), multi).unwrap();

        let list = list_in(parent.to_str().unwrap(), &root).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(
            list[0].started_at.as_deref(),
            Some("2026-11-19T12:16:12.000Z")
        );
        assert_eq!(
            list[0].ended_at.as_deref(),
            Some("2026-11-19T12:38:38.000Z")
        );
        assert_eq!(
            list[0].run_segments,
            vec![
                SubagentRunSegment {
                    started_at: "2026-11-19T12:16:12.000Z".to_string(),
                    ended_at: "2026-11-19T12:31:32.000Z".to_string(),
                },
                SubagentRunSegment {
                    started_at: "2026-11-19T12:34:22.455Z".to_string(),
                    ended_at: "2026-11-19T12:38:38.000Z".to_string(),
                },
            ]
        );

        // Incremental append through ScanCache yields identical segments.
        let (split_idx, _) = multi.match_indices("e1").next().unwrap();
        let line_end = multi[split_idx..].find('\n').unwrap() + split_idx + 1;
        let (first_half, second_half) = multi.split_at(line_end);
        let cached_file = subdir.join("Cached.jsonl");
        fs::write(&cached_file, first_half).unwrap();
        let mut cache = ScanCache::default();
        let first_list = list_with(parent.to_str().unwrap(), &root, &mut cache).unwrap();
        let cached_first = first_list.iter().find(|s| s.id == "Cached").unwrap();
        assert_eq!(cached_first.run_segments.len(), 1);

        let mut f = fs::OpenOptions::new()
            .append(true)
            .open(&cached_file)
            .unwrap();
        std::io::Write::write_all(&mut f, second_half.as_bytes()).unwrap();
        drop(f);
        let second_list = list_with(parent.to_str().unwrap(), &root, &mut cache).unwrap();
        let cached_second = second_list.iter().find(|s| s.id == "Cached").unwrap();
        assert_eq!(cached_second.run_segments, list[0].run_segments);
        assert_eq!(cached_second.ended_at, list[0].ended_at);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn detail_cache_seeks_incrementally_on_append_and_resets_on_truncation_or_rotation() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        let file = subdir.join("Inc.jsonl");
        fs::write(&file, AGENT).unwrap();
        let cache = Mutex::new(ScanCache::with_capacity(8));

        // Initial load from byte 0 populates the detail cache.
        let first = transcript_with_mutex(p, "Inc", 0, &root, &cache).unwrap();
        assert_eq!(cache.lock().unwrap().bytes_read, AGENT.len() as u64);
        assert_eq!(first.system_prompt.as_deref(), Some("SYS"));
        assert_eq!(first.prompt.as_deref(), Some("do the thing"));
        assert!(!first.reset);

        // Unchanged poll at next_byte reads zero bytes from disk.
        let same = transcript_with_mutex(p, "Inc", first.next_byte, &root, &cache).unwrap();
        assert_eq!(cache.lock().unwrap().bytes_read, AGENT.len() as u64);
        assert!(same.items.is_empty());
        assert!(!same.reset);
        assert_eq!(same.next_byte, first.next_byte);
        assert_eq!(same.system_prompt.as_deref(), Some("SYS"));

        // Append one complete line + trailing partial line: seeks directly to
        // cached next_byte and parses only the newly appended bytes.
        let appended_complete = concat!(
            r#"{"type":"message","id":"m_inc","timestamp":"T8","message":{"role":"assistant","content":[{"type":"text","text":"tail answer"}],"stopReason":"stop","usage":{"input":2,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":3,"cost":{"total":0.05}}}}"#,
            "\n",
        );
        let appended_partial = r#"{"type":"message","id":"m_part"#;
        let extra = format!("{appended_complete}{appended_partial}");
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            std::io::Write::write_all(&mut f, extra.as_bytes()).unwrap();
        }
        let inc = transcript_with_mutex(p, "Inc", first.next_byte, &root, &cache).unwrap();
        assert_eq!(
            cache.lock().unwrap().bytes_read,
            (AGENT.len() + extra.len()) as u64
        );
        assert!(!inc.reset);
        assert_eq!(inc.items.len(), 1);
        assert_eq!(inc.items[0].id, "m_inc");
        assert_eq!(
            inc.next_byte,
            (AGENT.len() + appended_complete.len()) as u64
        );
        assert_eq!(inc.summary.message_count, first.summary.message_count + 1);
        assert_eq!(inc.summary.request_count, first.summary.request_count + 1);
        assert_eq!(inc.summary.tokens, Some(10 + 5 + 1 + 3 + 2 + 2 + 1));
        assert_eq!(inc.output.as_deref(), Some("tail answer"));
        assert_eq!(inc.system_prompt.as_deref(), Some("SYS"));

        // Finish the partial line: seeks to inc.next_byte and reads only the completed line.
        let partial_rest = concat!(
            r#"","timestamp":"T9","message":{"role":"assistant","content":[{"type":"text","text":"completed partial"}],"stopReason":"stop"}}"#,
            "\n",
        );
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            std::io::Write::write_all(&mut f, partial_rest.as_bytes()).unwrap();
        }
        let bytes_before_partial = cache.lock().unwrap().bytes_read;
        let inc2 = transcript_with_mutex(p, "Inc", inc.next_byte, &root, &cache).unwrap();
        assert_eq!(
            cache.lock().unwrap().bytes_read,
            bytes_before_partial + (appended_partial.len() + partial_rest.len()) as u64
        );
        assert!(!inc2.reset);
        assert_eq!(inc2.items.len(), 1);
        assert_eq!(inc2.items[0].id, "m_part");
        assert_eq!(inc2.output.as_deref(), Some("completed partial"));

        // Truncation forces full re-read and sets reset=true.
        let shorter = concat!(
            r#"{"type":"session","version":3,"id":"A2","timestamp":"T10","cwd":"/w"}"#,
            "\n",
            r#"{"type":"message","id":"u_new","timestamp":"T11","message":{"role":"user","content":[{"type":"text","text":"fresh"}]}}"#,
            "\n",
        );
        fs::write(&file, shorter).unwrap();
        let trunc = transcript_with_mutex(p, "Inc", inc2.next_byte, &root, &cache).unwrap();
        assert!(trunc.reset);
        assert_eq!(trunc.items.len(), 1);
        assert_eq!(trunc.items[0].id, "u_new");
        assert_eq!(trunc.next_byte, shorter.len() as u64);

        // Atomic rotation (new inode, larger file) triggers full re-read + reset=true.
        #[cfg(unix)]
        {
            let rotated_tmp = subdir.join(".Inc.jsonl.tmp");
            fs::write(&rotated_tmp, AGENT).unwrap();
            fs::rename(&rotated_tmp, &file).unwrap();
            let rot = transcript_with_mutex(p, "Inc", trunc.next_byte, &root, &cache).unwrap();
            assert!(rot.reset);
            assert_eq!(rot.items.len(), first.items.len());
            assert_eq!(rot.next_byte, AGENT.len() as u64);
        }

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn bounded_cache_evicts_least_recently_accessed_entries() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        for name in ["A", "B", "C"] {
            fs::write(subdir.join(format!("{name}.jsonl")), AGENT).unwrap();
        }
        let cache = Mutex::new(ScanCache::with_capacity(2));

        // Load A then B -> cache holds {A, B}.
        transcript_with_mutex(p, "A", 0, &root, &cache).unwrap();
        transcript_with_mutex(p, "B", 0, &root, &cache).unwrap();
        assert_eq!(cache.lock().unwrap().map.len(), 2);

        // Touch A so B becomes the least-recently-accessed entry.
        let a_len = AGENT.len() as u64;
        transcript_with_mutex(p, "A", a_len, &root, &cache).unwrap();

        // Load C -> must evict B and keep {A, C}.
        transcript_with_mutex(p, "C", 0, &root, &cache).unwrap();
        let guard = cache.lock().unwrap();
        let canon_subdir = fs::canonicalize(&subdir).unwrap();
        assert_eq!(guard.map.len(), 2);
        assert!(guard.map.contains_key(&canon_subdir.join("A.jsonl")));
        assert!(guard.map.contains_key(&canon_subdir.join("C.jsonl")));
        assert!(!guard.map.contains_key(&canon_subdir.join("B.jsonl")));
        drop(guard);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn transcript_flags_omit_unrequested_sections_and_never_advance_cursor_when_items_excluded() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        let file = subdir.join("Lazy.jsonl");
        fs::write(&file, AGENT).unwrap();
        fs::write(subdir.join("Lazy.md"), "# final output body").unwrap();
        let cache = Mutex::new(ScanCache::with_capacity_and_ttl(
            MAX_DETAIL_CACHE_ENTRIES,
            Some(DETAIL_CACHE_IDLE_TTL),
        ));

        // 1. Overview poll (`include_items = false`, `include_output = false`, `include_system_prompt = false`)
        let overview_opts = TranscriptOptions {
            include_items: false,
            include_output: false,
            include_system_prompt: false,
        };
        let ov = transcript_with_mutex_opts(p, "Lazy", 0, overview_opts, &root, &cache).unwrap();
        assert_eq!(ov.prompt.as_deref(), Some("do the thing"));
        assert!(ov.items.is_empty());
        assert!(ov.output.is_none());
        assert!(ov.system_prompt.is_none());
        assert!(ov.output_path.as_deref().unwrap().ends_with("Lazy.md"));
        // CRITICAL: cursor stays at `from_byte` (0), never advanced to EOF.
        assert_eq!(ov.next_byte, 0);
        assert!(!ov.reset);

        // Unchanged overview poll reads zero bytes from disk.
        let bytes_after_first = cache.lock().unwrap().bytes_read;
        let ov2 = transcript_with_mutex_opts(p, "Lazy", 0, overview_opts, &root, &cache).unwrap();
        assert_eq!(cache.lock().unwrap().bytes_read, bytes_after_first);
        assert_eq!(ov2.next_byte, 0);
        assert!(ov2.items.is_empty());

        // 2. Switch to process tab (`include_items = true`) from byte 0: gets ALL items without skipping!
        let process_opts = TranscriptOptions {
            include_items: true,
            include_output: false,
            include_system_prompt: false,
        };
        let proc1 =
            transcript_with_mutex_opts(p, "Lazy", ov2.next_byte, process_opts, &root, &cache)
                .unwrap();
        assert_eq!(proc1.items.len(), 5);
        assert!(proc1.output.is_none());
        assert!(proc1.system_prompt.is_none());
        assert_eq!(proc1.next_byte, AGENT.len() as u64);

        // 3. Append a new line while user is back on overview tab polling with `from_byte = proc1.next_byte`.
        let extra_line = concat!(
            r#"{"type":"message","id":"m_later","timestamp":"T8","message":{"role":"assistant","content":[{"type":"text","text":"new step"}],"stopReason":"stop"}}"#,
            "\n",
        );
        {
            let mut f = fs::OpenOptions::new().append(true).open(&file).unwrap();
            std::io::Write::write_all(&mut f, extra_line.as_bytes()).unwrap();
        }
        let ov3 =
            transcript_with_mutex_opts(p, "Lazy", proc1.next_byte, overview_opts, &root, &cache)
                .unwrap();
        // Summary updates to reflect the new message, yet cursor does NOT advance past proc1.next_byte!
        assert_eq!(ov3.summary.message_count, ov.summary.message_count + 1);
        assert!(ov3.items.is_empty());
        assert_eq!(ov3.next_byte, proc1.next_byte);

        // 4. Returning to process tab from `ov3.next_byte` receives `m_later` (never skipped!).
        let proc2 =
            transcript_with_mutex_opts(p, "Lazy", ov3.next_byte, process_opts, &root, &cache)
                .unwrap();
        assert_eq!(proc2.items.len(), 1);
        assert_eq!(proc2.items[0].id, "m_later");
        assert_eq!(proc2.next_byte, (AGENT.len() + extra_line.len()) as u64);

        // 5. Output tab fetches only output (cursor unchanged), systemPrompt fetches only systemPrompt.
        let out_only = transcript_with_mutex_opts(
            p,
            "Lazy",
            proc2.next_byte,
            TranscriptOptions {
                include_items: false,
                include_output: true,
                include_system_prompt: false,
            },
            &root,
            &cache,
        )
        .unwrap();
        assert_eq!(out_only.output.as_deref(), Some("# final output body"));
        assert!(out_only.items.is_empty());
        assert!(out_only.system_prompt.is_none());
        assert_eq!(out_only.next_byte, proc2.next_byte);

        let sys_only = transcript_with_mutex_opts(
            p,
            "Lazy",
            proc2.next_byte,
            TranscriptOptions {
                include_items: false,
                include_output: false,
                include_system_prompt: true,
            },
            &root,
            &cache,
        )
        .unwrap();
        assert_eq!(sys_only.system_prompt.as_deref(), Some("SYS"));
        assert!(sys_only.output.is_none());
        assert!(sys_only.items.is_empty());
        assert_eq!(sys_only.next_byte, proc2.next_byte);

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn detail_cache_never_retains_system_prompt_and_evicts_expired_entries_after_ttl() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        let file = subdir.join("Ttl.jsonl");
        fs::write(&file, AGENT).unwrap();
        let canon_file = fs::canonicalize(&file).unwrap();

        const {
            assert!(MAX_DETAIL_CACHE_ENTRIES <= 24);
        }
        let cache = Mutex::new(ScanCache::with_capacity_and_ttl(
            MAX_DETAIL_CACHE_ENTRIES,
            Some(Duration::from_secs(300)),
        ));

        let t = transcript_with_mutex(p, "Ttl", 0, &root, &cache).unwrap();
        assert_eq!(t.system_prompt.as_deref(), Some("SYS"));

        // Verify bulky system_prompt is stripped before caching while `has_system_prompt` stays true.
        {
            let guard = cache.lock().unwrap();
            let entry = guard.map.get(&canon_file).unwrap();
            let snapshot = entry.value.state.as_ref().unwrap();
            assert!(snapshot.meta.system_prompt.is_none());
            assert!(snapshot.meta.has_system_prompt);
        }

        // Verify TTL eviction drops entries idle past 5 minutes.
        {
            let mut guard = cache.lock().unwrap();
            let future_before = Instant::now() + Duration::from_secs(299);
            assert!(guard.get_cloned_at(&canon_file, future_before).is_some());
            let future_after = future_before + Duration::from_secs(301);
            assert!(guard.get_cloned_at(&canon_file, future_after).is_none());
            assert!(guard.map.is_empty());
            assert_eq!(guard.state_bytes, 0);
        }

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn subagent_tool_detail_hydrates_full_args_diff_and_enforces_path_safety() {
        let (root, parent, subdir) = setup();
        let p = parent.to_str().unwrap();
        let big_content = "line\n".repeat(1200);
        let entry = format!(
            concat!(
                r#"{{"type":"session","version":3,"id":"TD","timestamp":"T0","cwd":"/w"}}"#,
                "\n",
                r#"{{"type":"message","id":"a1","timestamp":"T1","message":{{"role":"assistant","content":[{{"type":"toolCall","id":"call_edit_1","name":"edit","arguments":{{"path":"src/main.rs","oldText":"old","newText":{content}}}}}]}}}}"#,
                "\n",
                r#"{{"type":"message","id":"r1","timestamp":"T2","message":{{"role":"toolResult","toolCallId":"call_edit_1","toolName":"edit","content":[{{"type":"text","text":"applied diff cleanly"}},{{"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="}}],"details":{{"diff":"@@ -1 +1 @@\n-old\n+new"}},"isError":false}}}}"#,
                "\n",
            ),
            content = serde_json::to_string(&big_content).unwrap(),
        );
        // Place in nested subagent to verify nested ID resolution too.
        fs::create_dir_all(subdir.join("Parent")).unwrap();
        fs::write(subdir.join("Parent.jsonl"), AGENT).unwrap();
        fs::write(subdir.join("Parent").join("Parent.Child.jsonl"), &entry).unwrap();

        // Compact transcript omits ordinary tool bodies/args.
        let compact = transcript_in(p, "Parent.Child", 0, &root).unwrap();
        let assistant = compact.items.iter().find(|i| i.id == "a1").unwrap();
        assert!(assistant.tool_calls[0].args_omitted);
        let result_item = compact.items.iter().find(|i| i.id == "r1").unwrap();
        let tr = result_item.tool_result.as_ref().unwrap();
        assert!(tr.body_omitted);
        assert!(tr.text.is_empty());
        assert!(tr.details.is_none());
        assert_eq!(tr.image_count, Some(1));
        assert!(tr.images.is_empty());

        // On-demand `tool_detail_in` hydrates full args, output text, diff, and images.
        let detail = tool_detail_in(p, "Parent.Child", "call_edit_1", &root).unwrap();
        assert_eq!(detail.tool_call_id, "call_edit_1");
        assert_eq!(detail.tool_name, "edit");
        assert_eq!(detail.args.as_ref().unwrap()["newText"], big_content);
        assert_eq!(detail.text, "applied diff cleanly");
        assert_eq!(
            detail.details.as_ref().unwrap()["diff"],
            "@@ -1 +1 @@\n-old\n+new"
        );
        assert_eq!(detail.images.len(), 1);
        assert_eq!(detail.images[0].mime_type, "image/png");

        // Error & path safety cases.
        assert!(tool_detail_in(p, "Parent.Child", "", &root).is_err());
        assert!(tool_detail_in(p, "Parent.Child", "missing_call", &root).is_err());
        for bad_id in ["", "..", "../escape", "a/b", ".hidden"] {
            assert!(tool_detail_in(p, bad_id, "call_edit_1", &root).is_err());
        }
        let outside =
            std::env::temp_dir().join(format!("ompws-td-out-{}.jsonl", uuid::Uuid::new_v4()));
        fs::write(&outside, &entry).unwrap();
        assert!(tool_detail_in(
            outside.to_str().unwrap(),
            "Parent.Child",
            "call_edit_1",
            &root
        )
        .is_err());

        #[cfg(unix)]
        {
            let link = subdir.join("Escape.jsonl");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(tool_detail_in(p, "Escape", "call_edit_1", &root).is_err());
        }

        fs::remove_dir_all(&root).ok();
        fs::remove_file(&outside).ok();
    }
}

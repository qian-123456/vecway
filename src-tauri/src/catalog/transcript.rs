//! Transcript normalization (`get_transcript`) and transcript usage sums.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime};

use parking_lot::Mutex;
use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::parse::{content_text, resolve_blob_path};
use crate::contracts::{
    AssistantContentPart, SessionSnapshot, ToolCall, ToolDetail, ToolOutputImage, ToolResultInfo,
    TranscriptItem, TranscriptKind, TranscriptPage, TranscriptStatsItem, TranscriptStatsToolCall,
    TranscriptStatsToolResult, TranscriptWindowAfterCursor, TranscriptWindowCursor,
    TranscriptWindowDelta, TranscriptWindowPage, TranscriptWindowSnapshot, Usage,
};

const WINDOW_ROWS: usize = 250;
const WINDOW_BYTES: usize = 2 * 1024 * 1024;
const WINDOW_PROJECTION_BUFFER: usize = 256 * 1024;
const TRACE_PREVIEW_CHARS: usize = 220;
const TRACE_PREVIEW_BUDGET: usize = 64 * 1024;
// Don't parse a giant older row merely to discover that its display body will
// not fit in this page. A page beginning with that row can still return it whole.
const WINDOW_RAW_DEFER_BYTES: u64 = 8 * 1024 * 1024;
// Cold-opening files at or above this threshold reads from the tail first and
// builds the full line-offset index + whole-session stats in the background.
const FAST_TAIL_MIN_BYTES: u64 = 4 * 1024 * 1024;
const FAST_TAIL_INITIAL_CHUNK: u64 = 2 * 1024 * 1024;
const FAST_TAIL_MAX_SCAN_BYTES: u64 = 12 * 1024 * 1024;
// Bounded in-memory line-offset index cache (LRU + byte cap + idle TTL).
const WINDOW_INDEX_MAX_ENTRIES: usize = 16;
const WINDOW_INDEX_MAX_BYTES: usize = 4 * 1024 * 1024;
const WINDOW_INDEX_IDLE_TTL: Duration = Duration::from_secs(10 * 60);
const WINDOW_INDEX_MAX_SNAPSHOTS: usize = 16;
const PROBE_FULL_THRESHOLD: u64 = 128 * 1024;
const PROBE_CHUNK_BYTES: usize = 4 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    id: Option<String>,
    #[serde(default, deserialize_with = "present_nullable")]
    parent_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable")]
    active_leaf_id: Option<Option<String>>,
    timestamp: Option<String>,
    message: Option<WindowMessage>,
    custom_type: Option<String>,
    display: Option<bool>,
    details: Option<WindowDetails>,
}

fn present_nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    de: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(de).map(Some)
}

#[derive(Deserialize)]
struct WindowDetails {
    #[serde(default, deserialize_with = "window_prompt")]
    prompt: Option<String>,
}

fn window_prompt<'de, D: Deserializer<'de>>(de: D) -> Result<Option<String>, D::Error> {
    struct Prompt;
    impl<'de> Visitor<'de> for Prompt {
        type Value = Option<String>;
        fn expecting(&self, fmt: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            fmt.write_str("a JSON value")
        }
        fn visit_str<E>(self, text: &str) -> Result<Self::Value, E> {
            Ok(Some(trace_snippet(text)))
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(None)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(None)
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
            Ok(None)
        }
    }
    de.deserialize_any(Prompt)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WindowMessage {
    role: Option<String>,
    timestamp: Option<Value>,
    #[serde(default, deserialize_with = "window_content")]
    content: WindowContent,
    #[serde(default, deserialize_with = "present_nullable")]
    tool_call_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable")]
    tool_name: Option<Option<String>>,
    stop_reason: Option<String>,
    #[serde(default, deserialize_with = "present_nullable")]
    usage: Option<Option<Value>>,
    duration: Option<Value>,
    completed_at: Option<Value>,
    ttft: Option<Value>,
    error_message: Option<String>,
}

#[derive(Default)]
struct WindowContent {
    calls: Vec<TranscriptStatsToolCall>,
    has_text_block: bool,
}

fn window_content<'de, D: Deserializer<'de>>(de: D) -> Result<WindowContent, D::Error> {
    #[derive(Deserialize)]
    struct Block {
        #[serde(rename = "type")]
        kind: Option<String>,
        id: Option<String>,
    }

    struct Content;
    impl<'de> Visitor<'de> for Content {
        type Value = WindowContent;
        fn expecting(&self, fmt: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            fmt.write_str("message content")
        }
        fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
            Ok(WindowContent::default())
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok(WindowContent::default())
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            let mut content = WindowContent::default();
            while let Some(block) = seq.next_element::<Block>()? {
                match block.kind.as_deref() {
                    Some("toolCall") => content.calls.push(TranscriptStatsToolCall {
                        id: block.id.unwrap_or_default(),
                    }),
                    Some("text") => content.has_text_block = true,
                    _ => {}
                }
            }
            Ok(content)
        }
    }
    de.deserialize_any(Content)
}

fn trace_snippet(text: &str) -> String {
    use super::parse::{snippet, strip_image_markers};
    if !text.contains('[') {
        return snippet(text, TRACE_PREVIEW_CHARS);
    }
    // Strip markers before truncating so a long attachment path cannot leak
    // through a partial marker. The display parser also handles annotations.
    static ATTACHMENT: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"\[(?:Image|图片|File|文件)(?:\s*#\d+(?:,\s*\d+x\d+)?)?(?::\s*[^\]]+)?(?:\]|$)",
        )
        .unwrap()
    });
    let clean = strip_image_markers(text);
    snippet(&ATTACHMENT.replace_all(&clean, ""), TRACE_PREVIEW_CHARS)
}

fn user_text_hidden(raw: &str, clean: &str, has_image: bool) -> bool {
    (clean.is_empty() && !has_image) || raw.trim_start().starts_with("<system-reminder>")
}

// Decode text only after the stats projection has established the role.
// Tool results (including role=user), arguments, image data and thinking
// never need to be deserialized for the navigator.
#[derive(Deserialize)]
struct TraceLine {
    message: TraceMessage,
}

#[derive(Deserialize)]
struct TraceMessage {
    #[serde(default)]
    content: TraceContent,
}

#[derive(Default)]
struct TraceContent {
    text: String,
    image: bool,
}

impl<'de> Deserialize<'de> for TraceContent {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Block {
            #[serde(rename = "type")]
            kind: Option<String>,
            text: Option<String>,
        }

        struct Content;
        impl<'de> Visitor<'de> for Content {
            type Value = TraceContent;
            fn expecting(&self, fmt: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                fmt.write_str("message content")
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(TraceContent::default())
            }
            fn visit_str<E>(self, text: &str) -> Result<Self::Value, E> {
                Ok(TraceContent {
                    text: text.to_owned(),
                    ..Default::default()
                })
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut content = TraceContent::default();
                while let Some(block) = seq.next_element::<Block>()? {
                    match block.kind.as_deref() {
                        Some("image") => content.image = true,
                        Some("text") => {
                            let text = block.text.unwrap_or_default();
                            if content.text.is_empty() {
                                content.text = text;
                            } else if content.text.len() < WINDOW_PROJECTION_BUFFER {
                                content.text.push('\n');
                                content.text.push_str(&text);
                            }
                        }
                        _ => {}
                    }
                }
                Ok(content)
            }
        }
        de.deserialize_any(Content)
    }
}

// OMP persists both `todo` results and out-of-band edits. Project only the
// labels/statuses used by the capsule: notes and tool bodies can be large.
#[derive(Deserialize)]
struct TodoDetails {
    op: Option<String>,
    uncommitted: Option<IgnoredAny>,
    phases: Vec<TodoPhase>,
}

#[derive(Deserialize, serde::Serialize)]
struct TodoPhase {
    name: String,
    tasks: Vec<TodoTask>,
}

#[derive(Deserialize, serde::Serialize)]
struct TodoTask {
    content: String,
    status: String,
}

impl TodoDetails {
    fn committed(self) -> Option<Value> {
        if self.op.as_deref() == Some("view") || self.uncommitted.is_some() {
            return None;
        }
        if self.phases.iter().flat_map(|p| &p.tasks).any(|task| {
            !matches!(
                task.status.as_str(),
                "pending" | "in_progress" | "completed" | "abandoned" | "blocked" | "cancelled"
            )
        }) {
            return None;
        }
        serde_json::to_value(self.phases).ok()
    }
}

fn todo_phases(details: &Value) -> Option<Value> {
    TodoDetails::deserialize(details).ok()?.committed()
}

// Only revisit known todo records in the index pass. Other tools' opaque
// `details` and custom metadata stay on the streaming skip path.
fn indexed_todo_phases(
    reader: &mut BufReader<&mut File>,
    start: u64,
    end: u64,
    line: &[u8],
    custom: bool,
) -> std::io::Result<Option<Value>> {
    #[derive(Deserialize)]
    struct Record {
        message: Option<ResultMessage>,
        data: Option<TodoDetails>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ResultMessage {
        is_error: Option<bool>,
        details: TodoDetails,
    }
    let parsed: serde_json::Result<Record> = if end - start == line.len() as u64 {
        serde_json::from_slice(line)
    } else {
        reader.seek(SeekFrom::Start(start))?;
        serde_json::from_reader(reader.take(end - start))
    };
    match parsed {
        Ok(record) => {
            let details = if custom {
                record.data
            } else {
                record
                    .message
                    .filter(|m| m.is_error != Some(true))
                    .map(|m| m.details)
            };
            Ok(details.and_then(TodoDetails::committed))
        }
        Err(e) if e.is_io() => Err(e.into()),
        Err(_) => {
            if end - start != line.len() as u64 {
                reader.seek(SeekFrom::Start(end))?;
            }
            Ok(None)
        }
    }
}

impl WindowLine {
    fn kind(&self) -> &str {
        self.kind.as_deref().unwrap_or_default()
    }

    fn is_entry(&self) -> bool {
        self.kind.is_some()
            && (matches!(
                self.kind(),
                "message" | "custom_message" | "compaction" | "branch_summary" | "model_change"
            ) || (self.parent_id.is_some()
                && self.id.as_ref().is_some_and(|id| !id.is_empty())))
    }

    fn append_stats(
        self,
        stats: &mut Vec<TranscriptStatsItem>,
        awaiting_answer: &mut bool,
        reader: &mut BufReader<&mut File>,
        start: u64,
        end: u64,
        line: &[u8],
    ) -> std::io::Result<()> {
        let custom =
            self.kind() == "custom" && self.custom_type.as_deref() == Some("user_todo_edit");
        let todo = self.kind() == "message"
            && self.message.as_ref().is_some_and(|m| {
                m.role.as_deref() == Some("toolResult")
                    && m.tool_name.as_ref().and_then(|n| n.as_deref()) == Some("todo")
            });
        let phases = if custom || todo {
            indexed_todo_phases(reader, start, end, line, custom)?
        } else {
            None
        };
        let mut item = if custom && phases.is_some() {
            TranscriptStatsItem {
                id: self.id.unwrap_or_default(),
                ts: self.timestamp.unwrap_or_default(),
                kind: TranscriptKind::Custom,
                ..Default::default()
            }
        } else if let Some(item) =
            self.into_stats(awaiting_answer, || trace_content(reader, start, end, line))?
        {
            item
        } else {
            return Ok(());
        };
        if let Some(phases) = phases {
            // Keep a single snapshot, not a copy of the entire list for every update.
            if let Some(previous) = stats.iter_mut().rev().find(|s| s.todo_phases.is_some()) {
                previous.todo_phases = None;
            }
            item.todo_phases = Some(Box::new(phases));
        }
        stats.push(item);
        Ok(())
    }

    fn into_stats(
        self,
        awaiting_answer: &mut bool,
        content: impl FnOnce() -> std::io::Result<TraceContent>,
    ) -> std::io::Result<Option<TranscriptStatsItem>> {
        let kind = self.kind();
        let is_message = kind == "message";
        let skill_prompt = kind == "custom_message"
            && self.custom_type.as_deref() == Some("skill-prompt")
            && self.display == Some(true);
        let mut item = TranscriptStatsItem {
            id: self.id.unwrap_or_default(),
            ts: self.timestamp.unwrap_or_default(),
            ..Default::default()
        };
        if skill_prompt {
            if let Some(prompt) = self.details.and_then(|details| details.prompt) {
                item.kind = TranscriptKind::User;
                item.trace_preview = Some(prompt);
                *awaiting_answer = true;
                return Ok(Some(item));
            }
        }
        if !is_message {
            return Ok(None);
        }
        let Some(msg) = self.message else {
            return Ok(None);
        };
        match msg.role.as_deref().unwrap_or_default() {
            "assistant" => {
                item.kind = TranscriptKind::Assistant;
                item.stop_reason = msg.stop_reason;
                item.usage = msg
                    .usage
                    .map(|usage| parse_usage(usage.as_ref().unwrap_or(&Value::Null)));
                item.duration = num_u64(msg.duration.as_ref());
                item.ttft = num_u64(msg.ttft.as_ref());
                item.completed_at = num_i64(msg.completed_at.as_ref());
                item.error_message = msg
                    .error_message
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string);
                item.tool_calls = msg.content.calls;
                if *awaiting_answer {
                    let prose = if msg.content.has_text_block {
                        content()?
                    } else {
                        TraceContent::default()
                    };
                    let text = if prose.text.trim().is_empty() {
                        item.error_message.as_deref().unwrap_or_default()
                    } else {
                        &prose.text
                    };
                    item.trace_preview = opt(trace_snippet(text));
                    *awaiting_answer = item.trace_preview.is_none();
                }
            }
            "user" if msg.tool_call_id.is_none() && msg.tool_name.is_none() => {
                item.kind = TranscriptKind::User;
                let prose = content()?;
                let clean = super::parse::strip_system_reminders(&prose.text);
                item.user_submitted_at = msg.timestamp.as_ref().and_then(Value::as_i64);
                if !user_text_hidden(&prose.text, clean, prose.image) {
                    item.trace_preview = Some(trace_snippet(clean));
                    *awaiting_answer = true;
                }
            }
            "toolResult" | "user" => {
                item.kind = TranscriptKind::ToolResult;
                item.tool_result = Some(TranscriptStatsToolResult {
                    tool_call_id: msg.tool_call_id.flatten().unwrap_or_default(),
                });
            }
            _ => return Ok(None),
        }
        Ok(Some(item))
    }

    fn can_follow(&self, previous_id: Option<&String>, ids: &mut HashSet<String>) -> bool {
        self.id
            .as_ref()
            .filter(|id| !id.is_empty())
            .is_some_and(|id| {
                self.parent_id.as_ref().and_then(Option::as_ref) == previous_id
                    && ids.insert(id.clone())
                    && !matches!(self.kind(), "branch_summary" | "reset_boundary")
                    && self
                        .active_leaf_id
                        .as_ref()
                        .is_none_or(|leaf| leaf.as_ref() == Some(id))
                    && (self.kind() != "message" || self.message.is_some())
            })
    }

    fn can_follow_indexed(
        &self,
        previous_id: Option<&String>,
        row_pos_by_id: &HashMap<String, usize>,
        side_ids: &HashSet<String>,
    ) -> bool {
        self.id
            .as_ref()
            .filter(|id| !id.is_empty())
            .is_some_and(|id| {
                self.parent_id.as_ref().and_then(Option::as_ref) == previous_id
                    && !row_pos_by_id.contains_key(id)
                    && !side_ids.contains(id)
                    && !matches!(self.kind(), "branch_summary" | "reset_boundary")
                    && self
                        .active_leaf_id
                        .as_ref()
                        .is_none_or(|leaf| leaf.as_ref() == Some(id))
                    && (self.kind() != "message" || self.message.is_some())
            })
    }

    /// Off-spine `model_usage` side-channel bookkeeping recorded by omp when a
    /// background model call settles after the active leaf has moved on. It
    /// attaches to an earlier on-spine ancestor and explicitly preserves
    /// `activeLeafId == previous_id`, creating no conversation branch and no
    /// display row.
    fn is_off_spine_model_usage_indexed(
        &self,
        previous_id: Option<&String>,
        row_pos_by_id: &HashMap<String, usize>,
        side_ids: &HashSet<String>,
    ) -> bool {
        if self.kind() != "model_usage" {
            return false;
        }
        let Some(id) = self.id.as_ref().filter(|id| !id.is_empty()) else {
            return false;
        };
        if row_pos_by_id.contains_key(id) || side_ids.contains(id) {
            return false;
        }
        let Some(active_leaf) = self.active_leaf_id.as_ref() else {
            return false;
        };
        if active_leaf.as_ref() != previous_id || active_leaf.as_ref() == Some(id) {
            return false;
        }
        match self.parent_id.as_ref() {
            Some(None) => true,
            Some(Some(parent)) => row_pos_by_id.contains_key(parent),
            None => false,
        }
    }

    fn is_off_spine_model_usage_with_prev(
        &self,
        previous_id: Option<&String>,
        ids: &mut HashSet<String>,
        side_ids: &mut HashSet<String>,
    ) -> bool {
        if self.kind() != "model_usage" || self.parent_id.is_none() {
            return false;
        }
        let Some(id) = self.id.as_ref().filter(|id| !id.is_empty()) else {
            return false;
        };
        if let Some(Some(parent)) = self.parent_id.as_ref() {
            if parent == id || side_ids.contains(parent) {
                return false;
            }
        }
        let Some(active_leaf) = self.active_leaf_id.as_ref() else {
            return false;
        };
        if active_leaf.as_ref() != previous_id || active_leaf.as_ref() == Some(id) {
            return false;
        }
        if !ids.insert(id.clone()) {
            return false;
        }
        side_ids.insert(id.clone());
        true
    }

    /// Recognize an off-spine `model_usage` side-entry at the start of a
    /// fast-tail slice and return the spine leaf (`activeLeafId`) that the next
    /// physical row must follow.
    fn off_spine_model_usage_tail_start_leaf(
        &self,
        ids: &mut HashSet<String>,
        side_ids: &mut HashSet<String>,
    ) -> Option<Option<String>> {
        if self.kind() != "model_usage" || self.parent_id.is_none() {
            return None;
        }
        let id = self.id.as_ref().filter(|id| !id.is_empty())?;
        if let Some(Some(parent)) = self.parent_id.as_ref() {
            if parent == id || side_ids.contains(parent) {
                return None;
            }
        }
        let active_leaf = self.active_leaf_id.as_ref()?;
        if active_leaf.as_ref() == Some(id) {
            return None;
        }
        let leaf = match active_leaf {
            Some(leaf) if !leaf.is_empty() => Some(leaf.clone()),
            Some(_) => return None,
            None => None,
        };
        if !ids.insert(id.clone()) {
            return None;
        }
        side_ids.insert(id.clone());
        if let Some(ref leaf_id) = leaf {
            ids.insert(leaf_id.clone());
        }
        Some(leaf)
    }

    /// Resolve the active spine head after a verified physical tail row in
    /// `read_window_delta`. For an off-spine `model_usage` side-entry, the
    /// spine head is its explicit `activeLeafId`, not its own id.
    fn delta_tail_spine_id(&self) -> Option<String> {
        if !self.is_entry() {
            return None;
        }
        let id = self.id.as_ref().filter(|id| !id.is_empty())?;
        if self.kind() == "model_usage" && self.parent_id.is_some() {
            if let Some(active_leaf) = self.active_leaf_id.as_ref() {
                return active_leaf
                    .as_ref()
                    .filter(|leaf| !leaf.is_empty() && *leaf != id)
                    .cloned();
            }
        }
        if self
            .active_leaf_id
            .as_ref()
            .is_none_or(|leaf| leaf.as_ref() == Some(id))
        {
            Some(id.clone())
        } else {
            None
        }
    }

    fn can_start_tail_slice(&self, ids: &mut HashSet<String>) -> bool {
        self.id
            .as_ref()
            .filter(|id| !id.is_empty())
            .is_some_and(|id| {
                ids.insert(id.clone())
                    && !matches!(self.kind(), "branch_summary" | "reset_boundary")
                    && self
                        .active_leaf_id
                        .as_ref()
                        .is_none_or(|leaf| leaf.as_ref() == Some(id))
                    && (self.kind() != "message" || self.message.is_some())
            })
    }
}

#[derive(Clone)]
struct WindowRow {
    start: u64,
    end: u64,
    id: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    changed: (i64, i64),
}

impl FileIdentity {
    fn from_metadata(meta: &std::fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                dev: meta.dev(),
                ino: meta.ino(),
                changed: (meta.ctime(), meta.ctime_nsec()),
            }
        }
        #[cfg(not(unix))]
        {
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
            }
        }
    }

    fn same_node(&self, other: &Self) -> bool {
        #[cfg(unix)]
        {
            self.dev == other.dev && self.ino == other.ino
        }
        #[cfg(not(unix))]
        {
            let _ = other;
            true
        }
    }
}

struct WindowIndex {
    path: PathBuf,
    identity: FileIdentity,
    scanned_offset: u64,
    prefix_probe: [u8; 32],
    prefix_hash: Sha256,
    stamp: String,
    snapshots: VecDeque<(u64, String)>,
    rows: Vec<WindowRow>,
    row_pos_by_id: HashMap<String, usize>,
    side_ids: HashSet<String>,
    previous_id: Option<String>,
    tail_id: Option<String>,
    stats: Vec<TranscriptStatsItem>,
    awaiting_answer: bool,
    requires_full: bool,
    last_accessed: Instant,
    access_seq: u64,
    approx_bytes: usize,
}

impl WindowIndex {
    fn record_snapshot(&mut self, offset: u64, stamp: String) {
        if let Some((_, existing)) = self.snapshots.iter_mut().find(|(o, _)| *o == offset) {
            *existing = stamp;
            return;
        }
        if self.snapshots.len() >= WINDOW_INDEX_MAX_SNAPSHOTS {
            self.snapshots.pop_front();
        }
        self.snapshots.push_back((offset, stamp));
    }

    fn snapshot_stamp(&self, offset: u64) -> Option<&str> {
        if offset == self.scanned_offset {
            return Some(self.stamp.as_str());
        }
        self.snapshots
            .iter()
            .rev()
            .find(|(o, _)| *o == offset)
            .map(|(_, s)| s.as_str())
    }

    fn page_stats(&mut self) -> Vec<TranscriptStatsItem> {
        // An oversized index is discarded after this read. Transfer its stats
        // rather than duplicating the entire history just before dropping it.
        // Keep approx_bytes intact: cache admission must still reject the index.
        if self.approx_bytes > DEFAULT_INDEX_BUDGET.max_bytes {
            std::mem::take(&mut self.stats)
        } else {
            self.stats.clone()
        }
    }

    fn recompute_approx_bytes(&mut self) {
        let rows_bytes = self.rows.capacity() * std::mem::size_of::<WindowRow>()
            + self.rows.iter().map(|r| r.id.capacity()).sum::<usize>();
        let map_bytes = self.row_pos_by_id.capacity()
            * (std::mem::size_of::<String>() + std::mem::size_of::<usize>() + 8)
            + self
                .row_pos_by_id
                .keys()
                .map(String::capacity)
                .sum::<usize>();
        let side_bytes = self.side_ids.capacity() * (std::mem::size_of::<String>() + 8)
            + self.side_ids.iter().map(String::capacity).sum::<usize>();
        // Reserve the bounded ring of SHA-256 stamps in the estimate. Verifying
        // an older cursor can then add a snapshot without recounting the index.
        let snapshot_bytes =
            WINDOW_INDEX_MAX_SNAPSHOTS * (std::mem::size_of::<(u64, String)>() + 64);
        let stats_bytes = self.stats.capacity() * std::mem::size_of::<TranscriptStatsItem>()
            + self
                .stats
                .iter()
                .map(|s| {
                    s.id.capacity()
                        + s.ts.capacity()
                        + s.trace_preview.as_ref().map_or(0, String::capacity)
                        + s.stop_reason.as_ref().map_or(0, String::capacity)
                        + s.error_message.as_ref().map_or(0, String::capacity)
                        + s.todo_phases.as_ref().map_or(0, |phases| {
                            let mut count = CountBytes::default();
                            let _ = serde_json::to_writer(&mut count, phases);
                            count.0
                        })
                        + s.tool_calls.capacity() * std::mem::size_of::<TranscriptStatsToolCall>()
                        + s.tool_calls.iter().map(|c| c.id.capacity()).sum::<usize>()
                        + s.tool_result
                            .as_ref()
                            .map_or(0, |r| r.tool_call_id.capacity())
                })
                .sum::<usize>();
        let path_bytes = self.path.as_os_str().len()
            + self.stamp.capacity()
            + self.previous_id.as_ref().map_or(0, String::capacity)
            + self.tail_id.as_ref().map_or(0, String::capacity);
        self.approx_bytes =
            rows_bytes + map_bytes + side_bytes + snapshot_bytes + stats_bytes + path_bytes + 512;
    }
}

#[derive(Clone, Copy)]
struct WindowIndexBudget {
    max_entries: usize,
    max_bytes: usize,
    idle_ttl: Duration,
}

const DEFAULT_INDEX_BUDGET: WindowIndexBudget = WindowIndexBudget {
    max_entries: WINDOW_INDEX_MAX_ENTRIES,
    max_bytes: WINDOW_INDEX_MAX_BYTES,
    idle_ttl: WINDOW_INDEX_IDLE_TTL,
};

#[derive(Default)]
struct WindowIndexCache {
    entries: HashMap<String, WindowIndex>,
    evict_gen: HashMap<String, u64>,
    total_bytes: usize,
    next_seq: u64,
}

impl WindowIndexCache {
    fn generation(&self, session_id: &str) -> u64 {
        self.evict_gen.get(session_id).copied().unwrap_or(0)
    }

    fn take(&mut self, session_id: &str, now: Instant) -> Option<WindowIndex> {
        self.sweep_idle(now, WINDOW_INDEX_IDLE_TTL);
        let entry = self.entries.remove(session_id)?;
        self.total_bytes = self.total_bytes.saturating_sub(entry.approx_bytes);
        Some(entry)
    }

    fn insert(
        &mut self,
        session_id: String,
        mut index: WindowIndex,
        expected_gen: u64,
        now: Instant,
        budget: WindowIndexBudget,
    ) {
        self.sweep_idle(now, budget.idle_ttl);
        if self.generation(&session_id) != expected_gen {
            return;
        }
        index.last_accessed = now;
        self.next_seq = self.next_seq.wrapping_add(1);
        index.access_seq = self.next_seq;
        if let Some(old) = self.entries.remove(&session_id) {
            self.total_bytes = self.total_bytes.saturating_sub(old.approx_bytes);
        }
        if index.approx_bytes > budget.max_bytes || budget.max_entries == 0 {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(index.approx_bytes);
        self.entries.insert(session_id.clone(), index);
        self.evict_to_budget(budget.max_entries, budget.max_bytes, Some(&session_id));
    }

    fn evict_session(&mut self, session_id: &str) {
        if let Some(old) = self.entries.remove(session_id) {
            self.total_bytes = self.total_bytes.saturating_sub(old.approx_bytes);
        }
        let next = self.generation(session_id).wrapping_add(1);
        self.evict_gen.insert(session_id.to_string(), next);
        if self.evict_gen.len() > 256 {
            self.evict_gen
                .retain(|k, _| self.entries.contains_key(k) || k == session_id);
        }
    }

    fn sweep_idle(&mut self, now: Instant, idle_ttl: Duration) {
        let mut removed_bytes = 0usize;
        self.entries.retain(|_, entry| {
            let keep = now.saturating_duration_since(entry.last_accessed) <= idle_ttl;
            if !keep {
                removed_bytes = removed_bytes.saturating_add(entry.approx_bytes);
            }
            keep
        });
        self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
    }

    fn evict_to_budget(
        &mut self,
        max_entries: usize,
        max_bytes: usize,
        protect_session: Option<&str>,
    ) {
        while self.entries.len() > max_entries || self.total_bytes > max_bytes {
            let victim = self
                .entries
                .iter()
                .filter(|(k, _)| {
                    self.entries.len() <= 1 || protect_session.is_none_or(|p| k.as_str() != p)
                })
                .min_by_key(|(_, entry)| (entry.last_accessed, entry.access_seq))
                .map(|(k, _)| k.clone());
            let Some(victim) = victim else {
                break;
            };
            if let Some(removed) = self.entries.remove(&victim) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.approx_bytes);
            }
        }
    }
}

static WINDOW_INDEX_CACHE: LazyLock<Mutex<WindowIndexCache>> =
    LazyLock::new(|| Mutex::new(WindowIndexCache::default()));
static WINDOW_SESSION_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn session_window_lock(session_id: &str) -> Arc<Mutex<()>> {
    let mut map = WINDOW_SESSION_LOCKS.lock();
    if map.len() > 64 {
        map.retain(|k, lock| k == session_id || Arc::strong_count(lock) > 1);
    }
    map.entry(session_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

/// Remove any cached transcript window index for a deleted session.
pub fn evict_window_index(session_id: &str) {
    WINDOW_INDEX_CACHE.lock().evict_session(session_id);
    let mut locks = WINDOW_SESSION_LOCKS.lock();
    if let Some(lock) = locks.get(session_id) {
        if Arc::strong_count(lock) == 1 {
            locks.remove(session_id);
        }
    }
}

/// Pre-build and cache the full line-offset index and whole-session stats for a
/// session in the background after a fast-tail cold open.
pub fn warm_window_index(path: &Path, session_id: &str) -> std::io::Result<()> {
    let lock = session_window_lock(session_id);
    let _guard = lock.lock();
    let expected_gen = WINDOW_INDEX_CACHE.lock().generation(session_id);
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            evict_window_index(session_id);
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    let initial_meta = file.metadata()?;
    let index = ensure_window_index(path, session_id, &mut file, &initial_meta, None)?;
    let final_meta = file.metadata()?;
    if file_changed_unsafely(&initial_meta, &final_meta)? {
        return Ok(());
    }
    WINDOW_INDEX_CACHE.lock().insert(
        session_id.to_string(),
        index,
        expected_gen,
        Instant::now(),
        DEFAULT_INDEX_BUDGET,
    );
    Ok(())
}

#[derive(Default)]
struct CountBytes(usize);
impl Write for CountBytes {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn empty_sha256_hex() -> String {
    format!("{:x}", Sha256::new().finalize())
}

fn file_changed_unsafely(
    initial: &std::fs::Metadata,
    final_meta: &std::fs::Metadata,
) -> std::io::Result<bool> {
    Ok(final_meta.len() < initial.len()
        || (final_meta.len() == initial.len() && final_meta.modified()? != initial.modified()?))
}

fn is_line_boundary(file: &mut File, offset: u64) -> std::io::Result<bool> {
    if offset == 0 {
        return Ok(true);
    }
    file.seek(SeekFrom::Start(offset - 1))?;
    let mut byte = [0u8; 1];
    file.read_exact(&mut byte)?;
    Ok(byte[0] == b'\n')
}

/// Fast content fingerprint for verifying whether a cached prefix `0..prefix_len`
/// was rewritten in place. Small files are hashed completely; large files sample
/// 5 distributed 4 KiB slices (< 50 us).
fn probe_prefix(file: &mut File, prefix_len: u64) -> std::io::Result<[u8; 32]> {
    let mut hasher = Sha256::new();
    hasher.update(prefix_len.to_le_bytes());
    if prefix_len == 0 {
        return Ok(hasher.finalize().into());
    }
    if prefix_len <= PROBE_FULL_THRESHOLD {
        file.seek(SeekFrom::Start(0))?;
        let mut buf = [0u8; 16 * 1024];
        let mut remaining = prefix_len as usize;
        while remaining > 0 {
            let to_read = remaining.min(buf.len());
            file.read_exact(&mut buf[..to_read])?;
            hasher.update(&buf[..to_read]);
            remaining -= to_read;
        }
        return Ok(hasher.finalize().into());
    }
    let offsets = [
        0u64,
        prefix_len / 4,
        prefix_len / 2,
        (prefix_len / 4) * 3,
        prefix_len.saturating_sub(PROBE_CHUNK_BYTES as u64),
    ];
    let mut buf = [0u8; PROBE_CHUNK_BYTES];
    for start in offsets {
        let len = (prefix_len - start).min(PROBE_CHUNK_BYTES as u64) as usize;
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut buf[..len])?;
        hasher.update(&buf[..len]);
    }
    Ok(hasher.finalize().into())
}

fn hash_prefix_only(file: &mut File, prefix_len: u64) -> std::io::Result<String> {
    if prefix_len == 0 {
        return Ok(empty_sha256_hex());
    }
    file.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut remaining = prefix_len;
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        file.read_exact(&mut buf[..to_read])?;
        hasher.update(&buf[..to_read]);
        remaining -= to_read as u64;
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn read_window_item(
    file: &mut File,
    row: &WindowRow,
    scratch: &mut Vec<u8>,
) -> std::io::Result<Option<TranscriptItem>> {
    file.seek(SeekFrom::Start(row.start))?;
    let row_bytes = row.end - row.start;
    let parsed = if row_bytes <= WINDOW_PROJECTION_BUFFER as u64 {
        scratch.resize(row_bytes as usize, 0);
        file.read_exact(scratch)?;
        serde_json::from_slice(scratch)
    } else {
        let row_reader = BufReader::with_capacity(64 * 1024, file.take(row_bytes));
        serde_json::from_reader(row_reader)
    };
    match parsed {
        Ok(value) => Ok(normalize_entry(&value).filter(|item| item.id == row.id)),
        Err(e) if e.is_io() => Err(e.into()),
        Err(_) => Ok(None),
    }
}

fn measured_item_bytes(item: &TranscriptItem) -> std::io::Result<usize> {
    let mut measured = CountBytes::default();
    serde_json::to_writer(&mut measured, item)?;
    Ok(measured.0.saturating_add(1))
}

/// Ordinary rows use the fast slice parser. For a giant row, hash and locate
/// the boundary with bounded scratch, then seek back and stream the metadata
/// projection. Unknown fields (including image data) are skipped by serde.
fn project_window_line(
    reader: &mut BufReader<&mut File>,
    start: u64,
    limit: u64,
    scratch: &mut Vec<u8>,
    prefix: &mut Sha256,
) -> std::io::Result<Option<(u64, serde_json::Result<WindowLine>)>> {
    project_window_line_opt(reader, start, limit, scratch, Some(prefix))
}

fn project_window_line_opt(
    reader: &mut BufReader<&mut File>,
    start: u64,
    limit: u64,
    scratch: &mut Vec<u8>,
    mut prefix: Option<&mut Sha256>,
) -> std::io::Result<Option<(u64, serde_json::Result<WindowLine>)>> {
    let mut position = start;
    let mut digest = prefix.as_deref().cloned();
    let mut giant = false;
    scratch.clear();
    while position < limit {
        let buffered = reader.fill_buf()?;
        if buffered.is_empty() {
            break;
        }
        let available = (limit - position).min(buffered.len() as u64) as usize;
        let newline = buffered[..available].iter().position(|&b| b == b'\n');
        let count = newline.map_or(available, |idx| idx + 1);
        let chunk = &buffered[..count];
        if let Some(d) = digest.as_mut() {
            d.update(chunk);
        }
        giant |= scratch.len() + count > WINDOW_PROJECTION_BUFFER;
        if !giant {
            scratch.extend_from_slice(chunk);
        }
        reader.consume(count);
        position += count as u64;
        if newline.is_some() {
            let parsed = if giant {
                reader.seek(SeekFrom::Start(start))?;
                serde_json::from_reader(reader.take(position - start))
            } else {
                serde_json::from_slice(scratch)
            };
            if let (Some(out), Some(done)) = (prefix.as_deref_mut(), digest) {
                *out = done;
            }
            return Ok(Some((position, parsed)));
        }
    }
    // An in-flight final line is never part of the cursor or its fingerprint.
    Ok(None)
}

// serde_json's reader buffers a whole requested string, even when the
// visitor only needs its prefix. Limit strings in the optional preview pass
// on giant rows, never in the authoritative metadata or display parsers.
struct TraceReader<R> {
    input: std::io::Bytes<R>,
    in_string: bool,
    escaped: bool,
    remaining: usize,
    skipping: bool,
    unicode_digits: u8,
    unicode: u16,
}

impl<R: Read> Read for TraceReader<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let mut written = 0;
        while written < out.len() {
            let Some(byte) = self.input.next() else {
                break;
            };
            let b = byte?;
            if b == b'"' && !self.escaped {
                self.in_string = !self.in_string;
                self.remaining = 16 * 1024;
                self.skipping = false;
            } else if self.in_string {
                let escaped = self.escaped;
                self.escaped = !escaped && b == b'\\';
                let continuation = b & 0xc0 == 0x80;
                if self.skipping || (self.remaining == 0 && !continuation) {
                    self.skipping = true;
                    continue;
                }
                // Count complete characters so a cut cannot bisect UTF-8,
                // an escape sequence, or a UTF-16 surrogate pair.
                if self.unicode_digits > 0 {
                    self.unicode =
                        (self.unicode << 4) | (b as char).to_digit(16).unwrap_or(0) as u16;
                    self.unicode_digits -= 1;
                    if self.unicode_digits == 0 && !(0xd800..=0xdbff).contains(&self.unicode) {
                        self.remaining -= 1;
                    }
                } else if escaped && b == b'u' {
                    self.unicode_digits = 4;
                    self.unicode = 0;
                } else if !self.escaped && !continuation {
                    self.remaining -= 1;
                }
            }
            out[written] = b;
            written += 1;
        }
        Ok(written)
    }
}

fn trace_content(
    reader: &mut BufReader<&mut File>,
    start: u64,
    end: u64,
    line: &[u8],
) -> std::io::Result<TraceContent> {
    let result: serde_json::Result<TraceLine> = if end - start == line.len() as u64 {
        serde_json::from_slice(line)
    } else {
        reader.seek(SeekFrom::Start(start))?;
        serde_json::from_reader(TraceReader {
            input: reader.take(end - start).bytes(),
            in_string: false,
            escaped: false,
            remaining: 0,
            skipping: false,
            unicode_digits: 0,
            unicode: 0,
        })
    };
    match result {
        Ok(line) => Ok(line.message.content),
        Err(e) if e.is_io() => Err(e.into()),
        Err(_) => {
            // A malformed optional field must not leave the main scanner
            // halfway through a giant row.
            if end - start != line.len() as u64 {
                reader.seek(SeekFrom::Start(end))?;
            }
            Ok(TraceContent::default())
        }
    }
}

// In very long chats prioritize a usable label for every question over a
// large hover payload. Never remove a visible question's presence marker.
fn bound_trace_previews(stats: &mut [TranscriptStatsItem]) {
    if stats.len() <= TRACE_PREVIEW_BUDGET / (4 * TRACE_PREVIEW_CHARS) {
        return;
    }
    let mut bytes = 0;
    let mut questions = 0;
    let mut previews = 0;
    for item in stats.iter() {
        if let Some(text) = &item.trace_preview {
            previews += 1;
            bytes += text.len();
            questions += usize::from(item.kind == TranscriptKind::User);
        }
    }
    if bytes <= TRACE_PREVIEW_BUDGET {
        return;
    }
    let questions_only = TRACE_PREVIEW_BUDGET / previews < 16;
    let labels = if questions_only {
        questions.max(1)
    } else {
        previews
    };
    let limit = TRACE_PREVIEW_BUDGET / labels;
    for item in stats {
        if questions_only && item.kind == TranscriptKind::Assistant {
            item.trace_preview = None;
        } else if let Some(text) = &mut item.trace_preview {
            let mut end = limit.min(text.len());
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            text.truncate(end);
            text.shrink_to_fit();
        }
    }
}

fn scan_index_range(
    file: &mut File,
    index: &mut WindowIndex,
    limit: u64,
    record_offset: Option<u64>,
) -> std::io::Result<()> {
    let mut offset = index.scanned_offset;
    let mut line = Vec::new();
    file.seek(SeekFrom::Start(offset))?;
    let mut reader = BufReader::with_capacity(WINDOW_PROJECTION_BUFFER, file);
    while let Some((end, projected)) = project_window_line_opt(
        &mut reader,
        offset,
        limit,
        &mut line,
        Some(&mut index.prefix_hash),
    )? {
        let start = offset;
        offset = end;
        if record_offset == Some(offset) {
            let stamp = format!("{:x}", index.prefix_hash.clone().finalize());
            index.record_snapshot(offset, stamp);
        }
        let Ok(entry) = projected else {
            index.requires_full = true;
            index.rows.clear();
            index.row_pos_by_id.clear();
            index.side_ids.clear();
            index.stats.clear();
            index.scanned_offset = offset;
            index.stamp = format!("{:x}", index.prefix_hash.clone().finalize());
            return Ok(());
        };
        index.tail_id.clone_from(&entry.id);
        if entry.is_entry() {
            if entry.is_off_spine_model_usage_indexed(
                index.previous_id.as_ref(),
                &index.row_pos_by_id,
                &index.side_ids,
            ) {
                if let Some(id) = entry.id {
                    index.side_ids.insert(id);
                }
                continue;
            }
            if !entry.can_follow_indexed(
                index.previous_id.as_ref(),
                &index.row_pos_by_id,
                &index.side_ids,
            ) {
                index.requires_full = true;
                index.rows.clear();
                index.row_pos_by_id.clear();
                index.side_ids.clear();
                index.stats.clear();
                index.scanned_offset = offset;
                index.stamp = format!("{:x}", index.prefix_hash.clone().finalize());
                return Ok(());
            }
            let id = entry.id.clone().unwrap_or_default();
            index.previous_id = Some(id.clone());
            let pos = index.rows.len();
            index.row_pos_by_id.insert(id.clone(), pos);
            index.rows.push(WindowRow {
                start,
                end: offset,
                id,
            });
            entry.append_stats(
                &mut index.stats,
                &mut index.awaiting_answer,
                &mut reader,
                start,
                offset,
                &line,
            )?;
        }
    }
    bound_trace_previews(&mut index.stats);
    index.scanned_offset = offset;
    index.stamp = format!("{:x}", index.prefix_hash.clone().finalize());
    index.record_snapshot(offset, index.stamp.clone());
    Ok(())
}

fn build_fresh_window_index(
    path: &Path,
    file: &mut File,
    identity: FileIdentity,
    record_offset: Option<u64>,
) -> std::io::Result<WindowIndex> {
    let mut index = WindowIndex {
        path: path.to_path_buf(),
        identity,
        scanned_offset: 0,
        prefix_probe: [0u8; 32],
        prefix_hash: Sha256::new(),
        stamp: empty_sha256_hex(),
        snapshots: VecDeque::new(),
        rows: Vec::new(),
        row_pos_by_id: HashMap::new(),
        side_ids: HashSet::new(),
        previous_id: None,
        tail_id: None,
        stats: Vec::new(),
        awaiting_answer: false,
        requires_full: false,
        last_accessed: Instant::now(),
        access_seq: 0,
        approx_bytes: 0,
    };
    index.record_snapshot(0, index.stamp.clone());
    scan_index_range(file, &mut index, identity.len, record_offset)?;
    index.rows.shrink_to_fit();
    index.row_pos_by_id.shrink_to_fit();
    index.side_ids.shrink_to_fit();
    index.stats.shrink_to_fit();
    index.prefix_probe = probe_prefix(file, index.scanned_offset)?;
    index.recompute_approx_bytes();
    Ok(index)
}

fn ensure_window_index(
    path: &Path,
    session_id: &str,
    file: &mut File,
    initial_meta: &std::fs::Metadata,
    record_offset: Option<u64>,
) -> std::io::Result<WindowIndex> {
    let identity = FileIdentity::from_metadata(initial_meta);
    let now = Instant::now();
    let cached = WINDOW_INDEX_CACHE.lock().take(session_id, now);
    if let Some(mut index) = cached {
        let reusable = index.path == path
            && identity.same_node(&index.identity)
            // A same-size rewrite can fall between the large-file probe slices.
            // Rebuild if metadata changed without an append, even for a warm hit.
            && (identity.len > index.identity.len || identity == index.identity)
            && identity.len >= index.scanned_offset
            && is_line_boundary(file, index.scanned_offset)?
            && probe_prefix(file, index.scanned_offset)? == index.prefix_probe;
        if reusable {
            if identity.len > index.scanned_offset && !index.requires_full {
                scan_index_range(file, &mut index, identity.len, record_offset)?;
                index.prefix_probe = probe_prefix(file, index.scanned_offset)?;
                index.recompute_approx_bytes();
            }
            index.identity = identity;
            index.last_accessed = now;
            if let Some(target) = record_offset.filter(|&o| o <= index.scanned_offset) {
                if index.snapshot_stamp(target).is_none() && is_line_boundary(file, target)? {
                    let stamp = hash_prefix_only(file, target)?;
                    index.record_snapshot(target, stamp);
                }
            }
            return Ok(index);
        }
    }
    build_fresh_window_index(path, file, identity, record_offset)
}

fn verify_index_snapshot(
    file: &mut File,
    index: &mut WindowIndex,
    offset: u64,
    expected_stamp: &str,
) -> std::io::Result<bool> {
    if offset > index.scanned_offset {
        return Ok(false);
    }
    if offset == 0 {
        return Ok(expected_stamp == empty_sha256_hex());
    }
    if let Some(known) = index.snapshot_stamp(offset) {
        return Ok(known == expected_stamp);
    }
    if !is_line_boundary(file, offset)? {
        return Ok(false);
    }
    let computed = hash_prefix_only(file, offset)?;
    let matches = computed == expected_stamp;
    index.record_snapshot(offset, computed);
    Ok(matches)
}

fn materialize_backward_slice(
    file: &mut File,
    slice: &[WindowRow],
    has_older_outside_slice: bool,
    target_rows: usize,
    scratch: &mut Vec<u8>,
) -> std::io::Result<Option<(Vec<TranscriptItem>, Option<WindowRow>)>> {
    let mut items = Vec::with_capacity(slice.len().min(target_rows));
    let mut bytes = 0usize;
    for row in slice.iter().rev() {
        if items.len() >= target_rows {
            break;
        }
        if !items.is_empty() && row.end - row.start > WINDOW_RAW_DEFER_BYTES {
            break;
        }
        let Some(item) = read_window_item(file, row, scratch)? else {
            return Ok(None);
        };
        let next = bytes.saturating_add(measured_item_bytes(&item)?);
        if next > WINDOW_BYTES && !items.is_empty() {
            break;
        }
        bytes = next;
        items.push(item);
        if bytes >= WINDOW_BYTES {
            break;
        }
    }
    items.reverse();
    let has_more_older = has_older_outside_slice || items.len() < slice.len();
    // Prefer a whole turn whenever the page boundary lands close to the
    // next user message. Shift the cursor with the boundary so omitted
    // rows are still available on the immediately preceding page.
    if has_more_older {
        if let Some(boundary) = items
            .iter()
            .take(24)
            .position(|item| item.kind == TranscriptKind::User && !item.hidden)
            .filter(|&boundary| boundary > 0)
        {
            items.drain(..boundary);
        }
    }
    // The returned items are a contiguous suffix, even after turn alignment.
    let oldest = if has_more_older {
        slice.get(slice.len() - items.len()).cloned()
    } else {
        None
    };
    Ok(Some((items, oldest)))
}

fn materialize_forward_slice(
    file: &mut File,
    slice: &[WindowRow],
    target_rows: usize,
    scratch: &mut Vec<u8>,
) -> std::io::Result<Option<(Vec<TranscriptItem>, Option<WindowRow>)>> {
    let mut items = Vec::with_capacity(slice.len().min(target_rows));
    let mut bytes = 0usize;
    for row in slice {
        if items.len() >= target_rows {
            break;
        }
        if !items.is_empty() && row.end - row.start > WINDOW_RAW_DEFER_BYTES {
            break;
        }
        let Some(item) = read_window_item(file, row, scratch)? else {
            return Ok(None);
        };
        let next = bytes.saturating_add(measured_item_bytes(&item)?);
        if next > WINDOW_BYTES && !items.is_empty() {
            break;
        }
        bytes = next;
        items.push(item);
        if bytes >= WINDOW_BYTES {
            break;
        }
    }
    let has_more_newer = items.len() < slice.len();
    if has_more_newer && items.len() > 1 {
        let search_start = items.len().saturating_sub(24);
        if let Some(rel) = items[search_start..]
            .iter()
            .rposition(|item| item.kind == TranscriptKind::User && !item.hidden)
        {
            let boundary = search_start + rel;
            if boundary > 0 {
                items.truncate(boundary);
            }
        }
    }
    let newest = if has_more_newer {
        slice[..items.len()].last().cloned()
    } else {
        None
    };
    Ok(Some((items, newest)))
}

fn find_last_complete_line_end(file: &mut File, length: u64) -> std::io::Result<u64> {
    if length == 0 {
        return Ok(0);
    }
    let mut pos = length;
    let mut buf = [0u8; 16 * 1024];
    while pos > 0 {
        let start = pos.saturating_sub(buf.len() as u64);
        let len = (pos - start) as usize;
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut buf[..len])?;
        if let Some(idx) = buf[..len].iter().rposition(|&b| b == b'\n') {
            return Ok(start + idx as u64 + 1);
        }
        pos = start;
    }
    Ok(0)
}

fn find_next_line_start(file: &mut File, from: u64, limit: u64) -> std::io::Result<Option<u64>> {
    if from == 0 {
        return Ok(Some(0));
    }
    file.seek(SeekFrom::Start(from))?;
    let mut buf = [0u8; 16 * 1024];
    let mut pos = from;
    while pos < limit {
        let to_read = ((limit - pos) as usize).min(buf.len());
        file.read_exact(&mut buf[..to_read])?;
        if let Some(idx) = buf[..to_read].iter().position(|&b| b == b'\n') {
            return Ok(Some(pos + idx as u64 + 1));
        }
        pos += to_read as u64;
    }
    Ok(None)
}

/// Fast cold-open for large files: read only the tail slice and return
/// `stats_pending: true` so the UI renders immediately while the full index
/// builds in the background. Returns `Ok(None)` to fall back to the full index.
fn try_read_fast_tail(
    file: &mut File,
    initial_meta: &std::fs::Metadata,
    session_id: &str,
    target_rows: usize,
) -> std::io::Result<Option<TranscriptWindowPage>> {
    let length = initial_meta.len();
    let tail_end = find_last_complete_line_end(file, length)?;
    if tail_end == 0 {
        return Ok(None);
    }
    let mut chunk_size = FAST_TAIL_INITIAL_CHUNK;
    let mut rows = Vec::new();
    let mut tail_id;
    let mut scan_start;
    let mut scratch = Vec::new();

    loop {
        let raw_start = tail_end.saturating_sub(chunk_size);
        let Some(aligned_start) = find_next_line_start(file, raw_start, tail_end)? else {
            if raw_start == 0 || chunk_size >= FAST_TAIL_MAX_SCAN_BYTES {
                return Ok(None);
            }
            chunk_size = (chunk_size * 2).min(FAST_TAIL_MAX_SCAN_BYTES);
            continue;
        };
        if aligned_start == 0 {
            // Reached the start of the file: build the full index instead so
            // we get exact stats and populate the cache in one pass.
            return Ok(None);
        }
        if aligned_start >= tail_end {
            if chunk_size >= FAST_TAIL_MAX_SCAN_BYTES {
                return Ok(None);
            }
            chunk_size = (chunk_size * 2).min(FAST_TAIL_MAX_SCAN_BYTES);
            continue;
        }
        scan_start = aligned_start;
        rows.clear();
        tail_id = None;
        let mut ids = HashSet::new();
        let mut side_ids = HashSet::new();
        let mut previous_id: Option<String> = None;
        let mut seeded_from_side = false;
        let mut has_user_row = false;
        let mut offset = scan_start;
        let mut valid_slice = true;
        {
            file.seek(SeekFrom::Start(scan_start))?;
            let mut reader = BufReader::with_capacity(WINDOW_PROJECTION_BUFFER, &mut *file);
            while let Some((end, projected)) =
                project_window_line_opt(&mut reader, offset, tail_end, &mut scratch, None)?
            {
                let start = offset;
                offset = end;
                let Ok(entry) = projected else {
                    valid_slice = false;
                    break;
                };
                tail_id.clone_from(&entry.id);
                if entry.is_entry() {
                    if previous_id.is_none() && !seeded_from_side {
                        if let Some(leaf) =
                            entry.off_spine_model_usage_tail_start_leaf(&mut ids, &mut side_ids)
                        {
                            previous_id = leaf;
                            seeded_from_side = true;
                            continue;
                        }
                        if !entry.can_start_tail_slice(&mut ids) {
                            valid_slice = false;
                            break;
                        }
                    } else {
                        if entry.is_off_spine_model_usage_with_prev(
                            previous_id.as_ref(),
                            &mut ids,
                            &mut side_ids,
                        ) {
                            continue;
                        }
                        if !entry.can_follow(previous_id.as_ref(), &mut ids) {
                            valid_slice = false;
                            break;
                        }
                    }
                    if entry.kind() == "message"
                        && entry.message.as_ref().is_some_and(|m| {
                            m.role.as_deref() == Some("user")
                                && m.tool_call_id.is_none()
                                && m.tool_name.is_none()
                        })
                    {
                        has_user_row = true;
                    }
                    let id = entry.id.clone().unwrap_or_default();
                    previous_id = Some(id.clone());
                    rows.push(WindowRow {
                        start,
                        end: offset,
                        id,
                    });
                }
            }
        }
        if !valid_slice {
            return Ok(None);
        }
        // Stop on the first tail chunk once we have enough rows to fill the
        // initial viewport cleanly, avoiding a redundant 2 MiB -> 4 MiB re-scan
        // on tool-heavy large transcripts.
        let enough_for_cold_open = (rows.len() >= target_rows.min(48) && has_user_row)
            || (!rows.is_empty()
                && tail_end - scan_start >= FAST_TAIL_INITIAL_CHUNK
                && rows.len() >= 16);
        if rows.len() > target_rows
            || chunk_size >= FAST_TAIL_MAX_SCAN_BYTES
            || enough_for_cold_open
        {
            break;
        }
        chunk_size = (chunk_size * 2).min(FAST_TAIL_MAX_SCAN_BYTES);
    }

    if rows.is_empty() || scan_start == 0 {
        return Ok(None);
    }

    let Some((items, oldest)) =
        materialize_backward_slice(file, &rows, true, target_rows, &mut scratch)?
    else {
        return Ok(None);
    };
    if items.is_empty() {
        return Ok(None);
    }
    let final_meta = file.metadata()?;
    if file_changed_unsafely(initial_meta, &final_meta)? {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "transcript changed while loading fast tail window",
        ));
    }
    let older_cursor = oldest.map(|row| TranscriptWindowCursor {
        before_offset: row.start,
        before_id: Some(row.id),
        snapshot_offset: tail_end,
        stamp: String::new(),
    });
    Ok(Some(TranscriptWindowPage {
        session_id: session_id.to_string(),
        items,
        next_offset: tail_end,
        tail_id,
        older_cursor,
        newer_cursor: None,
        snapshot: None,
        reset: false,
        requires_full: false,
        delta: false,
        unchanged: false,
        stats_pending: true,
        stats_items: None,
    }))
}

/// Verify physical append order is the same as the sole ancestor chain. Uses a
/// bounded in-memory line-offset index so repeated page turns avoid re-scanning
/// the file; only selected rows are materialized by the usual display normalizer.
#[cfg(test)]
pub fn read_window(
    path: &Path,
    session_id: &str,
    before: Option<&TranscriptWindowCursor>,
    known_snapshot: Option<&TranscriptWindowSnapshot>,
) -> std::io::Result<TranscriptWindowPage> {
    read_window_with_options(
        path,
        session_id,
        before,
        None,
        known_snapshot,
        None,
        WindowOpenMode::Regular,
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum WindowOpenMode {
    Regular,
    FastTail,
    ReuseIfUnchanged,
}

/// Bidirectional windowed transcript reader with optional row cap and fast-tail
/// cold-open for large files.
pub fn read_window_with_options(
    path: &Path,
    session_id: &str,
    before: Option<&TranscriptWindowCursor>,
    after: Option<&TranscriptWindowAfterCursor>,
    known_snapshot: Option<&TranscriptWindowSnapshot>,
    max_rows: Option<usize>,
    mode: WindowOpenMode,
) -> std::io::Result<TranscriptWindowPage> {
    match read_window_once(
        path,
        session_id,
        before,
        after,
        known_snapshot,
        max_rows,
        mode,
    ) {
        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => read_window_once(
            path,
            session_id,
            before,
            after,
            known_snapshot,
            max_rows,
            mode,
        ),
        result => result,
    }
}

fn read_window_once(
    path: &Path,
    session_id: &str,
    before: Option<&TranscriptWindowCursor>,
    after: Option<&TranscriptWindowAfterCursor>,
    known_snapshot: Option<&TranscriptWindowSnapshot>,
    max_rows: Option<usize>,
    mode: WindowOpenMode,
) -> std::io::Result<TranscriptWindowPage> {
    let empty = || TranscriptWindowPage {
        session_id: session_id.to_string(),
        ..Default::default()
    };
    let reset = || TranscriptWindowPage {
        reset: true,
        ..empty()
    };
    let requires_full = || TranscriptWindowPage {
        requires_full: true,
        ..empty()
    };
    if before.is_some() && after.is_some() {
        return Ok(reset());
    }

    let target_rows = max_rows.unwrap_or(WINDOW_ROWS).clamp(1, WINDOW_ROWS);
    let lock = session_window_lock(session_id);
    let _guard = lock.lock();
    let expected_gen = WINDOW_INDEX_CACHE.lock().generation(session_id);

    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            evict_window_index(session_id);
            return Err(e);
        }
        Err(e) => return Err(e),
    };
    let initial_metadata = file.metadata()?;
    let length = initial_metadata.len();

    // Fast pre-checks for clearly invalid cursors before touching the index.
    if let Some(cursor) = before {
        if !cursor.stamp.is_empty() && cursor.snapshot_offset > length {
            return Ok(reset());
        }
        if cursor.before_id.is_none()
            && (cursor.before_offset == 0
                || cursor.before_offset > cursor.snapshot_offset
                || cursor.snapshot_offset > length)
        {
            return Ok(reset());
        }
    }
    if let Some(cursor) = after {
        if !cursor.stamp.is_empty() && cursor.snapshot_offset > length {
            return Ok(reset());
        }
        if cursor.after_id.is_none() && cursor.after_offset > length {
            return Ok(reset());
        }
    }

    // Fast-tail cold open for large files when no warm index is cached yet.
    if mode == WindowOpenMode::FastTail
        && before.is_none()
        && after.is_none()
        && known_snapshot.is_none()
        && length >= FAST_TAIL_MIN_BYTES
    {
        let has_cached = {
            let mut cache = WINDOW_INDEX_CACHE.lock();
            cache.sweep_idle(Instant::now(), WINDOW_INDEX_IDLE_TTL);
            cache.entries.contains_key(session_id)
        };
        if !has_cached {
            if let Some(fast_page) =
                try_read_fast_tail(&mut file, &initial_metadata, session_id, target_rows)?
            {
                return Ok(fast_page);
            }
        }
    }

    let record_offset = known_snapshot
        .map(|s| s.offset)
        .or_else(|| {
            before
                .filter(|c| !c.stamp.is_empty())
                .map(|c| c.snapshot_offset)
        })
        .or_else(|| {
            after
                .filter(|c| !c.stamp.is_empty())
                .map(|c| c.snapshot_offset)
        });
    let mut index = ensure_window_index(
        path,
        session_id,
        &mut file,
        &initial_metadata,
        record_offset,
    )?;

    let mut display_scratch = Vec::new();
    let page = if index.requires_full {
        requires_full()
    } else if let Some(cursor) = before {
        let stamp_ok = if cursor.stamp.is_empty() {
            true
        } else {
            verify_index_snapshot(&mut file, &mut index, cursor.snapshot_offset, &cursor.stamp)?
        };
        if !stamp_ok {
            reset()
        } else {
            let resolved_end = if let Some(ref before_id) = cursor.before_id {
                index.row_pos_by_id.get(before_id).copied().filter(|&idx| {
                    cursor.before_offset == 0 || index.rows[idx].start == cursor.before_offset
                })
            } else if cursor.before_offset > 0
                && cursor.before_offset <= cursor.snapshot_offset
                && is_line_boundary(&mut file, cursor.before_offset)?
            {
                Some(
                    index
                        .rows
                        .partition_point(|r| r.end <= cursor.before_offset),
                )
            } else {
                None
            };
            let Some(end_idx) = resolved_end else {
                let final_metadata = file.metadata()?;
                if !file_changed_unsafely(&initial_metadata, &final_metadata)? {
                    WINDOW_INDEX_CACHE.lock().insert(
                        session_id.to_string(),
                        index,
                        expected_gen,
                        Instant::now(),
                        DEFAULT_INDEX_BUDGET,
                    );
                }
                return Ok(reset());
            };
            let slice = &index.rows[..end_idx];
            match materialize_backward_slice(
                &mut file,
                slice,
                false,
                target_rows,
                &mut display_scratch,
            )? {
                None => reset(),
                Some((items, oldest)) => {
                    let preserve_cursor_snap = !cursor.stamp.is_empty()
                        && cursor.before_offset > 0
                        && cursor.before_offset <= cursor.snapshot_offset;
                    let (snap_offset, snap_stamp) = if preserve_cursor_snap {
                        (cursor.snapshot_offset, cursor.stamp.clone())
                    } else {
                        (index.scanned_offset, index.stamp.clone())
                    };
                    let older_cursor = oldest.map(|row| TranscriptWindowCursor {
                        before_offset: row.start,
                        before_id: Some(row.id),
                        snapshot_offset: snap_offset,
                        stamp: snap_stamp.clone(),
                    });
                    TranscriptWindowPage {
                        session_id: session_id.to_string(),
                        items,
                        next_offset: snap_offset,
                        tail_id: index.tail_id.clone(),
                        older_cursor,
                        newer_cursor: None,
                        snapshot: Some(TranscriptWindowSnapshot {
                            offset: snap_offset,
                            stamp: snap_stamp,
                        }),
                        reset: false,
                        requires_full: false,
                        delta: false,
                        unchanged: false,
                        stats_pending: false,
                        stats_items: None,
                    }
                }
            }
        }
    } else if let Some(cursor) = after {
        let stamp_ok = if cursor.stamp.is_empty() {
            true
        } else {
            verify_index_snapshot(&mut file, &mut index, cursor.snapshot_offset, &cursor.stamp)?
        };
        if !stamp_ok {
            reset()
        } else {
            let resolved_start = if let Some(ref after_id) = cursor.after_id {
                index
                    .row_pos_by_id
                    .get(after_id)
                    .copied()
                    .filter(|&idx| {
                        cursor.after_offset == 0 || index.rows[idx].end == cursor.after_offset
                    })
                    .map(|idx| idx + 1)
            } else if cursor.after_offset <= index.scanned_offset
                && is_line_boundary(&mut file, cursor.after_offset)?
            {
                Some(index.rows.partition_point(|r| r.end <= cursor.after_offset))
            } else {
                None
            };
            let Some(start_idx) = resolved_start else {
                let final_metadata = file.metadata()?;
                if !file_changed_unsafely(&initial_metadata, &final_metadata)? {
                    WINDOW_INDEX_CACHE.lock().insert(
                        session_id.to_string(),
                        index,
                        expected_gen,
                        Instant::now(),
                        DEFAULT_INDEX_BUDGET,
                    );
                }
                return Ok(reset());
            };
            let slice = &index.rows[start_idx..];
            match materialize_forward_slice(&mut file, slice, target_rows, &mut display_scratch)? {
                None => reset(),
                Some((items, newest)) => {
                    let newer_cursor = newest.map(|row| TranscriptWindowAfterCursor {
                        after_offset: row.end,
                        after_id: Some(row.id),
                        snapshot_offset: index.scanned_offset,
                        stamp: index.stamp.clone(),
                    });
                    let reached_tail = newer_cursor.is_none();
                    TranscriptWindowPage {
                        session_id: session_id.to_string(),
                        items,
                        next_offset: index.scanned_offset,
                        tail_id: index.tail_id.clone(),
                        older_cursor: None,
                        newer_cursor,
                        snapshot: Some(TranscriptWindowSnapshot {
                            offset: index.scanned_offset,
                            stamp: index.stamp.clone(),
                        }),
                        reset: false,
                        requires_full: false,
                        delta: false,
                        unchanged: false,
                        stats_pending: false,
                        stats_items: reached_tail.then(|| index.page_stats()),
                    }
                }
            }
        }
    } else if mode == WindowOpenMode::ReuseIfUnchanged
        && known_snapshot
            .is_some_and(|known| known.offset == index.scanned_offset && known.stamp == index.stamp)
    {
        // The verified, current prefix must match, not just a valid pre-append
        // snapshot. Keep the final concurrent-write check below on this path.
        TranscriptWindowPage {
            unchanged: true,
            next_offset: index.scanned_offset,
            tail_id: index.tail_id.clone(),
            snapshot: known_snapshot.cloned(),
            ..empty()
        }
    } else {
        let known_matches = match known_snapshot {
            None => true,
            Some(known) => {
                verify_index_snapshot(&mut file, &mut index, known.offset, &known.stamp)?
            }
        };
        match materialize_backward_slice(
            &mut file,
            &index.rows,
            false,
            target_rows,
            &mut display_scratch,
        )? {
            None => reset(),
            Some((items, oldest)) => {
                let older_cursor = oldest.map(|row| TranscriptWindowCursor {
                    before_offset: row.start,
                    before_id: Some(row.id),
                    snapshot_offset: index.scanned_offset,
                    stamp: index.stamp.clone(),
                });
                TranscriptWindowPage {
                    session_id: session_id.to_string(),
                    items,
                    next_offset: index.scanned_offset,
                    tail_id: index.tail_id.clone(),
                    older_cursor,
                    newer_cursor: None,
                    snapshot: Some(TranscriptWindowSnapshot {
                        offset: index.scanned_offset,
                        stamp: index.stamp.clone(),
                    }),
                    reset: !known_matches,
                    requires_full: false,
                    delta: false,
                    unchanged: false,
                    stats_pending: false,
                    stats_items: Some(index.page_stats()),
                }
            }
        }
    };

    let final_metadata = file.metadata()?;
    if file_changed_unsafely(&initial_metadata, &final_metadata)? {
        // A concurrent append is safe because the original byte boundary was
        // captured before scanning. A truncate or in-place rewrite without
        // growth is not. Retry instead of publishing a mixed page.
        return Err(std::io::Error::new(
            std::io::ErrorKind::Interrupted,
            "transcript changed while loading its window",
        ));
    }

    WINDOW_INDEX_CACHE.lock().insert(
        session_id.to_string(),
        index,
        expected_gen,
        Instant::now(),
        DEFAULT_INDEX_BUDGET,
    );
    Ok(page)
}

/// Find the beginning of a complete row without buffering that row's body.
fn window_line_start(file: &mut File, end: u64) -> std::io::Result<Option<u64>> {
    if end == 0 {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(end - 1))?;
    let mut scratch = [0u8; 16 * 1024];
    file.read_exact(&mut scratch[..1])?;
    if scratch[0] != b'\n' {
        return Ok(None);
    }
    let mut pos = end - 1;
    while pos > 0 {
        let start = pos.saturating_sub(scratch.len() as u64);
        let chunk = &mut scratch[..(pos - start) as usize];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(chunk)?;
        if let Some(boundary) = chunk.iter().rposition(|&byte| byte == b'\n') {
            return Ok(Some(start + boundary as u64 + 1));
        }
        pos = start;
    }
    Ok(Some(0))
}

/// Normal streaming updates read only the verified tail row and newly
/// appended bytes. The durable earlier-page cursor uses the stronger prefix
/// digest; an ambiguous or oversized delta asks the caller to refresh it.
pub fn read_window_delta(
    path: &Path,
    session_id: &str,
    delta: &TranscriptWindowDelta,
) -> std::io::Result<TranscriptWindowPage> {
    let empty = || TranscriptWindowPage {
        session_id: session_id.to_string(),
        delta: true,
        ..Default::default()
    };
    let reset = || TranscriptWindowPage {
        reset: true,
        ..empty()
    };
    let mut file = File::open(path)?;
    let initial_metadata = file.metadata()?;
    let length = initial_metadata.len();
    if delta.offset == 0 || delta.offset > length {
        return Ok(reset());
    }
    let Some(start) = window_line_start(&mut file, delta.offset)? else {
        return Ok(reset());
    };
    file.seek(SeekFrom::Start(start))?;
    let mut offset = delta.offset;
    let mut entries = Vec::new();
    let mut stats = Vec::new();
    // The preceding question may be outside the verified delta. Supply the
    // first answer candidate; the merged rail keeps the first across deltas.
    let mut awaiting_answer = true;
    let mut ids = HashSet::new();
    let mut side_ids = HashSet::new();
    let mut scratch = Vec::new();
    let mut digest = Sha256::new();
    let mut tail_id;
    {
        let mut reader = BufReader::with_capacity(WINDOW_PROJECTION_BUFFER, &mut file);
        let Some((end, Ok(tail))) =
            project_window_line(&mut reader, start, delta.offset, &mut scratch, &mut digest)?
        else {
            return Ok(reset());
        };
        if end != delta.offset || tail.id != delta.tail_id {
            return Ok(reset());
        }
        let mut previous_id = tail.delta_tail_spine_id();
        let had_display_tail = previous_id.is_some();
        ids.extend(previous_id.clone());
        if let Some(id) = tail.id.as_ref().filter(|id| !id.is_empty()) {
            ids.insert(id.clone());
            if previous_id.as_deref() != Some(id.as_str()) {
                side_ids.insert(id.clone());
            }
        }
        tail_id = tail.id;
        while let Some((end, projected)) =
            project_window_line(&mut reader, offset, length, &mut scratch, &mut digest)?
        {
            let Ok(entry) = projected else {
                return Ok(reset());
            };
            tail_id.clone_from(&entry.id);
            if entry.is_entry() {
                // If the last physical row had no ancestry, don't guess
                // which displayed row was the head. Refresh the whole window.
                if !had_display_tail {
                    return Ok(reset());
                }
                if entry.is_off_spine_model_usage_with_prev(
                    previous_id.as_ref(),
                    &mut ids,
                    &mut side_ids,
                ) {
                    offset = end;
                    continue;
                }
                if end - offset > WINDOW_RAW_DEFER_BYTES
                    || entries.len() >= WINDOW_ROWS
                    || !entry.can_follow(previous_id.as_ref(), &mut ids)
                {
                    return Ok(reset());
                }
                previous_id.clone_from(&entry.id);
                entries.push(WindowRow {
                    start: offset,
                    end,
                    id: entry.id.clone().unwrap_or_default(),
                });
                entry.append_stats(
                    &mut stats,
                    &mut awaiting_answer,
                    &mut reader,
                    offset,
                    end,
                    &scratch,
                )?;
            }
            offset = end;
        }
    }
    let mut items = Vec::with_capacity(entries.len());
    let mut bytes = 0usize;
    for row in &entries {
        let Some(item) = read_window_item(&mut file, row, &mut scratch)? else {
            return Ok(reset());
        };
        bytes = bytes.saturating_add(measured_item_bytes(&item)?);
        if bytes > WINDOW_BYTES {
            return Ok(reset());
        }
        items.push(item);
    }
    let final_metadata = file.metadata()?;
    if final_metadata.len() < length
        || (final_metadata.len() == length
            && final_metadata.modified()? != initial_metadata.modified()?)
    {
        return Ok(reset());
    }
    Ok(TranscriptWindowPage {
        items,
        stats_items: Some(stats),
        next_offset: offset,
        tail_id,
        ..empty()
    })
}

/// Read complete lines from `from_offset` and normalize them.
///
/// The offset is trusted only while the bytes before it are still the ones the
/// caller read. omp rewrites the file in place (`/shake` elides old tool
/// results), after which a stale offset points mid-line or at a later entry and
/// an incremental read would silently skip the entries in between. The read
/// restarts from 0 with `reset = true` when the offset is past EOF, is not a
/// line boundary, or the entry ending there is not `tail_id` (the previous
/// page's `tail_id`; `None` skips that check).
pub fn read_page(
    path: &Path,
    session_id: &str,
    from_offset: u64,
    tail_id: Option<&str>,
) -> std::io::Result<TranscriptPage> {
    read_page_with_mode(path, session_id, from_offset, tail_id, true)
}

/// Read complete lines from `from_offset` with full un-omitted tool args, text,
/// diffs, and images (used by mobile remote view and Markdown export).
pub fn read_page_full(
    path: &Path,
    session_id: &str,
    from_offset: u64,
    tail_id: Option<&str>,
) -> std::io::Result<TranscriptPage> {
    read_page_with_mode(path, session_id, from_offset, tail_id, false)
}

fn read_page_with_mode(
    path: &Path,
    session_id: &str,
    from_offset: u64,
    tail_id: Option<&str>,
    compact: bool,
) -> std::io::Result<TranscriptPage> {
    let mut f = File::open(path)?;
    let size = f.metadata()?.len();
    let mut tail = None;
    let start = if from_offset == 0 || from_offset > size {
        0
    } else {
        match line_ending_at(&mut f, from_offset)? {
            Some(line) => {
                let id = entry_id(&line);
                if tail_id.is_none_or(|t| id.as_deref() == Some(t)) {
                    tail = id;
                    from_offset
                } else {
                    0
                }
            }
            None => 0,
        }
    };
    let reset = start != from_offset;
    f.seek(SeekFrom::Start(start))?;
    // Stream line by line instead of buffering the whole (possibly tens of MB)
    // file next to its parsed form. Only complete lines count; a trailing
    // fragment without a newline is left for the next incremental read.
    let mut reader = BufReader::with_capacity(256 * 1024, f.take(size - start));
    let mut items = Vec::new();
    let mut consumed = 0u64;
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line)?;
        if n == 0 || line.last() != Some(&b'\n') {
            break;
        }
        consumed += n as u64;
        let value = serde_json::from_slice::<Value>(&line[..n - 1]).ok();
        tail = value.as_ref().and_then(value_id);
        if let Some(item) = value
            .as_ref()
            .and_then(|v| normalize_entry_with_mode(v, compact))
        {
            items.push(item);
        }
    }
    Ok(TranscriptPage {
        session_id: session_id.to_string(),
        items,
        next_offset: start + consumed,
        reset,
        tail_id: tail,
    })
}

/// The line (without its `\n`) that ends exactly at byte `end`, or `None` when
/// `end` is not a line boundary. Reads backwards in chunks, so only that one
/// line is loaded however large the file is.
fn line_ending_at(f: &mut File, end: u64) -> std::io::Result<Option<Vec<u8>>> {
    const CHUNK: u64 = 64 * 1024;
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut pos = end;
    while pos > 0 {
        let n = CHUNK.min(pos);
        pos -= n;
        let mut chunk = vec![0u8; n as usize];
        f.seek(SeekFrom::Start(pos))?;
        f.read_exact(&mut chunk)?;
        // The newest chunk ends with the line's own terminator: skip it.
        let search = if chunks.is_empty() {
            if chunk.last() != Some(&b'\n') {
                return Ok(None);
            }
            chunk.len() - 1
        } else {
            chunk.len()
        };
        if let Some(i) = chunk[..search].iter().rposition(|b| *b == b'\n') {
            chunk.drain(..=i);
            chunks.push(chunk);
            break;
        }
        chunks.push(chunk);
    }
    let mut line: Vec<u8> = chunks.into_iter().rev().flatten().collect();
    line.pop();
    Ok(Some(line))
}

fn value_id(v: &Value) -> Option<String> {
    v.get("id").and_then(Value::as_str).map(str::to_string)
}

fn entry_id(line: &[u8]) -> Option<String> {
    serde_json::from_slice::<Value>(line)
        .ok()
        .as_ref()
        .and_then(value_id)
}

/// Tool-result `details` the UI never reads dominate a long session's payload
/// (`read`/`grep` `displayContent` repeats the result text, `edit` repeats its
/// diff as `oldText`/`newText`/`perFileResults`). The renderers only use
/// `details.diff` (ToolCard), the `ask` answers and the `task`/`agent`
/// progress+results, so every other tool keeps just its diff.
/// Extract `vecway_automation` proposal metadata (`draftId`, `action`, `scheduleId`).
/// Infers `action = "propose"` when `draftId` is present and `action` is missing,
/// and falls back to nested `draft.id` if top-level `scheduleId` is absent.
pub(crate) fn extract_automation_details(
    details: &Value,
    out: &mut serde_json::Map<String, Value>,
) {
    let non_empty = |v: Option<&Value>| -> Option<String> {
        v.and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let draft_id = non_empty(details.get("draftId"));
    if let Some(did) = &draft_id {
        out.insert("draftId".into(), Value::String(did.clone()));
    }
    if let Some(action) = non_empty(details.get("action")) {
        out.insert("action".into(), Value::String(action));
    } else if draft_id.is_some() {
        out.insert("action".into(), Value::String("propose".to_string()));
    }
    if let Some(schedule_id) =
        non_empty(details.get("scheduleId")).or_else(|| non_empty(details.pointer("/draft/id")))
    {
        out.insert("scheduleId".into(), Value::String(schedule_id));
    }
}

/// Custom transcript entry type written by `extension/vecway-space.ts`.
pub const SPACE_STATE_CUSTOM_TYPE: &str = "ompws-space-state";

/// Extract `vecway_space` proposal metadata (`draftId`, `action`, `spaceId`).
/// Infers `action = "propose"` when `draftId` is present and `action` is missing,
/// and falls back to nested `draft.id` if top-level `spaceId` is absent.
pub(crate) fn extract_space_details(details: &Value, out: &mut serde_json::Map<String, Value>) {
    let non_empty = |v: Option<&Value>| -> Option<String> {
        v.and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let draft_id = non_empty(details.get("draftId"));
    if let Some(did) = &draft_id {
        out.insert("draftId".into(), Value::String(did.clone()));
    }
    if let Some(action) = non_empty(details.get("action")) {
        out.insert("action".into(), Value::String(action));
    } else if draft_id.is_some() {
        out.insert("action".into(), Value::String("propose".to_string()));
    }
    if let Some(space_id) =
        non_empty(details.get("spaceId")).or_else(|| non_empty(details.pointer("/draft/id")))
    {
        out.insert("spaceId".into(), Value::String(space_id));
    }
}

/// Max bytes retained for a single collapsed tool-call argument value (Layer 1).
pub(crate) const ARG_VALUE_MAX_BYTES: usize = 2048;
/// Max bytes retained for any unknown field before Layer 2 guardrail omits it.
pub(crate) const UNKNOWN_FIELD_MAX_BYTES: usize = 4096;
/// Max bytes retained for structured inline UI arg fields (`questions`, `options`, `todos`, `draft`).
const SURFACE_ARG_MAX_BYTES: usize = 16 * 1024;
const TASK_PREVIEW_MAX_CHARS: usize = 160;
const LONG_LABEL_ARG_PREVIEW_CHARS: usize = 240;

pub(crate) fn is_surface_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "ask" | "task" | "agent" | "vecway_automation" | "vecway_space"
    )
}

/// Check whether a JSON value's rough serialized byte footprint exceeds `limit`
/// without allocating a string. Returns the running byte count once exceeded.
pub(crate) fn json_exceeds_bytes(v: &Value, limit: usize) -> Option<usize> {
    fn walk(v: &Value, acc: &mut usize, limit: usize) -> bool {
        match v {
            Value::Null => *acc += 4,
            Value::Bool(b) => *acc += if *b { 4 } else { 5 },
            Value::Number(_) => *acc += 12,
            Value::String(s) => *acc += s.len() + 2,
            Value::Array(items) => {
                *acc += 2;
                for item in items {
                    if *acc > limit || walk(item, acc, limit) {
                        return true;
                    }
                    *acc += 1;
                }
            }
            Value::Object(map) => {
                *acc += 2;
                for (k, val) in map {
                    *acc += k.len() + 4;
                    if *acc > limit || walk(val, acc, limit) {
                        return true;
                    }
                }
            }
        }
        *acc > limit
    }
    let mut acc = 0usize;
    walk(v, &mut acc, limit).then_some(acc)
}

/// Log a once-per-(tool, field) diagnostic warning when Layer 2 omits an
/// oversized unknown field (> 4 KiB). Bounded to 512 unique keys per process.
pub(crate) fn warn_oversized_unknown_field(tool_name: &str, field_key: &str, byte_len: usize) {
    static SEEN: LazyLock<parking_lot::Mutex<HashSet<String>>> =
        LazyLock::new(|| parking_lot::Mutex::new(HashSet::new()));
    let key = format!("{tool_name}:{field_key}");
    let mut guard = SEEN.lock();
    if guard.len() < 512 && guard.insert(key) {
        tracing::warn!(
            tool = tool_name,
            field = field_key,
            bytes = byte_len,
            limit = UNKNOWN_FIELD_MAX_BYTES,
            "omitted oversized unknown tool field"
        );
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> Option<String> {
    let mut iter = s.char_indices();
    if let Some((byte_idx, _)) = iter.nth(max_chars) {
        Some(s[..byte_idx].to_string())
    } else {
        None
    }
}

fn is_known_heavy_arg_key(key: &str) -> bool {
    matches!(
        key,
        "content"
            | "oldText"
            | "newText"
            | "old_str"
            | "new_str"
            | "old_string"
            | "new_string"
            | "edits"
            | "input"
            | "code"
            | "patch"
            | "diff"
            | "body"
            | "data"
            | "text"
            | "prompt"
            | "message"
            | "files"
            | "args"
            | "context"
            | "offset"
            | "limit"
            | "line"
            | "start_line"
            | "end_line"
            | "timeout"
            | "cwd"
            | "env"
            | "replace_all"
            | "append"
            | "overwrite"
            | "recursive"
            | "glob"
            | "include"
            | "exclude"
            | "max_results"
    )
}

fn is_known_ordinary_detail_key(key: &str) -> bool {
    matches!(
        key,
        "diff"
            | "displayContent"
            | "oldText"
            | "newText"
            | "perFileResults"
            | "stdout"
            | "stderr"
            | "output"
            | "content"
            | "lines"
            | "totalLines"
            | "matches"
            | "files"
            | "draftId"
            | "action"
            | "scheduleId"
            | "spaceId"
            | "draft"
            | "truncated"
            | "exitCode"
    )
}

fn is_known_surface_detail_key(tool_name: &str, key: &str) -> bool {
    match tool_name {
        "ask" => matches!(
            key,
            "questions"
                | "answers"
                | "results"
                | "cancelled"
                | "selected"
                | "customText"
                | "summary"
        ),
        "task" | "agent" | "" => matches!(
            key,
            "progress"
                | "results"
                | "questions"
                | "answers"
                | "agent"
                | "status"
                | "sessionFile"
                | "subagents"
                | "summary"
                | "description"
                | "id"
                | "index"
                | "task"
                | "assignment"
        ),
        _ => false,
    }
}

/// Layer 1 + Layer 2 filter for `ToolCall.args`.
/// Keeps only lightweight args needed for the collapsed 1-line label and
/// inline surface cards; strips heavy/unknown fields and reports `args_omitted`.
pub(crate) fn slim_tool_args(tool_name: &str, args: &Value) -> (Value, bool) {
    let Some(map) = args.as_object() else {
        if args.is_null() {
            return (Value::Null, false);
        }
        if let Some(bytes) = json_exceeds_bytes(args, ARG_VALUE_MAX_BYTES) {
            if bytes > UNKNOWN_FIELD_MAX_BYTES {
                warn_oversized_unknown_field(tool_name, "<args>", bytes);
            }
            return (Value::Null, true);
        }
        return (args.clone(), false);
    };

    let lower = tool_name.to_ascii_lowercase();
    let is_ask = lower == "ask";
    let is_todo = matches!(lower.as_str(), "todo" | "todo_write" | "todowrite");
    let is_vecway_surface = matches!(lower.as_str(), "vecway_automation" | "vecway_space");

    let mut out = serde_json::Map::new();
    let mut omitted = false;

    for (k, v) in map {
        let key = k.as_str();
        if key == "input" {
            if let Some(input) = v.as_str() {
                static HEADER: LazyLock<regex::Regex> = LazyLock::new(|| {
                    regex::Regex::new(r"^\[(.+)#[0-9A-Za-z]{2,8}\][ \t]*$").unwrap()
                });
                let mut paths = Vec::new();
                for line in input.lines() {
                    if let Some(header) = HEADER.captures(line) {
                        let path = &header[1];
                        if !paths.iter().any(|p: &Value| p.as_str() == Some(path)) {
                            paths.push(Value::String(path.to_owned()));
                            if paths.len() == 64 {
                                break;
                            }
                        }
                    }
                }
                if !paths.is_empty() && !out.contains_key("paths") {
                    out.insert("paths".into(), Value::Array(paths));
                }
            }
            omitted = true;
            continue;
        }

        if matches!(lower.as_str(), "task" | "agent") && key == "tasks" {
            if let Value::Array(items) = v {
                let mut tasks = Vec::with_capacity(items.len());
                for item in items {
                    let Some(fields) = item.as_object() else {
                        omitted = true;
                        continue;
                    };
                    let mut task = serde_json::Map::new();
                    for (field, value) in fields {
                        let preview_chars = match field.as_str() {
                            "task" => TASK_PREVIEW_MAX_CHARS,
                            "id" | "name" | "agent" | "description" | "solutionSpace" => {
                                LONG_LABEL_ARG_PREVIEW_CHARS
                            }
                            _ => {
                                omitted = true;
                                if !is_known_heavy_arg_key(field) {
                                    if let Some(bytes) =
                                        json_exceeds_bytes(value, UNKNOWN_FIELD_MAX_BYTES)
                                    {
                                        warn_oversized_unknown_field(tool_name, field, bytes);
                                    }
                                }
                                continue;
                            }
                        };
                        let too_large = json_exceeds_bytes(value, ARG_VALUE_MAX_BYTES).is_some();
                        if let Some(text) = value.as_str() {
                            if field == "task" || too_large {
                                if let Some(preview) = truncate_chars(text, preview_chars) {
                                    task.insert(field.clone(), Value::String(preview));
                                    omitted = true;
                                    continue;
                                }
                            }
                        }
                        if too_large {
                            omitted = true;
                        } else {
                            task.insert(field.clone(), value.clone());
                        }
                    }
                    tasks.push(Value::Object(task));
                }
                out.insert(k.clone(), Value::Array(tasks));
                continue;
            }
        }

        if key == "task" {
            if let Some(s) = v.as_str() {
                if let Some(short) = truncate_chars(s, TASK_PREVIEW_MAX_CHARS) {
                    out.insert(k.clone(), Value::String(short));
                    omitted = true;
                } else {
                    out.insert(k.clone(), v.clone());
                }
            } else if json_exceeds_bytes(v, ARG_VALUE_MAX_BYTES).is_some() {
                omitted = true;
            } else {
                out.insert(k.clone(), v.clone());
            }
            continue;
        }

        let is_surface_arg = (is_ask && matches!(key, "questions" | "options"))
            || (is_todo && key == "todos")
            || (is_vecway_surface && matches!(key, "action" | "draft"));

        if is_surface_arg {
            if let Some(bytes) = json_exceeds_bytes(v, SURFACE_ARG_MAX_BYTES) {
                warn_oversized_unknown_field(tool_name, key, bytes);
                omitted = true;
            } else {
                out.insert(k.clone(), v.clone());
            }
            continue;
        }

        let is_label_key = matches!(
            key,
            "path"
                | "file"
                | "filePath"
                | "target_file"
                | "paths"
                | "command"
                | "cmd"
                | "pattern"
                | "query"
                | "q"
                | "regex"
                | "search_query"
                | "dir"
                | "folder"
                | "directory"
                | "root"
                | "url"
                | "uri"
                | "description"
                | "agent"
                | "name"
                | "i"
        );

        if is_label_key {
            if json_exceeds_bytes(v, ARG_VALUE_MAX_BYTES).is_some() {
                if let Some(s) = v.as_str() {
                    let preview = truncate_chars(s, LONG_LABEL_ARG_PREVIEW_CHARS)
                        .unwrap_or_else(|| s.to_string());
                    out.insert(k.clone(), Value::String(preview));
                }
                omitted = true;
            } else {
                out.insert(k.clone(), v.clone());
            }
            continue;
        }

        // Non-allowlisted arg key: strip it and apply Layer 2 guardrail if unknown & > 4 KiB.
        omitted = true;
        if !is_known_heavy_arg_key(key) {
            if let Some(bytes) = json_exceeds_bytes(v, UNKNOWN_FIELD_MAX_BYTES) {
                warn_oversized_unknown_field(tool_name, key, bytes);
            }
        }
    }

    (Value::Object(out), omitted)
}

/// Count added (`+`, not `+++`) and deleted (`-`, not `---`) lines in a diff
/// string (supports both unified git diff and OMP's `+40|line` format).
pub(crate) fn count_diff_lines(diff: &str) -> (Option<u32>, Option<u32>) {
    let mut adds = 0u32;
    let mut dels = 0u32;
    for line in diff.lines() {
        if line.starts_with('+') && !line.starts_with("+++") {
            adds = adds.saturating_add(1);
        } else if line.starts_with('-') && !line.starts_with("---") {
            dels = dels.saturating_add(1);
        }
    }
    if adds == 0 && dels == 0 {
        (None, None)
    } else {
        (Some(adds), Some(dels))
    }
}

/// Application-owned metadata emitted after a tool restores a privacy placeholder.
pub(crate) const PRIVACY_RESTORED_DETAIL: &str = "vecwayPrivacyRestored";

pub(crate) fn extract_privacy_restored_detail(
    details: &Value,
    out: &mut serde_json::Map<String, Value>,
) {
    if details
        .get(PRIVACY_RESTORED_DETAIL)
        .and_then(Value::as_bool)
        == Some(true)
    {
        out.insert(PRIVACY_RESTORED_DETAIL.into(), Value::Bool(true));
    }
}

/// Apply Layer 2 guardrail to surface tool `details` (`ask`, `task`, `agent`):
/// retain known fields and small extras, but drop any unknown field > 4 KiB
/// with a once-per-key warning. Returns `(guarded_details, omitted_any)`.
pub(crate) fn guard_surface_details(tool_name: &str, details: &Value) -> (Option<Value>, bool) {
    surface_details_with_mode(tool_name, details, true)
}

fn surface_details_with_mode(
    tool_name: &str,
    details: &Value,
    compact: bool,
) -> (Option<Value>, bool) {
    let Some(map) = details.as_object() else {
        if compact {
            if let Some(bytes) = json_exceeds_bytes(details, UNKNOWN_FIELD_MAX_BYTES) {
                warn_oversized_unknown_field(tool_name, "<details>", bytes);
                return (None, true);
            }
        }
        return (Some(details.clone()), false);
    };
    let mut out = serde_json::Map::with_capacity(map.len());
    let mut omitted = false;
    for (k, v) in map {
        if compact && !is_known_surface_detail_key(tool_name, k) {
            if let Some(bytes) = json_exceeds_bytes(v, UNKNOWN_FIELD_MAX_BYTES) {
                warn_oversized_unknown_field(tool_name, k, bytes);
                omitted = true;
                continue;
            }
        }
        if k == PRIVACY_RESTORED_DETAIL && v.as_bool() != Some(true) {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    (
        (!compact || !out.is_empty()).then_some(Value::Object(out)),
        omitted,
    )
}

/// Scan ordinary tool `details` for unknown oversized fields (> 4 KiB) so
/// future OMP schema additions are surfaced via Layer 2 diagnostics.
pub(crate) fn warn_unknown_oversized_details(tool_name: &str, details: &Value) -> bool {
    let Some(map) = details.as_object() else {
        if let Some(bytes) = json_exceeds_bytes(details, UNKNOWN_FIELD_MAX_BYTES) {
            warn_oversized_unknown_field(tool_name, "<details>", bytes);
            return true;
        }
        return false;
    };
    let mut found = false;
    for (k, v) in map {
        if !is_known_ordinary_detail_key(k) && !(tool_name == "todo" && k == "phases") {
            if let Some(bytes) = json_exceeds_bytes(v, UNKNOWN_FIELD_MAX_BYTES) {
                warn_oversized_unknown_field(tool_name, k, bytes);
                found = true;
            }
        }
    }
    found
}

/// Layer 1 + Layer 2 filter for `ToolResultInfo.details`.
/// Returns `(slimmed_details, omitted_unknown_oversized_field)`.
pub(crate) fn slim_details(tool_name: &str, details: Option<&Value>) -> (Option<Value>, bool) {
    slim_details_with_mode(tool_name, details, true)
}

/// Legacy details slimming (keeps `details.diff` for ordinary tools while
/// dropping redundant `displayContent`/`oldText`/`newText`/`perFileResults`).
pub(crate) fn slim_details_legacy(tool_name: &str, details: Option<&Value>) -> Option<Value> {
    slim_details_with_mode(tool_name, details, false).0
}

fn slim_details_with_mode(
    tool_name: &str,
    details: Option<&Value>,
    compact: bool,
) -> (Option<Value>, bool) {
    let Some(details) = details else {
        return (None, false);
    };
    if matches!(tool_name, "task" | "agent" | "ask") {
        return surface_details_with_mode(tool_name, details, compact);
    }
    let unknown_oversized = if compact {
        warn_unknown_oversized_details(tool_name, details)
    } else {
        false
    };
    let mut out = serde_json::Map::new();
    extract_privacy_restored_detail(details, &mut out);
    if !compact {
        if let Some(diff) = details.get("diff").filter(|d| d.is_string()) {
            out.insert("diff".into(), diff.clone());
        }
    }
    let has_draft_id = details
        .get("draftId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if tool_name == "todo" {
        if let Some(phases) = todo_phases(details) {
            out.insert("phases".into(), phases);
        }
    } else if tool_name == "vecway_space" {
        extract_space_details(details, &mut out);
    } else if tool_name == "vecway_automation" || has_draft_id {
        extract_automation_details(details, &mut out);
    }
    (
        (!out.is_empty()).then_some(Value::Object(out)),
        unknown_oversized,
    )
}

#[cfg(test)]
pub fn normalize_lines(bytes: &[u8]) -> Vec<TranscriptItem> {
    bytes
        .split(|b| *b == b'\n')
        .filter(|l| !l.is_empty())
        .filter_map(|l| serde_json::from_slice::<Value>(l).ok())
        .filter_map(|v| normalize_entry(&v))
        .collect()
}

/// Normalize display content while retaining hidden entries that link the tree.
pub fn normalize_entry(v: &Value) -> Option<TranscriptItem> {
    normalize_entry_with_mode(v, true)
}

fn normalize_entry_with_mode(v: &Value, compact: bool) -> Option<TranscriptItem> {
    let mut item = TranscriptItem {
        id: s(v, "id"),
        parent_id: v
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::to_string),
        ts: s(v, "timestamp"),
        ..Default::default()
    };
    match v.get("type").and_then(Value::as_str)? {
        "message" => normalize_message(v.get("message")?, &mut item, compact),
        "custom" if v.get("customType").and_then(Value::as_str) == Some("user_todo_edit") => {
            item.kind = TranscriptKind::Custom;
            item.hidden = true;
            item.todo_phases = v.get("data").and_then(todo_phases).map(Box::new);
        }
        "custom_message" => {
            // A user-invoked skill (`/skill:x args`) starts its own turn. Kept as
            // a generic custom item it would be folded into the previous turn as
            // a notice, hiding that turn's real answer behind the skill's reply.
            let skill_prompt = (v.get("customType").and_then(Value::as_str)
                == Some("skill-prompt")
                && v.get("display").and_then(Value::as_bool) == Some(true))
            .then(|| v.pointer("/details/prompt").and_then(Value::as_str))
            .flatten();
            if let Some(prompt) = skill_prompt {
                item.kind = TranscriptKind::User;
                item.text = Some(prompt.to_string());
            } else {
                item.kind = TranscriptKind::Custom;
                item.text = opt(content_text(v.get("content")));
                item.hidden = v.get("display").and_then(Value::as_bool) != Some(true);
            }
        }
        "compaction" => {
            item.kind = TranscriptKind::Compaction;
            item.text = v.get("summary").and_then(Value::as_str).map(str::to_string);
            item.first_kept_entry_id = v
                .get("firstKeptEntryId")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        "branch_summary" => {
            item.kind = TranscriptKind::BranchSummary;
            item.text = v.get("summary").and_then(Value::as_str).map(str::to_string);
        }
        "model_change" => {
            item.kind = TranscriptKind::ModelChange;
            item.model = v.get("model").and_then(Value::as_str).map(str::to_string);
        }
        _ if !item.id.is_empty()
            && v.get("parentId")
                .is_some_and(|parent| parent.is_null() || parent.is_string()) =>
        {
            // Metadata is still an ancestor of later messages. Dropping it
            // breaks root-to-leaf filtering and can hide an entire side chat.
            // Retain only its identity/link; never expose the opaque payload.
            item.kind = TranscriptKind::Custom;
            item.hidden = true;
        }
        _ => return None,
    }
    Some(item)
}

fn normalize_message(msg: &Value, item: &mut TranscriptItem, compact: bool) {
    let role = msg.get("role").and_then(Value::as_str).unwrap_or_default();
    match role {
        "user" => {
            if msg.get("toolCallId").is_some() || msg.get("toolName").is_some() {
                normalize_tool_result(msg, item, compact);
            } else {
                item.kind = TranscriptKind::User;
                item.user_submitted_at = msg.get("timestamp").and_then(Value::as_i64);
                let raw = content_text(msg.get("content"));
                let clean = super::parse::strip_system_reminders(&raw);
                item.images = super::parse::parse_images(msg.get("content"));
                // Hidden only when there is nothing to show: a message whose
                // only content is an image keeps its text empty but must stay
                // visible (the UI renders the attachments).
                item.hidden = user_text_hidden(&raw, clean, !item.images.is_empty());
                item.text = if clean.len() == raw.len() {
                    opt(raw)
                } else {
                    opt(clean.to_owned())
                };
            }
        }
        "developer" => {
            item.kind = TranscriptKind::System;
            item.text = opt(content_text(msg.get("content")));
            item.hidden = true;
        }
        "assistant" => {
            item.kind = TranscriptKind::Assistant;
            let mut texts = Vec::new();
            let mut thinking = Vec::new();
            let blocks = msg
                .get("content")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            // Only narrated responses expose ordered parts. Borrow prose from
            // the parsed row until we know which display strings are needed.
            let keep_parts = blocks.iter().any(|block| {
                block["narration"] == true
                    && match block["type"].as_str() {
                        Some(kind @ ("text" | "thinking")) => block[kind]
                            .as_str()
                            .is_some_and(|text| !text.trim().is_empty()),
                        _ => false,
                    }
            });
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some(kind @ ("text" | "thinking")) => {
                        let text = block[kind].as_str().unwrap_or_default();
                        if text.trim().is_empty() {
                            continue;
                        }
                        let narration = block["narration"] == true;
                        if kind == "text" || narration {
                            texts.push(text);
                        } else {
                            thinking.push(text);
                        }
                        if keep_parts {
                            let text = text.to_owned();
                            item.assistant_parts.push(if narration {
                                AssistantContentPart::Narration { text }
                            } else if kind == "text" {
                                AssistantContentPart::Text { text }
                            } else {
                                AssistantContentPart::Thinking { text }
                            });
                        }
                    }
                    Some("toolCall") => {
                        let id = s(block, "id");
                        if keep_parts && !id.is_empty() {
                            item.assistant_parts
                                .push(AssistantContentPart::Tool { id: id.clone() });
                        }
                        let name = s(block, "name");
                        let raw_args = block.get("arguments").unwrap_or(&Value::Null);
                        let intent = block
                            .get("intent")
                            .and_then(Value::as_str)
                            .or_else(|| raw_args.get("i").and_then(Value::as_str))
                            .map(str::to_string);
                        let (args, args_omitted) = if compact {
                            slim_tool_args(&name, raw_args)
                        } else {
                            (raw_args.clone(), false)
                        };
                        item.tool_calls.push(ToolCall {
                            id,
                            name,
                            args,
                            intent,
                            args_omitted,
                        });
                    }
                    _ => {}
                }
            }
            let error_message = msg
                .get("errorMessage")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            item.text = match texts.as_slice() {
                [] => error_message
                    .as_deref()
                    .map(super::parse::strip_image_markers),
                [text] => Some(super::parse::strip_image_markers(text)),
                _ => Some(super::parse::strip_image_markers(&texts.join("\n\n"))),
            }
            .filter(|t| !t.is_empty());
            item.thinking = opt(thinking.join("\n\n"));
            item.usage = msg.get("usage").map(parse_usage);
            item.model = msg.get("model").and_then(Value::as_str).map(str::to_string);
            item.stop_reason = msg
                .get("stopReason")
                .and_then(Value::as_str)
                .map(str::to_string);
            item.error_message = error_message;
            item.duration = num_u64(msg.get("duration"));
            item.ttft = num_u64(msg.get("ttft"));
            item.completed_at = num_i64(msg.get("completedAt"));
        }
        "toolResult" => normalize_tool_result(msg, item, compact),
        "bashExecution" | "pythonExecution" => {
            item.kind = TranscriptKind::Bash;
            let cmd = msg
                .get("command")
                .or_else(|| msg.get("code"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            let output = msg
                .get("output")
                .and_then(Value::as_str)
                .unwrap_or_default();
            item.text = Some(format!("$ {cmd}\n{output}"));
        }
        "custom" | "hookMessage" | "fileMention" => {
            item.kind = TranscriptKind::Custom;
            item.text = opt(content_text(msg.get("content")));
            item.hidden = msg.get("display").and_then(Value::as_bool) == Some(false);
        }
        "branchSummary" => {
            item.kind = TranscriptKind::BranchSummary;
            item.text = msg
                .get("summary")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        "compactionSummary" => {
            item.kind = TranscriptKind::Compaction;
            item.text = msg
                .get("summary")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        _ => {
            item.kind = TranscriptKind::Unknown;
            item.text = opt(content_text(msg.get("content")));
        }
    }
}

fn normalize_tool_result(msg: &Value, item: &mut TranscriptItem, compact: bool) {
    let tool_name = s(msg, "toolName");
    let content = msg.get("content");
    let raw_details = msg.get("details");
    let raw_diff = raw_details
        .and_then(|d| d.get("diff"))
        .and_then(Value::as_str);
    let (diff_adds, diff_dels) = raw_diff.map_or((None, None), count_diff_lines);
    let (details, unknown_oversized) = slim_details_with_mode(&tool_name, raw_details, compact);
    let keep_full = !compact || is_surface_tool(&tool_name);
    let text = if keep_full {
        content_text(content)
    } else {
        String::new()
    };
    let text_chars = if keep_full {
        text.chars().count() as u64
    } else {
        super::parse::content_text_chars(content)
    };

    let (images, image_count, body_omitted) = if keep_full {
        let images = tool_output_images(content);
        let image_count = (!images.is_empty()).then_some(images.len() as u32);
        (images, image_count, compact && unknown_oversized)
    } else {
        let img_count = count_tool_output_images(content);
        let image_count = (img_count > 0).then_some(img_count);
        let omitted = text_chars > 0 || raw_diff.is_some() || img_count > 0 || unknown_oversized;
        (Vec::new(), image_count, omitted)
    };

    item.kind = TranscriptKind::ToolResult;
    item.tool_result = Some(ToolResultInfo {
        tool_call_id: s(msg, "toolCallId"),
        tool_name,
        text,
        is_error: msg.get("isError").and_then(Value::as_bool).unwrap_or(false),
        details,
        images,
        body_omitted,
        text_chars: Some(text_chars),
        diff_adds,
        diff_dels,
        image_count,
    });
}

const MAX_TOOL_OUTPUT_IMAGES: usize = 32;
const MAX_INLINE_TOOL_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

/// Zero-allocation count of valid tool output images matching `tool_output_images`.
pub(crate) fn count_tool_output_images(content: Option<&Value>) -> u32 {
    content
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| {
            if block.get("type").and_then(Value::as_str) != Some("image") {
                return false;
            }
            let Some(mime) = block.get("mimeType").and_then(Value::as_str) else {
                return false;
            };
            if !matches!(
                mime,
                "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp"
            ) {
                return false;
            }
            let Some(data) = block.get("data").and_then(Value::as_str) else {
                return false;
            };
            if let Some(hash) = data.strip_prefix("blob:sha256:") {
                hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            } else {
                valid_tool_image_base64(data)
            }
        })
        .take(MAX_TOOL_OUTPUT_IMAGES)
        .count() as u32
}

pub(crate) fn tool_output_images(content: Option<&Value>) -> Vec<ToolOutputImage> {
    let mut remaining_inline_bytes = MAX_INLINE_TOOL_OUTPUT_BYTES;
    content
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|block| {
            if block.get("type").and_then(Value::as_str) != Some("image") {
                return None;
            }
            let mime_type = match block.get("mimeType").and_then(Value::as_str)? {
                "image/png" => "image/png",
                "image/jpeg" | "image/jpg" => "image/jpeg",
                "image/gif" => "image/gif",
                "image/webp" => "image/webp",
                _ => return None,
            };
            let data = block.get("data").and_then(Value::as_str)?;
            if let Some(hash) = data.strip_prefix("blob:sha256:") {
                if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                {
                    return None;
                }
                return Some(ToolOutputImage {
                    mime_type: mime_type.into(),
                    path: resolve_blob_path(hash),
                    data: None,
                });
            }
            if !valid_tool_image_base64(data) {
                return None;
            }
            let data = remaining_inline_bytes
                .checked_sub(data.len())
                .map(|remaining| {
                    remaining_inline_bytes = remaining;
                    data.to_owned()
                });
            Some(ToolOutputImage {
                mime_type: mime_type.into(),
                path: None,
                data,
            })
        })
        .take(MAX_TOOL_OUTPUT_IMAGES)
        .collect()
}

fn valid_tool_image_base64(data: &str) -> bool {
    if data.is_empty() || data.len() % 4 != 0 {
        return false;
    }
    let payload = data.trim_end_matches('=');
    let padding = data.len() - payload.len();
    // Padded encodings must also have zero bits in the last unused positions.
    let valid_padding = match padding {
        0 => true,
        1 => payload.ends_with(|c| "AEIMQUYcgkosw048".contains(c)),
        2 => payload.ends_with(|c| "AQgw".contains(c)),
        _ => false,
    };
    valid_padding
        && payload
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

pub fn parse_usage(u: &Value) -> Usage {
    let n = |k: &str| u.get(k).and_then(Value::as_u64);
    let mut usage = Usage {
        input: n("input"),
        output: n("output"),
        cache_read: n("cacheRead"),
        cache_write: n("cacheWrite"),
        total_tokens: n("totalTokens"),
        cost: u
            .pointer("/cost/total")
            .and_then(Value::as_f64)
            .or_else(|| u.get("cost").and_then(Value::as_f64)),
    };
    if usage.total_tokens.is_none() {
        usage.total_tokens = usage
            .input
            .zip(usage.output)
            .zip(usage.cache_read)
            .zip(usage.cache_write)
            .and_then(|(((input, output), read), write)| {
                input
                    .checked_add(output)?
                    .checked_add(read)?
                    .checked_add(write)
            });
    }
    usage
}

/// Non-negative JSON number as u64; accepts integer or float spelling and
/// rejects anything else (negatives included, where the cast would wrap).
fn num_u64(v: Option<&Value>) -> Option<u64> {
    let n = v?.as_f64()?;
    (n >= 0.0 && n <= u64::MAX as f64).then_some(n as u64)
}

/// Epoch-ms JSON number as i64 (accepts integer or float spelling).
fn num_i64(v: Option<&Value>) -> Option<i64> {
    let n = v?.as_f64()?;
    (n >= i64::MIN as f64 && n <= i64::MAX as f64).then_some(n as i64)
}

/// Sum assistant `usage` over the whole transcript: (total tokens, cost).
pub fn sum_usage(path: &Path) -> std::io::Result<(Option<u64>, Option<f64>)> {
    let reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let (mut tokens, mut cost) = (Some(0u64), Some(0f64));
    for line in reader.split(b'\n') {
        let line = line?;
        if !contains(&line, b"\"assistant\"") {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        if v.pointer("/message/role").and_then(Value::as_str) == Some("assistant") {
            let u = v
                .pointer("/message/usage")
                .map(parse_usage)
                .unwrap_or_default();
            tokens = tokens
                .zip(u.total_tokens)
                .and_then(|(a, b)| a.checked_add(b));
            cost = cost.zip(u.cost).map(|(a, b)| a + b);
        }
    }
    Ok((tokens, cost))
}

/// Last thinking level, context size and persisted plan state in the transcript.
/// File order is treated as chronological; side branches are not distinguished.
pub fn session_snapshot(path: &Path) -> std::io::Result<SessionSnapshot> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let mut snap = SessionSnapshot::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        let complete = line.last() == Some(&b'\n');
        // Cheap prefilter before JSON parsing.
        let level = contains(&line, b"\"thinking_level_change\"");
        let compaction = contains(&line, b"\"compaction\"");
        let usage = contains(&line, b"\"usage\"") && contains(&line, b"\"assistant\"");
        let plan = complete
            && contains(&line, b"\"customType\"")
            && contains(&line, b"\"ompws-plan-state\"");
        let automation = complete
            && contains(&line, b"\"customType\"")
            && (contains(&line, b"\"ompws-automation-state\"")
                || contains(&line, b"\"ompws-automation-draft\""));
        let space = complete
            && contains(&line, b"\"customType\"")
            && contains(&line, b"\"ompws-space-state\"");
        if !(level || compaction || usage || plan || automation || space) {
            continue;
        }
        let Ok(mut v) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        match v.get("type").and_then(Value::as_str) {
            Some("thinking_level_change") => {
                let l = v
                    .get("configured")
                    .and_then(Value::as_str)
                    .or_else(|| v.get("thinkingLevel").and_then(Value::as_str));
                if let Some(l) = l.filter(|l| !l.is_empty()) {
                    snap.thinking_level = Some(l.to_string());
                }
            }
            // The pre-compaction request size no longer describes the context.
            Some("compaction") => snap.context_tokens = None,
            Some("message") => {
                if v.pointer("/message/role").and_then(Value::as_str) != Some("assistant") {
                    continue;
                }
                if matches!(
                    v.pointer("/message/stopReason").and_then(Value::as_str),
                    Some("aborted" | "error")
                ) {
                    continue;
                }
                if let Some(usage) = v.pointer("/message/usage") {
                    let measured = usage.get("contextTokens").and_then(Value::as_u64);
                    let prompt = measured.or_else(|| {
                        let billable = parse_usage(usage);
                        billable
                            .input
                            .zip(billable.cache_read)
                            .zip(billable.cache_write)
                            .and_then(|((input, read), write)| {
                                input.checked_add(read)?.checked_add(write)
                            })
                    });
                    if let Some(prompt) = prompt.filter(|tokens| *tokens > 0) {
                        let anchor = v
                            .pointer("/message/contextSnapshot/promptTokens")
                            .and_then(Value::as_u64);
                        let removed = v
                            .pointer("/message/contextSnapshot/historyRewriteTokensRemoved")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        snap.context_tokens =
                            Some(anchor.unwrap_or(prompt).saturating_sub(removed));
                    }
                }
            }
            Some("custom")
                if complete
                    && v.get("customType").and_then(Value::as_str) == Some("ompws-plan-state") =>
            {
                if let Some(data) = v.get_mut("data").filter(|data| data.is_object()) {
                    snap.plan_state = Some(data.take());
                }
            }
            Some("custom")
                if complete
                    && matches!(
                        v.get("customType").and_then(Value::as_str),
                        Some("ompws-automation-state" | "ompws-automation-draft")
                    ) =>
            {
                if let Some(data) = v.get_mut("data").filter(|data| data.is_object()) {
                    snap.automation_state = Some(data.take());
                }
            }
            Some("custom")
                if complete
                    && v.get("customType").and_then(Value::as_str)
                        == Some(SPACE_STATE_CUSTOM_TYPE) =>
            {
                if let Some(data) = extract_space_state_from_entry(&mut v) {
                    snap.space_state = Some(data);
                }
            }
            _ => {}
        }
    }
    Ok(snap)
}

/// Extract the JSON payload from an `ompws-space-state` custom transcript entry.
pub fn extract_space_state_from_entry(v: &mut Value) -> Option<Value> {
    if v.get("type").and_then(Value::as_str) != Some("custom") {
        return None;
    }
    if v.get("customType").and_then(Value::as_str) != Some(SPACE_STATE_CUSTOM_TYPE) {
        return None;
    }
    v.get_mut("data")
        .filter(|data| data.is_object())
        .map(Value::take)
}

/// Layer 3 on-demand fetch: stream the JSONL transcript line-by-line (no full-file
/// buffering) and return the un-filtered `ToolDetail` (full args, output text,
/// details including diff, and images) for `tool_call_id`.
pub fn read_tool_detail(path: &Path, tool_call_id: &str) -> std::io::Result<Option<ToolDetail>> {
    if tool_call_id.is_empty() {
        return Ok(None);
    }
    let f = File::open(path)?;
    let mut reader = BufReader::with_capacity(256 * 1024, f);
    let needle = tool_call_id.as_bytes();
    let mut line = Vec::new();

    let mut found_call = false;
    let mut found_result = false;
    let mut detail = ToolDetail {
        tool_call_id: tool_call_id.to_string(),
        ..Default::default()
    };

    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        let trimmed = if line.last() == Some(&b'\n') {
            &line[..n - 1]
        } else {
            &line[..n]
        };
        if trimmed.is_empty() || !contains(trimmed, needle) {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(trimmed) else {
            continue;
        };
        if v.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let Some(msg) = v.get("message") else {
            continue;
        };
        let role = msg.get("role").and_then(Value::as_str).unwrap_or_default();
        if role == "assistant" && !found_call {
            for block in msg
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if block.get("type").and_then(Value::as_str) == Some("toolCall")
                    && block.get("id").and_then(Value::as_str) == Some(tool_call_id)
                {
                    if detail.tool_name.is_empty() {
                        detail.tool_name = s(block, "name");
                    }
                    detail.args = block.get("arguments").cloned();
                    found_call = true;
                    break;
                }
            }
        } else if (role == "toolResult"
            || (role == "user"
                && (msg.get("toolCallId").is_some() || msg.get("toolName").is_some())))
            && msg.get("toolCallId").and_then(Value::as_str) == Some(tool_call_id)
        {
            let name = s(msg, "toolName");
            if !name.is_empty() {
                detail.tool_name = name;
            }
            let content = msg.get("content");
            detail.text = content_text(content);
            detail.is_error = msg.get("isError").and_then(Value::as_bool).unwrap_or(false);
            detail.details = msg.get("details").cloned();
            detail.images = tool_output_images(content);
            found_result = true;
        }
        if found_call && found_result {
            break;
        }
    }

    if found_call || found_result {
        Ok(Some(detail))
    } else {
        Ok(None)
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

fn s(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn opt(s: String) -> Option<String> {
    (!s.trim().is_empty()).then_some(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use WindowOpenMode::{FastTail, Regular, ReuseIfUnchanged};

    struct WindowFixture(std::path::PathBuf);

    impl WindowFixture {
        fn new(entries: &[Value]) -> Self {
            let path =
                std::env::temp_dir().join(format!("vecway-window-{}.jsonl", uuid::Uuid::new_v4()));
            let fixture = Self(path);
            fixture.write(entries);
            fixture
        }

        fn write(&self, entries: &[Value]) {
            let mut f = std::io::BufWriter::new(File::create(&self.0).unwrap());
            writeln!(f, r#"{{"type":"session","id":"s"}}"#).unwrap();
            for entry in entries {
                writeln!(f, "{entry}").unwrap();
            }
            f.flush().unwrap();
        }

        fn append(&self, bytes: &[u8]) {
            std::fs::OpenOptions::new()
                .append(true)
                .open(&self.0)
                .unwrap()
                .write_all(bytes)
                .unwrap();
        }

        fn window(
            &self,
            before: Option<&TranscriptWindowCursor>,
            known: Option<&TranscriptWindowSnapshot>,
        ) -> TranscriptWindowPage {
            read_window(&self.0, "s", before, known).unwrap()
        }
    }

    impl Drop for WindowFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn window_entry(index: usize, body: &str) -> Value {
        serde_json::json!({
            "type": "message",
            "id": format!("entry-{index}"),
            "parentId": index.checked_sub(1).map(|n| format!("entry-{n}")),
            "timestamp": "2026-01-01T00:01:00.000Z",
            "message": {"role": "user", "content": [{"type":"text", "text":body}]},
        })
    }

    #[test]
    fn todo_snapshot_survives_pagination_edits_and_clearing_without_tool_bodies() {
        let phases = serde_json::json!([{"name":"Ship","tasks":[
            {"content":"Release","status":"in_progress"}
        ]}]);
        let mut result = window_entry(0, "");
        result["message"] = serde_json::json!({
            "role":"toolResult", "toolCallId":"c", "toolName":"todo",
            "content":[{"type":"text", "text":"full summary"}],
            "details":{"phases":phases, "op":"init"}
        });
        result["message"]["details"]["phases"][0]["tasks"][0]["notes"] =
            serde_json::json!(["a".repeat(WINDOW_PROJECTION_BUFFER + 1)]);
        let details = &result["message"]["details"];
        let expected = serde_json::json!({"phases":phases});
        assert_eq!(
            slim_details("todo", Some(details)),
            (Some(expected.clone()), false)
        );
        let tool = normalize_entry(&result).unwrap().tool_result.unwrap();
        assert_eq!(tool.details, Some(expected));
        assert!(tool.text.is_empty());

        let mut failed = window_entry(1, "");
        failed["message"] = serde_json::json!({"role":"toolResult", "toolName":"todo",
            "isError":true, "details":{"phases":[]}});
        let mut view = window_entry(2, "");
        view["message"] = serde_json::json!({"role":"toolResult", "toolName":"todo",
            "details":{"op":"view", "phases":[]}});
        let fixture = WindowFixture::new(&[result, failed, view, window_entry(3, "latest")]);
        let latest = || {
            read_window_with_options(&fixture.0, "s", None, None, None, Some(1), Regular).unwrap()
        };
        let page = latest();
        assert_eq!(page.items[0].id, "entry-3");
        assert!(page.older_cursor.is_some());
        let snapshots = |page: TranscriptWindowPage| {
            page.stats_items
                .unwrap()
                .into_iter()
                .filter_map(|s| s.todo_phases.map(|phases| (s.id, *phases)))
                .collect::<Vec<_>>()
        };
        assert_eq!(snapshots(page), vec![("entry-0".to_string(), phases)]);

        let edit = serde_json::json!({"type":"custom", "customType":"user_todo_edit",
            "id":"edit", "parentId":"entry-3", "data":{"phases":[]}});
        fixture.append(format!("{edit}\n").as_bytes());
        let page = latest();
        assert!(page.items[0].hidden);
        assert_eq!(
            page.items[0].todo_phases.as_deref(),
            Some(&serde_json::json!([]))
        );
        assert_eq!(
            snapshots(page),
            vec![("edit".to_string(), serde_json::json!([]))]
        );
    }

    #[test]
    fn deleted_transcript_is_a_read_error_not_an_empty_window() {
        let fixture = WindowFixture::new(&[window_entry(0, "existing message")]);
        let page = fixture.window(None, None);
        let delta = TranscriptWindowDelta {
            offset: page.next_offset,
            tail_id: page.tail_id,
        };
        std::fs::remove_file(&fixture.0).unwrap();
        assert_eq!(
            read_window(&fixture.0, "s", None, page.snapshot.as_ref())
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::NotFound
        );
        assert_eq!(
            read_window_delta(&fixture.0, "s", &delta)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::NotFound
        );
    }

    #[test]
    fn window_pages_keep_physical_order_and_full_totals_on_append() {
        let rows = (0..601)
            .map(|index| window_entry(index, "one ordinary prompt"))
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);
        let first = fixture.window(None, None);
        assert!(!first.requires_full);
        assert!(!first.reset);
        assert_eq!(first.items.len(), WINDOW_ROWS);
        assert_eq!(first.items.first().unwrap().id, "entry-351");
        assert_eq!(first.items.last().unwrap().id, "entry-600");
        assert_eq!(first.tail_id.as_deref(), Some("entry-600"));
        assert_eq!(first.stats_items.unwrap().len(), 601);

        let new_row = window_entry(601, "last complete row").to_string();
        fixture.append(new_row.as_bytes());
        let partial = fixture.window(None, first.snapshot.as_ref());
        assert!(!partial.reset);
        assert_eq!(partial.next_offset, first.next_offset);
        fixture.append(b"\n");
        let appended = fixture.window(None, first.snapshot.as_ref());
        assert!(!appended.reset);
        assert_eq!(appended.items.last().unwrap().id, "entry-601");
        assert_eq!(appended.stats_items.unwrap().len(), 602);

        let second = fixture.window(first.older_cursor.as_ref(), None);
        assert!(!second.reset);
        assert!(!second.requires_full);
        assert_eq!(second.items.len(), WINDOW_ROWS);
        assert_eq!(second.items.first().unwrap().id, "entry-101");
        assert_eq!(second.items.last().unwrap().id, "entry-350");
        assert_eq!(second.next_offset, first.next_offset);
        assert!(second.stats_items.is_none());
        let third = fixture.window(second.older_cursor.as_ref(), None);
        assert!(!third.reset);
        assert_eq!(third.items.first().unwrap().id, "entry-0");
        assert_eq!(third.items.last().unwrap().id, "entry-100");
        assert!(third.older_cursor.is_none());
    }

    #[test]
    fn window_reduces_first_open_payload_for_long_chat() {
        let prompt = "A concrete request to review the open work. ".repeat(28);
        let reply = "I checked the change and its regression coverage. ".repeat(42);
        let thinking = "Check ownership, inputs, and the existing behavior. ".repeat(15);
        let rows = (0..5000)
            .map(|index| {
                let mut row = window_entry(index, &prompt);
                if index % 2 == 1 {
                    row["message"] = serde_json::json!({
                        "role": "assistant",
                        "content": [
                            {"type": "thinking", "thinking": thinking},
                            {"type": "text", "text": reply},
                        ],
                    });
                }
                row
            })
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);
        let full = read_page(&fixture.0, "s", 0, None).unwrap();
        let latest = fixture.window(None, None);
        let full_bytes = serde_json::to_vec(&full).unwrap().len();
        let latest_bytes = serde_json::to_vec(&latest).unwrap().len();
        println!("First open, synthetic chat: full {} rows / {full_bytes} B; window {} rows / {latest_bytes} B (including whole-chat stats)", full.items.len(), latest.items.len());
        assert_eq!(full.items.len(), 5_000);
        assert_eq!(latest.items.len(), WINDOW_ROWS);
        assert_eq!(
            serde_json::to_vec(&latest.items).unwrap(),
            serde_json::to_vec(&full.items[5_000 - WINDOW_ROWS..]).unwrap(),
        );
        assert!(latest_bytes < full_bytes / 10);
    }

    #[test]
    fn window_over_budget_returns_complete_stats_on_reopen_and_forward_paging() {
        let sid = format!("oversize-{}", uuid::Uuid::new_v4());
        let count = WINDOW_INDEX_MAX_BYTES / std::mem::size_of::<TranscriptStatsItem>() + 1;
        let fixture = WindowFixture::new(&[]);
        let mut writer = std::io::BufWriter::new(
            std::fs::OpenOptions::new()
                .append(true)
                .open(&fixture.0)
                .unwrap(),
        );
        for i in 0..count {
            writeln!(writer, "{}", window_entry(i, "question")).unwrap();
        }
        writer.flush().unwrap();
        let first = read_window(&fixture.0, &sid, None, None).unwrap();
        let stats = first.stats_items.unwrap();
        assert_eq!(stats.len(), count);
        assert_eq!(stats[0].id, "entry-0");
        assert_eq!(stats[count - 1].id, first.items.last().unwrap().id);
        let cursor = TranscriptWindowAfterCursor {
            after_offset: 0,
            after_id: Some(stats[count - 2].id.clone()),
            snapshot_offset: first.next_offset,
            stamp: first.snapshot.unwrap().stamp,
        };
        let last =
            read_window_with_options(&fixture.0, &sid, None, Some(&cursor), None, None, Regular)
                .unwrap();
        assert!(!last.reset && last.newer_cursor.is_none());
        assert_eq!(last.items.len(), 1);
        assert_eq!(last.items[0].id, stats[count - 1].id);
        assert_eq!(last.stats_items.unwrap().len(), count);
        evict_window_index(&sid);
    }

    #[test]
    fn window_unchanged_reopen_skips_rows_and_stats_only_for_an_exact_snapshot() {
        let sid = format!("warm-{}", uuid::Uuid::new_v4());
        for count in [500, 5_000] {
            let rows = (0..count)
                .map(|index| window_entry(index, "warm history"))
                .collect::<Vec<_>>();
            let fixture = WindowFixture::new(&rows);
            let first = read_window(&fixture.0, &sid, None, None).unwrap();
            let known = first.snapshot.as_ref().unwrap();
            let reopen = |snapshot: &TranscriptWindowSnapshot| {
                read_window_with_options(
                    &fixture.0,
                    &sid,
                    None,
                    None,
                    Some(snapshot),
                    None,
                    ReuseIfUnchanged,
                )
                .unwrap()
            };
            let legacy = read_window(&fixture.0, &sid, None, Some(known)).unwrap();
            assert!(!legacy.unchanged);
            assert_eq!(legacy.stats_items.as_ref().unwrap().len(), count);
            assert_eq!(legacy.items.len(), WINDOW_ROWS);
            let before = serde_json::to_vec(&legacy).unwrap().len();
            let hit = reopen(known);
            assert!(hit.unchanged && !hit.reset && !hit.requires_full);
            assert_eq!(hit.next_offset, known.offset);
            assert_eq!(hit.snapshot.as_ref().unwrap().stamp, known.stamp);
            assert_eq!(hit.tail_id, first.tail_id);
            assert!(hit.items.is_empty() && hit.stats_items.is_none());
            let after = serde_json::to_vec(&hit).unwrap().len();
            println!("Warm reopen, {count} rows: {before} B -> {after} B");
            assert!(after < 512 && after < before / 100);

            let stale = reopen(&TranscriptWindowSnapshot {
                offset: known.offset,
                stamp: "wrong".into(),
            });
            assert!(!stale.unchanged && stale.reset);
            assert_eq!(stale.stats_items.unwrap().len(), count);
            fixture.append(format!("{}\n", window_entry(count, "new")).as_bytes());
            let appended = reopen(known);
            assert!(!appended.unchanged && !appended.reset);
            assert_eq!(appended.stats_items.unwrap().len(), count + 1);
            assert_eq!(appended.items.last().unwrap().id, format!("entry-{count}"));
            evict_window_index(&sid);
        }
    }

    #[test]
    fn window_unchanged_reopen_detects_same_size_rewrite_between_probes() {
        let sid = format!("rewrite-{}", uuid::Uuid::new_v4());
        let mut rows = (0..1_000)
            .map(|index| window_entry(index, "original"))
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);
        let first = read_window(&fixture.0, &sid, None, None).unwrap();
        assert!(first.next_offset > PROBE_FULL_THRESHOLD);
        rows[900] = window_entry(900, "modified");
        fixture.write(&rows);
        // Avoid relying on the filesystem's timestamp resolution.
        File::options()
            .write(true)
            .open(&fixture.0)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1))
            .unwrap();
        let page = read_window_with_options(
            &fixture.0,
            &sid,
            None,
            None,
            first.snapshot.as_ref(),
            None,
            ReuseIfUnchanged,
        )
        .unwrap();
        assert_eq!(page.next_offset, first.next_offset);
        assert_eq!(page.tail_id, first.tail_id);
        assert!(page.reset && !page.unchanged);
        assert_eq!(page.stats_items.unwrap().len(), rows.len());
        assert_eq!(page.items[150].text.as_deref(), Some("modified"));
        evict_window_index(&sid);
    }

    #[test]
    fn window_detects_same_size_rewrites_and_truncation() {
        let mut rows = (0..255)
            .map(|index| window_entry(index, "original"))
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);
        let first = fixture.window(None, None);
        rows[10] = window_entry(10, "modified"); // Same length, same tail ID.
        fixture.write(&rows);
        let replaced = fixture.window(None, first.snapshot.as_ref());
        assert!(replaced.reset);
        assert_eq!(replaced.next_offset, first.next_offset);
        assert_eq!(replaced.tail_id, first.tail_id);
        assert_eq!(replaced.items.len(), WINDOW_ROWS);
        let old = fixture.window(first.older_cursor.as_ref(), None);
        assert!(old.reset);
        assert!(old.items.is_empty());
        fixture.write(&rows[..7]);
        assert!(fixture.window(None, replaced.snapshot.as_ref()).reset);
        assert!(fixture.window(replaced.older_cursor.as_ref(), None).reset);
    }

    #[test]
    fn window_delta_keeps_live_append_narrow_and_rejects_unsafe_deltas() {
        let rows = (0..300)
            .map(|index| window_entry(index, "body"))
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);
        let first = fixture.window(None, None);
        let marker = TranscriptWindowDelta {
            offset: first.next_offset,
            tail_id: first.tail_id,
        };
        let delta = || read_window_delta(&fixture.0, "s", &marker).unwrap();
        let unchanged = delta();
        assert!(unchanged.delta);
        assert!(!unchanged.reset);
        assert!(unchanged.items.is_empty());
        assert_eq!(unchanged.next_offset, marker.offset);
        assert_eq!(unchanged.stats_items.unwrap().len(), 0);

        let next_row = window_entry(300, "new").to_string();
        fixture.append(next_row.as_bytes());
        assert_eq!(delta().next_offset, marker.offset);
        fixture.append(b"\n");
        let append = delta();
        assert!(append.delta);
        assert!(!append.reset);
        assert_eq!(append.items.len(), 1);
        assert_eq!(append.items[0].id, "entry-300");
        let stats = append.stats_items.unwrap();
        assert_eq!(stats[0].id, "entry-300");
        assert_eq!(stats[0].trace_preview.as_deref(), Some("new"));
        assert_eq!(append.tail_id.as_deref(), Some("entry-300"));
        assert!(append.snapshot.is_none() && append.older_cursor.is_none());

        let mut fork = window_entry(301, "another branch");
        fork["parentId"] = serde_json::json!("entry-0");
        fixture.append(format!("{fork}\n").as_bytes());
        assert!(delta().reset);
        assert!(delta().items.is_empty());

        fixture.write(&rows[..rows.len() - 1]);
        assert!(delta().reset);

        fixture.write(&rows);
        let too_big = window_entry(300, &"G".repeat(WINDOW_BYTES));
        fixture.append(format!("{too_big}\n").as_bytes());
        let over = delta();
        assert!(over.reset);
        assert!(over.items.is_empty());
        let latest = fixture.window(None, first.snapshot.as_ref());
        assert!(!latest.reset);
        assert_eq!(latest.items[0].text.as_ref().unwrap().len(), WINDOW_BYTES);
    }

    #[test]
    fn window_falls_back_for_branches_duplicates_and_legacy_without_parents() {
        let make = |parent: Value, id: &str| {
            serde_json::json!({
                "type":"message", "id":id, "parentId":parent,
                "message":{"role":"assistant","content":[]},
            })
        };
        let first = window_entry(0, "root");
        let second = window_entry(1, "child");
        let mut parked_leaf = window_entry(2, "later entry did not select itself");
        parked_leaf["activeLeafId"] = serde_json::json!("entry-0");
        for third in [
            make(serde_json::json!("entry-0"), "sibling"),
            make(serde_json::json!("entry-1"), "entry-0"),
            serde_json::json!({"type":"message","id":"old","message":{"role":"assistant"}}),
            parked_leaf,
        ] {
            let fixture = WindowFixture::new(&[first.clone(), second.clone(), third]);
            let result = fixture.window(None, None);
            assert!(result.requires_full);
            assert!(result.items.is_empty());
            assert!(result.stats_items.is_none());
            assert_eq!(read_page(&fixture.0, "s", 0, None).unwrap().items.len(), 3);
        }
    }

    #[test]
    fn window_keeps_a_giant_row_whole_on_its_own_page() {
        let enormous = "G".repeat(WINDOW_RAW_DEFER_BYTES as usize + 128);
        let fixture = WindowFixture::new(&[
            window_entry(0, "old"),
            window_entry(1, &enormous),
            window_entry(2, "latest"),
        ]);
        let first = fixture.window(None, None);
        assert!(!first.requires_full);
        assert_eq!(first.items.len(), 1);
        assert_eq!(first.items[0].text.as_deref(), Some("latest"));
        let stats = first.stats_items.unwrap();
        assert_eq!(stats.len(), 3);
        let preview = stats[1].trace_preview.as_deref().unwrap();
        assert_eq!(preview.chars().count(), TRACE_PREVIEW_CHARS);
        assert!(preview.starts_with("GGG"));
        let oversized = fixture.window(first.older_cursor.as_ref(), None);
        assert!(!oversized.reset);
        assert_eq!(oversized.items.len(), 1);
        assert_eq!(
            oversized.items[0].text.as_ref().unwrap().len(),
            enormous.len()
        );
        let oldest = fixture.window(oversized.older_cursor.as_ref(), None);
        assert_eq!(oldest.items.len(), 1);
        assert_eq!(oldest.items[0].text.as_deref(), Some("old"));
        assert!(oldest.older_cursor.is_none());
    }

    #[test]
    fn window_byte_budget_does_not_drop_rows_and_starts_nearby_at_a_user() {
        let rows = (0..255)
            .map(|index| {
                let mut row = window_entry(index, "turn body");
                if index % 4 != 0 {
                    row["message"]["role"] = Value::String("assistant".into());
                }
                row
            })
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);
        let first = fixture.window(None, None);
        assert_eq!(first.items[0].id, "entry-8");
        assert_eq!(first.items[0].kind, TranscriptKind::User);
        let older = fixture.window(first.older_cursor.as_ref(), None);
        assert_eq!(older.items.last().unwrap().id, "entry-7");

        let medium = "M".repeat(WINDOW_BYTES / 2 + 100);
        fixture.write(&[window_entry(0, &medium), window_entry(1, &medium)]);
        let first = fixture.window(None, None);
        assert_eq!(first.items.len(), 1);
        assert_eq!(first.items[0].id, "entry-1");
        let older = fixture.window(first.older_cursor.as_ref(), None);
        assert_eq!(older.items.len(), 1);
        assert_eq!(older.items[0].id, "entry-0");
    }

    #[test]
    fn window_projects_exact_stat_fields_and_keeps_hidden_ancestors() {
        let fixture = WindowFixture::new(&[
            window_entry(0, "prompt body"),
            serde_json::json!({"type":"custom","id":"hidden","parentId":"entry-0","data":{"anything":[1,2]}}),
            serde_json::json!({"type":"message","id":"a","parentId":"hidden","timestamp":"T1","message":{
                "role":"assistant","stopReason":"error","errorMessage":" timeout ",
                "usage":{"input":2,"output":3,"cacheRead":4,"cacheWrite":5},
                "duration":123.0,"ttft":31,"completedAt":456,
                "content":[{"type":"text","text":"large body"},{"type":"thinking","thinking":"reason"},
                    {"id":"call-1","type":"toolCall","arguments":{"command":"sensitive details"}}]
            }}),
            serde_json::json!({"type":"message","id":"r","parentId":"a","timestamp":"T2","message":{
                "role":"user","toolCallId":"call-1","content":"result body"
            }}),
            serde_json::json!({"type":"custom_message","id":"skill","parentId":"r","customType":"skill-prompt","display":true,
                "details":{"prompt":"skill body"}}),
        ]);
        let window = fixture.window(None, None);
        assert!(!window.requires_full);
        assert!(window.items[1].hidden);
        assert_eq!(window.items[2].parent_id.as_deref(), Some("hidden"));
        let stats = serde_json::to_value(window.stats_items.unwrap()).unwrap();
        assert_eq!(stats[0]["kind"], "user");
        assert_eq!(stats[1]["kind"], "assistant");
        assert_eq!(stats[1]["usage"]["totalTokens"], 14);
        assert_eq!(stats[1]["stopReason"], "error");
        assert_eq!(stats[1]["errorMessage"], "timeout");
        assert_eq!(stats[1]["duration"], 123);
        assert_eq!(stats[1]["ttft"], 31);
        assert_eq!(stats[1]["completedAt"], 456);
        assert_eq!(stats[1]["toolCalls"], serde_json::json!([{"id":"call-1"}]));
        assert_eq!(
            stats[2]["toolResult"],
            serde_json::json!({"toolCallId":"call-1"})
        );
        assert_eq!(stats[3]["kind"], "user");
        assert_eq!(stats[0]["tracePreview"], "prompt body");
        assert_eq!(stats[1]["tracePreview"], "large body");
        assert!(stats[2].get("tracePreview").is_none());
        assert_eq!(stats[3]["tracePreview"], "skill body");
        let encoded = stats.to_string();
        for omitted in ["reason", "result body", "sensitive details"] {
            assert!(!encoded.contains(omitted));
        }
    }

    #[test]
    fn window_trace_skips_giant_attachments_and_keeps_unicode_questions() {
        let mut image = window_entry(0, "");
        image["message"]["content"] = serde_json::json!([
            {"type":"image","data":"a\\\"".repeat(WINDOW_PROJECTION_BUFFER / 2)},
            {"type":"text","text":"问题".repeat(WINDOW_PROJECTION_BUFFER / 5)}
        ]);
        let fixture = WindowFixture::new(&[image, window_entry(1, "after")]);
        let page =
            read_window_with_options(&fixture.0, "s", None, None, None, Some(1), Regular).unwrap();
        assert_eq!(page.items.len(), 1);
        let stats = page.stats_items.unwrap();
        let preview = stats[0].trace_preview.as_deref().unwrap();
        assert!(preview.starts_with("问题"));
        assert_eq!(preview.chars().count(), TRACE_PREVIEW_CHARS);
        assert_eq!(stats[1].trace_preview.as_deref(), Some("after"));
    }

    #[test]
    fn window_trace_matches_visible_questions_and_first_answer_across_appends() {
        let mut rows = (0..9).map(|i| window_entry(i, "")).collect::<Vec<_>>();
        rows[0] = window_entry(0, " <system-reminder>private</system-reminder> hidden");
        rows[1] = window_entry(1, "  ");
        rows[1]["message"]["timestamp"] = serde_json::json!(1_767_225_600_000_i64);
        rows[2]["message"]["content"] = serde_json::json!([{"type":"image","data":"private"}]);
        rows[2]["message"]["timestamp"] = serde_json::json!(1_767_225_600_000_i64);
        rows[3]["message"] = serde_json::json!({"role":"assistant","content":[
            {"type":"thinking","thinking":"private"},
            {"type":"toolCall","id":"c","arguments":{"text":"private"}}
        ]});
        rows[4]["message"] =
            serde_json::json!({"role":"user","toolName":"read","content":"private"});
        rows[5]["message"] =
            serde_json::json!({"role":"assistant","content":[{"type":"text","text":"answer"}]});
        rows[6]["message"] =
            serde_json::json!({"role":"assistant","content":[{"type":"text","text":"later"}]});
        rows[7] = serde_json::json!({"type":"custom_message","id":"entry-7","parentId":"entry-6",
            "customType":"skill-prompt","display":false,"details":{"prompt":"private"}});
        rows[8]["message"]["content"] = serde_json::json!(
            "<system-notice>private</system-notice> [File #1: /private] actual question"
        );
        let fixture = WindowFixture::new(&rows);
        let page = fixture.window(None, None);
        let stats = page.stats_items.unwrap();
        let submitted = stats
            .iter()
            .filter(|s| s.user_submitted_at == Some(1_767_225_600_000))
            .map(|s| s.id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(submitted, ["entry-1", "entry-2"]);
        let previews = stats
            .iter()
            .filter_map(|s| s.trace_preview.as_deref().map(|text| (s.id.as_str(), text)))
            .collect::<Vec<_>>();
        assert_eq!(
            previews,
            [
                ("entry-2", ""),
                ("entry-5", "answer"),
                ("entry-8", "actual question"),
            ]
        );
        let mut next = window_entry(9, &"答".repeat(400));
        next["message"]["role"] = serde_json::json!("assistant");
        fixture.append(format!("{next}\n").as_bytes());
        let appended = fixture
            .window(None, page.snapshot.as_ref())
            .stats_items
            .unwrap();
        let preview = appended.last().unwrap().trace_preview.as_deref().unwrap();
        assert_eq!(preview.chars().count(), TRACE_PREVIEW_CHARS);
        assert!(preview.starts_with('答'));
    }

    #[test]
    fn window_index_caches_pages_extends_incrementally_and_recovers_after_eviction() {
        let sid = format!("idx-cache-{}", uuid::Uuid::new_v4());
        let rows = (0..600)
            .map(|index| window_entry(index, "cached row body"))
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);

        let first = read_window(&fixture.0, &sid, None, None).unwrap();
        assert_eq!(first.items.len(), WINDOW_ROWS);
        assert!(WINDOW_INDEX_CACHE.lock().entries.contains_key(&sid));

        // Append a new row and verify incremental extension keeps the earlier snapshot valid.
        let extra = window_entry(600, "newly appended");
        fixture.append(format!("{extra}\n").as_bytes());
        let after_append = read_window(&fixture.0, &sid, None, first.snapshot.as_ref()).unwrap();
        assert!(!after_append.reset);
        assert_eq!(after_append.items.last().unwrap().id, "entry-600");
        assert_eq!(after_append.stats_items.unwrap().len(), 601);

        // Paging with the older cursor from BEFORE the append still hits the cached snapshot.
        let older_cached =
            read_window(&fixture.0, &sid, first.older_cursor.as_ref(), None).unwrap();
        assert!(!older_cached.reset);
        assert_eq!(older_cached.items.last().unwrap().id, "entry-349");

        // Evict the cache entry explicitly and verify seamless cold recovery.
        evict_window_index(&sid);
        assert!(!WINDOW_INDEX_CACHE.lock().entries.contains_key(&sid));
        let older_recovered =
            read_window(&fixture.0, &sid, first.older_cursor.as_ref(), None).unwrap();
        assert!(!older_recovered.reset);
        assert_eq!(
            older_recovered
                .items
                .iter()
                .map(|i| &i.id)
                .collect::<Vec<_>>(),
            older_cached.items.iter().map(|i| &i.id).collect::<Vec<_>>(),
        );
        evict_window_index(&sid);
    }

    #[test]
    fn window_index_cache_enforces_lru_bytes_and_idle_ttl_eviction() {
        let mut cache = WindowIndexCache::default();
        let t0 = Instant::now();
        let make_index = |rows: usize, accessed: Instant| {
            let mut idx = WindowIndex {
                path: PathBuf::from("/tmp/s.jsonl"),
                identity: FileIdentity {
                    len: 100,
                    modified: None,
                    #[cfg(unix)]
                    dev: 1,
                    #[cfg(unix)]
                    ino: 1,
                    #[cfg(unix)]
                    changed: (0, 0),
                },
                scanned_offset: 100,
                prefix_probe: [0u8; 32],
                prefix_hash: Sha256::new(),
                stamp: "stamp".into(),
                snapshots: VecDeque::new(),
                rows: (0..rows)
                    .map(|i| WindowRow {
                        start: i as u64,
                        end: i as u64 + 1,
                        id: format!("id-{i:08}"),
                    })
                    .collect(),
                row_pos_by_id: HashMap::new(),
                side_ids: HashSet::new(),
                previous_id: None,
                tail_id: None,
                stats: Vec::new(),
                awaiting_answer: false,
                requires_full: false,
                last_accessed: accessed,
                access_seq: 0,
                approx_bytes: 0,
            };
            idx.recompute_approx_bytes();
            idx
        };

        // LRU max-entries eviction (cap = 2).
        let lru_budget = WindowIndexBudget {
            max_entries: 2,
            max_bytes: 1024 * 1024,
            idle_ttl: Duration::from_secs(60),
        };
        cache.insert("s1".into(), make_index(10, t0), 0, t0, lru_budget);
        cache.insert(
            "s2".into(),
            make_index(10, t0),
            0,
            t0 + Duration::from_secs(1),
            lru_budget,
        );
        cache.insert(
            "s3".into(),
            make_index(10, t0),
            0,
            t0 + Duration::from_secs(2),
            lru_budget,
        );
        assert!(!cache.entries.contains_key("s1"));
        assert!(cache.entries.contains_key("s2"));
        assert!(cache.entries.contains_key("s3"));

        // Idle TTL sweep removes expired entries.
        let later = t0 + Duration::from_secs(120);
        cache.sweep_idle(later, Duration::from_secs(60));
        assert!(cache.entries.is_empty());
        assert_eq!(cache.total_bytes, 0);

        // Byte-budget eviction trims oldest until within max_bytes.
        let one_size = make_index(100, later).approx_bytes;
        let bytes_budget = WindowIndexBudget {
            max_entries: 10,
            max_bytes: one_size + 64,
            idle_ttl: Duration::from_secs(60),
        };
        cache.insert("b1".into(), make_index(100, later), 0, later, bytes_budget);
        cache.insert(
            "b2".into(),
            make_index(100, later),
            0,
            later + Duration::from_secs(1),
            bytes_budget,
        );
        assert!(!cache.entries.contains_key("b1"));
        assert!(cache.entries.contains_key("b2"));

        // Generation guard prevents a stale background build from re-inserting an evicted session.
        let gen_before = cache.generation("b2");
        cache.evict_session("b2");
        cache.insert(
            "b2".into(),
            make_index(10, later),
            gen_before,
            later + Duration::from_secs(2),
            WindowIndexBudget {
                max_entries: 10,
                max_bytes: 1024 * 1024,
                idle_ttl: Duration::from_secs(60),
            },
        );
        assert!(!cache.entries.contains_key("b2"));
    }

    #[test]
    fn window_supports_bidirectional_id_cursors_after_trim() {
        let sid = format!("bidir-{}", uuid::Uuid::new_v4());
        let rows = (0..180)
            .map(|index| {
                let mut row = window_entry(index, "turn content");
                if index % 3 != 0 {
                    row["message"]["role"] = Value::String("assistant".into());
                }
                row
            })
            .collect::<Vec<_>>();
        let fixture = WindowFixture::new(&rows);

        let initial =
            read_window_with_options(&fixture.0, &sid, None, None, None, Some(60), Regular)
                .unwrap();
        let snap = initial.snapshot.clone().unwrap();
        assert_eq!(initial.items.last().unwrap().id, "entry-179");
        assert!(initial.newer_cursor.is_none());

        // Simulate top-trim: request older rows using before_id with before_offset == 0.
        let top_trimmed_cursor = TranscriptWindowCursor {
            before_offset: 0,
            before_id: Some("entry-120".into()),
            snapshot_offset: snap.offset,
            stamp: snap.stamp.clone(),
        };
        let older = read_window_with_options(
            &fixture.0,
            &sid,
            Some(&top_trimmed_cursor),
            None,
            None,
            Some(50),
            Regular,
        )
        .unwrap();
        assert!(!older.reset);
        assert_eq!(older.items.last().unwrap().id, "entry-119");
        assert!(older.older_cursor.is_some());

        // Simulate bottom-trim: request newer rows forward using after_id with after_offset == 0.
        let bottom_trimmed_cursor = TranscriptWindowAfterCursor {
            after_offset: 0,
            after_id: Some("entry-89".into()),
            snapshot_offset: snap.offset,
            stamp: snap.stamp.clone(),
        };
        let newer1 = read_window_with_options(
            &fixture.0,
            &sid,
            None,
            Some(&bottom_trimmed_cursor),
            None,
            Some(50),
            Regular,
        )
        .unwrap();
        assert!(!newer1.reset);
        assert_eq!(newer1.items.first().unwrap().id, "entry-90");
        assert!(newer1.newer_cursor.is_some());
        // Forward page aligned so the next page begins cleanly at a User entry (multiple of 3).
        let next_after = newer1.newer_cursor.as_ref().unwrap();
        let last_id_num: usize = newer1
            .items
            .last()
            .unwrap()
            .id
            .strip_prefix("entry-")
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!((last_id_num + 1) % 3, 0);

        let newer2 = read_window_with_options(
            &fixture.0,
            &sid,
            None,
            Some(next_after),
            None,
            Some(100),
            Regular,
        )
        .unwrap();
        assert!(!newer2.reset);
        assert_eq!(
            newer2.items.first().unwrap().id,
            format!("entry-{}", last_id_num + 1)
        );
        assert_eq!(newer2.items.last().unwrap().id, "entry-179");
        assert!(newer2.newer_cursor.is_none());
        assert_eq!(newer2.stats_items.unwrap().len(), 180);

        // Rewriting the file invalidates the after cursor with reset = true.
        let mut modified = rows.clone();
        modified[0] = window_entry(0, "rewritten!");
        fixture.write(&modified);
        let stale = read_window_with_options(
            &fixture.0,
            &sid,
            None,
            Some(&bottom_trimmed_cursor),
            None,
            Some(50),
            Regular,
        )
        .unwrap();
        assert!(stale.reset);
        assert!(stale.items.is_empty());
        evict_window_index(&sid);
    }

    #[test]
    fn window_fast_tail_cold_open_returns_pending_stats_and_hydrates_via_warm_index() {
        let sid = format!("fast-tail-{}", uuid::Uuid::new_v4());
        // Build a ~5.5 MiB tool-heavy transcript exceeding FAST_TAIL_MIN_BYTES (4 MiB).
        let tool_blob = "output line for benchmark testing 0123456789abcdef\n".repeat(640);
        let mut rows = Vec::with_capacity(340);
        for index in 0..340 {
            let entry = if index % 2 == 0 {
                window_entry(index, "check this file")
            } else {
                serde_json::json!({
                    "type": "message",
                    "id": format!("entry-{index}"),
                    "parentId": format!("entry-{}", index - 1),
                    "timestamp": "2026-01-01T00:01:00.000Z",
                    "message": {
                        "role": "toolResult",
                        "toolCallId": format!("call-{index}"),
                        "toolName": "bash",
                        "content": [{"type": "text", "text": tool_blob}]
                    }
                })
            };
            rows.push(entry);
        }
        let fixture = WindowFixture::new(&rows);
        assert!(std::fs::metadata(&fixture.0).unwrap().len() > FAST_TAIL_MIN_BYTES);

        // Fast-tail cold open returns immediately with stats_pending = true and provisional cursor.
        let fast = read_window_with_options(&fixture.0, &sid, None, None, None, Some(80), FastTail)
            .unwrap();
        assert!(!fast.reset);
        assert!(!fast.requires_full);
        assert!(fast.stats_pending);
        assert!(fast.stats_items.is_none());
        assert!(fast.snapshot.is_none());
        assert_eq!(fast.items.last().unwrap().id, "entry-339");
        let provisional_cursor = fast.older_cursor.clone().unwrap();
        assert_eq!(provisional_cursor.stamp, "");
        assert_eq!(
            provisional_cursor.before_id.as_deref(),
            Some(fast.items.first().unwrap().id.as_str())
        );

        // Paging with the provisional cursor before hydration still works seamlessly.
        let older_from_provisional = read_window_with_options(
            &fixture.0,
            &sid,
            Some(&provisional_cursor),
            None,
            None,
            Some(60),
            Regular,
        )
        .unwrap();
        assert!(!older_from_provisional.reset);
        assert!(!older_from_provisional.items.is_empty());
        assert!(!older_from_provisional
            .snapshot
            .as_ref()
            .unwrap()
            .stamp
            .is_empty());

        // Reset cache, warm in background, then verify hydrated read returns full stats & snapshot.
        evict_window_index(&sid);
        warm_window_index(&fixture.0, &sid).unwrap();
        assert!(WINDOW_INDEX_CACHE.lock().entries.contains_key(&sid));
        let hydrated =
            read_window_with_options(&fixture.0, &sid, None, None, None, Some(1), FastTail)
                .unwrap();
        assert!(!hydrated.stats_pending);
        assert!(hydrated.snapshot.is_some());
        let stats = hydrated.stats_items.unwrap();
        assert_eq!(stats.len(), 340);
        assert_eq!(stats[0].trace_preview.as_deref(), Some("check this file"));
        assert_eq!(
            stats.iter().filter(|s| s.trace_preview.is_some()).count(),
            170
        );
        assert_eq!(hydrated.items.len(), 1);
        assert_eq!(hydrated.items.last().unwrap().id, "entry-339");
        evict_window_index(&sid);
    }

    #[test]
    fn window_fast_tail_cold_open_detects_earlier_branch_during_background_warm() {
        let sid = format!("fast-tail-branch-{}", uuid::Uuid::new_v4());
        let tool_blob = "branch detection payload 0123456789abcdef\n".repeat(900);
        let mut rows = Vec::with_capacity(260);
        for index in 0..260 {
            let parent_id = if index == 0 {
                Value::Null
            } else if index == 20 {
                // Inject a branch in the early half (well before the 2 MiB linear tail).
                Value::String("entry-5".into())
            } else {
                Value::String(format!("entry-{}", index - 1))
            };
            let entry = if index % 2 == 0 {
                serde_json::json!({
                    "type": "message",
                    "id": format!("entry-{index}"),
                    "parentId": parent_id,
                    "timestamp": "2026-01-01T00:01:00.000Z",
                    "message": { "role": "user", "content": format!("turn {index}") }
                })
            } else {
                serde_json::json!({
                    "type": "message",
                    "id": format!("entry-{index}"),
                    "parentId": parent_id,
                    "timestamp": "2026-01-01T00:01:00.000Z",
                    "message": {
                        "role": "toolResult",
                        "toolCallId": format!("call-{index}"),
                        "toolName": "bash",
                        "content": [{"type": "text", "text": tool_blob}]
                    }
                })
            };
            rows.push(entry);
        }
        let fixture = WindowFixture::new(&rows);
        assert!(std::fs::metadata(&fixture.0).unwrap().len() > FAST_TAIL_MIN_BYTES);

        // Cold open from the linear tail succeeds immediately with stats_pending = true.
        let fast = read_window_with_options(&fixture.0, &sid, None, None, None, Some(80), FastTail)
            .unwrap();
        assert!(fast.stats_pending);
        assert!(!fast.requires_full);

        // Background warm scans the full file and records requires_full = true;
        // subsequent hydration probe transitions cleanly to the full transcript reader.
        warm_window_index(&fixture.0, &sid).unwrap();
        let hydrated =
            read_window_with_options(&fixture.0, &sid, None, None, None, Some(1), Regular).unwrap();
        assert!(hydrated.requires_full);
        assert!(hydrated.items.is_empty());
        evict_window_index(&sid);
    }

    #[test]
    fn window_tolerates_off_spine_model_usage_side_entries_across_index_fast_tail_and_delta() {
        let sid = format!("mu-side-{}", uuid::Uuid::new_v4());
        // Mirrors real omp sessions: one on-spine `model_usage` followed by
        // concurrent off-spine `model_usage` side-entries with `activeLeafId`
        // preserving the spine head, and subsequent real messages parenting off
        // the on-spine `model_usage`.
        let rows = vec![
            serde_json::json!({
                "type": "session", "id": "sess-mu", "cwd": "/tmp"
            }),
            serde_json::json!({
                "type": "message", "id": "u0", "parentId": null, "timestamp": "2026-11-24T10:00:00Z",
                "message": {"role": "user", "content": "first turn"}
            }),
            serde_json::json!({
                "type": "message", "id": "a0", "parentId": "u0", "timestamp": "2026-11-24T10:00:01Z",
                "message": {"role": "assistant", "content": [{"type": "text", "text": "reply 0"}]}
            }),
            serde_json::json!({
                "type": "model_usage", "id": "mu-spine", "parentId": "a0", "timestamp": "2026-11-24T10:00:02Z",
                "purpose": "task-label", "model": "smol"
            }),
            serde_json::json!({
                "type": "model_usage", "id": "mu-side-1", "parentId": "a0", "activeLeafId": "mu-spine",
                "timestamp": "2026-11-24T10:00:03Z", "purpose": "task-label", "model": "smol"
            }),
            serde_json::json!({
                "type": "model_usage", "id": "mu-side-2", "parentId": "u0", "activeLeafId": "mu-spine",
                "timestamp": "2026-11-24T10:00:04Z", "purpose": "skill-description", "model": "smol"
            }),
            serde_json::json!({
                "type": "message", "id": "u1", "parentId": "mu-spine", "timestamp": "2026-11-24T10:00:05Z",
                "message": {"role": "user", "content": "second turn"}
            }),
            serde_json::json!({
                "type": "message", "id": "a1", "parentId": "u1", "timestamp": "2026-11-24T10:00:06Z",
                "message": {"role": "assistant", "content": [{"type": "text", "text": "reply 1"}]}
            }),
        ];
        let fixture = WindowFixture::new(&rows);

        // Full indexed read stays windowed, keeps on-spine `mu-spine` as a hidden
        // ancestor, and omits off-spine side-entries from display items and stats.
        let latest =
            read_window_with_options(&fixture.0, &sid, None, None, None, Some(3), Regular).unwrap();
        assert!(!latest.requires_full);
        assert!(!latest.reset);
        let latest_ids: Vec<&str> = latest.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(latest_ids, vec!["u1", "a1"]);
        assert_eq!(latest.stats_items.as_ref().unwrap().len(), 4);

        // Older page includes on-spine `mu-spine` (preserving parentId chain) and
        // omits `mu-side-1` / `mu-side-2`.
        let older = read_window_with_options(
            &fixture.0,
            &sid,
            latest.older_cursor.as_ref(),
            None,
            None,
            Some(10),
            Regular,
        )
        .unwrap();
        assert!(!older.requires_full);
        assert!(!older.reset);
        let older_ids: Vec<&str> = older.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(older_ids, vec!["u0", "a0", "mu-spine"]);
        assert!(older.items[2].hidden);

        // Live delta 1: appending an off-spine `model_usage` side-entry succeeds
        // without reset, advances next_offset/tail_id, and emits no display rows.
        let side_tail = serde_json::json!({
            "type": "model_usage", "id": "mu-side-tail", "parentId": "u1", "activeLeafId": "a1",
            "timestamp": "2026-11-24T10:00:07Z", "purpose": "task-label", "model": "smol"
        });
        fixture.append(format!("{side_tail}\n").as_bytes());
        let delta1 = read_window_delta(
            &fixture.0,
            &sid,
            &TranscriptWindowDelta {
                offset: latest.next_offset,
                tail_id: latest.tail_id.clone(),
            },
        )
        .unwrap();
        assert!(!delta1.reset);
        assert!(delta1.items.is_empty());
        assert_eq!(delta1.tail_id.as_deref(), Some("mu-side-tail"));
        assert!(delta1.next_offset > latest.next_offset);

        // Live delta 2: when the previous physical tail IS an off-spine `model_usage`,
        // a subsequent real message whose parentId is the spine head (`a1`) still
        // validates cleanly without resetting.
        let next_user = serde_json::json!({
            "type": "message", "id": "u2", "parentId": "a1", "timestamp": "2026-11-24T10:00:08Z",
            "message": {"role": "user", "content": "third turn"}
        });
        fixture.append(format!("{next_user}\n").as_bytes());
        let delta2 = read_window_delta(
            &fixture.0,
            &sid,
            &TranscriptWindowDelta {
                offset: delta1.next_offset,
                tail_id: delta1.tail_id.clone(),
            },
        )
        .unwrap();
        assert!(!delta2.reset);
        assert_eq!(delta2.items.len(), 1);
        assert_eq!(delta2.items[0].id, "u2");
        assert_eq!(delta2.tail_id.as_deref(), Some("u2"));

        // Incremental index refresh after those appends also stays windowed.
        let refreshed = read_window_with_options(
            &fixture.0,
            &sid,
            None,
            None,
            latest.snapshot.as_ref(),
            None,
            Regular,
        )
        .unwrap();
        assert!(!refreshed.requires_full);
        assert!(!refreshed.reset);
        assert_eq!(refreshed.items.last().unwrap().id, "u2");
        assert!(!refreshed.items.iter().any(|i| i.id.starts_with("mu-side-")));
        evict_window_index(&sid);

        // Fast-tail cold open + background warm on a >= 4 MiB file containing
        // off-spine `model_usage` side-entries stays windowed end-to-end.
        let fast_sid = format!("mu-fast-{}", uuid::Uuid::new_v4());
        let blob = "T".repeat(64 * 1024);
        let mut big_rows = Vec::with_capacity(200);
        let mut spine_head: Option<String> = None;
        for i in 0..160usize {
            let id = format!("row-{i}");
            let entry = if i % 2 == 0 {
                serde_json::json!({
                    "type": "message", "id": id, "parentId": spine_head,
                    "timestamp": format!("2026-11-24T10:{:02}:{:02}Z", i / 60, i % 60),
                    "message": {"role": "user", "content": format!("prompt {i}")}
                })
            } else {
                serde_json::json!({
                    "type": "message", "id": id, "parentId": spine_head,
                    "timestamp": format!("2026-11-24T10:{:02}:{:02}Z", i / 60, i % 60),
                    "message": {
                        "role": "toolResult", "toolCallId": format!("tc-{i}"), "toolName": "bash",
                        "content": [{"type": "text", "text": blob}]
                    }
                })
            };
            let prev_ancestor = spine_head.clone();
            spine_head = Some(id);
            big_rows.push(entry);
            if i % 10 == 5 {
                big_rows.push(serde_json::json!({
                    "type": "model_usage",
                    "id": format!("mu-side-{i}"),
                    "parentId": prev_ancestor,
                    "activeLeafId": spine_head,
                    "timestamp": "2026-11-24T10:30:00Z",
                    "purpose": "task-label",
                    "model": "smol"
                }));
            }
        }
        // Also place an off-spine side-entry at the very end of the file.
        big_rows.push(serde_json::json!({
            "type": "model_usage",
            "id": "mu-side-eof",
            "parentId": "row-158",
            "activeLeafId": spine_head,
            "timestamp": "2026-11-24T10:31:00Z",
            "purpose": "task-label",
            "model": "smol"
        }));
        let big_fixture = WindowFixture::new(&big_rows);
        assert!(std::fs::metadata(&big_fixture.0).unwrap().len() > FAST_TAIL_MIN_BYTES);

        let fast = read_window_with_options(
            &big_fixture.0,
            &fast_sid,
            None,
            None,
            None,
            Some(80),
            FastTail,
        )
        .unwrap();
        assert!(!fast.requires_full);
        assert!(fast.stats_pending);
        assert_eq!(fast.items.last().unwrap().id, "row-159");
        assert_eq!(fast.tail_id.as_deref(), Some("mu-side-eof"));

        warm_window_index(&big_fixture.0, &fast_sid).unwrap();
        let hydrated = read_window_with_options(
            &big_fixture.0,
            &fast_sid,
            None,
            None,
            None,
            Some(1),
            Regular,
        )
        .unwrap();
        assert!(!hydrated.requires_full);
        assert!(!hydrated.stats_pending);
        assert_eq!(hydrated.stats_items.as_ref().unwrap().len(), 160);
        evict_window_index(&fast_sid);
    }

    #[test]
    fn window_still_rejects_real_branches_and_active_leaf_rewinds_with_model_usage() {
        let base = vec![window_entry(0, "root"), window_entry(1, "child")];

        // 1. Real message with `activeLeafId == previous_id` (off-branch message) -> requires_full.
        let mut off_branch_msg = window_entry(2, "off branch message");
        off_branch_msg["parentId"] = serde_json::json!("entry-0");
        off_branch_msg["activeLeafId"] = serde_json::json!("entry-1");

        // 2. `model_usage` with `activeLeafId` rewinding to an older entry -> requires_full.
        let rewound_mu = serde_json::json!({
            "type": "model_usage", "id": "mu-rewind", "parentId": "entry-1", "activeLeafId": "entry-0",
            "timestamp": "2026-11-24T10:00:00Z", "purpose": "skill-description"
        });

        // 3. `model_usage` branching from older parent WITHOUT `activeLeafId` -> requires_full.
        let branched_mu = serde_json::json!({
            "type": "model_usage", "id": "mu-branch", "parentId": "entry-0",
            "timestamp": "2026-11-24T10:00:00Z", "purpose": "compaction:soft"
        });

        // 4. `model_usage` side-entry with unknown `parentId` -> requires_full.
        let orphan_mu = serde_json::json!({
            "type": "model_usage", "id": "mu-orphan", "parentId": "nonexistent", "activeLeafId": "entry-1",
            "timestamp": "2026-11-24T10:00:00Z", "purpose": "task-label"
        });

        for bad in [
            off_branch_msg.clone(),
            rewound_mu.clone(),
            branched_mu,
            orphan_mu,
        ] {
            let mut rows = base.clone();
            rows.push(bad);
            let fixture = WindowFixture::new(&rows);
            let res = fixture.window(None, None);
            assert!(res.requires_full, "expected requires_full for {rows:?}");
            assert!(res.items.is_empty());
        }

        // 5. A real entry parenting off an off-spine `model_usage` -> requires_full.
        let valid_side_mu = serde_json::json!({
            "type": "model_usage", "id": "mu-side", "parentId": "entry-0", "activeLeafId": "entry-1",
            "timestamp": "2026-11-24T10:00:00Z", "purpose": "task-label"
        });
        let child_of_side = serde_json::json!({
            "type": "message", "id": "m-child", "parentId": "mu-side",
            "message": {"role": "user", "content": "branched off side entry"}
        });
        let fixture_child = WindowFixture::new(&[
            base[0].clone(),
            base[1].clone(),
            valid_side_mu.clone(),
            child_of_side.clone(),
        ]);
        assert!(fixture_child.window(None, None).requires_full);

        // 6. Duplicate id reusing an off-spine `model_usage` id -> requires_full.
        let dup_side_id = serde_json::json!({
            "type": "message", "id": "mu-side", "parentId": "entry-1",
            "message": {"role": "user", "content": "duplicate id"}
        });
        let fixture_dup = WindowFixture::new(&[
            base[0].clone(),
            base[1].clone(),
            valid_side_mu.clone(),
            dup_side_id,
        ]);
        assert!(fixture_dup.window(None, None).requires_full);

        // 7. Delta path also rejects real off-branch messages, rewound `model_usage`,
        // entries parenting off an off-spine `model_usage`, self-parenting `model_usage`,
        // and `model_usage` parenting off an off-spine `model_usage`.
        let self_parent_mu = serde_json::json!({
            "type": "model_usage", "id": "mu-self", "parentId": "mu-self", "activeLeafId": "entry-1",
            "timestamp": "2026-11-24T10:00:05Z", "provider": "p", "model": "m"
        });
        let mu_child_of_side = serde_json::json!({
            "type": "model_usage", "id": "mu-on-side", "parentId": "mu-side", "activeLeafId": "entry-1",
            "timestamp": "2026-11-24T10:00:05Z", "provider": "p", "model": "m"
        });
        for appended in [
            vec![off_branch_msg],
            vec![rewound_mu],
            vec![valid_side_mu.clone(), child_of_side],
            vec![self_parent_mu],
            vec![valid_side_mu, mu_child_of_side],
        ] {
            let fixture = WindowFixture::new(&base);
            let first = fixture.window(None, None);
            assert!(!first.requires_full);
            for row in appended {
                fixture.append(format!("{row}\n").as_bytes());
            }
            let delta = read_window_delta(
                &fixture.0,
                "s",
                &TranscriptWindowDelta {
                    offset: first.next_offset,
                    tail_id: first.tail_id.clone(),
                },
            )
            .unwrap();
            assert!(delta.reset);
            assert!(delta.items.is_empty());
        }

        // 8. Fast-tail slice starting on an off-spine `model_usage` enforces its
        // `activeLeafId` on the immediately following entry (rejecting a branch).
        let mut ids = HashSet::new();
        let mut side_ids = HashSet::new();
        let start_mu: WindowLine = serde_json::from_value(serde_json::json!({
            "type": "model_usage", "id": "mu-start", "parentId": "old-0", "activeLeafId": "spine-5",
            "timestamp": "2026-11-24T10:00:05Z"
        }))
        .unwrap();
        let seeded_leaf = start_mu
            .off_spine_model_usage_tail_start_leaf(&mut ids, &mut side_ids)
            .expect("valid off-spine start");
        assert_eq!(seeded_leaf.as_deref(), Some("spine-5"));
        let branched_next: WindowLine = serde_json::from_value(serde_json::json!({
            "type": "message", "id": "u-branch", "parentId": "spine-3",
            "timestamp": "2026-11-24T10:00:06Z", "message": {"role": "user", "content": "branch"}
        }))
        .unwrap();
        assert!(!branched_next.can_follow(seeded_leaf.as_ref(), &mut ids));
        let valid_next: WindowLine = serde_json::from_value(serde_json::json!({
            "type": "message", "id": "u-ok", "parentId": "spine-5",
            "timestamp": "2026-11-24T10:00:06Z", "message": {"role": "user", "content": "ok"}
        }))
        .unwrap();
        assert!(valid_next.can_follow(seeded_leaf.as_ref(), &mut ids));
    }

    #[test]
    fn window_index_default_budget_is_bounded_tightly() {
        assert_eq!(WINDOW_INDEX_MAX_ENTRIES, 16);
        assert_eq!(WINDOW_INDEX_MAX_BYTES, 4 * 1024 * 1024);
        assert_eq!(DEFAULT_INDEX_BUDGET.max_entries, 16);
        assert_eq!(DEFAULT_INDEX_BUDGET.max_bytes, 4 * 1024 * 1024);

        // Same-Instant insertions preserve strict LRU and never evict the newly
        // inserted entry while older entries exist, keeping total_bytes <= cap.
        let mut cache = WindowIndexCache::default();
        let same_now = Instant::now();
        let fixture = WindowFixture::new(&[
            serde_json::json!({"type":"session","id":"s"}),
            serde_json::json!({"type":"message","id":"u0","parentId":null,"timestamp":"2026-11-24T10:00:00Z","message":{"role":"user","content":"hi"}}),
            serde_json::json!({"type":"message","id":"a0","parentId":"u0","timestamp":"2026-11-24T10:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}),
        ]);
        let make_index = || {
            let mut file = File::open(&fixture.0).unwrap();
            let meta = file.metadata().unwrap();
            build_fresh_window_index(
                &fixture.0,
                &mut file,
                FileIdentity::from_metadata(&meta),
                None,
            )
            .unwrap()
        };
        let one_bytes = make_index().approx_bytes;
        let budget = WindowIndexBudget {
            max_entries: 3,
            max_bytes: one_bytes * 2 + 64,
            idle_ttl: Duration::from_secs(60),
        };
        for sid in ["s1", "s2", "s3", "s4"] {
            cache.insert(sid.to_string(), make_index(), 0, same_now, budget);
            assert!(cache.entries.contains_key(sid));
            assert!(cache.total_bytes <= budget.max_bytes);
            assert!(cache.entries.len() <= 2);
        }
        assert!(!cache.entries.contains_key("s1"));
        assert!(!cache.entries.contains_key("s2"));
        assert!(cache.entries.contains_key("s3"));
        assert!(cache.entries.contains_key("s4"));
    }

    #[test]
    fn metadata_preserves_message_ancestry_without_exposing_payloads() {
        let entries = [
            serde_json::json!({"type":"session","id":"session","cwd":"/project"}),
            serde_json::json!({"type":"message","id":"parent","parentId":null,"message":{"role":"assistant","content":"Inherited answer"}}),
            serde_json::json!({"type":"message","id":"question","parentId":"parent","message":{"role":"user","content":"Side chat question"}}),
            serde_json::json!({"type":"thinking_level_change","id":"thinking","parentId":"question","thinkingLevel":"medium"}),
            serde_json::json!({"type":"custom","id":"digest","parentId":"thinking","customType":"system-prompt-digest","data":{"secret":"private metadata payload"}}),
            serde_json::json!({"type":"message","id":"answer","parentId":"digest","message":{"role":"assistant","content":"Side chat answer"}}),
        ];
        let bytes = entries
            .iter()
            .map(|entry| format!("{entry}\n"))
            .collect::<String>();
        let items = normalize_lines(bytes.as_bytes());
        let mut path = Vec::new();
        let mut current = Some("answer");
        while let Some(id) = current {
            let item = items
                .iter()
                .find(|item| item.id == id)
                .expect("missing ancestor");
            path.push(item.id.as_str());
            current = item.parent_id.as_deref();
        }
        assert_eq!(path, ["answer", "digest", "thinking", "question", "parent"]);
        for id in ["thinking", "digest"] {
            let item = items.iter().find(|item| item.id == id).unwrap();
            assert!(item.hidden);
            assert!(item.text.is_none());
        }
        assert!(!serde_json::to_string(&items)
            .unwrap()
            .contains("private metadata payload"));
        assert!(items.iter().all(|item| item.id != "session"));
    }
    #[test]
    fn partial_usage_preserves_unknown_and_explicit_zero() {
        let entry: Value = serde_json::from_str(
            r#"{"type":"message","id":"a","message":{"role":"assistant","usage":{"output":0}}}"#,
        )
        .unwrap();
        let usage = normalize_entry(&entry).unwrap().usage.unwrap();
        assert_eq!(usage.output, Some(0));
        assert_eq!(usage.input, None);
        assert_eq!(usage.cache_read, None);
        assert_eq!(usage.total_tokens, None);
        assert_eq!(usage.cost, None);
        let json = serde_json::to_value(usage).unwrap();
        assert_eq!(json["output"], 0);
        assert!(json["input"].is_null());
    }

    const FIXTURE: &str = concat!(
        r#"{"type":"title","v":1,"title":"t","pad":"  "}"#,
        "\n",
        r#"{"type":"session","version":3,"id":"S","timestamp":"T0","cwd":"/w"}"#,
        "\n",
        r#"{"type":"model_change","id":"m","parentId":null,"timestamp":"T1","model":"p/m"}"#,
        "\n",
        r#"{"type":"custom_message","id":"cm","parentId":"m","timestamp":"T2","customType":"x","content":"<system-reminder>hi</system-reminder>","display":false}"#,
        "\n",
        r#"{"type":"message","id":"u","parentId":"cm","timestamp":"T3","message":{"role":"user","content":[{"type":"text","text":"do it"},{"type":"image","data":"blob:sha256:x"}]}}"#,
        "\n",
        r#"{"type":"message","id":"a","parentId":"u","timestamp":"T4","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"ok"},{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"ls","i":"List"}}],"model":"m","stopReason":"toolUse","usage":{"input":10,"output":5,"cacheRead":100,"cacheWrite":0,"totalTokens":115,"cost":{"total":0.5}}}}"#,
        "\n",
        r#"{"type":"custom","id":"cu","parentId":"a","timestamp":"T5","customType":"tool_execution_start","data":{}}"#,
        "\n",
        r#"{"type":"message","id":"r","parentId":"cu","timestamp":"T6","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"a.txt"}],"isError":false,"details":{"x":1}}}"#,
        "\n",
        r#"{"type":"compaction","id":"k","parentId":"r","timestamp":"T7","summary":"sum"}"#,
        "\n",
    );

    #[test]
    fn normalizes_fixture() {
        let items = normalize_lines(FIXTURE.as_bytes());
        let get = |id: &str| items.iter().find(|item| item.id == id).unwrap();
        assert!(get("cm").hidden);
        assert!(get("cu").hidden);
        assert_eq!(get("u").text.as_deref(), Some("do it"));
        assert_eq!(get("u").images.len(), 1);
        let a = get("a");
        assert_eq!(a.thinking.as_deref(), Some("hmm"));
        assert_eq!(a.tool_calls[0].intent.as_deref(), Some("List"));
        assert_eq!(a.usage.as_ref().unwrap().total_tokens, Some(115));
        assert_eq!(a.parent_id.as_deref(), Some("u"));
        let r = get("r").tool_result.as_ref().unwrap();
        assert_eq!(r.tool_call_id, "c1");
        assert_eq!(r.text, "");
        assert!(r.body_omitted);
        assert_eq!(r.text_chars, Some(5));
        assert_eq!(get("k").text.as_deref(), Some("sum"));
    }

    #[test]
    fn assistant_narration_is_explicit_and_keeps_content_order() {
        let line = r#"{"type":"message","id":"a","message":{"role":"assistant","content":[{"type":"thinking","thinking":"private thought"},{"type":"text","text":"before"},{"type":"thinking","thinking":"spoken update","narration":true},{"type":"toolCall","id":"c1","name":"bash","arguments":{}},{"type":"text","text":"after"}]}}"#;
        let item = normalize_entry(&serde_json::from_str(line).unwrap()).unwrap();

        assert_eq!(item.thinking.as_deref(), Some("private thought"));
        assert_eq!(
            item.text.as_deref(),
            Some("before\n\nspoken update\n\nafter")
        );
        assert!(matches!(
            item.assistant_parts.as_slice(),
            [
                AssistantContentPart::Thinking { text: before },
                AssistantContentPart::Text { text: first },
                AssistantContentPart::Narration { text: narration },
                AssistantContentPart::Tool { id },
                AssistantContentPart::Text { text: after },
            ] if before == "private thought"
                && first == "before"
                && narration == "spoken update"
                && id == "c1"
                && after == "after"
        ));
    }

    #[test]
    fn assistant_ignores_empty_or_non_prose_narration_and_preserves_separators() {
        let entry = serde_json::json!({"type":"message", "message":{
            "role":"assistant", "content":[
                {"type":"text", "text":"  first"},
                {"type":"thinking", "thinking":" \n", "narration":true},
                {"type":"toolCall", "id":"c1", "name":"read", "narration":true},
                {"type":"thinking", "thinking":"private"},
                {"type":"text", "text":"second [Image #1] "}
            ]
        }});
        let item = normalize_entry(&entry).unwrap();
        assert_eq!(item.text.as_deref(), Some("first\n\nsecond"));
        assert_eq!(item.thinking.as_deref(), Some("private"));
        assert_eq!(item.tool_calls[0].id, "c1");
        assert!(item.assistant_parts.is_empty());
    }

    /// A user message whose only content is an image must stay visible: the
    /// text is empty by design, but hiding it drops the attachment from the
    /// chat transcript.
    #[test]
    fn image_only_user_message_is_not_hidden() {
        let line = r#"{"type":"message","id":"u2","parentId":"x","timestamp":"T","message":{"role":"user","content":[{"type":"image","data":"blob:sha256:abc"}]}}"#;
        let item = normalize_entry(&serde_json::from_str(line).unwrap()).unwrap();
        assert_eq!(item.kind, TranscriptKind::User);
        assert_eq!(item.text, None);
        assert_eq!(item.images.len(), 1);
        assert!(!item.hidden, "image-only message must stay visible");

        // Nothing at all (empty content) stays hidden.
        let empty = r#"{"type":"message","id":"u3","parentId":"x","timestamp":"T","message":{"role":"user","content":[]}}"#;
        let item = normalize_entry(&serde_json::from_str(empty).unwrap()).unwrap();
        assert!(item.hidden);

        // A system reminder alone stays hidden even though it carries no text.
        let reminder = r#"{"type":"message","id":"u4","parentId":"x","timestamp":"T","message":{"role":"user","content":[{"type":"text","text":"<system-reminder>x</system-reminder>"}]}}"#;
        let item = normalize_entry(&serde_json::from_str(reminder).unwrap()).unwrap();
        assert!(item.hidden);
    }

    #[test]
    fn user_submission_time_is_distinct_from_entry_time() {
        let line = r#"{"type":"message","id":"u","timestamp":"2026-01-01T00:01:00Z","message":{"role":"user","content":"run checks","timestamp":1767225600000}}"#;
        let item = normalize_entry(&serde_json::from_str(line).unwrap()).unwrap();
        assert_eq!(item.ts, "2026-01-01T00:01:00Z");
        assert_eq!(item.user_submitted_at, Some(1_767_225_600_000));
        let wire = serde_json::to_value(item).unwrap();
        assert_eq!(
            wire["userSubmittedAt"],
            serde_json::json!(1_767_225_600_000_i64)
        );
    }

    #[test]
    fn skill_prompt_starts_a_user_turn() {
        let line = r#"{"type":"custom_message","id":"sp","parentId":"x","timestamp":"T","customType":"skill-prompt","content":"[IMPORTANT: ...] # Visualize ...","display":true,"details":{"name":"visualize","prompt":"/skill:visualize chart this"}}"#;
        let item = normalize_entry(&serde_json::from_str(line).unwrap()).unwrap();
        assert_eq!(item.kind, TranscriptKind::User);
        assert_eq!(item.text.as_deref(), Some("/skill:visualize chart this"));
        assert!(!item.hidden);

        // Hidden skill prompts keep the generic custom mapping.
        let hidden = line.replace("\"display\":true", "\"display\":false");
        let item = normalize_entry(&serde_json::from_str(&hidden).unwrap()).unwrap();
        assert_eq!(item.kind, TranscriptKind::Custom);
    }

    #[test]
    fn incremental_reads_only_complete_lines() {
        let dir = std::env::temp_dir().join(format!("ompws-tr-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        // Last line is incomplete (no trailing newline).
        let partial = r#"{"type":"message","id":"z","message":{"role":"user""#;
        std::fs::write(&path, format!("{FIXTURE}{partial}")).unwrap();
        let page = read_page(&path, "S", 0, None).unwrap();
        let visible_ids = |items: &[TranscriptItem]| {
            items
                .iter()
                .filter(|item| !item.hidden)
                .map(|item| item.id.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(visible_ids(&page.items), ["m", "u", "a", "r", "k"]);
        assert_eq!(page.next_offset, FIXTURE.len() as u64);
        assert!(!page.reset);
        assert_eq!(page.tail_id.as_deref(), Some("k"));
        // Complete the line and read incrementally.
        std::fs::write(
            &path,
            format!("{FIXTURE}{partial},\"content\":\"more\"}}}}\n"),
        )
        .unwrap();
        let page2 = read_page(&path, "S", page.next_offset, page.tail_id.as_deref()).unwrap();
        assert!(!page2.reset);
        assert_eq!(page2.items[0].text.as_deref(), Some("more"));
        assert_eq!(page2.tail_id.as_deref(), Some("z"));
        // Nothing new: the tail is kept, no reset.
        let page2b = read_page(&path, "S", page2.next_offset, Some("z")).unwrap();
        assert!(!page2b.reset && page2b.items.is_empty());
        assert_eq!(page2b.tail_id.as_deref(), Some("z"));
        // Offset past EOF resets.
        let page3 = read_page(&path, "S", 10_000_000, None).unwrap();
        assert!(page3.reset);
        assert_eq!(visible_ids(&page3.items), ["m", "u", "a", "r", "k", "z"]);
        assert_eq!(sum_usage(&path).unwrap(), (Some(115), Some(0.5)));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    fn user_line(id: &str, text: &str) -> String {
        format!(
            r#"{{"type":"message","id":"{id}","timestamp":"T","message":{{"role":"user","content":[{{"type":"text","text":"{text}"}}]}}}}"#
        ) + "\n"
    }

    /// omp `/shake` rewrites the file in place (old tool results shrink), then
    /// the next turn is appended. The stale offset now points into the middle
    /// of the new content: reading from it skipped the user's message.
    #[test]
    fn rewritten_file_restarts_instead_of_skipping_entries() {
        let dir = std::env::temp_dir().join(format!("ompws-tr-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let big = "x".repeat(400);
        let before = user_line("u1", "first") + &user_line("r1", &big);
        std::fs::write(&path, &before).unwrap();
        let page = read_page(&path, "S", 0, None).unwrap();
        assert_eq!(page.tail_id.as_deref(), Some("r1"));

        // Shake shrinks r1, then a new turn is appended past the old offset.
        let after = user_line("u1", "first")
            + &user_line("r1", "elided")
            + &user_line("u2", "new message")
            + &user_line("a2", &big);
        std::fs::write(&path, &after).unwrap();
        assert!((page.next_offset as usize) < after.len());
        let page2 = read_page(&path, "S", page.next_offset, page.tail_id.as_deref()).unwrap();
        assert!(page2.reset);
        let ids: Vec<_> = page2.items.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, ["u1", "r1", "u2", "a2"]);

        // Same length rewrite: the offset is still a line boundary, but the
        // entry ending there is a different one.
        let before = user_line("u1", "first") + &user_line("aa", "old");
        std::fs::write(&path, &before).unwrap();
        let page = read_page(&path, "S", 0, None).unwrap();
        let after = user_line("u1", "first") + &user_line("bb", "new") + &user_line("u3", "next");
        std::fs::write(&path, &after).unwrap();
        let page2 = read_page(&path, "S", page.next_offset, page.tail_id.as_deref()).unwrap();
        assert!(page2.reset);
        assert_eq!(page2.items.len(), 3);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn line_ending_at_spans_chunks() {
        let dir = std::env::temp_dir().join(format!("ompws-tr-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        // A line longer than one 64 KiB backwards chunk, and the first line.
        let long = user_line("big", &"y".repeat(150_000));
        let content = user_line("u0", "head") + &long;
        std::fs::write(&path, &content).unwrap();
        let mut f = File::open(&path).unwrap();
        let end = content.len() as u64;
        let line = line_ending_at(&mut f, end).unwrap().unwrap();
        assert_eq!(line, long.trim_end().as_bytes());
        let first = user_line("u0", "head");
        let line = line_ending_at(&mut f, first.len() as u64).unwrap().unwrap();
        assert_eq!(line, first.trim_end().as_bytes());
        assert!(line_ending_at(&mut f, first.len() as u64 + 5)
            .unwrap()
            .is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn snapshot_tracks_last_level_and_context() {
        let dir = std::env::temp_dir().join(format!("ompws-snap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        let asst = |input: u64, cache: u64| {
            format!(
                r#"{{"type":"message","id":"a","message":{{"role":"assistant","content":[],"usage":{{"input":{input},"output":9,"cacheRead":{cache},"cacheWrite":0,"totalTokens":{}}}}}}}"#,
                input + cache + 9
            )
        };
        let body = [
            r#"{"type":"thinking_level_change","thinkingLevel":"low","configured":"auto"}"#
                .to_string(),
            asst(10, 100),
            r#"{"type":"thinking_level_change","thinkingLevel":"high"}"#.to_string(),
            asst(20, 200),
        ]
        .join("\n");
        std::fs::write(&path, &body).unwrap();
        let snap = session_snapshot(&path).unwrap();
        assert_eq!(snap.thinking_level.as_deref(), Some("high"));
        assert_eq!(snap.context_tokens, Some(220));
        assert_eq!(snap.plan_state, None);

        let compaction = r#"{"type":"compaction","summary":"s"}"#;
        std::fs::write(&path, format!("{body}\n{compaction}")).unwrap();
        assert_eq!(session_snapshot(&path).unwrap().context_tokens, None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn snapshot_prefers_provider_context_count_and_ignores_failed_requests() {
        let snapshot = snapshot_from_body(concat!(
            r#"{"type":"message","message":{"role":"assistant","stopReason":"stop","usage":{"input":90000,"cacheRead":40000,"cacheWrite":0,"contextTokens":82000},"contextSnapshot":{"historyRewriteTokensRemoved":2000}}}"#,
            "\n",
            r#"{"type":"message","message":{"role":"assistant","stopReason":"error","usage":{"input":1,"cacheRead":0,"cacheWrite":0}}}"#,
            "\n",
        ));
        assert_eq!(snapshot.context_tokens, Some(80_000));
    }

    fn snapshot_from_body(body: &str) -> SessionSnapshot {
        let dir = std::env::temp_dir().join(format!("ompws-snap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.jsonl");
        std::fs::write(&path, body).unwrap();
        let snapshot = session_snapshot(&path).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        snapshot
    }

    #[test]
    fn snapshot_keeps_latest_valid_plan_record() {
        let snapshot = snapshot_from_body(concat!(
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":{\"enabled\":true,\"approved\":true,\"phase\":\"approved\",\"lastContent\":\"old\"}}\n",
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":{\"enabled\":true,\"approved\":false,\"phase\":\"ready\",\"lastContent\":\"new\",\"extra\":{\"revision\":2}}}\n",
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":\n",
            "{\"type\":\"custom\",\"customType\":\"other\",\"data\":{\"lastContent\":\"wrong type\"}}\n",
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":[]}\n",
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":null}\n",
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\"}\n",
        ));
        assert_eq!(
            snapshot.plan_state,
            Some(serde_json::json!({
                "enabled": true,
                "approved": false,
                "phase": "ready",
                "lastContent": "new",
                "extra": { "revision": 2 }
            }))
        );
    }

    #[test]
    fn snapshot_disabled_plan_replaces_approved_plan() {
        let snapshot = snapshot_from_body(concat!(
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":{\"enabled\":true,\"approved\":true,\"phase\":\"approved\",\"lastContent\":\"approved\"}}\n",
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":{\"enabled\":false,\"approved\":false,\"phase\":\"off\",\"lastContent\":\"\"}}\n",
        ));
        assert_eq!(
            snapshot.plan_state,
            Some(serde_json::json!({
                "enabled": false,
                "approved": false,
                "phase": "off",
                "lastContent": ""
            }))
        );
    }

    #[test]
    fn snapshot_ignores_spoofed_plan_content() {
        let snapshot = snapshot_from_body(concat!(
            "{\"type\":\"message\",\"customType\":\"ompws-plan-state\",\"data\":{\"enabled\":true},\"message\":{\"role\":\"user\",\"content\":[]}}\n",
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",\"data\":{\"enabled\":true}}]}}\n",
            "{\"type\":\"custom_message\",\"customType\":\"ompws-plan-state\",\"data\":{\"enabled\":true}}\n",
            "{\"type\":\"custom\",\"customType\":\"other\",\"data\":{\"customType\":\"ompws-plan-state\",\"enabled\":true}}\n",
        ));
        assert_eq!(snapshot, SessionSnapshot::default());
    }

    #[test]
    fn snapshot_ignores_unterminated_plan_tail() {
        let approved = concat!(
            "{\"type\":\"custom\",\"customType\":\"ompws-plan-state\",",
            "\"data\":{\"enabled\":true,\"approved\":true,\"lastContent\":\"saved\"}}\n",
        );
        for tail in [
            r#"{"type":"custom","customType":"ompws-plan-state","data":{"enabled":false"#,
            r#"{"type":"custom","customType":"ompws-plan-state","data":{"enabled":false,"lastContent":{"type":"compaction"}}}"#,
        ] {
            let snapshot = snapshot_from_body(&format!("{approved}{tail}"));
            assert_eq!(
                snapshot.plan_state,
                Some(serde_json::json!({
                    "enabled": true,
                    "approved": true,
                    "lastContent": "saved"
                }))
            );
        }
    }

    #[test]
    fn user_role_tool_result_normalizes_as_tool_result() {
        let line = r#"{"type":"message","id":"x","timestamp":"T","message":{"role":"user","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"output"},{"type":"image","mimeType":"image/jpg","data":"/9j/"}],"isError":true}}"#;
        let items = normalize_lines(line.as_bytes());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, TranscriptKind::ToolResult);
        let r = items[0].tool_result.as_ref().unwrap();
        assert_eq!(r.tool_call_id, "c1");
        assert_eq!(r.text, "");
        assert!(r.body_omitted);
        assert_eq!(r.text_chars, Some(6));
        assert!(r.is_error);
        assert!(items[0].images.is_empty());
        assert!(r.images.is_empty());
        assert_eq!(r.image_count, Some(1));
    }

    #[test]
    fn tool_result_images_keep_missing_slots_but_drop_untrusted_inputs() {
        let line = r#"{"type":"message","id":"x","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[
            {"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="},
            {"type":"image","mimeType":"image/gif","data":"blob:sha256:0000000000000000000000000000000000000000000000000000000000000000"},
            {"type":"image","mimeType":"image/svg+xml","data":"AAAA"},
            {"type":"image","mimeType":"image/png","path":"/tmp/untrusted.png"},
            {"type":"image","mimeType":"image/png","data":"https://example.invalid/image.png"},
            {"type":"image","mimeType":"image/png","data":"blob:sha256:../image.png"},
            {"type":"image","mimeType":"image/png","data":"blob:sha256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
            {"type":"image","mimeType":"image/png","data":"A==="},
            {"type":"image","mimeType":"image/png","data":"AB=="},
            {"type":"image","mimeType":"image/png","data":"AA-_"}
        ]}}"#;
        let parsed: Value = serde_json::from_str(line).unwrap();
        let raw_images = tool_output_images(parsed.pointer("/message/content"));
        assert_eq!(
            serde_json::to_value(raw_images).unwrap(),
            serde_json::json!([
                {"mimeType":"image/png","data":"iVBORw0KGgo="},
                {"mimeType":"image/gif"}
            ]),
        );
        let item = normalize_entry(&parsed).unwrap();
        assert_eq!(item.kind, TranscriptKind::ToolResult);
        assert!(!item.hidden);
        assert!(item.images.is_empty());
        let result = item.tool_result.unwrap();
        assert!(result.text.is_empty());
        assert!(result.body_omitted);
        assert!(result.images.is_empty());
        assert_eq!(result.image_count, Some(2));
        let without_images = serde_json::to_value(ToolResultInfo::default()).unwrap();
        assert!(without_images.get("images").is_none());
        let decoded: ToolResultInfo = serde_json::from_value(without_images).unwrap();
        assert!(decoded.images.is_empty());
    }

    #[test]
    fn tool_result_images_bound_inline_bytes_and_slots() {
        let image =
            |data: String| serde_json::json!({"type":"image","mimeType":"image/webp","data":data});
        let mut blocks = vec![
            image("A".repeat(MAX_INLINE_TOOL_OUTPUT_BYTES - 4)),
            image("A".repeat(8)),
        ];
        blocks.resize(MAX_TOOL_OUTPUT_IMAGES + 1, image("AA==".into()));
        let images = tool_output_images(Some(&Value::Array(blocks)));
        assert_eq!(images.len(), MAX_TOOL_OUTPUT_IMAGES);
        assert_eq!(
            images[0].data.as_ref().unwrap().len(),
            MAX_INLINE_TOOL_OUTPUT_BYTES - 4,
        );
        assert!(images[1].data.is_none());
        assert_eq!(images[2].data.as_deref(), Some("AA=="));
        assert!(images[3..].iter().all(|image| image.data.is_none()));
    }

    #[test]
    fn user_message_strips_system_reminders() {
        let line = r#"{"type":"message","id":"x","timestamp":"T","message":{"role":"user","content":[{"type":"text","text":"<system-reminder>note</system-reminder>\nactual prompt"}]}}"#;
        let items = normalize_lines(line.as_bytes());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].kind, TranscriptKind::User);
        assert_eq!(items[0].text.as_deref(), Some("actual prompt"));
        assert!(items[0].hidden);
    }

    #[test]
    fn request_stats_parsed_for_assistant_messages() {
        let with = r#"{"type":"message","id":"a","timestamp":"T","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"model":"m","stopReason":"stop","duration":6967.0,"ttft":2400,"completedAt":1759345643000,"usage":{"input":2,"output":306,"cacheRead":27000,"cacheWrite":3592}}}"#;
        let item = normalize_entry(&serde_json::from_str(with).unwrap()).unwrap();
        assert_eq!(item.kind, TranscriptKind::Assistant);
        assert_eq!(item.duration, Some(6967));
        assert_eq!(item.ttft, Some(2400));
        assert_eq!(item.completed_at, Some(1_759_345_643_000));

        // Older transcripts carry none of them: every field stays None.
        let old = r#"{"type":"message","id":"b","timestamp":"T","message":{"role":"assistant","content":[{"type":"text","text":"ok"}],"usage":{"output":1}}}"#;
        let item = normalize_entry(&serde_json::from_str(old).unwrap()).unwrap();
        assert_eq!(
            (item.duration, item.ttft, item.completed_at),
            (None, None, None)
        );

        // Non-assistant items and non-numeric values never carry request stats.
        let user = r#"{"type":"message","id":"c","timestamp":"T","message":{"role":"user","content":[{"type":"text","text":"hi"}],"duration":10,"ttft":"1","completedAt":true}}"#;
        let item = normalize_entry(&serde_json::from_str(user).unwrap()).unwrap();
        assert_eq!(
            (item.duration, item.ttft, item.completed_at),
            (None, None, None)
        );
        let bad = r#"{"type":"message","id":"d","timestamp":"T","message":{"role":"assistant","content":[],"duration":"1s","ttft":-5,"completedAt":null}}"#;
        let item = normalize_entry(&serde_json::from_str(bad).unwrap()).unwrap();
        assert_eq!(
            (item.duration, item.ttft, item.completed_at),
            (None, None, None)
        );
    }

    #[test]
    fn tool_result_details_keep_only_what_the_ui_reads() {
        let line = |name: &str, details: &str| {
            format!(
                r#"{{"type":"message","id":"r","timestamp":"T","message":{{"role":"toolResult","toolCallId":"c","toolName":"{name}","content":[{{"type":"text","text":"out"}}],"details":{details}}}}}"#
            )
        };
        let details = |name: &str, d: &str| {
            let item = normalize_entry(&serde_json::from_str(&line(name, d)).unwrap()).unwrap();
            item.tool_result.unwrap().details
        };
        // read: the duplicated display copy is dropped, nothing else is used.
        assert_eq!(
            details("read", r#"{"displayContent":"out","totalLines":1}"#),
            None
        );
        // edit: diff body is stripped for collapsed list view; diff stats carry the badge.
        let edit_item = normalize_entry(
            &serde_json::from_str(&line(
                "edit",
                r#"{"diff":" 1|a\n-2|old\n+2|new","oldText":"a","newText":"b","perFileResults":[1]}"#,
            ))
            .unwrap(),
        )
        .unwrap();
        let edit_res = edit_item.tool_result.unwrap();
        assert_eq!(edit_res.details, None);
        assert!(edit_res.body_omitted);
        assert_eq!(edit_res.diff_adds, Some(1));
        assert_eq!(edit_res.diff_dels, Some(1));
        assert_eq!(edit_res.text_chars, Some(3));
        // task / ask results are rendered from details.
        let task = r#"{"results":[{"id":"A"}],"progress":[]}"#;
        assert_eq!(
            details("task", task),
            Some(serde_json::from_str(task).unwrap())
        );
        assert!(details("ask", r#"{"results":[]}"#).is_some());
        // vecway_automation (or any tool result with draftId): preserves draftId,
        // infers action="propose" when missing, and reads nested draft.id.
        assert_eq!(
            details(
                "vecway_automation",
                r#"{"draftId":"d-1","draft":{"id":"sched-nested","name":"n"},"extra":"drop"}"#
            ),
            Some(serde_json::json!({
                "draftId": "d-1",
                "action": "propose",
                "scheduleId": "sched-nested"
            }))
        );
        assert_eq!(
            details(
                "custom_tool",
                r#"{"draftId":"d-2","action":"update","scheduleId":"sched-top"}"#
            ),
            Some(serde_json::json!({
                "draftId": "d-2",
                "action": "update",
                "scheduleId": "sched-top"
            }))
        );
        // vecway_space: preserves draftId, infers action="propose", and extracts spaceId.
        assert_eq!(
            details(
                "vecway_space",
                r#"{"draftId":"space-draft-1","draft":{"id":"custom-writing","name":"Writing"},"extra":"drop"}"#
            ),
            Some(serde_json::json!({
                "draftId": "space-draft-1",
                "action": "propose",
                "spaceId": "custom-writing"
            }))
        );
    }

    #[test]
    fn compact_hashline_edit_preserves_target_paths() {
        let (args, omitted) = slim_tool_args(
            "edit",
            &serde_json::json!({
                "input": "[src/a.ts#1A2B]\nPUT 1.=1:\n+hi\n[src/b.ts#3C4D]\nPUT 2.=2:\n+yo\n"
            }),
        );
        assert!(omitted);
        assert_eq!(
            args,
            serde_json::json!({ "paths": ["src/a.ts", "src/b.ts"] })
        );
    }

    #[test]
    fn compact_task_batch_preserves_lightweight_identities() {
        for tool in ["task", "agent"] {
            let (args, omitted) = slim_tool_args(
                tool,
                &serde_json::json!({
                    "context": "shared context",
                    "assignment": "heavy assignment",
                    "tasks": [{
                        "id": "worker-1",
                        "name": "Parser",
                        "agent": "task",
                        "description": "Parse input",
                        "solutionSpace": "backend",
                        "task": "x".repeat(200),
                        "assignment": "full assignment",
                        "extra": "y".repeat(5000)
                    }]
                }),
            );
            assert!(omitted);
            assert_eq!(
                args,
                serde_json::json!({ "tasks": [{
                "id": "worker-1",
                "name": "Parser",
                "agent": "task",
                "description": "Parse input",
                "solutionSpace": "backend",
                "task": "x".repeat(160)
            }] })
            );
        }
    }

    #[test]
    fn preserves_error_message_even_when_partial_text_streamed() {
        let partial_err = r#"{"type":"message","id":"ae","timestamp":"T","message":{"role":"assistant","stopReason":"error","errorMessage":"Connection reset by peer","content":[{"type":"text","text":"Partial answer before drop"}]}}"#;
        let item = normalize_entry(&serde_json::from_str(partial_err).unwrap()).unwrap();
        assert_eq!(item.stop_reason.as_deref(), Some("error"));
        assert_eq!(item.text.as_deref(), Some("Partial answer before drop"));
        assert_eq!(
            item.error_message.as_deref(),
            Some("Connection reset by peer")
        );

        let empty_err = r#"{"type":"message","id":"ae2","timestamp":"T","message":{"role":"assistant","stopReason":"error","errorMessage":"429 Too Many Requests","content":[]}}"#;
        let item2 = normalize_entry(&serde_json::from_str(empty_err).unwrap()).unwrap();
        assert_eq!(item2.stop_reason.as_deref(), Some("error"));
        assert_eq!(item2.text.as_deref(), Some("429 Too Many Requests"));
        assert_eq!(
            item2.error_message.as_deref(),
            Some("429 Too Many Requests")
        );
    }

    #[test]
    fn scans_latest_ompws_space_state_from_transcript() {
        let dir = std::env::temp_dir().join(format!("ompws-space-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        std::fs::write(
            &path,
            concat!(
                "{\"type\":\"custom\",\"customType\":\"ompws-space-state\",\"data\":{\"v\":1,\"mode\":\"active\",\"drafts\":[]}}\n",
                "{\"type\":\"custom\",\"customType\":\"ompws-space-state\",\"data\":{\"v\":1,\"mode\":\"active\",\"drafts\":[{\"v\":1,\"draftId\":\"sd-1\",\"status\":\"pending\",\"draft\":{\"name\":\"Writing\"}}]}}\n",
            ),
        )
        .unwrap();
        let found = session_snapshot(&path).unwrap().space_state.unwrap();
        assert_eq!(found["mode"], "active");
        assert_eq!(found["drafts"][0]["draftId"], "sd-1");
        assert_eq!(found["drafts"][0]["draft"]["name"], "Writing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn collapsed_tool_filter_strips_heavy_args_and_result_body_while_keeping_badges() {
        let big_content = "fn main() {}\n".repeat(400);
        let call_entry = serde_json::json!({
            "type": "message",
            "id": "a1",
            "timestamp": "T1",
            "message": {
                "role": "assistant",
                "content": [{
                    "type": "toolCall",
                    "id": "tc-write",
                    "name": "write",
                    "arguments": {
                        "path": "src/main.rs",
                        "content": big_content
                    }
                }, {
                    "type": "toolCall",
                    "id": "tc-task",
                    "name": "task",
                    "arguments": {
                        "agent": "worker",
                        "description": "Audit code",
                        "task": "t".repeat(220)
                    }
                }]
            }
        });
        let item = normalize_entry(&call_entry).unwrap();
        assert_eq!(
            item.tool_calls[0].args,
            serde_json::json!({ "path": "src/main.rs" })
        );
        assert!(item.tool_calls[0].args_omitted);
        assert_eq!(item.tool_calls[1].args["agent"], "worker");
        assert_eq!(
            item.tool_calls[1].args["task"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            160
        );
        assert!(item.tool_calls[1].args_omitted);

        let res_entry = serde_json::json!({
            "type": "message",
            "id": "r1",
            "timestamp": "T2",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-write",
                "toolName": "edit",
                "content": [
                    { "type": "text", "text": "applied 2 hunks" },
                    { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo=" }
                ],
                "details": {
                    "diff": "--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n-old\n+new1\n+new2\n ctx"
                }
            }
        });
        let res_item = normalize_entry(&res_entry).unwrap();
        let tr = res_item.tool_result.unwrap();
        assert!(tr.body_omitted);
        assert_eq!(tr.text, "");
        assert_eq!(tr.text_chars, Some(15));
        assert_eq!(tr.diff_adds, Some(2));
        assert_eq!(tr.diff_dels, Some(1));
        assert!(tr.details.is_none());
        assert!(tr.images.is_empty());
        assert_eq!(tr.image_count, Some(1));
    }

    #[test]
    fn layer2_guardrail_omits_oversized_unknown_fields_on_surface_and_ordinary_tools() {
        let huge = "x".repeat(UNKNOWN_FIELD_MAX_BYTES + 256);
        let task_entry = serde_json::json!({
            "type": "message",
            "id": "r-task",
            "timestamp": "T",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-task",
                "toolName": "task",
                "content": [{ "type": "text", "text": "done" }],
                "details": {
                    "progress": [{ "step": 1 }],
                    "futureGiantBlob": huge
                }
            }
        });
        let item = normalize_entry(&task_entry).unwrap();
        let tr = item.tool_result.unwrap();
        let det = tr.details.unwrap();
        assert!(det.get("progress").is_some());
        assert!(det.get("futureGiantBlob").is_none());
        assert!(tr.body_omitted);
        assert_eq!(tr.text, "done");

        let unknown_tool_entry = serde_json::json!({
            "type": "message",
            "id": "r-unk",
            "timestamp": "T",
            "message": {
                "role": "toolResult",
                "toolCallId": "tc-unk",
                "toolName": "custom_future_tool",
                "content": [],
                "details": {
                    "futureGiantPayload": "y".repeat(UNKNOWN_FIELD_MAX_BYTES + 100)
                }
            }
        });
        let unk = normalize_entry(&unknown_tool_entry)
            .unwrap()
            .tool_result
            .unwrap();
        assert!(unk.details.is_none());
        assert!(unk.body_omitted);
    }

    #[test]
    fn transcript_pages_preserve_only_valid_privacy_restored_metadata() {
        use serde_json::json;

        let entry = |index, tool_name, details| {
            let mut item = window_entry(index, "done");
            item["message"]["role"] = json!("toolResult");
            item["message"]["toolCallId"] = json!(format!("call-{index}"));
            item["message"]["toolName"] = json!(tool_name);
            item["message"]["details"] = details;
            item
        };
        let huge = "x".repeat(UNKNOWN_FIELD_MAX_BYTES + 100);
        let fixture = WindowFixture::new(&[
            entry(
                0,
                "edit",
                json!({
                    "vecwayPrivacyRestored": true,
                    "diff": "-a\n+b",
                    "futureGiantPayload": huge,
                    "other": "not retained"
                }),
            ),
            entry(
                1,
                "task",
                json!({
                    "vecwayPrivacyRestored": true,
                    "progress": [{"step": 1}],
                    "futureGiantPayload": huge
                }),
            ),
            entry(
                2,
                "ask",
                json!({"vecwayPrivacyRestored": "true", "answers": {"q": "yes"}}),
            ),
            entry(3, "edit", json!({"vecwayPrivacyRestored": false})),
        ]);

        let window = fixture.window(None, None);
        let legacy = read_page_full(&fixture.0, "s", 0, None).unwrap();
        for (items, compact) in [(&window.items, true), (&legacy.items, false)] {
            let result = |index: usize| items[index].tool_result.as_ref().unwrap();
            let expected = if compact {
                json!({"vecwayPrivacyRestored": true})
            } else {
                json!({"vecwayPrivacyRestored": true, "diff": "-a\n+b"})
            };
            assert_eq!(result(0).details.as_ref(), Some(&expected));
            let task_details = result(1).details.as_ref().unwrap();
            assert_eq!(task_details["vecwayPrivacyRestored"], true);
            if compact {
                assert_eq!(
                    task_details,
                    &json!({"vecwayPrivacyRestored": true, "progress": [{"step": 1}]})
                );
                assert!(result(1).body_omitted);
            }
            assert_eq!(
                result(2).details.as_ref(),
                Some(&json!({"answers": {"q": "yes"}}))
            );
            assert!(result(3).details.is_none());
        }
    }

    #[test]
    fn read_tool_detail_streams_full_original_args_text_diff_and_images() {
        let dir = std::env::temp_dir().join(format!("ompws-detail-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let full_content = "line1\nline2\n".repeat(300);
        let diff = "--- a/f.rs\n+++ b/f.rs\n-old\n+new\n";
        let lines = [
            serde_json::json!({
                "type": "message",
                "id": "a1",
                "message": {
                    "role": "assistant",
                    "content": [{
                        "type": "toolCall",
                        "id": "tc-full",
                        "name": "edit",
                        "arguments": { "path": "f.rs", "content": full_content }
                    }]
                }
            }),
            serde_json::json!({
                "type": "message",
                "id": "r1",
                "message": {
                    "role": "toolResult",
                    "toolCallId": "tc-full",
                    "toolName": "edit",
                    "isError": false,
                    "content": [
                        { "type": "text", "text": "edited successfully" },
                        { "type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo=" }
                    ],
                    "details": { "diff": diff, "extra": 42 }
                }
            }),
        ];
        let body = lines.iter().map(|v| format!("{v}\n")).collect::<String>();
        std::fs::write(&path, body).unwrap();

        let detail = read_tool_detail(&path, "tc-full").unwrap().unwrap();
        assert_eq!(detail.tool_call_id, "tc-full");
        assert_eq!(detail.tool_name, "edit");
        assert_eq!(detail.args.unwrap()["content"], full_content);
        assert_eq!(detail.text, "edited successfully");
        assert!(!detail.is_error);
        assert_eq!(detail.details.unwrap()["diff"], diff);
        assert_eq!(detail.images.len(), 1);
        assert_eq!(detail.images[0].data.as_deref(), Some("iVBORw0KGgo="));
        assert!(read_tool_detail(&path, "missing").unwrap().is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_page_full_preserves_unomitted_tool_args_text_diff_and_images() {
        let dir = std::env::temp_dir().join(format!("ompws-full-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let body = concat!(
            r#"{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"write","arguments":{"path":"x.rs","content":"fn f() {}"}}]}}"#,
            "\n",
            r#"{"type":"message","id":"r1","message":{"role":"toolResult","toolCallId":"c1","toolName":"edit","content":[{"type":"text","text":"wrote x.rs"},{"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="}],"details":{"diff":"-a\n+b","oldText":"a","newText":"b"}}}"#,
            "\n",
        );
        std::fs::write(&path, body).unwrap();

        let compact = read_page(&path, "S", 0, None).unwrap();
        assert!(compact.items[0].tool_calls[0].args_omitted);
        assert!(compact.items[1].tool_result.as_ref().unwrap().body_omitted);

        let full = read_page_full(&path, "S", 0, None).unwrap();
        assert!(!full.items[0].tool_calls[0].args_omitted);
        assert_eq!(full.items[0].tool_calls[0].args["content"], "fn f() {}");
        let tr = full.items[1].tool_result.as_ref().unwrap();
        assert!(!tr.body_omitted);
        assert_eq!(tr.text, "wrote x.rs");
        assert_eq!(tr.details, Some(serde_json::json!({ "diff": "-a\n+b" })));
        assert_eq!(tr.images.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

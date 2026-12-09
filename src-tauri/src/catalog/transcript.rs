//! Transcript normalization (`get_transcript`) and transcript usage sums.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::LazyLock;

use serde_json::Value;

use super::parse::{content_text, resolve_blob_path};
use crate::contracts::{
    AssistantContentPart, SessionSnapshot, ToolCall, ToolDetail, ToolOutputImage, ToolResultInfo,
    TranscriptItem, TranscriptKind, TranscriptPage, Usage,
};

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

/// Apply Layer 2 guardrail to surface tool `details` (`ask`, `task`, `agent`):
/// retain known fields and small extras, but drop any unknown field > 4 KiB
/// with a once-per-key warning. Returns `(guarded_details, omitted_any)`.
pub(crate) fn guard_surface_details(tool_name: &str, details: &Value) -> (Option<Value>, bool) {
    let Some(map) = details.as_object() else {
        if let Some(bytes) = json_exceeds_bytes(details, UNKNOWN_FIELD_MAX_BYTES) {
            warn_oversized_unknown_field(tool_name, "<details>", bytes);
            return (None, true);
        }
        return (Some(details.clone()), false);
    };
    let mut out = serde_json::Map::with_capacity(map.len());
    let mut omitted = false;
    for (k, v) in map {
        if !is_known_surface_detail_key(tool_name, k) {
            if let Some(bytes) = json_exceeds_bytes(v, UNKNOWN_FIELD_MAX_BYTES) {
                warn_oversized_unknown_field(tool_name, k, bytes);
                omitted = true;
                continue;
            }
        }
        out.insert(k.clone(), v.clone());
    }
    ((!out.is_empty()).then_some(Value::Object(out)), omitted)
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
        if !is_known_ordinary_detail_key(k) {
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
        return if compact {
            guard_surface_details(tool_name, details)
        } else {
            (Some(details.clone()), false)
        };
    }
    let unknown_oversized = if compact {
        warn_unknown_oversized_details(tool_name, details)
    } else {
        false
    };
    let mut out = serde_json::Map::new();
    if !compact {
        if let Some(diff) = details.get("diff").filter(|d| d.is_string()) {
            out.insert("diff".into(), diff.clone());
        }
    }
    let has_draft_id = details
        .get("draftId")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if tool_name == "vecway_space" {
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
                item.hidden = (clean.is_empty() && item.images.is_empty())
                    || raw.trim_start().starts_with("<system-reminder>");
                item.text = opt(clean.to_string());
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
            let mut assistant_parts = Vec::new();
            for block in msg
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let text = s(block, "text");
                        if !text.trim().is_empty() {
                            texts.push(text.clone());
                            if block.get("narration").and_then(Value::as_bool) == Some(true) {
                                assistant_parts.push(AssistantContentPart::Narration { text });
                            } else {
                                assistant_parts.push(AssistantContentPart::Text { text });
                            }
                        }
                    }
                    Some("thinking") => {
                        let text = s(block, "thinking");
                        if text.trim().is_empty() {
                            continue;
                        }
                        if block.get("narration").and_then(Value::as_bool) == Some(true) {
                            texts.push(text.clone());
                            assistant_parts.push(AssistantContentPart::Narration { text });
                        } else {
                            thinking.push(text.clone());
                            assistant_parts.push(AssistantContentPart::Thinking { text });
                        }
                    }
                    Some("toolCall") => {
                        let id = s(block, "id");
                        if !id.is_empty() {
                            assistant_parts.push(AssistantContentPart::Tool { id: id.clone() });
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
            let raw_text = opt(texts.join("\n\n")).or_else(|| error_message.clone());
            if texts.is_empty() {
                if let Some(text) = raw_text.as_ref().filter(|text| !text.trim().is_empty()) {
                    assistant_parts.push(AssistantContentPart::Text { text: text.clone() });
                }
            }
            if assistant_parts
                .iter()
                .any(|part| matches!(part, AssistantContentPart::Narration { .. }))
            {
                item.assistant_parts = assistant_parts;
            }
            item.text = raw_text
                .map(|t| super::parse::strip_image_markers(&t))
                .filter(|t| !t.trim().is_empty());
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
    let full_text = content_text(content);
    let text_chars = Some(full_text.chars().count() as u64);
    let raw_diff = raw_details
        .and_then(|d| d.get("diff"))
        .and_then(Value::as_str);
    let (diff_adds, diff_dels) = raw_diff.map_or((None, None), count_diff_lines);
    let (details, unknown_oversized) = slim_details_with_mode(&tool_name, raw_details, compact);
    let keep_full = !compact || is_surface_tool(&tool_name);

    let (text, images, image_count, body_omitted) = if keep_full {
        let images = tool_output_images(content);
        let image_count = (!images.is_empty()).then_some(images.len() as u32);
        (full_text, images, image_count, compact && unknown_oversized)
    } else {
        let img_count = count_tool_output_images(content);
        let image_count = (img_count > 0).then_some(img_count);
        let omitted =
            !full_text.is_empty() || raw_diff.is_some() || img_count > 0 || unknown_oversized;
        (String::new(), Vec::new(), image_count, omitted)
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
        text_chars,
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
                if let Some(u) = v.pointer("/message/usage") {
                    let u = parse_usage(u);
                    if let Some(prompt) = u.input.zip(u.cache_read).zip(u.cache_write).and_then(
                        |((input, read), write)| input.checked_add(read)?.checked_add(write),
                    ) {
                        snap.context_tokens = Some(prompt);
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

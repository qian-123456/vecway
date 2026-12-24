//! Outbound RPC frame slimming and per-session burst coalescing.
//!
//! Streaming `message_update` and `tool_execution_update` frames carry cumulative
//! snapshots that can saturate Tauri IPC and broadcast buffers when emitted per
//! token/chunk. This module strips redundant tool `details` (matching
//! `catalog::transcript::slim_details`) and coalesces streaming bursts per
//! `(session_id, key)` within a short window while preserving strict barrier
//! ordering.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::Value;

use crate::catalog::parse::{content_text, content_text_chars};
use crate::catalog::transcript::{
    count_diff_lines, count_tool_output_images, guard_surface_details, is_surface_tool,
    json_exceeds_bytes, slim_details, slim_details_legacy, slim_tool_args, tool_output_images,
    PRIVACY_RESTORED_DETAIL,
};
use crate::contracts::ToolDetail;
use crate::rpc::process::{OutEvent, OutSink};

pub(crate) const DEFAULT_BATCH_WINDOW: Duration = Duration::from_millis(40);
/// Total memory cap across all sessions for the active-run un-filtered tool cache.
const LIVE_TOOL_DETAIL_MAX_BYTES: usize = 16 * 1024 * 1024;

struct CachedToolDetail {
    detail: ToolDetail,
    bytes: usize,
}

/// Bounded in-memory cache of raw un-filtered tool args/output/details/images
/// for currently active turns. Populated BEFORE outbound Layer 1+2 filtering
/// and cleared per session on `agent_end` / `session_settled` / process exit.
struct LiveToolDetailCache {
    max_bytes: usize,
    total_bytes: usize,
    entries: HashMap<(String, String), CachedToolDetail>,
    order: VecDeque<(String, String)>,
}

impl LiveToolDetailCache {
    fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            total_bytes: 0,
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn estimate_json_bytes(v: &Value) -> usize {
        match v {
            Value::Null => 4,
            Value::Bool(b) => {
                if *b {
                    4
                } else {
                    5
                }
            }
            Value::Number(_) => 12,
            Value::String(s) => s.len() + 2,
            Value::Array(items) => {
                2 + items
                    .iter()
                    .map(|item| Self::estimate_json_bytes(item) + 1)
                    .sum::<usize>()
            }
            Value::Object(map) => {
                2 + map
                    .iter()
                    .map(|(k, val)| k.len() + 4 + Self::estimate_json_bytes(val))
                    .sum::<usize>()
            }
        }
    }

    fn estimate_detail_bytes(d: &ToolDetail) -> usize {
        let args_bytes = d.args.as_ref().map_or(0, Self::estimate_json_bytes);
        let details_bytes = d.details.as_ref().map_or(0, Self::estimate_json_bytes);
        let images_bytes: usize = d
            .images
            .iter()
            .map(|img| {
                img.mime_type.len()
                    + img.path.as_deref().map_or(0, str::len)
                    + img.data.as_deref().map_or(0, str::len)
                    + 32
            })
            .sum();
        d.tool_call_id.len()
            + d.tool_name.len()
            + d.text.len()
            + args_bytes
            + details_bytes
            + images_bytes
            + 64
    }

    fn upsert(
        &mut self,
        session_id: &str,
        tool_call_id: &str,
        update: impl FnOnce(&mut ToolDetail),
    ) {
        if session_id.is_empty() || tool_call_id.is_empty() {
            return;
        }
        let key = (session_id.to_string(), tool_call_id.to_string());
        let mut detail = if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes);
            self.order.retain(|k| k != &key);
            prev.detail
        } else {
            ToolDetail {
                tool_call_id: tool_call_id.to_string(),
                ..Default::default()
            }
        };
        update(&mut detail);
        let bytes = Self::estimate_detail_bytes(&detail);
        if bytes > self.max_bytes {
            // Single entry exceeds the whole cache cap; drop it so live memory stays bounded.
            return;
        }
        while self.total_bytes.saturating_add(bytes) > self.max_bytes {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.bytes);
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries
            .insert(key.clone(), CachedToolDetail { detail, bytes });
        self.order.push_back(key);
    }

    fn get(&self, session_id: &str, tool_call_id: &str) -> Option<ToolDetail> {
        let key = (session_id.to_string(), tool_call_id.to_string());
        self.entries.get(&key).map(|e| e.detail.clone())
    }

    fn clear_session(&mut self, session_id: &str) {
        if session_id.is_empty() || self.entries.is_empty() {
            return;
        }
        let mut removed_bytes = 0usize;
        self.entries.retain(|(sid, _), entry| {
            if sid == session_id {
                removed_bytes = removed_bytes.saturating_add(entry.bytes);
                false
            } else {
                true
            }
        });
        self.order.retain(|(sid, _)| sid != session_id);
        self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
    }

    fn record_frame(&mut self, session_id: &str, frame: &Value) {
        match frame.get("type").and_then(Value::as_str) {
            Some("tool_execution_start") => {
                let Some(call_id) = frame.get("toolCallId").and_then(Value::as_str) else {
                    return;
                };
                let tool_name = frame.get("toolName").and_then(Value::as_str).unwrap_or("");
                let args = frame.get("args").cloned();
                self.upsert(session_id, call_id, |d| {
                    if !tool_name.is_empty() {
                        d.tool_name = tool_name.to_string();
                    }
                    if args.is_some() {
                        d.args = args;
                    }
                });
            }
            Some("tool_execution_update") => {
                let Some(call_id) = frame.get("toolCallId").and_then(Value::as_str) else {
                    return;
                };
                let Some(partial) = frame.get("partialResult") else {
                    return;
                };
                let tool_name = frame.get("toolName").and_then(Value::as_str).unwrap_or("");
                let content = partial.get("content");
                let text = content_text(content);
                let details = partial.get("details").cloned();
                let images = tool_output_images(content);
                self.upsert(session_id, call_id, |d| {
                    if !tool_name.is_empty() {
                        d.tool_name = tool_name.to_string();
                    }
                    d.text = text;
                    if details.is_some() {
                        d.details = details;
                    }
                    if !images.is_empty() {
                        d.images = images;
                    }
                });
            }
            Some("tool_execution_end") => {
                let Some(call_id) = frame.get("toolCallId").and_then(Value::as_str) else {
                    return;
                };
                let tool_name = frame.get("toolName").and_then(Value::as_str).unwrap_or("");
                let is_error = frame
                    .get("isError")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let result = frame.get("result");
                let content = result.and_then(|r| r.get("content"));
                let text = content_text(content);
                let details = result.and_then(|r| r.get("details")).cloned();
                let images = tool_output_images(content);
                self.upsert(session_id, call_id, |d| {
                    if !tool_name.is_empty() {
                        d.tool_name = tool_name.to_string();
                    }
                    d.is_error = is_error;
                    if !text.is_empty() || content.is_some() {
                        d.text = text;
                    }
                    if details.is_some() {
                        d.details = details;
                    }
                    if !images.is_empty() {
                        d.images = images;
                    }
                });
            }
            Some("message_end") => {
                let Some(msg) = frame.get("message") else {
                    return;
                };
                let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
                if role == "toolResult"
                    || (role == "user"
                        && (msg.get("toolCallId").is_some() || msg.get("toolName").is_some()))
                {
                    let Some(call_id) = msg.get("toolCallId").and_then(Value::as_str) else {
                        return;
                    };
                    let tool_name = msg.get("toolName").and_then(Value::as_str).unwrap_or("");
                    let is_error = msg.get("isError").and_then(Value::as_bool).unwrap_or(false);
                    let content = msg.get("content");
                    let text = content_text(content);
                    let details = msg.get("details").cloned();
                    let images = tool_output_images(content);
                    self.upsert(session_id, call_id, |d| {
                        if !tool_name.is_empty() {
                            d.tool_name = tool_name.to_string();
                        }
                        d.is_error = is_error;
                        d.text = text;
                        if details.is_some() {
                            d.details = details;
                        }
                        d.images = images;
                    });
                } else if role == "assistant" {
                    for block in msg
                        .get("content")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                    {
                        if block.get("type").and_then(Value::as_str) != Some("toolCall") {
                            continue;
                        }
                        let Some(call_id) = block.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        let tool_name = block.get("name").and_then(Value::as_str).unwrap_or("");
                        self.upsert(session_id, call_id, |d| {
                            if d.tool_name.is_empty() && !tool_name.is_empty() {
                                d.tool_name = tool_name.to_string();
                            }
                            if d.args.is_none() {
                                d.args = block.get("arguments").cloned();
                            }
                        });
                    }
                }
            }
            _ => {}
        }
    }
}

static LIVE_TOOL_DETAILS: LazyLock<Mutex<LiveToolDetailCache>> =
    LazyLock::new(|| Mutex::new(LiveToolDetailCache::new(LIVE_TOOL_DETAIL_MAX_BYTES)));

/// Record raw tool payload into the bounded active-run cache before Layer 1+2 filtering.
pub(crate) fn record_live_tool_frame(session_id: &str, frame: &Value) {
    if session_id.is_empty() {
        return;
    }
    if matches!(
        frame.get("type").and_then(Value::as_str),
        Some(
            "tool_execution_start" | "tool_execution_update" | "tool_execution_end" | "message_end"
        )
    ) {
        LIVE_TOOL_DETAILS.lock().record_frame(session_id, frame);
    }
}

/// Evict all cached live tool details for `session_id` (on `agent_end` or exit).
pub(crate) fn clear_live_tool_details(session_id: &str) {
    LIVE_TOOL_DETAILS.lock().clear_session(session_id);
}

/// Look up an active-run un-filtered tool payload for `get_tool_detail`.
pub fn get_live_tool_detail(session_id: &str, tool_call_id: &str) -> Option<ToolDetail> {
    LIVE_TOOL_DETAILS.lock().get(session_id, tool_call_id)
}

fn is_surface_shaped_details(details: &Value) -> bool {
    details.get("progress").is_some()
        || details.get("results").is_some()
        || details.get("questions").is_some()
        || details.get("answers").is_some()
}

/// Build just the badges and inline card fields. Never clone the entire
/// mobile frame (which can include multi-megabyte text, images and diffs).
struct DesktopToolResult<'a> {
    result: &'a Value,
    tool_name: &'a str,
}

impl serde::Serialize for DesktopToolResult<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let tool_name = self.tool_name;
        let Some(fields) = self.result.as_object() else {
            return self.result.serialize(serializer);
        };
        let text_chars = content_text_chars(fields.get("content"));
        let (has_diff, diff_adds, diff_dels) = match fields
            .get("details")
            .and_then(|d| d.get("diff"))
            .and_then(Value::as_str)
        {
            Some(diff) => {
                let (adds, dels) = count_diff_lines(diff);
                (true, adds, dels)
            }
            None => (false, None, None),
        };
        let img_count = count_tool_output_images(fields.get("content"));

        let fallback_surface =
            tool_name.is_empty() && fields.get("details").is_some_and(is_surface_shaped_details);
        let surface = is_surface_tool(tool_name) || fallback_surface;

        let (kept_details, unknown_oversized) = if fallback_surface {
            match fields.get("details") {
                Some(d) => guard_surface_details("", d),
                None => (None, false),
            }
        } else {
            slim_details(tool_name, fields.get("details"))
        };

        let mut map = serializer.serialize_map(None)?;
        for (key, value) in fields {
            match key.as_str() {
                "details" => continue,
                "content" if !surface => continue,
                "textChars" | "bodyOmitted" | "diffAdds" | "diffDels" | "imageCount" => continue,
                _ => map.serialize_entry(key, value)?,
            }
        }
        if let Some(details) = kept_details {
            map.serialize_entry("details", &details)?;
        }
        if unknown_oversized
            || (!surface && (text_chars > 0 || has_diff || img_count > 0))
            || self.result["bodyOmitted"] == true
        {
            map.serialize_entry("bodyOmitted", &true)?;
        }
        if !surface || text_chars > 0 {
            map.serialize_entry("textChars", &text_chars)?;
        }
        if let Some(adds) = diff_adds {
            map.serialize_entry("diffAdds", &adds)?;
        }
        if let Some(dels) = diff_dels {
            map.serialize_entry("diffDels", &dels)?;
        }
        if img_count > 0 {
            map.serialize_entry("imageCount", &img_count)?;
        }
        map.end()
    }
}

fn slim_details_legacy_in_place(container: &mut Value, tool_name: &str) {
    let Some(obj) = container.as_object_mut() else {
        return;
    };
    let Some(details) = obj.get("details") else {
        return;
    };
    if matches!(tool_name, "task" | "agent" | "ask")
        || (tool_name.is_empty() && is_surface_shaped_details(details))
    {
        if let Some(fields) = obj.get_mut("details").and_then(Value::as_object_mut) {
            if fields
                .get(PRIVACY_RESTORED_DETAIL)
                .is_some_and(|value| value.as_bool() != Some(true))
            {
                fields.remove(PRIVACY_RESTORED_DETAIL);
            }
        }
        return;
    }
    match slim_details_legacy(tool_name, Some(details)) {
        Some(kept) => {
            obj.insert("details".to_string(), kept);
        }
        None => {
            obj.remove("details");
        }
    }
}

/// Legacy details-only slimming before desktop and mobile projection:
/// drop redundant `displayContent`/`oldText`/`newText` while
/// preserving full `content`, `args`, and `details.diff`.
pub(crate) fn slim_rpc_frame_legacy(mut frame: Value) -> Value {
    match frame.get("type").and_then(Value::as_str) {
        Some("tool_execution_update") => {
            let tool_name = frame
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(partial) = frame.get_mut("partialResult") {
                slim_details_legacy_in_place(partial, &tool_name);
            }
        }
        Some("tool_execution_end") => {
            let tool_name = frame
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if let Some(result) = frame.get_mut("result") {
                slim_details_legacy_in_place(result, &tool_name);
            }
        }
        Some("message_end") => {
            if let Some(msg) = frame.get_mut("message") {
                if msg.get("role").and_then(Value::as_str) == Some("toolResult") {
                    let tool_name = msg
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    slim_details_legacy_in_place(msg, &tool_name);
                }
            }
        }
        Some("turn_end") => {
            if let Some(results) = frame.get_mut("toolResults").and_then(Value::as_array_mut) {
                for res in results {
                    let tool_name = res
                        .get("toolName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    slim_details_legacy_in_place(res, &tool_name);
                }
            }
        }
        Some("agent_end") => {
            if let Some(msgs) = frame.get_mut("messages").and_then(Value::as_array_mut) {
                for msg in msgs {
                    if msg.get("role").and_then(Value::as_str) == Some("toolResult") {
                        let tool_name = msg
                            .get("toolName")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        slim_details_legacy_in_place(msg, &tool_name);
                    }
                }
            }
        }
        _ => {}
    }
    frame
}

const SUBAGENT_PROGRESS_MAX_RECENT_TOOLS: usize = 8;
const SUBAGENT_PROGRESS_MAX_RECENT_OUTPUT: usize = 4;
const SUBAGENT_PROGRESS_MAX_OUTPUT_ITEM_CHARS: usize = 512;
const SUBAGENT_PROGRESS_MAX_TASK_CHARS: usize = 512;
const SUBAGENT_PROGRESS_MAX_DETAIL_CHARS: usize = 240;
const SUBAGENT_PROGRESS_MAX_INLINE_OUTPUT_CHARS: usize = 2048;
const SUBAGENT_PROGRESS_MAX_JSON_BYTES: usize = 2048;
const SUBAGENT_PROGRESS_MAX_DEPTH: usize = 4;

fn truncate_str_chars(s: &str, max_chars: usize) -> Option<String> {
    s.char_indices()
        .nth(max_chars)
        .map(|(byte_idx, _)| s[..byte_idx].to_string())
}

fn cap_string_field(obj: &mut serde_json::Map<String, Value>, key: &str, max_chars: usize) {
    if let Some(short) = obj
        .get(key)
        .and_then(Value::as_str)
        .and_then(|s| truncate_str_chars(s, max_chars))
    {
        obj.insert(key.to_string(), Value::String(short));
    }
}

fn cap_tool_args_value(obj: &mut serde_json::Map<String, Value>, tool_name: &str, key: &str) {
    let Some(val) = obj.get(key) else {
        return;
    };
    if let Some(s) = val.as_str() {
        if let Some(short) = truncate_str_chars(s, SUBAGENT_PROGRESS_MAX_DETAIL_CHARS) {
            obj.insert(key.to_string(), Value::String(short));
        }
        return;
    }
    let (slimmed, _) = slim_tool_args(tool_name, val);
    if json_exceeds_bytes(&slimmed, SUBAGENT_PROGRESS_MAX_JSON_BYTES).is_some() {
        obj.remove(key);
    } else {
        obj.insert(key.to_string(), slimmed);
    }
}

fn slim_recent_tool_entry(entry: &mut Value) {
    let Some(obj) = entry.as_object_mut() else {
        return;
    };
    let tool_name = obj
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    cap_string_field(obj, "intent", SUBAGENT_PROGRESS_MAX_DETAIL_CHARS);
    cap_string_field(obj, "argsKey", SUBAGENT_PROGRESS_MAX_DETAIL_CHARS);
    cap_tool_args_value(obj, &tool_name, "args");
}

fn slim_progress_object(prog: &mut Value, depth: usize) {
    let Some(obj) = prog.as_object_mut() else {
        return;
    };
    cap_string_field(obj, "task", SUBAGENT_PROGRESS_MAX_TASK_CHARS);
    cap_string_field(obj, "assignment", SUBAGENT_PROGRESS_MAX_TASK_CHARS);
    cap_string_field(obj, "description", SUBAGENT_PROGRESS_MAX_DETAIL_CHARS);
    cap_string_field(obj, "lastIntent", SUBAGENT_PROGRESS_MAX_DETAIL_CHARS);
    cap_string_field(obj, "currentToolIntent", SUBAGENT_PROGRESS_MAX_DETAIL_CHARS);
    cap_string_field(
        obj,
        "currentToolArgsKey",
        SUBAGENT_PROGRESS_MAX_DETAIL_CHARS,
    );
    let current_tool = obj
        .get("currentTool")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    cap_tool_args_value(obj, &current_tool, "currentToolArgs");

    if let Some(recent_tools) = obj.get_mut("recentTools").and_then(Value::as_array_mut) {
        if recent_tools.len() > SUBAGENT_PROGRESS_MAX_RECENT_TOOLS {
            let drop_count = recent_tools.len() - SUBAGENT_PROGRESS_MAX_RECENT_TOOLS;
            recent_tools.drain(..drop_count);
        }
        for entry in recent_tools.iter_mut() {
            slim_recent_tool_entry(entry);
        }
    }

    if let Some(recent_output) = obj.get_mut("recentOutput").and_then(Value::as_array_mut) {
        if recent_output.len() > SUBAGENT_PROGRESS_MAX_RECENT_OUTPUT {
            let drop_count = recent_output.len() - SUBAGENT_PROGRESS_MAX_RECENT_OUTPUT;
            recent_output.drain(..drop_count);
        }
        for item in recent_output.iter_mut() {
            if let Some(short) = item
                .as_str()
                .and_then(|s| truncate_str_chars(s, SUBAGENT_PROGRESS_MAX_OUTPUT_ITEM_CHARS))
            {
                *item = Value::String(short);
            }
        }
    }

    cap_string_field(obj, "output", SUBAGENT_PROGRESS_MAX_INLINE_OUTPUT_CHARS);
    cap_string_field(obj, "stderr", SUBAGENT_PROGRESS_MAX_INLINE_OUTPUT_CHARS);
    if obj
        .get("structuredOutput")
        .is_some_and(|v| json_exceeds_bytes(v, SUBAGENT_PROGRESS_MAX_JSON_BYTES).is_some())
    {
        obj.remove("structuredOutput");
    }

    if depth < SUBAGENT_PROGRESS_MAX_DEPTH {
        if let Some(nested) = obj
            .get_mut("inflightTaskDetails")
            .and_then(Value::as_object_mut)
        {
            if let Some(progress) = nested.get_mut("progress").and_then(Value::as_array_mut) {
                for child in progress.iter_mut() {
                    slim_progress_object(child, depth + 1);
                }
            }
            if let Some(results) = nested.get_mut("results").and_then(Value::as_array_mut) {
                for child in results.iter_mut() {
                    slim_progress_object(child, depth + 1);
                }
            }
        }
    }
}

fn slim_subagent_progress_frame(frame: &mut Value) {
    let Some(payload) = frame.get_mut("payload").and_then(Value::as_object_mut) else {
        return;
    };
    cap_string_field(payload, "task", SUBAGENT_PROGRESS_MAX_TASK_CHARS);
    cap_string_field(payload, "assignment", SUBAGENT_PROGRESS_MAX_TASK_CHARS);
    cap_string_field(payload, "description", SUBAGENT_PROGRESS_MAX_DETAIL_CHARS);
    if let Some(progress) = payload.get_mut("progress") {
        slim_progress_object(progress, 0);
    }
}

/// The desktop paints ordered text, narration, thinking and calls. Provider
/// replay data (signatures, raw blocks, inline image bytes) stays out of that view.
struct DesktopPart<'a> {
    block: &'a Value,
    streaming: bool,
}

impl serde::Serialize for DesktopPart<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let Some(fields) = self.block.as_object() else {
            return self.block.serialize(serializer);
        };
        serializer.collect_map(fields.iter().filter(|(key, _)| match key.as_str() {
            "type" | "id" | "name" | "text" | "thinking" | "narration" => true,
            // Pending tools (including task cards) need their in-progress
            // arguments. After message_end the live row uses only the call ID.
            "input" | "arguments" | "intent" => self.streaming,
            _ => false,
        }))
    }
}

struct DesktopContent<'a> {
    parts: &'a [Value],
    streaming: bool,
}

impl serde::Serialize for DesktopContent<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.parts.iter().map(|block| DesktopPart {
            block,
            streaming: self.streaming,
        }))
    }
}

#[derive(serde::Serialize)]
struct SkillPrompt<'a> {
    prompt: &'a str,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AsyncTaskOutcome<'a> {
    r#type: &'static str,
    agent_id: &'a str,
    status: &'a str,
    label: Option<&'a str>,
}

#[derive(serde::Serialize)]
struct AsyncTaskOutcomes<'a> {
    jobs: Vec<AsyncTaskOutcome<'a>>,
}

struct DesktopMessage<'a> {
    message: &'a Value,
    event: &'a str,
}

impl serde::Serialize for DesktopMessage<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let Some(fields) = self.message.as_object() else {
            return self.message.serialize(serializer);
        };
        let role = self.message["role"].as_str().unwrap_or("assistant");
        let assistant = role == "assistant" && self.event != "message_start";
        let async_result = role == "custom"
            && self.event == "message_end"
            && self.message["customType"].as_str() == Some("async-result");
        let mut message = serializer.serialize_map(None)?;
        for (key, value) in fields {
            match key.as_str() {
                "role" | "id" | "timestamp" | "toolCallId" | "toolName" | "isError" => {
                    message.serialize_entry(key, value)?;
                }
                "content" if assistant || role == "user" => {
                    if let Some(parts) = value.as_array() {
                        message.serialize_entry(
                            key,
                            &DesktopContent {
                                parts,
                                streaming: self.event == "message_update",
                            },
                        )?;
                    } else {
                        message.serialize_entry(key, value)?;
                    }
                }
                "customType" if async_result => message.serialize_entry(key, value)?,
                "details" if async_result => {
                    let jobs = value["jobs"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|job| {
                            if job["type"].as_str() != Some("task") {
                                return None;
                            }
                            let agent_id =
                                job["agentId"].as_str().or_else(|| job["jobId"].as_str())?;
                            Some(AsyncTaskOutcome {
                                r#type: "task",
                                agent_id,
                                status: job["status"].as_str()?,
                                label: job["label"].as_str(),
                            })
                        })
                        .collect();
                    message.serialize_entry(key, &AsyncTaskOutcomes { jobs })?;
                }
                "details" if role == "custom" => {
                    if let Some(prompt) = value["prompt"].as_str() {
                        message.serialize_entry(key, &SkillPrompt { prompt })?;
                    }
                }
                "responseId" | "completedAt" | "duration" | "ttft" | "usage" | "stopReason"
                | "errorMessage" | "model" | "provider"
                    if assistant =>
                {
                    message.serialize_entry(key, value)?;
                }
                _ => {}
            }
        }
        message.end()
    }
}

/// Borrow the original for desktop delivery. Prompt inspection and mobile
/// still need the full state, but the desktop store retains only runtime data.
#[derive(Clone, Copy)]
pub(crate) struct DesktopFrame<'a>(pub &'a Value);

impl serde::Serialize for DesktopFrame<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let frame = self.0;
        if frame["type"] == "response" && frame["command"] == "get_state" {
            if let (Some(fields), Some(data)) = (frame.as_object(), frame["data"].as_object()) {
                use serde::ser::SerializeMap;
                struct RuntimeState<'a>(&'a serde_json::Map<String, Value>);
                impl serde::Serialize for RuntimeState<'_> {
                    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
                        s.collect_map(self.0.iter().filter(|(key, _)| {
                            !matches!(key.as_str(), "systemPrompt" | "dumpTools")
                        }))
                    }
                }
                let mut map = serializer.serialize_map(Some(fields.len()))?;
                for (key, value) in fields {
                    if key == "data" {
                        map.serialize_entry(key, &RuntimeState(data))?;
                    } else {
                        map.serialize_entry(key, value)?;
                    }
                }
                return map.end();
            }
        }
        use serde::ser::SerializeMap;
        let Some(fields) = frame.as_object() else {
            return frame.serialize(serializer);
        };
        let event = frame["type"].as_str().unwrap_or_default();
        match event {
            "message_update" if frame["message"].get("content").is_none() => {}
            "message_start" | "message_update" | "message_end" => {
                let mut map = serializer.serialize_map(None)?;
                for (key, value) in fields {
                    match key.as_str() {
                        "assistantMessageEvent" if event == "message_update" => continue,
                        "message" => map.serialize_entry(
                            key,
                            &DesktopMessage {
                                message: value,
                                event,
                            },
                        )?,
                        _ => map.serialize_entry(key, value)?,
                    }
                }
                return map.end();
            }
            "turn_end" => {
                return serializer.collect_map(
                    fields
                        .iter()
                        .filter(|(k, _)| !matches!(k.as_str(), "message" | "toolResults")),
                );
            }
            "agent_end" => {
                // The only desktop consumer of the replay is the abort check.
                // Match the last assistant even if a tool result came after it.
                let mut map = serializer.serialize_map(None)?;
                for (key, value) in fields {
                    if key == "messages" {
                        let last = value.as_array().and_then(|messages| {
                            messages.iter().rev().find(|m| m["role"] == "assistant")
                        });
                        if let Some(last) = last {
                            #[derive(serde::Serialize)]
                            struct LastAssistant<'a> {
                                role: &'static str,
                                #[serde(rename = "stopReason")]
                                stop_reason: &'a Value,
                            }
                            map.serialize_entry(
                                key,
                                &[LastAssistant {
                                    role: "assistant",
                                    stop_reason: &last["stopReason"],
                                }],
                            )?;
                        }
                    } else {
                        map.serialize_entry(key, value)?;
                    }
                }
                return map.end();
            }
            "tool_execution_start" | "tool_execution_update" | "tool_execution_end" => {
                let tool = frame["toolName"].as_str().unwrap_or_default();
                let mut map = serializer.serialize_map(None)?;
                let mut omitted = frame["argsOmitted"] == true;
                for (key, value) in fields {
                    match key.as_str() {
                        "args" => {
                            let (args, trimmed) = slim_tool_args(tool, value);
                            omitted |= trimmed;
                            map.serialize_entry(key, &args)?;
                        }
                        "argsOmitted" => continue,
                        "partialResult" | "result" => {
                            map.serialize_entry(
                                key,
                                &DesktopToolResult {
                                    result: value,
                                    tool_name: tool,
                                },
                            )?;
                        }
                        _ => map.serialize_entry(key, value)?,
                    }
                }
                if omitted {
                    map.serialize_entry("argsOmitted", &true)?;
                }
                return map.end();
            }
            "subagent_progress" => {
                let mut progress = frame.clone();
                slim_subagent_progress_frame(&mut progress);
                return progress.serialize(serializer);
            }
            _ => {}
        }
        frame.serialize(serializer)
    }
}

#[derive(PartialEq, Eq)]
enum CoalesceKey {
    MessageUpdate,
    ToolUpdate(String),
}

#[derive(Clone, Copy)]
enum CoalesceKeyRef<'a> {
    MessageUpdate,
    ToolUpdate(&'a str),
}

impl CoalesceKeyRef<'_> {
    fn to_owned(self) -> CoalesceKey {
        match self {
            Self::MessageUpdate => CoalesceKey::MessageUpdate,
            Self::ToolUpdate(id) => CoalesceKey::ToolUpdate(id.to_owned()),
        }
    }
}

impl PartialEq<CoalesceKeyRef<'_>> for CoalesceKey {
    fn eq(&self, other: &CoalesceKeyRef<'_>) -> bool {
        match (self, other) {
            (CoalesceKey::MessageUpdate, CoalesceKeyRef::MessageUpdate) => true,
            (CoalesceKey::ToolUpdate(a), CoalesceKeyRef::ToolUpdate(b)) => a == b,
            _ => false,
        }
    }
}

fn coalesce_key_ref(frame: &Value) -> Option<CoalesceKeyRef<'_>> {
    match frame.get("type").and_then(Value::as_str)? {
        "message_update" => Some(CoalesceKeyRef::MessageUpdate),
        "tool_execution_update" => frame
            .get("toolCallId")
            .and_then(Value::as_str)
            .map(CoalesceKeyRef::ToolUpdate),
        _ => None,
    }
}

fn event_session_id(ev: &OutEvent) -> &str {
    match ev {
        OutEvent::Frame { session_id, .. } | OutEvent::Process { session_id, .. } => session_id,
    }
}

struct PendingEntry {
    key: CoalesceKey,
    event: OutEvent,
}

impl PendingEntry {
    fn session_id(&self) -> &str {
        event_session_id(&self.event)
    }
}

#[derive(Default)]
struct BatchState {
    queue: Vec<PendingEntry>,
    scheduled: bool,
    // Bumped whenever the queue is cleared so stale timer wakeups never truncate a newer batch.
    next_gen: u64,
}

struct Inner {
    window: Duration,
    deliver: OutSink,
    state: Mutex<BatchState>,
    // Lock order is always `deliver_lock` -> `state` so timer flushes and barriers stay ordered.
    deliver_lock: Mutex<()>,
}

impl Inner {
    fn flush_all(&self) {
        let _deliver_guard = self.deliver_lock.lock();
        let drained = {
            let mut state = self.state.lock();
            state.scheduled = false;
            state.next_gen = state.next_gen.wrapping_add(1);
            std::mem::take(&mut state.queue)
        };
        for entry in drained {
            (self.deliver)(entry.event);
        }
    }

    fn flush_scheduled(&self, gen: u64) {
        let _deliver_guard = self.deliver_lock.lock();
        let drained = {
            let mut state = self.state.lock();
            if !state.scheduled || state.next_gen != gen {
                return;
            }
            state.scheduled = false;
            state.next_gen = state.next_gen.wrapping_add(1);
            std::mem::take(&mut state.queue)
        };
        for entry in drained {
            (self.deliver)(entry.event);
        }
    }

    fn deliver_barrier(&self, barrier: OutEvent) {
        let sid = event_session_id(&barrier);
        let _deliver_guard = self.deliver_lock.lock();
        let drained = {
            let mut state = self.state.lock();
            drain_session(&mut state, sid)
        };
        for pending in drained {
            (self.deliver)(pending);
        }
        (self.deliver)(barrier);
    }
}

fn drain_session(state: &mut BatchState, sid: &str) -> Vec<OutEvent> {
    if !state.queue.iter().any(|e| e.session_id() == sid) {
        return Vec::new();
    }
    let prev = std::mem::take(&mut state.queue);
    let mut drained = Vec::new();
    for entry in prev {
        if entry.session_id() == sid {
            drained.push(entry.event);
        } else {
            state.queue.push(entry);
        }
    }
    if state.queue.is_empty() {
        state.scheduled = false;
        state.next_gen = state.next_gen.wrapping_add(1);
    }
    drained
}

/// Coalesces outbound streaming frames per `(session_id, key)` within a short window
/// while flushing pending frames for a session ahead of any barrier event.
pub(crate) struct FrameBatcher {
    inner: Arc<Inner>,
}

impl FrameBatcher {
    pub(crate) fn new(window: Duration, deliver: OutSink) -> Self {
        Self {
            inner: Arc::new(Inner {
                window,
                deliver,
                state: Mutex::new(BatchState::default()),
                deliver_lock: Mutex::new(()),
            }),
        }
    }

    pub(crate) fn push(&self, ev: OutEvent) {
        match ev {
            OutEvent::Frame { session_id, frame } => {
                if let Some(key_ref) = coalesce_key_ref(&frame) {
                    let mut state = self.inner.state.lock();
                    let hit_idx = state
                        .queue
                        .iter()
                        .rposition(|e| e.session_id() == session_id && e.key == key_ref);
                    if let Some(idx) = hit_idx {
                        if let OutEvent::Frame { frame: slot, .. } = &mut state.queue[idx].event {
                            *slot = frame;
                        }
                    } else {
                        let key = key_ref.to_owned();
                        state.queue.push(PendingEntry {
                            key,
                            event: OutEvent::Frame { session_id, frame },
                        });
                    }
                    if !state.scheduled {
                        if let Ok(rt) = tokio::runtime::Handle::try_current() {
                            state.scheduled = true;
                            let gen = state.next_gen;
                            let inner = Arc::clone(&self.inner);
                            let window = self.inner.window;
                            rt.spawn(async move {
                                tokio::time::sleep(window).await;
                                inner.flush_scheduled(gen);
                            });
                        }
                    }
                    return;
                }
                self.inner
                    .deliver_barrier(OutEvent::Frame { session_id, frame });
            }
            barrier @ OutEvent::Process { .. } => {
                self.inner.deliver_barrier(barrier);
            }
        }
    }

    pub(crate) fn flush_all(&self) {
        self.inner.flush_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn desktop(frame: Value) -> Value {
        serde_json::to_value(DesktopFrame(&frame)).unwrap()
    }

    fn capture_sink() -> (OutSink, Arc<Mutex<Vec<OutEvent>>>) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let sink_log = Arc::clone(&log);
        let sink: OutSink = Arc::new(move |ev| sink_log.lock().push(ev));
        (sink, log)
    }

    fn frame_types(events: &[OutEvent]) -> Vec<(&str, &str)> {
        events
            .iter()
            .map(|ev| match ev {
                OutEvent::Frame { session_id, frame } => (
                    session_id.as_str(),
                    frame.get("type").and_then(Value::as_str).unwrap_or(""),
                ),
                OutEvent::Process { session_id, .. } => (session_id.as_str(), "process"),
            })
            .collect()
    }

    #[test]
    fn desktop_state_keeps_runtime_fields_without_replicating_prompt_bodies() {
        let mut frame = json!({
            "type":"response", "id":"poll", "command":"get_state", "success":true,
            "data":{"systemPrompt":["instructions".repeat(8192)], "dumpTools":[{"name":"read"}],
                    "isStreaming":true, "contextUsage":{"tokens":42}, "queuedMessages":{"followUp":["next"]}}
        });
        let wire = serde_json::to_vec(&DesktopFrame(&frame)).unwrap();
        let desktop: Value = serde_json::from_slice(&wire).unwrap();
        assert_eq!(
            desktop,
            json!({
                "type":"response", "id":"poll", "command":"get_state", "success":true,
                "data":{"isStreaming":true, "contextUsage":{"tokens":42}, "queuedMessages":{"followUp":["next"]}}
            })
        );
        assert_eq!(frame["data"]["dumpTools"][0]["name"], "read");
        let full = serde_json::to_vec(&frame).unwrap();
        println!(
            "State event JSON bytes: full={}, desktop={}",
            full.len(),
            wire.len()
        );
        frame["command"] = json!("other");
        assert_eq!(serde_json::to_value(DesktopFrame(&frame)).unwrap(), frame);
    }

    #[test]
    fn desktop_stream_sends_one_snapshot_but_preserves_delta_only_frames() {
        let message = json!({"role":"assistant", "content":[{
            "type":"text", "text":"Streaming response. ".repeat(1024)
        }]});
        let mut update = json!({
            "type":"message_update", "messageId":"m1", "message":message,
            "assistantMessageEvent":{"type":"text_delta", "delta":"e. ", "partial":message}
        });
        let wire = serde_json::to_vec(&DesktopFrame(&update)).unwrap();
        let desktop: Value = serde_json::from_slice(&wire).unwrap();
        assert_eq!(
            desktop,
            json!({"type":"message_update", "messageId":"m1", "message":message})
        );
        assert_eq!(update["assistantMessageEvent"]["partial"], message);
        update["message"] = json!({"role":"assistant"});
        assert_eq!(serde_json::to_value(DesktopFrame(&update)).unwrap(), update);
    }

    #[test]
    fn slim_rpc_frame_filters_ordinary_tool_bodies_and_preserves_badges_and_surface_details() {
        let start = desktop(json!({
            "type": "tool_execution_start",
            "toolCallId": "tc0",
            "toolName": "write",
            "args": { "path": "src/app.ts", "content": "x".repeat(5000) }
        }));
        assert_eq!(start["args"], json!({ "path": "src/app.ts" }));
        assert_eq!(start["argsOmitted"], json!(true));

        let read_update = desktop(json!({
            "type": "tool_execution_update",
            "toolCallId": "tc1",
            "toolName": "read",
            "partialResult": {
                "content": [{"type": "text", "text": "hello"}],
                "details": { "displayContent": "huge text" }
            }
        }));
        assert!(read_update["partialResult"].get("details").is_none());
        assert!(read_update["partialResult"].get("content").is_none());
        assert_eq!(read_update["partialResult"]["bodyOmitted"], json!(true));
        assert_eq!(read_update["partialResult"]["textChars"], json!(5));

        let edit_end = desktop(json!({
            "type": "tool_execution_end",
            "toolCallId": "tc2",
            "toolName": "edit",
            "result": {
                "content": [
                    {"type": "text", "text": "ok"},
                    {"type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo="}
                ],
                "details": {
                    "diff": "@@ -1 +1 @@\n-a\n+b\n+c",
                    "oldText": "a",
                    "newText": "b",
                    "perFileResults": [{"path": "x"}]
                }
            }
        }));
        assert!(edit_end["result"].get("details").is_none());
        assert!(edit_end["result"].get("content").is_none());
        assert_eq!(edit_end["result"]["bodyOmitted"], json!(true));
        assert_eq!(edit_end["result"]["textChars"], json!(2));
        assert_eq!(edit_end["result"]["diffAdds"], json!(2));
        assert_eq!(edit_end["result"]["diffDels"], json!(1));
        assert_eq!(edit_end["result"]["imageCount"], json!(1));

        let tool_result_msg = desktop(json!({
            "type": "message_end",
            "message": {
                "role": "toolResult",
                "toolName": "edit",
                "content": [{"type": "text", "text": "applied"}],
                "details": {
                    "diff": "@@ -1 +1 @@\n-x\n+y",
                    "oldText": "x",
                    "newText": "y"
                }
            }
        }));
        assert!(tool_result_msg["message"].get("details").is_none());
        assert!(tool_result_msg["message"].get("content").is_none());
        assert_eq!(
            tool_result_msg["message"],
            json!({"role":"toolResult","toolName":"edit"})
        );

        let receipt = desktop(json!({"type":"message_end","message":{
            "role":"custom", "customType":"async-result", "timestamp":100,
            "content":"full output", "details":{"jobs":[
                {"type":"task", "jobId":"Materials-2", "agentId":"Materials", "status":"completed", "schema":{"data":"large"}},
                {"type":"bash", "jobId":"shell", "status":"failed"}
            ]}
        }}));
        assert_eq!(
            receipt["message"],
            json!({
                "role":"custom", "customType":"async-result", "timestamp":100,
                "details":{"jobs":[{"type":"task","agentId":"Materials","status":"completed","label":null}]}
            })
        );
        let task_end = desktop(json!({
            "type": "tool_execution_end",
            "toolCallId": "tc3",
            "toolName": "task",
            "result": {
                "details": {
                    "progress": [{"index": 0, "status": "done"}],
                    "results": [{"output": "ok"}]
                }
            }
        }));
        assert_eq!(
            task_end["result"]["details"],
            json!({
                "progress": [{"index": 0, "status": "done"}],
                "results": [{"output": "ok"}]
            })
        );

        let ask_msg = desktop(json!({
            "type": "tool_execution_end",
            "toolName": "ask",
            "result": {
                "role": "toolResult",
                "toolName": "ask",
                "details": {
                    "questions": [{"id": "q1"}],
                    "answers": {"q1": "yes"}
                }
            }
        }));
        assert_eq!(
            ask_msg["result"]["details"],
            json!({
                "questions": [{"id": "q1"}],
                "answers": {"q1": "yes"}
            })
        );

        let missing_name_task = desktop(json!({
            "type": "tool_execution_update",
            "toolCallId": "tc4",
            "partialResult": {
                "details": { "progress": [{"step": 1}], "extra": "kept" }
            }
        }));
        assert_eq!(
            missing_name_task["partialResult"]["details"],
            json!({ "progress": [{"step": 1}], "extra": "kept" })
        );

        let missing_name_read = desktop(json!({
            "type": "tool_execution_end",
            "toolCallId": "tc5",
            "result": {
                "details": { "displayContent": "drop me" }
            }
        }));
        assert!(missing_name_read["result"].get("details").is_none());

        let assistant_msg = desktop(json!({
            "type": "message_end",
            "message": {
                "role": "assistant",
                "details": { "displayContent": "untouched" }
            }
        }));
        assert_eq!(assistant_msg["message"], json!({"role": "assistant"}));
    }

    #[test]
    fn coalesces_message_update_and_same_tool_call_update() {
        let (sink, log) = capture_sink();
        let batcher = FrameBatcher::new(DEFAULT_BATCH_WINDOW, sink);

        for i in 0..5 {
            batcher.push(OutEvent::Frame {
                session_id: "s1".into(),
                frame: json!({ "type": "message_update", "seq": i }),
            });
        }
        for i in 0..4 {
            batcher.push(OutEvent::Frame {
                session_id: "s1".into(),
                frame: json!({
                    "type": "tool_execution_update",
                    "toolCallId": "tc1",
                    "toolName": "read",
                    "seq": i,
                    "partialResult": { "details": { "displayContent": "bloated" } }
                }),
            });
        }

        assert!(log.lock().is_empty());
        batcher.flush_all();

        let captured = log.lock();
        assert_eq!(captured.len(), 2);
        let OutEvent::Frame { frame: mu, .. } = &captured[0] else {
            panic!("expected frame");
        };
        assert_eq!(mu["type"], "message_update");
        assert_eq!(mu["seq"], 4);

        let OutEvent::Frame { frame: tu, .. } = &captured[1] else {
            panic!("expected frame");
        };
        assert_eq!(tu["type"], "tool_execution_update");
        assert_eq!(tu["seq"], 3);
        assert!(
            serde_json::to_value(DesktopFrame(tu)).unwrap()["partialResult"]
                .get("details")
                .is_none()
        );
    }

    #[test]
    fn keeps_distinct_tool_call_ids_separate() {
        let (sink, log) = capture_sink();
        let batcher = FrameBatcher::new(DEFAULT_BATCH_WINDOW, sink);

        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "tool_execution_update", "toolCallId": "tc1", "seq": 1 }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "tool_execution_update", "toolCallId": "tc2", "seq": 1 }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "tool_execution_update", "toolCallId": "tc1", "seq": 2 }),
        });

        batcher.flush_all();
        let captured = log.lock();
        assert_eq!(captured.len(), 2);
        let OutEvent::Frame { frame: f0, .. } = &captured[0] else {
            panic!("expected frame");
        };
        let OutEvent::Frame { frame: f1, .. } = &captured[1] else {
            panic!("expected frame");
        };
        assert_eq!(f0["toolCallId"], "tc1");
        assert_eq!(f0["seq"], 2);
        assert_eq!(f1["toolCallId"], "tc2");
        assert_eq!(f1["seq"], 1);
    }

    #[test]
    fn barriers_flush_pending_session_frames_in_order_before_barrier() {
        let (sink, log) = capture_sink();
        let batcher = FrameBatcher::new(DEFAULT_BATCH_WINDOW, sink);

        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_update", "seq": 1 }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "tool_execution_update", "toolCallId": "tc1", "seq": 1 }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_end" }),
        });

        {
            let captured = log.lock();
            assert_eq!(
                frame_types(&captured),
                vec![
                    ("s1", "message_update"),
                    ("s1", "tool_execution_update"),
                    ("s1", "message_end"),
                ]
            );
        }

        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "tool_execution_update", "toolCallId": "tc2", "seq": 1 }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "tool_execution_end", "toolCallId": "tc2" }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_update", "seq": 2 }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "agent_end" }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_update", "seq": 3 }),
        });
        batcher.push(OutEvent::Process {
            session_id: "s1".into(),
            running: false,
            exit_code: Some(0),
        });

        let captured = log.lock();
        assert_eq!(
            frame_types(&captured),
            vec![
                ("s1", "message_update"),
                ("s1", "tool_execution_update"),
                ("s1", "message_end"),
                ("s1", "tool_execution_update"),
                ("s1", "tool_execution_end"),
                ("s1", "message_update"),
                ("s1", "agent_end"),
                ("s1", "message_update"),
                ("s1", "process"),
            ]
        );
    }

    #[test]
    fn cross_session_frames_do_not_overwrite_or_drain_each_other() {
        let (sink, log) = capture_sink();
        let batcher = FrameBatcher::new(DEFAULT_BATCH_WINDOW, sink);

        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_update", "text": "s1" }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s2".into(),
            frame: json!({ "type": "message_update", "text": "s2-a" }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s2".into(),
            frame: json!({ "type": "message_update", "text": "s2-b" }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_end" }),
        });

        {
            let captured = log.lock();
            assert_eq!(
                frame_types(&captured),
                vec![("s1", "message_update"), ("s1", "message_end")]
            );
        }

        batcher.flush_all();
        let captured = log.lock();
        assert_eq!(captured.len(), 3);
        let OutEvent::Frame { session_id, frame } = &captured[2] else {
            panic!("expected s2 frame");
        };
        assert_eq!(session_id, "s2");
        assert_eq!(frame["text"], "s2-b");
    }

    #[tokio::test]
    async fn tokio_timer_flushes_coalesced_burst_after_window() {
        let (sink, log) = capture_sink();
        let batcher = FrameBatcher::new(Duration::from_millis(15), sink);

        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_update", "seq": 1 }),
        });
        batcher.push(OutEvent::Frame {
            session_id: "s1".into(),
            frame: json!({ "type": "message_update", "seq": 2 }),
        });
        assert!(log.lock().is_empty());

        tokio::time::sleep(Duration::from_millis(50)).await;
        let captured = log.lock();
        assert_eq!(captured.len(), 1);
        let OutEvent::Frame { frame, .. } = &captured[0] else {
            panic!("expected frame");
        };
        assert_eq!(frame["seq"], 2);
    }

    #[test]
    fn live_tool_detail_cache_stores_raw_payload_enforces_cap_and_clears_session() {
        let mut cache = LiveToolDetailCache::new(1024);
        cache.record_frame(
            "s1",
            &json!({
                "type": "tool_execution_start",
                "toolCallId": "tc1",
                "toolName": "edit",
                "args": { "path": "a.rs", "content": "full raw content" }
            }),
        );
        cache.record_frame(
            "s1",
            &json!({
                "type": "tool_execution_end",
                "toolCallId": "tc1",
                "toolName": "edit",
                "isError": false,
                "result": {
                    "content": [{ "type": "text", "text": "full output text" }],
                    "details": { "diff": "-old\n+new" }
                }
            }),
        );
        let d1 = cache.get("s1", "tc1").unwrap();
        assert_eq!(d1.tool_name, "edit");
        assert_eq!(d1.args.unwrap()["content"], "full raw content");
        assert_eq!(d1.text, "full output text");
        assert_eq!(d1.details.unwrap()["diff"], "-old\n+new");

        // Pushing another entry that overflows the 1024-byte budget evicts oldest (`tc1`).
        cache.record_frame(
            "s2",
            &json!({
                "type": "tool_execution_end",
                "toolCallId": "tc2",
                "toolName": "bash",
                "result": { "content": [{ "type": "text", "text": "z".repeat(850) }] }
            }),
        );
        assert!(cache.get("s1", "tc1").is_none());
        assert!(cache.get("s2", "tc2").is_some());
        assert!(cache.total_bytes <= 1024);
        cache.clear_session("s2");
        assert!(cache.get("s2", "tc2").is_none());
        assert_eq!(cache.total_bytes, 0);
    }

    #[test]
    fn slim_rpc_frame_layer2_guardrail_drops_oversized_unknown_detail_field() {
        let huge = "q".repeat(5000);
        let task_end = desktop(json!({
            "type": "tool_execution_end",
            "toolCallId": "tc-task",
            "toolName": "task",
            "result": {
                "content": [{ "type": "text", "text": "summary" }],
                "details": {
                    "progress": [{ "step": 1 }],
                    "unknownFutureDump": huge
                }
            }
        }));
        assert!(task_end["result"]["details"].get("progress").is_some());
        assert!(task_end["result"]["details"]
            .get("unknownFutureDump")
            .is_none());
        assert_eq!(task_end["result"]["bodyOmitted"], json!(true));
    }

    #[test]
    fn slim_rpc_frame_closes_update_args_turn_end_and_agent_end_bypass_paths() {
        let huge = "x".repeat(4096);
        let upd = desktop(json!({
            "type": "tool_execution_update",
            "toolCallId": "tc1",
            "toolName": "write",
            "args": { "path": "a.rs", "content": huge },
            "partialResult": { "content": [{ "type": "text", "text": "writing..." }] }
        }));
        assert_eq!(upd["args"], json!({ "path": "a.rs" }));
        assert_eq!(upd["argsOmitted"], json!(true));
        assert_eq!(upd["partialResult"]["bodyOmitted"], json!(true));

        let turn = desktop(json!({
            "type": "turn_end",
            "timestamp": 123,
            "message": {"role": "assistant", "content": huge},
            "toolResults": [{
                "role": "toolResult",
                "toolCallId": "tc1",
                "toolName": "edit",
                "content": [{ "type": "text", "text": "ok" }],
                "details": { "diff": "-old\n+new" }
            }]
        }));
        assert_eq!(turn, json!({"type":"turn_end","timestamp":123}));

        let agent = desktop(json!({
            "type": "agent_end",
            "isTerminal": false, "awaitingAsyncWork": true,
            "messages": [
                {
                    "role": "assistant",
                    "stopReason": "error",
                    "errorMessage": "boom",
                    "usage": { "input": 10, "output": 5 },
                    "content": [{
                        "type": "toolCall",
                        "id": "tc2",
                        "name": "write",
                        "arguments": { "path": "b.rs", "content": "y".repeat(5000) }
                    }]
                },
                {
                    "role": "toolResult",
                    "toolCallId": "tc2",
                    "toolName": "read",
                    "content": [{ "type": "text", "text": "secret body" }]
                }
            ]
        }));
        assert_eq!(
            agent,
            json!({
                "type":"agent_end", "isTerminal":false, "awaitingAsyncWork":true,
                "messages":[{"role":"assistant","stopReason":"error"}]
            })
        );
    }

    #[test]
    fn desktop_replay_size_is_independent_of_the_answer_length() {
        let mut frame = json!({
            "type":"agent_end", "isTerminal":true,
            "messages":[{"role":"assistant","stopReason":"stop",
                "content":[{"type":"text","text":"short"}]}]
        });
        let short = serde_json::to_vec(&DesktopFrame(&frame)).unwrap();
        frame["messages"][0]["content"][0]["text"] = json!("x".repeat(1024 * 1024));
        let replay = serde_json::to_vec(&frame).unwrap();
        let wire = serde_json::to_vec(&DesktopFrame(&frame)).unwrap();
        eprintln!(
            "assistant-only replay: {} bytes, desktop: {} bytes",
            replay.len(),
            wire.len()
        );
        assert_eq!(wire, short);
        assert_eq!(
            serde_json::from_slice::<Value>(&wire).unwrap()["messages"][0]["stopReason"],
            "stop"
        );
    }

    #[test]
    fn desktop_keeps_the_last_stop_reason_and_explicit_abort_without_replaying_history() {
        for reason in ["stop", "aborted"] {
            let frame = json!({
                "type":"agent_end","isTerminal":true,"aborted":false,
                "messages":[
                    {"role":"assistant","stopReason":"aborted","content":"earlier"},
                    {"role":"assistant","stopReason":reason,"content":"answer".repeat(8192)},
                    {"role":"toolResult","content":"output".repeat(8192)}
                ]
            });
            let wire = serde_json::to_vec(&DesktopFrame(&frame)).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&wire).unwrap(),
                json!({
                    "type":"agent_end","isTerminal":true,"aborted":false,
                    "messages":[{"role":"assistant","stopReason":reason}]
                })
            );
            assert_eq!(
                frame["messages"][2]["content"].as_str().unwrap().len(),
                49152
            );
        }
        assert_eq!(
            desktop(json!({"type":"agent_end","aborted":true,"messages":[]})),
            json!({"type":"agent_end","aborted":true})
        );
    }

    #[test]
    fn desktop_keeps_delivery_text_and_live_tool_arguments_but_not_opaque_payloads() {
        for event in ["message_start", "message_end"] {
            let user = desktop(json!({
                "type":event,"messageId":"u","message":{"role":"user","timestamp":12,
                "content":[{"type":"text","text":"question"},{"type":"image","data":"x".repeat(32768)}]}
            }));
            assert_eq!(
                user["message"],
                json!({"role":"user","timestamp":12,
                "content":[{"type":"text","text":"question"},{"type":"image"}]})
            );
            let skill = desktop(json!({"type":event,"message":{"role":"custom",
                "details":{"prompt":"/skill:x","body":"not the echo"},"content":"skill body"}}));
            assert_eq!(
                skill["message"],
                json!({"role":"custom","details":{"prompt":"/skill:x"}})
            );
        }
        let mut frame = json!({"type":"message_update","messageId":"a","message":{
            "role":"assistant","responseId":"r","completedAt":456,"usage":{"output":9},
            "content":[{"type":"thinking","thinking":"note","narration":true,"thinkingSignature":"x".repeat(65536)},
                {"type":"text","text":"answer","textSignature":"metadata"},
                {"type":"toolCall","id":"tc","name":"task","arguments":{"tasks":[{"task":"review"}]}}]
        }});
        let update = serde_json::to_value(DesktopFrame(&frame)).unwrap();
        assert_eq!(
            update["message"]["content"][0],
            json!({"type":"thinking","thinking":"note","narration":true})
        );
        assert_eq!(
            update["message"]["content"][1],
            json!({"type":"text","text":"answer"})
        );
        assert_eq!(
            update["message"]["content"][2],
            frame["message"]["content"][2]
        );
        frame["type"] = json!("message_end");
        let end = desktop(frame);
        assert_eq!(
            end["message"]["content"][2],
            json!({"type":"toolCall","name":"task","id":"tc"})
        );
        assert_eq!(end["message"]["usage"]["output"], 9);
        assert_eq!(end["message"]["completedAt"], 456);
        assert_eq!(end["message"]["responseId"], "r");
    }

    #[test]
    fn slim_rpc_frame_legacy_keeps_non_omitted_content_and_diff_for_mobile_sse() {
        let end = slim_rpc_frame_legacy(json!({
            "type": "tool_execution_end",
            "toolCallId": "tc1",
            "toolName": "edit",
            "result": {
                "content": [{ "type": "text", "text": "edited" }],
                "details": { "diff": "-a\n+b", "oldText": "a", "newText": "b" }
            }
        }));
        assert_eq!(end["result"]["content"][0]["text"], "edited");
        assert_eq!(end["result"]["details"], json!({ "diff": "-a\n+b" }));
        assert!(end["result"].get("bodyOmitted").is_none());
    }

    #[test]
    fn tool_execution_end_preserves_privacy_restored_metadata_in_both_projections() {
        let end = slim_rpc_frame_legacy(json!({
            "type": "tool_execution_end",
            "toolCallId": "tc1",
            "toolName": "edit",
            "isError": false,
            "result": {
                "content": [{"type": "text", "text": "edited"}],
                "details": {
                    "vecwayPrivacyRestored": true,
                    "diff": "-a\n+b",
                    "futureGiantPayload": "x".repeat(5000)
                }
            }
        }));
        assert_eq!(
            end["result"]["details"],
            json!({"vecwayPrivacyRestored": true, "diff": "-a\n+b"})
        );
        assert_eq!(
            desktop(end)["result"]["details"],
            json!({"vecwayPrivacyRestored": true})
        );

        let task = slim_rpc_frame_legacy(json!({
            "type": "tool_execution_end",
            "toolCallId": "tc2",
            "result": {
                "details": {"progress": [{"step": 1}], "vecwayPrivacyRestored": "true"}
            }
        }));
        assert_eq!(
            task["result"]["details"],
            json!({"progress": [{"step": 1}]})
        );
    }

    #[test]
    fn slim_rpc_frame_caps_subagent_progress_fields_while_legacy_preserves_them() {
        let recent_tools: Vec<Value> = (0..14)
            .map(|i| {
                json!({
                    "tool": "write",
                    "args": { "path": format!("file_{i}.rs"), "content": "x".repeat(4000) },
                    "argsKey": "k".repeat(400),
                    "intent": "i".repeat(400)
                })
            })
            .collect();
        let recent_output: Vec<Value> = (0..10)
            .map(|i| Value::String(format!("chunk-{i}-{}", "y".repeat(1200))))
            .collect();
        let raw = json!({
            "type": "subagent_progress",
            "payload": {
                "index": 0,
                "agent": "scout",
                "task": "t".repeat(2000),
                "assignment": "a".repeat(2000),
                "description": "d".repeat(500),
                "progress": {
                    "index": 0,
                    "id": "sub-1",
                    "agent": "scout",
                    "status": "running",
                    "task": "p".repeat(2000),
                    "currentTool": "write",
                    "currentToolArgs": { "path": "big.ts", "content": "c".repeat(5000) },
                    "currentToolIntent": "m".repeat(500),
                    "recentTools": recent_tools,
                    "recentOutput": recent_output,
                    "output": "o".repeat(5000),
                    "structuredOutput": { "blob": "z".repeat(4000) },
                    "toolCount": 14,
                    "tokens": 1234,
                    "inflightTaskDetails": {
                        "progress": [{
                            "index": 0,
                            "id": "nested-1",
                            "recentOutput": (0..6).map(|_| "n".repeat(900)).collect::<Vec<_>>()
                        }]
                    }
                }
            }
        });

        let slim = serde_json::to_value(DesktopFrame(&raw)).unwrap();
        let p = &slim["payload"];
        assert_eq!(
            p["task"].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_TASK_CHARS
        );
        assert_eq!(
            p["assignment"].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_TASK_CHARS
        );
        assert_eq!(
            p["description"].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_DETAIL_CHARS
        );

        let prog = &p["progress"];
        assert_eq!(prog["toolCount"], 14);
        assert_eq!(prog["tokens"], 1234);
        assert_eq!(prog["currentToolArgs"], json!({ "path": "big.ts" }));
        assert_eq!(
            prog["currentToolIntent"].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_DETAIL_CHARS
        );
        let tools = prog["recentTools"].as_array().unwrap();
        assert_eq!(tools.len(), SUBAGENT_PROGRESS_MAX_RECENT_TOOLS);
        // Kept the LAST 8 entries (6..14), with bulky write content stripped.
        assert_eq!(tools[0]["args"], json!({ "path": "file_6.rs" }));
        assert_eq!(tools[7]["args"], json!({ "path": "file_13.rs" }));
        assert_eq!(
            tools[0]["intent"].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_DETAIL_CHARS
        );

        let outputs = prog["recentOutput"].as_array().unwrap();
        assert_eq!(outputs.len(), SUBAGENT_PROGRESS_MAX_RECENT_OUTPUT);
        assert!(outputs[0].as_str().unwrap().starts_with("chunk-6-"));
        assert_eq!(
            outputs[0].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_OUTPUT_ITEM_CHARS
        );
        assert_eq!(
            prog["output"].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_INLINE_OUTPUT_CHARS
        );
        assert!(prog.get("structuredOutput").is_none());

        let nested_out = prog["inflightTaskDetails"]["progress"][0]["recentOutput"]
            .as_array()
            .unwrap();
        assert_eq!(nested_out.len(), SUBAGENT_PROGRESS_MAX_RECENT_OUTPUT);
        assert_eq!(
            nested_out[0].as_str().unwrap().chars().count(),
            SUBAGENT_PROGRESS_MAX_OUTPUT_ITEM_CHARS
        );

        // Mobile SSE legacy path must leave `subagent_progress` completely intact.
        let legacy = slim_rpc_frame_legacy(raw.clone());
        assert_eq!(legacy, raw);
    }
}

//! Streaming per-session in-thread find (`session_find`) and compact heatmap
//! indexing (`session_heatmap_index`) directly over JSONL transcript files.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

use serde_json::Value;

use super::parse::content_text;
use super::transcript;
use crate::contracts::{
    HeatmapToolCallStat, HeatmapToolResultStat, SessionHeatmapEntry, ThreadFindMatch,
    TranscriptKind,
};

const SELECTION_HEADER: &str = "## Selected text the user is asking about\n";
const QUESTION_HEADER: &str = "## User question\n";
const QUOTE_ONLY_QUESTION: &str = "请结合引用内容回答";
/// Cap extraordinarily huge bash heredocs in heatmap call labels while retaining
/// full normal commands and file paths verbatim.
const MAX_HEATMAP_LABEL_CHARS: usize = 1024;
const FALLBACK_ARGS_LABEL_CHARS: usize = 90;

/// Mirror of `sideChatPromptToDisplay` in `src/features/chat/sideChatView.ts`.
fn side_chat_prompt_to_display(text: &str) -> String {
    let Some(q_at) = text.rfind(QUESTION_HEADER) else {
        return text.to_string();
    };
    let question = text[q_at + QUESTION_HEADER.len()..].trim();
    let Some(s_at) = text.find(SELECTION_HEADER).filter(|&s| s <= q_at) else {
        return question.to_string();
    };
    let selection = text[s_at + SELECTION_HEADER.len()..q_at].trim();
    if selection.is_empty() {
        question.to_string()
    } else if question == QUOTE_ONLY_QUESTION {
        selection.to_string()
    } else {
        format!("{selection}\n\n{question}")
    }
}

fn count_case_insensitive_matches(text: &str, needle_lower: &str) -> u32 {
    if needle_lower.is_empty() || text.is_empty() {
        return 0;
    }
    let hay = text.to_lowercase();
    let mut count = 0u32;
    let mut from = 0usize;
    while let Some(rel) = hay[from..].find(needle_lower) {
        count = count.saturating_add(1);
        from += rel + needle_lower.len();
    }
    count
}

/// Case-insensitive plain-text search across visible `user` and `assistant`
/// prose in `path`, streaming line by line.
///
/// When `side_chat_after_id` is provided, skips all inherited parent entries
/// before it, INCLUDES the boundary entry itself (transformed via
/// `side_chat_prompt_to_display` and unhidden, matching `trimSideChatItems`),
/// and searches every visible prose entry after it.
pub fn find_in_session(
    path: &Path,
    query: &str,
    side_chat_after_id: Option<&str>,
) -> std::io::Result<Vec<ThreadFindMatch>> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let needle = query.to_lowercase();
    let f = File::open(path)?;
    let mut reader = BufReader::with_capacity(256 * 1024, f);
    let mut line = Vec::new();
    let mut matches = Vec::new();
    let mut seen_boundary = side_chat_after_id.is_none();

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
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(trimmed) else {
            continue;
        };
        let Some(mut item) = transcript::normalize_entry(&v) else {
            continue;
        };
        if !seen_boundary {
            if Some(item.id.as_str()) == side_chat_after_id {
                seen_boundary = true;
                item.text = item
                    .text
                    .as_deref()
                    .map(side_chat_prompt_to_display)
                    .filter(|t| !t.is_empty());
                item.hidden = false;
            } else {
                continue;
            }
        }
        if item.hidden || !matches!(item.kind, TranscriptKind::User | TranscriptKind::Assistant) {
            continue;
        }
        let Some(text) = item.text.as_deref() else {
            continue;
        };
        let count = count_case_insensitive_matches(text, &needle);
        for occurrence in 0..count {
            matches.push(ThreadFindMatch {
                item_id: item.id.clone(),
                occurrence,
            });
        }
    }

    Ok(matches)
}

fn take_chars(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => s[..byte_idx].to_string(),
        None => s.to_string(),
    }
}

fn canonical_skill_uri(tool_name: &str, path_val: &str) -> Option<String> {
    if tool_name != "read" {
        return None;
    }
    if let Some(rest) = path_val.strip_prefix("skill://") {
        let base = rest.split(['#', '?']).next().unwrap_or(rest);
        (!base.is_empty()).then(|| format!("skill://{base}"))
    } else if let Some(rest) = path_val.strip_prefix("skill:") {
        let trimmed = rest.trim_start_matches('/');
        let base = trimmed.split(['#', '?']).next().unwrap_or(trimmed);
        (!base.is_empty()).then(|| format!("skill://{base}"))
    } else {
        None
    }
}

fn extract_raw_tool_call_stats(
    v: &Value,
    skill_by_call_id: &mut HashMap<String, String>,
) -> Vec<HeatmapToolCallStat> {
    if v.get("type").and_then(Value::as_str) != Some("message") {
        return Vec::new();
    }
    let Some(msg) = v.get("message") else {
        return Vec::new();
    };
    if msg.get("role").and_then(Value::as_str) != Some("assistant") {
        return Vec::new();
    }
    let mut stats = Vec::new();
    for block in msg
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if block.get("type").and_then(Value::as_str) != Some("toolCall") {
            continue;
        }
        let id = block
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let name = block
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let raw_args = block.get("arguments").unwrap_or(&Value::Null);
        let args_json = serde_json::to_string(raw_args).unwrap_or_default();
        let args_chars = args_json.encode_utf16().count() as u64;

        let path_val = raw_args
            .get("path")
            .and_then(Value::as_str)
            .or_else(|| raw_args.get("uri").and_then(Value::as_str))
            .unwrap_or_default();
        let command_val = raw_args
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or_default();

        let group_key = if !command_val.is_empty() {
            Some(take_chars(command_val, MAX_HEATMAP_LABEL_CHARS))
        } else if !path_val.is_empty() {
            Some(take_chars(path_val, MAX_HEATMAP_LABEL_CHARS))
        } else {
            None
        };

        let label = group_key
            .clone()
            .unwrap_or_else(|| take_chars(&args_json, FALLBACK_ARGS_LABEL_CHARS));

        let skill_name = canonical_skill_uri(&name, path_val);
        if let Some(skill) = &skill_name {
            if !id.is_empty() {
                skill_by_call_id.insert(id.clone(), skill.clone());
            }
        }

        stats.push(HeatmapToolCallStat {
            id,
            name,
            args_chars,
            label,
            group_key,
            skill_name,
        });
    }
    stats
}

/// Stream a JSONL transcript line by line and produce compact per-item token
/// and tool stats for the heatmap panel without transferring full text/args to JS.
/// `args_chars` and `text_chars` always reflect original pre-filter payload lengths.
pub fn build_heatmap_index(path: &Path) -> std::io::Result<Vec<SessionHeatmapEntry>> {
    let f = File::open(path)?;
    let mut reader = BufReader::with_capacity(256 * 1024, f);
    let mut line = Vec::new();
    let mut entries = Vec::new();
    let mut skill_by_call_id: HashMap<String, String> = HashMap::new();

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
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(trimmed) else {
            continue;
        };
        let Some(item) = transcript::normalize_entry(&v) else {
            continue;
        };

        let tool_calls = extract_raw_tool_call_stats(&v, &mut skill_by_call_id);
        let tool_result = item.tool_result.map(|tr| {
            let skill_name = skill_by_call_id.get(&tr.tool_call_id).cloned();
            let raw_text_chars = content_text(v.pointer("/message/content"))
                .encode_utf16()
                .count() as u64;
            HeatmapToolResultStat {
                tool_call_id: tr.tool_call_id,
                tool_name: tr.tool_name,
                text_chars: raw_text_chars,
                is_error: tr.is_error,
                skill_name,
            }
        });

        entries.push(SessionHeatmapEntry {
            id: item.id,
            kind: item.kind,
            model: item.model,
            text_chars: item
                .text
                .as_deref()
                .map_or(0, |s| s.encode_utf16().count() as u64),
            thinking_chars: item
                .thinking
                .as_deref()
                .map_or(0, |s| s.encode_utf16().count() as u64),
            usage: item.usage,
            tool_calls,
            tool_result,
            hidden: item.hidden,
        });
    }

    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_jsonl(name: &str, rows: &[Value]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ompws-sidx-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let body = rows.iter().map(|v| format!("{v}\n")).collect::<String>();
        std::fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn find_in_session_matches_case_insensitively_across_multiple_occurrences_and_skips_hidden() {
        let path = write_jsonl(
            "find-basic",
            &[
                json!({"type":"message","id":"u1","message":{"role":"user","content":"Hello hello HELLO"}}),
                json!({"type":"message","id":"sys","message":{"role":"developer","content":"hello hidden"}}),
                json!({"type":"message","id":"tr","message":{"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"hello tool output"}]}}),
                json!({"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hello thought"},{"type":"text","text":"Say Hello once"}]}}),
            ],
        );

        let hits = find_in_session(&path, "hello", None).unwrap();
        assert_eq!(
            hits,
            vec![
                ThreadFindMatch {
                    item_id: "u1".into(),
                    occurrence: 0
                },
                ThreadFindMatch {
                    item_id: "u1".into(),
                    occurrence: 1
                },
                ThreadFindMatch {
                    item_id: "u1".into(),
                    occurrence: 2
                },
                ThreadFindMatch {
                    item_id: "a1".into(),
                    occurrence: 0
                },
            ]
        );
        assert!(find_in_session(&path, "", None).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn find_in_session_respects_side_chat_boundary_inclusive_with_display_text() {
        let boundary_prompt = concat!(
            "Side chat forked from main session\n",
            "## Selected text the user is asking about\n",
            "Target alpha snippet\n",
            "## User question\n",
            "Explain alpha please"
        );
        let path = write_jsonl(
            "find-side",
            &[
                json!({"type":"message","id":"parent-1","message":{"role":"user","content":"inherited alpha should be skipped"}}),
                json!({"type":"message","id":"parent-2","message":{"role":"assistant","content":[{"type":"text","text":"inherited alpha reply"}]}}),
                json!({"type":"message","id":"side-start","message":{"role":"user","content":boundary_prompt}}),
                json!({"type":"message","id":"side-reply","message":{"role":"assistant","content":[{"type":"text","text":"Here is alpha answer"}]}}),
            ],
        );

        let hits = find_in_session(&path, "alpha", Some("side-start")).unwrap();
        assert_eq!(
            hits,
            vec![
                ThreadFindMatch {
                    item_id: "side-start".into(),
                    occurrence: 0
                },
                ThreadFindMatch {
                    item_id: "side-start".into(),
                    occurrence: 1
                },
                ThreadFindMatch {
                    item_id: "side-reply".into(),
                    occurrence: 0
                },
            ]
        );
        // Header boilerplate outside extracted selection/question must NOT match.
        assert!(
            find_in_session(&path, "forked from main", Some("side-start"))
                .unwrap()
                .is_empty()
        );
        // Missing boundary hides inherited history.
        assert!(find_in_session(&path, "alpha", Some("nonexistent"))
            .unwrap()
            .is_empty());

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn build_heatmap_index_preserves_pre_filter_char_counts_full_labels_and_skill_uri() {
        let huge_write = "a".repeat(5000);
        let huge_output = "b".repeat(8000);
        let path = write_jsonl(
            "heatmap",
            &[
                json!({"type":"message","id":"u1","message":{"role":"user","content":"Inspect repo"}}),
                json!({
                    "type":"message",
                    "id":"a1",
                    "message":{
                        "role":"assistant",
                        "model":"claude-sonnet-4",
                        "usage":{"input":100,"output":40,"cacheRead":20,"cacheWrite":0,"totalTokens":160,"cost":{"total":0.01}},
                        "content":[
                            {"type":"thinking","thinking":"plan steps"},
                            {"type":"text","text":"Checking"},
                            {"type":"toolCall","id":"c-skill","name":"read","arguments":{"path":"skill:ego-browser/SKILL.md#usage"}},
                            {"type":"toolCall","id":"c-bash","name":"bash","arguments":{"command":"cargo test --lib catalog::session_index"}},
                            {"type":"toolCall","id":"c-write","name":"write","arguments":{"path":"src/lib.rs","content":huge_write}}
                        ]
                    }
                }),
                json!({
                    "type":"message",
                    "id":"r1",
                    "message":{
                        "role":"toolResult",
                        "toolCallId":"c-skill",
                        "toolName":"read",
                        "isError":false,
                        "content":[{"type":"text","text":huge_output}]
                    }
                }),
            ],
        );

        let entries = build_heatmap_index(&path).unwrap();
        assert_eq!(entries.len(), 3);

        assert_eq!(entries[0].kind, TranscriptKind::User);
        assert_eq!(entries[0].text_chars, 12);

        let a = &entries[1];
        assert_eq!(a.kind, TranscriptKind::Assistant);
        assert_eq!(a.model.as_deref(), Some("claude-sonnet-4"));
        assert_eq!(a.text_chars, 8);
        assert_eq!(a.thinking_chars, 10);
        assert_eq!(a.usage.as_ref().unwrap().total_tokens, Some(160));
        assert_eq!(a.tool_calls.len(), 3);

        assert_eq!(
            a.tool_calls[0].skill_name.as_deref(),
            Some("skill://ego-browser/SKILL.md")
        );
        assert_eq!(a.tool_calls[0].label, "skill:ego-browser/SKILL.md#usage");
        assert_eq!(
            a.tool_calls[0].group_key.as_deref(),
            Some("skill:ego-browser/SKILL.md#usage")
        );
        assert_eq!(
            a.tool_calls[1].label,
            "cargo test --lib catalog::session_index"
        );
        assert_eq!(
            a.tool_calls[1].group_key.as_deref(),
            Some("cargo test --lib catalog::session_index")
        );
        assert_eq!(a.tool_calls[2].label, "src/lib.rs");
        assert_eq!(a.tool_calls[2].group_key.as_deref(), Some("src/lib.rs"));
        // Pre-filter args char count must include the 5000-char write body!
        assert!(a.tool_calls[2].args_chars > 5000);

        let tr = entries[2].tool_result.as_ref().unwrap();
        assert_eq!(tr.tool_call_id, "c-skill");
        // Pre-filter text_chars must reflect full 8000-char output!
        assert_eq!(tr.text_chars, 8000);
        assert_eq!(
            tr.skill_name.as_deref(),
            Some("skill://ego-browser/SKILL.md")
        );

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn build_heatmap_index_leaves_group_key_none_for_json_fallback_and_uses_utf16_counts() {
        // "🚀" is 1 scalar char, 2 UTF-16 code units; "中" is 1 UTF-16 code unit.
        let path = write_jsonl(
            "heatmap-utf16",
            &[
                json!({"type":"message","id":"u1","message":{"role":"user","content":"🚀中"}}),
                json!({
                    "type":"message",
                    "id":"a1",
                    "message":{
                        "role":"assistant",
                        "content":[
                            {"type":"thinking","thinking":"🚀"},
                            {"type":"toolCall","id":"c-json","name":"custom_tool","arguments":{"query":"🚀"}}
                        ]
                    }
                }),
                json!({
                    "type":"message",
                    "id":"r1",
                    "message":{
                        "role":"toolResult",
                        "toolCallId":"c-json",
                        "toolName":"custom_tool",
                        "content":[{"type":"text","text":"a🚀b"}]
                    }
                }),
            ],
        );
        let entries = build_heatmap_index(&path).unwrap();
        assert_eq!(entries[0].text_chars, 3); // 2 + 1 UTF-16 units
        assert_eq!(entries[1].thinking_chars, 2); // 2 UTF-16 units
        let call = &entries[1].tool_calls[0];
        assert_eq!(call.group_key, None);
        assert!(call.label.contains("query"));
        // `{"query":"🚀"}` = 12 ASCII + 2 UTF-16 units = 14
        assert_eq!(call.args_chars, 14);
        assert_eq!(entries[2].tool_result.as_ref().unwrap().text_chars, 4); // 1 + 2 + 1
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}

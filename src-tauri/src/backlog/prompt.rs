//! `backlog_build_prompt`: item + resolved refs rendered into prompts/backlog_dispatch.md.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::Path;

use crate::contracts::{BacklogItem, BacklogKind, IdeaDispatchPreset, SessionMeta, Settings};
#[cfg(test)]
use crate::prompts;
use crate::state::AppState;
use crate::todos::transcript::truncate_chars;

const MAX_FILE_BYTES: u64 = 100 * 1024;
const MAX_FILE_LINES: usize = 200;

pub fn kind_label(kind: BacklogKind) -> &'static str {
    match kind {
        BacklogKind::Idea => "idea",
        BacklogKind::Bug => "bug report",
    }
}

pub fn format_session(meta: &SessionMeta, summary: Option<&str>) -> String {
    let mut s = format!(
        "- Session {} \"{}\" (cwd `{}`, transcript `{}`)",
        meta.label, meta.title, meta.cwd, meta.file
    );
    if let Some(sum) = summary.filter(|t| !t.trim().is_empty()) {
        s.push_str("\n  Summary:\n");
        for line in sum.lines() {
            s.push_str(&format!("  {line}\n"));
        }
        s.truncate(s.trim_end().len());
    }
    s
}

pub fn format_file(path: &str, lines: Option<&str>) -> String {
    let range = lines.map(|l| format!(" (lines {l})")).unwrap_or_default();
    let mut s = format!("- File `{path}`{range}");
    let p = Path::new(path);
    let small = std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE_BYTES);
    if small {
        if let Ok(f) = std::fs::File::open(p) {
            let all: Vec<String> = BufReader::new(f).lines().map_while(Result::ok).collect();
            let shown = &all[..all.len().min(MAX_FILE_LINES)];
            let note = if all.len() > MAX_FILE_LINES {
                format!(" — first {MAX_FILE_LINES} of {} lines", all.len())
            } else {
                String::new()
            };
            s.push_str(&format!("{note}\n```\n{}\n```", shown.join("\n")));
        }
    }
    s
}

pub fn format_annotation(text: &str, path: Option<&str>, lines: Option<&str>) -> String {
    let mut src = String::new();
    if let Some(p) = path {
        src = format!(
            " (from `{p}`{})",
            lines.map(|l| format!(" lines {l}")).unwrap_or_default()
        );
    }
    let quoted: Vec<String> = text.lines().map(|l| format!("  > {l}")).collect();
    format!("- Quote{src}:\n{}", quoted.join("\n"))
}

pub fn format_image(n: usize, path: &str) -> String {
    format!("- Attached Image: [Image #{n}: {path}]")
}

/// Running `[Image #N]` numbering across every item of one dispatched message.
/// The same path always maps to the same N (first-seen order = attachment order).
#[derive(Default)]
struct ImageNumbering {
    paths: Vec<String>,
}

impl ImageNumbering {
    fn number(&mut self, path: &str) -> usize {
        match self.paths.iter().position(|p| p == path) {
            Some(i) => i + 1,
            None => {
                self.paths.push(path.to_string());
                self.paths.len()
            }
        }
    }

    /// Rewrite stored `[图片: path]` / `[Image #k(, WxH): path]` tags into the composer's
    /// `[Image #N: path]` form with the global number.
    fn rewrite(&mut self, text: &str) -> String {
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"\[(?:Image\s*#\d+(?:,\s*\d+x\d+)?|图片):\s*([^\]]+?)\s*\]").unwrap()
        });
        let re = &*RE;
        re.replace_all(text, |c: &regex::Captures| {
            format!("[Image #{}: {}]", self.number(&c[1]), &c[1])
        })
        .into_owned()
    }
}

/// Running file slots across all items in a dispatched message.
#[derive(Default)]
struct FileNumbering {
    paths: Vec<String>,
}

impl FileNumbering {
    fn rewrite(&mut self, text: &str) -> String {
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"\[(?:文件|File)(?:\s*#\d+)?:\s*([^\]]+?)\s*\]").unwrap()
        });
        RE.replace_all(text, |c: &regex::Captures| {
            let path = c[1].trim();
            let slot = match self.paths.iter().position(|p| p == path) {
                Some(i) => i + 1,
                None => {
                    self.paths.push(path.to_string());
                    self.paths.len()
                }
            };
            format!("[文件 #{slot}: {path}]")
        })
        .into_owned()
    }
}

pub const BUILTIN_DISPATCH_PRESET_IDS: &[&str] = &["confirm", "execute", "plain"];

pub fn default_dispatch_preset(id: &str) -> Option<IdeaDispatchPreset> {
    match id {
        "confirm" => Some(IdeaDispatchPreset {
            id: "confirm".to_string(),
            label: "先确认再动手".to_string(),
            prefix: "请先阅读以下待办条目，与我确认你的理解、方案与关键细节，确认后再动手修改。"
                .to_string(),
            suffix: String::new(),
            builtin: true,
        }),
        "execute" => Some(IdeaDispatchPreset {
            id: "execute".to_string(),
            label: "直接做完汇报".to_string(),
            prefix: "请按顺序处理以下待办条目：".to_string(),
            suffix: "完成后请简要汇报改动内容与验证方式。".to_string(),
            builtin: true,
        }),
        "plain" => Some(IdeaDispatchPreset {
            id: "plain".to_string(),
            label: "不加要求".to_string(),
            prefix: String::new(),
            suffix: String::new(),
            builtin: true,
        }),
        _ => None,
    }
}

pub fn default_dispatch_presets() -> Vec<IdeaDispatchPreset> {
    BUILTIN_DISPATCH_PRESET_IDS
        .iter()
        .filter_map(|id| default_dispatch_preset(id))
        .collect()
}

/// Ensure built-in dispatch presets always exist (preserving user edits) and `active_id` is valid.
pub fn normalize_dispatch_presets(
    presets: Vec<IdeaDispatchPreset>,
    active_id: &mut String,
) -> Vec<IdeaDispatchPreset> {
    let mut seen = HashSet::new();
    let mut by_id: HashMap<String, IdeaDispatchPreset> = HashMap::new();
    let mut custom = Vec::new();

    for mut p in presets {
        let id = p.id.trim().to_string();
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        p.id = id.clone();
        p.label = p.label.trim().to_string();
        if let Some(def) = default_dispatch_preset(&id) {
            p.builtin = true;
            if p.label.is_empty() {
                p.label = def.label;
            }
            by_id.insert(id, p);
        } else {
            p.builtin = false;
            if !p.label.is_empty() {
                custom.push(p);
            }
        }
    }

    let mut out = Vec::with_capacity(BUILTIN_DISPATCH_PRESET_IDS.len() + custom.len());
    for id in BUILTIN_DISPATCH_PRESET_IDS {
        if let Some(existing) = by_id.remove(*id) {
            out.push(existing);
        } else if let Some(def) = default_dispatch_preset(id) {
            out.push(def);
        }
    }
    out.extend(custom);

    let active_trimmed = active_id.trim();
    if out.iter().any(|p| p.id == active_trimmed) {
        *active_id = active_trimmed.to_string();
    } else {
        *active_id = "confirm".to_string();
    }
    out
}

/// Resolve the effective dispatch preset (`override_id` -> `settings.ideas_dispatch_preset_id` -> fallback).
pub fn resolve_dispatch_preset(
    settings: &Settings,
    override_id: Option<&str>,
) -> Option<IdeaDispatchPreset> {
    let target = override_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| settings.ideas_dispatch_preset_id.trim());
    settings
        .ideas_dispatch_presets
        .iter()
        .find(|p| p.id == target)
        .cloned()
        .or_else(|| default_dispatch_preset(target))
        .or_else(|| {
            settings
                .ideas_dispatch_presets
                .iter()
                .find(|p| p.id == settings.ideas_dispatch_preset_id)
                .cloned()
        })
        .or_else(|| default_dispatch_preset("confirm"))
}

/// Wrap a prompt body with an optional preset's non-empty `prefix` and `suffix`.
pub fn apply_dispatch_preset(body: &str, preset: Option<&IdeaDispatchPreset>) -> String {
    let trimmed_body = body.trim();
    let Some(preset) = preset else {
        return trimmed_body.to_string();
    };
    let mut parts = Vec::with_capacity(3);
    let prefix = preset.prefix.trim();
    if !prefix.is_empty() {
        parts.push(prefix);
    }
    if !trimmed_body.is_empty() {
        parts.push(trimmed_body);
    }
    let suffix = preset.suffix.trim();
    if !suffix.is_empty() {
        parts.push(suffix);
    }
    parts.join("\n\n")
}

/// Prompt for one or more items, applying the active Settings dispatch prompt preset.
pub async fn build_batch(state: &AppState, items: &[BacklogItem]) -> String {
    let preset = {
        let settings = state.settings.read();
        resolve_dispatch_preset(&settings, None)
    };
    if let [item] = items {
        return build_with_preset(state, item, preset.as_ref()).await;
    }
    let mut nums = ImageNumbering::default();
    let mut files = FileNumbering::default();
    let mut entries = Vec::with_capacity(items.len());
    for item in items {
        let text = files.rewrite(&nums.rewrite(&item.text));
        let refs = render_refs(state, item, &mut nums).await;
        entries.push((item.kind, text, refs));
    }
    compose_batch_with_preset(&entries, preset.as_ref())
}

fn kind_tag(kind: BacklogKind) -> &'static str {
    match kind {
        BacklogKind::Idea => "idea",
        BacklogKind::Bug => "bug",
    }
}

fn compose_batch_body(entries: &[(BacklogKind, String, String)]) -> String {
    let mut out = String::new();
    for (i, (kind, text, refs)) in entries.iter().enumerate() {
        if i > 0 {
            out.push_str("\n\n");
        }
        out.push_str(&format!("## {} [{}]\n{}", i + 1, kind_tag(*kind), text));
        if !refs.is_empty() {
            out.push_str("\n\nRelated context:\n");
            out.push_str(refs);
        }
    }
    out
}

pub fn compose_batch_with_preset(
    entries: &[(BacklogKind, String, String)],
    preset: Option<&IdeaDispatchPreset>,
) -> String {
    let body = compose_batch_body(entries);
    apply_dispatch_preset(&body, preset)
}

pub fn compose_single_with_preset(
    kind: BacklogKind,
    text: &str,
    refs: &str,
    preset: Option<&IdeaDispatchPreset>,
) -> String {
    let mut body = format!("[{}] {}", kind_label(kind), text.trim());
    if !refs.trim().is_empty() {
        body.push_str("\n\n## Related context\n");
        body.push_str(refs.trim());
    }
    apply_dispatch_preset(&body, preset)
}

/// Legacy batch prompt assembly retained for unit verification.
#[cfg(test)]
fn compose_batch(entries: &[(BacklogKind, String, String)]) -> String {
    let mut out = format!(
        "Please handle the following {} backlog items in order.",
        entries.len()
    );
    let body = compose_batch_body(entries);
    if !body.is_empty() {
        out.push_str("\n\n");
        out.push_str(&body);
    }
    out.push_str("\n\nWhen done, report per item what you changed and how you verified it.");
    out
}

pub async fn build_with_preset(
    state: &AppState,
    item: &BacklogItem,
    preset: Option<&IdeaDispatchPreset>,
) -> String {
    let mut nums = ImageNumbering::default();
    let mut files = FileNumbering::default();
    let text = files.rewrite(&nums.rewrite(&item.text));
    let refs = render_refs(state, item, &mut nums).await;
    compose_single_with_preset(item.kind, &text, &refs, preset)
}

#[allow(dead_code)]
pub async fn build(state: &AppState, item: &BacklogItem) -> String {
    let preset = {
        let settings = state.settings.read();
        resolve_dispatch_preset(&settings, None)
    };
    build_with_preset(state, item, preset.as_ref()).await
}

async fn render_refs(state: &AppState, item: &BacklogItem, nums: &mut ImageNumbering) -> String {
    let mut parts = Vec::new();
    for r in &item.refs {
        match r.kind.as_str() {
            "session" => {
                let Some(sid) = r.session_id.as_deref() else {
                    continue;
                };
                match crate::todos::sessions::lookup(state, sid).await {
                    Some(meta) => {
                        let summary = crate::todos::summary(state, sid, false)
                            .await
                            .or_else(|| meta.last_assistant.clone())
                            .map(|s| truncate_chars(&s, 2000));
                        parts.push(format_session(&meta, summary.as_deref()));
                    }
                    None => parts.push(format!("- Session {sid}")),
                }
            }
            "file" => {
                if let Some(p) = r.path.as_deref() {
                    parts.push(format_file(p, r.lines.as_deref()));
                }
            }
            "image" => {
                // Inline tags in the text already carry their number.
                if let Some(p) = r.path.as_deref().filter(|p| !item.text.contains(p)) {
                    parts.push(format_image(nums.number(p), p));
                }
            }
            _ => {
                if let Some(t) = r.text.as_deref().filter(|t| !t.trim().is_empty()) {
                    parts.push(format_annotation(t, r.path.as_deref(), r.lines.as_deref()));
                }
            }
        }
    }
    parts.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_files_globally_and_reuses_paths() {
        let mut n = FileNumbering::default();
        assert_eq!(
            n.rewrite("[文件: /a.pdf] [文件 #9: /b.txt] [File #7: /a.pdf]"),
            "[文件 #1: /a.pdf] [文件 #2: /b.txt] [文件 #1: /a.pdf]"
        );
        assert_eq!(
            n.rewrite("[File #12: /c.zip] [文件: /b.txt]"),
            "[文件 #3: /c.zip] [文件 #2: /b.txt]"
        );
    }

    #[test]
    fn batch_prompt_has_single_preamble_and_closing() {
        let entries: Vec<(BacklogKind, String, String)> = (1..=23)
            .map(|i| {
                let kind = if i % 2 == 0 {
                    BacklogKind::Bug
                } else {
                    BacklogKind::Idea
                };
                (
                    kind,
                    "body".to_string(),
                    "- Attached Image: [Image #1: /a.png]".to_string(),
                )
            })
            .collect();
        let out = compose_batch(&entries);
        assert_eq!(
            out.matches("Please handle the following 23 backlog items")
                .count(),
            1
        );
        assert_eq!(out.matches("When done, report per item").count(), 1);
        assert!(!out.contains("Please take on"));
        assert!(out.contains("## 1 [idea]\nbody") && out.contains("## 2 [bug]"));
        assert!(out.starts_with("Please handle") && out.ends_with("verified it."));
    }

    #[test]
    fn formats_refs() {
        let meta = SessionMeta {
            label: "#3".into(),
            title: "登录".into(),
            cwd: "/p".into(),
            file: "/f.jsonl".into(),
            ..Default::default()
        };
        let s = format_session(&meta, Some("a\nb"));
        assert!(s.starts_with("- Session #3 \"登录\""));
        assert!(s.ends_with("  a\n  b"));
        assert_eq!(
            format_image(2, "/tmp/a.png"),
            "- Attached Image: [Image #2: /tmp/a.png]"
        );
    }

    #[test]
    fn numbers_images_globally_and_rewrites_tags() {
        let mut n = ImageNumbering::default();
        assert_eq!(
            n.rewrite("看 [图片: /a.png] 和 [Image #7, 10x20: /b.png] 再 [图片: /a.png]"),
            "看 [Image #1: /a.png] 和 [Image #2: /b.png] 再 [Image #1: /a.png]"
        );
        assert_eq!(n.rewrite("[图片: /c.png]"), "[Image #3: /c.png]");
        assert!(!n.rewrite("[图片: /d.png]").contains("图片"));
    }

    #[test]
    fn formats_annotation() {
        let a = format_annotation("x\ny", Some("src/a.ts"), Some("3-4"));
        assert_eq!(a, "- Quote (from `src/a.ts` lines 3-4):\n  > x\n  > y");
    }

    #[test]
    fn inlines_small_files_capped() {
        let dir = std::env::temp_dir().join(format!("ompws-d-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("big.txt");
        let body: Vec<String> = (1..=250).map(|i| format!("line {i}")).collect();
        std::fs::write(&p, body.join("\n")).unwrap();
        let s = format_file(p.to_str().unwrap(), None);
        assert!(s.contains("first 200 of 250 lines"));
        assert!(s.contains("line 200\n```") && !s.contains("line 201"));
        assert_eq!(
            format_file("/nonexistent/x", None),
            "- File `/nonexistent/x`"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn renders_template() {
        let mut vars = HashMap::new();
        vars.insert("kind", "bug report".to_string());
        vars.insert("text", "Fix it".to_string());
        vars.insert("refs", String::new());
        let out = prompts::render(prompts::BACKLOG_DISPATCH, &vars);
        assert!(out.contains("following bug report") && !out.contains("Related context"));
        assert!(!out.contains("{{"));
    }

    #[test]
    fn dispatch_presets_wrap_or_strip_cleanly() {
        let confirm = default_dispatch_preset("confirm").unwrap();
        let plain = default_dispatch_preset("plain").unwrap();
        let custom = IdeaDispatchPreset {
            id: "audit".to_string(),
            label: "Audit".to_string(),
            prefix: "Read carefully first.".to_string(),
            suffix: "List risks at the end.".to_string(),
            builtin: false,
        };

        let entries = vec![(BacklogKind::Bug, "Fix crash".to_string(), String::new())];
        let confirm_out = compose_batch_with_preset(&entries, Some(&confirm));
        assert!(confirm_out.starts_with(&confirm.prefix));
        assert!(confirm_out.contains("## 1 [bug]\nFix crash"));

        let plain_out = compose_batch_with_preset(&entries, Some(&plain));
        assert_eq!(plain_out, "## 1 [bug]\nFix crash");

        let single_custom =
            compose_single_with_preset(BacklogKind::Idea, "Add toggle", "", Some(&custom));
        assert_eq!(
            single_custom,
            "Read carefully first.\n\n[idea] Add toggle\n\nList risks at the end."
        );
    }

    #[test]
    fn normalize_dispatch_presets_keeps_builtins_and_repairs_active() {
        let mut active = "missing".to_string();
        let normalized = normalize_dispatch_presets(
            vec![IdeaDispatchPreset {
                id: "confirm".to_string(),
                label: "Custom Confirm".to_string(),
                prefix: "Ask me first.".to_string(),
                suffix: String::new(),
                builtin: false,
            }],
            &mut active,
        );
        assert_eq!(active, "confirm");
        assert_eq!(
            normalized.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            vec!["confirm", "execute", "plain"]
        );
        assert!(normalized[0].builtin);
        assert_eq!(normalized[0].label, "Custom Confirm");
        assert_eq!(normalized[0].prefix, "Ask me first.");
    }
}

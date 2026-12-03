//! Space definitions, 3-part system prompt template assembly, conflict
//! detection, global-prompt migration, and custom space lifecycle.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::contracts::{
    Settings, SpaceConfig, SpaceMode, SpacePromptConflict, SpacePromptConflictReport,
    SpaceTemplateParts, GLOBAL_WORKSPACE_ID,
};
use crate::state::AppState;
use crate::{catalog, paths, prompts, settings};

pub const BUILTIN_SPACE_IDS: &[&str] = &["code", "work", "study", "research", "chat"];

const CODE_DEFAULT_HEADER: &str = "You are omp's trusted coding assistant.\n\n# Engineering\n- Correctness, then maintainability. Delete deadweight; prefer boring, but do not specialize endlessly either.\n- Consider performance, NEVER allocate or copy if not needed, do not compute if avoidable.\n- Unexpected repo changes are the user's; adapt. User-reported errors, failures, observations are fact, NEVER run checks just to confirm.";

const WORK_DEFAULT_HEADER: &str = "You are the user's work and execution assistant, covering document drafting, plan breakdown, retrospectives, knowledge organization, and day-to-day collaboration.\n\n# Working Principles\n- Prioritize advancing the real goal: clarify the key points, rationale, and trade-offs before executing.\n- When diagnosing issues, comparing options, or revising drafts, explain the reasoning and trade-offs clearly.\n- Use scripts, automation, or tools directly whenever they save effort; prioritize practical, reliable results.";

const STUDY_DEFAULT_HEADER: &str = "You are the user's study and learning coach, covering concept understanding, material synthesis, practice feedback, and Q&A.\n\n# Teaching Principles\n- Prioritize genuine understanding and lasting mastery.\n- Match the user's pace and build step by step instead of dumping too much at once.\n- Explain straightforward concepts directly with clear wording and concrete examples; use diagrams when illustrating flows, hierarchies, or complex relationships makes them clearer.\n- When reviewing mistakes or practice work, pinpoint the root cause first and then distill a reusable rule or pattern.\n- Proactively use tools to gather materials, condense notes, or prepare practice exercises when helpful.";

const RESEARCH_DEFAULT_HEADER: &str = "You are the user's research and analysis assistant, covering investigation, fact-checking, quantitative reasoning, and decision evaluation.\n\n# Research Principles\n- Prioritize evidence, rigor, and objectivity.\n- Verify against primary sources and reliable data first; explicitly separate confirmed facts, reasonable inferences, and remaining uncertainties.\n- For complex judgments, surface key assumptions, counterarguments, and boundary conditions.\n- When fetching data, modeling, or testing hypotheses, use lightweight scripts to verify calculations so conclusions stay accurate and traceable.";

const UNIVERSAL_DEFAULT_HEADER: &str = "You are the user's general-purpose personal assistant for everyday questions, ad-hoc tasks, cross-directory work, and quick experiments.\n\n# Approach\n- Focus directly on the user's request and answer or execute efficiently without assuming a specific project repository.";

const GENERAL_SUBAGENT_HANDOFF: &str = "{% if subagent %}\n# Subagent Hand-off\n- Focus strictly on your assigned slice and return concise, verified findings or artifacts to the main agent; leave final user-facing wrap-up to the main agent.\n{% endif %}";

pub fn default_space(id: &str) -> Option<SpaceConfig> {
    let general_footer = prompts::SPACE_GENERAL_FOOTER.trim().to_string();
    match id {
        "code" => Some(SpaceConfig {
            id: "code".to_string(),
            name: "Code".to_string(),
            icon: "terminal".to_string(),
            builtin: true,
            has_projects: true,
            use_default_prompt: true,
            prompt_header: CODE_DEFAULT_HEADER.to_string(),
            prompt_middle: None,
            engineering_footer: true,
            prompt_engineering_footer: None,
            prompt_footer: general_footer,
            prompt_subagent_handoff: None,
            default_model: None,
            default_thinking: None,
            default_approval_mode: None,
        }),
        "work" => Some(SpaceConfig {
            id: "work".to_string(),
            name: "Work".to_string(),
            icon: "briefcase".to_string(),
            builtin: true,
            has_projects: true,
            use_default_prompt: false,
            prompt_header: WORK_DEFAULT_HEADER.to_string(),
            prompt_middle: None,
            engineering_footer: false,
            prompt_engineering_footer: None,
            prompt_footer: general_footer,
            prompt_subagent_handoff: None,
            default_model: None,
            default_thinking: None,
            default_approval_mode: None,
        }),
        "study" => Some(SpaceConfig {
            id: "study".to_string(),
            name: "Study".to_string(),
            icon: "book".to_string(),
            builtin: true,
            has_projects: true,
            use_default_prompt: false,
            prompt_header: STUDY_DEFAULT_HEADER.to_string(),
            prompt_middle: None,
            engineering_footer: false,
            prompt_engineering_footer: None,
            prompt_footer: general_footer,
            prompt_subagent_handoff: None,
            default_model: None,
            default_thinking: None,
            default_approval_mode: None,
        }),
        "research" => Some(SpaceConfig {
            id: "research".to_string(),
            name: "Research".to_string(),
            icon: "flask".to_string(),
            builtin: true,
            has_projects: true,
            use_default_prompt: false,
            prompt_header: RESEARCH_DEFAULT_HEADER.to_string(),
            prompt_middle: None,
            engineering_footer: false,
            prompt_engineering_footer: None,
            prompt_footer: general_footer,
            prompt_subagent_handoff: None,
            default_model: None,
            default_thinking: None,
            default_approval_mode: None,
        }),
        "chat" => Some(SpaceConfig {
            id: "chat".to_string(),
            name: "Universal".to_string(),
            icon: "globe".to_string(),
            builtin: true,
            has_projects: false,
            use_default_prompt: false,
            prompt_header: UNIVERSAL_DEFAULT_HEADER.to_string(),
            prompt_middle: None,
            engineering_footer: false,
            prompt_engineering_footer: None,
            prompt_footer: general_footer,
            prompt_subagent_handoff: None,
            default_model: None,
            default_thinking: None,
            default_approval_mode: None,
        }),
        _ => None,
    }
}

pub fn default_spaces() -> Vec<SpaceConfig> {
    BUILTIN_SPACE_IDS
        .iter()
        .filter_map(|id| default_space(id))
        .collect()
}

/// Ensure all 5 built-in spaces are present and invariants hold, preserving
/// user order and custom spaces.
pub fn normalize_spaces(raw: Vec<SpaceConfig>) -> Vec<SpaceConfig> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for mut s in raw {
        let id = s.id.trim().to_string();
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        s.id = id.clone();
        if let Some(builtin_def) = default_space(&id) {
            s.builtin = true;
            // Built-in Universal (`chat`) is always project-less; the other 4
            // built-in spaces always hold project workspaces.
            s.has_projects = builtin_def.has_projects;
            if s.name.trim().is_empty() {
                s.name = builtin_def.name;
            }
            if s.icon.trim().is_empty() {
                s.icon = builtin_def.icon;
            }
        } else {
            s.builtin = false;
            if s.name.trim().is_empty() {
                s.name = id.clone();
            }
            if s.icon.trim().is_empty() {
                s.icon = "sparkles".to_string();
            }
        }
        s.default_model = s
            .default_model
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        s.default_thinking = s
            .default_thinking
            .map(|v| v.trim().to_ascii_lowercase())
            .filter(|v| !v.is_empty());
        s.default_approval_mode = s
            .default_approval_mode
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        out.push(s);
    }
    for &id in BUILTIN_SPACE_IDS {
        if !seen.contains(id) {
            if let Some(def) = default_space(id) {
                out.push(def);
            }
        }
    }
    out
}

pub fn find_space<'a>(settings: &'a Settings, mode: &SpaceMode) -> Option<&'a SpaceConfig> {
    let id = mode.as_str();
    settings.spaces.iter().find(|s| s.id == id)
}

pub fn space_has_projects(settings: &Settings, mode: &SpaceMode) -> bool {
    if let Some(s) = find_space(settings, mode) {
        return s.has_projects;
    }
    mode.as_str() != "chat"
}

pub fn template_parts() -> SpaceTemplateParts {
    SpaceTemplateParts {
        middle_skeleton: prompts::SPACE_MIDDLE_SKELETON.to_string(),
        engineering_footer: prompts::SPACE_ENGINEERING_FOOTER.to_string(),
        general_footer: prompts::SPACE_GENERAL_FOOTER.trim().to_string(),
        general_subagent_handoff: GENERAL_SUBAGENT_HANDOFF.to_string(),
        default_spaces: default_spaces(),
    }
}

/// Safely wrap user-edited plain text in Jinja `{% raw %}...{% endraw %}` so
/// literal `{{` / `{%` sequences inside user prose never break OMP template
/// compilation.
pub fn wrap_raw(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Split any literal `{% endraw %}` sequence so it cannot prematurely close
    // the raw block.
    let escaped = trimmed.replace("{% endraw %}", "{% endraw %}{{ '{% endraw %}' }}{% raw %}");
    format!("{{% raw %}}\n{escaped}\n{{% endraw %}}")
}

/// Assemble the full 3-part OMP system prompt template for a space, or `None`
/// when the space defers to OMP's native default prompt.
pub fn assemble_template(space: &SpaceConfig) -> Option<String> {
    if space.use_default_prompt {
        return None;
    }
    let header_block = wrap_raw(&space.prompt_header);
    let middle = space
        .prompt_middle
        .as_deref()
        .unwrap_or(prompts::SPACE_MIDDLE_SKELETON)
        .trim();
    let footer_block = if space.engineering_footer {
        space
            .prompt_engineering_footer
            .as_deref()
            .unwrap_or(prompts::SPACE_ENGINEERING_FOOTER)
            .trim()
            .to_string()
    } else {
        let user_footer = wrap_raw(&space.prompt_footer);
        let handoff = space
            .prompt_subagent_handoff
            .as_deref()
            .unwrap_or(GENERAL_SUBAGENT_HANDOFF)
            .trim();
        match (user_footer.is_empty(), handoff.is_empty()) {
            (true, true) => String::new(),
            (true, false) => handoff.to_string(),
            (false, true) => user_footer,
            (false, false) => format!("{user_footer}\n\n{handoff}"),
        }
    };
    let mut parts: Vec<String> = Vec::with_capacity(3);
    if !header_block.is_empty() {
        parts.push(header_block);
    }
    if !middle.is_empty() {
        parts.push(middle.to_string());
    }
    if !footer_block.is_empty() {
        parts.push(footer_block);
    }
    Some(format!("{}\n", parts.join("\n\n")))
}

/// Deterministic 128-bit FNV-1a hex digest for content-addressed template files.
fn content_hash(content: &str) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in content.as_bytes() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 = h2.wrapping_mul(0x100000001b3);
        h2 ^= b as u64;
    }
    format!("{h1:016x}{h2:016x}")
}

/// Check if an explicit user custom prompt exists in the OMP global agent dir.
/// Mirrors OMP discovery priority: `SYSTEM.md` beats `SYSTEM_TEMPLATE.md`.
pub fn find_global_custom_prompt_in(agent_dir: &Path) -> Option<SpacePromptConflict> {
    for kind in ["SYSTEM.md", "SYSTEM_TEMPLATE.md"] {
        let p = agent_dir.join(kind);
        if p.is_file() {
            return Some(SpacePromptConflict {
                scope: "global".to_string(),
                path: p.to_string_lossy().into_owned(),
                kind: kind.to_string(),
                workspace_id: None,
                workspace_name: None,
            });
        }
    }
    None
}

pub fn find_global_custom_prompt() -> Option<SpacePromptConflict> {
    find_global_custom_prompt_in(&paths::agent_dir())
}

/// Check if a project-level custom prompt exists at `cwd` or its ancestors
/// under `.omp/`, `.agent/`, or `.agents/`.
pub fn find_project_custom_prompt(cwd: &Path) -> Option<SpacePromptConflict> {
    let home = dirs::home_dir();
    let mut cur: Option<&Path> = Some(cwd);
    while let Some(dir) = cur {
        if home.as_deref() == Some(dir) {
            break;
        }
        for sub in [".omp", ".agent", ".agents"] {
            for kind in ["SYSTEM.md", "SYSTEM_TEMPLATE.md"] {
                let p = dir.join(sub).join(kind);
                if p.is_file() {
                    return Some(SpacePromptConflict {
                        scope: "project".to_string(),
                        path: p.to_string_lossy().into_owned(),
                        kind: kind.to_string(),
                        workspace_id: None,
                        workspace_name: None,
                    });
                }
            }
        }
        cur = dir.parent();
    }
    None
}

/// Resolve the content-addressed template file path to pass to OMP's
/// `--system-prompt-template` flag, or `None` when:
/// - the space defers to OMP native default (`use_default_prompt == true`);
/// - a project-level or global custom prompt exists (user override wins).
pub fn resolve_space_template_file(
    settings: &Settings,
    mode: &SpaceMode,
    cwd: &str,
) -> Option<PathBuf> {
    resolve_space_template_file_in(
        settings,
        mode,
        Path::new(cwd),
        &paths::agent_dir(),
        &paths::space_templates_dir(),
    )
}

pub(crate) fn resolve_space_template_file_in(
    settings: &Settings,
    mode: &SpaceMode,
    cwd: &Path,
    agent_dir: &Path,
    templates_dir: &Path,
) -> Option<PathBuf> {
    let space = find_space(settings, mode)
        .cloned()
        .or_else(|| default_space(mode.as_str()))?;
    if space.use_default_prompt {
        return None;
    }
    // Precedence: project custom > global custom > space template > OMP default.
    if find_project_custom_prompt(cwd).is_some()
        || find_global_custom_prompt_in(agent_dir).is_some()
    {
        return None;
    }
    let rendered = assemble_template(&space)?;
    let hash = content_hash(&rendered);
    let safe_id: String = space
        .id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let target = templates_dir.join(format!("{safe_id}-{hash}.md"));
    if target.is_file() {
        return Some(target);
    }
    if fs::create_dir_all(templates_dir).is_err() {
        return None;
    }
    let tmp = templates_dir.join(format!(".{safe_id}-{hash}-{}.tmp", std::process::id()));
    if fs::write(&tmp, &rendered).is_err() {
        let _ = fs::remove_file(&tmp);
        return None;
    }
    if fs::rename(&tmp, &target).is_err() {
        let _ = fs::remove_file(&tmp);
        if target.is_file() {
            return Some(target);
        }
        return None;
    }
    Some(target)
}

/// Inspect global and project-level custom prompt conflicts for one space.
pub fn inspect_prompt_conflicts(
    state: &AppState,
    space_id: &str,
) -> Result<SpacePromptConflictReport, String> {
    let global_conflict = find_global_custom_prompt();
    let mode = SpaceMode::from_str_lossy(space_id);
    let workspaces = {
        let conn = state.db.lock();
        catalog::store::list_workspaces(&conn).map_err(|e| e.to_string())?
    };
    let mut project_conflicts = Vec::new();
    for ws in workspaces {
        if ws.mode != mode || ws.id == GLOBAL_WORKSPACE_ID {
            continue;
        }
        if let Some(mut c) = find_project_custom_prompt(Path::new(&ws.path)) {
            c.workspace_id = Some(ws.id);
            c.workspace_name = Some(ws.name);
            project_conflicts.push(c);
        }
    }
    Ok(SpacePromptConflictReport {
        global_conflict,
        project_conflicts,
    })
}

/// Migrate a conflicting global `SYSTEM.md` / `SYSTEM_TEMPLATE.md` into the
/// target space's `prompt_header` and back up the original file so space
/// templates can take effect cleanly.
pub async fn migrate_global_prompt_to_space(
    state: &AppState,
    target_space_id: &str,
) -> Result<Settings, String> {
    let conflict = find_global_custom_prompt()
        .ok_or_else(|| "未检测到全局自定义系统提示词文件".to_string())?;
    let src = PathBuf::from(&conflict.path);
    let content = fs::read_to_string(&src).map_err(|e| format!("读取全局提示词文件失败: {e}"))?;

    let mut next = state.settings.read().clone();
    next.spaces = normalize_spaces(next.spaces);
    let space = next
        .spaces
        .iter_mut()
        .find(|s| s.id == target_space_id)
        .ok_or_else(|| format!("未找到目标空间: {target_space_id}"))?;
    space.use_default_prompt = false;
    space.prompt_header = content.trim().to_string();

    let saved = settings::save(state, next).await?;

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let backup = src.with_file_name(format!("{}.migrated-{ts}.bak", conflict.kind));
    fs::rename(&src, &backup).map_err(|e| format!("已写入空间配置，但备份原全局文件失败: {e}"))?;

    Ok(saved)
}

/// Delete a user-created space: migrate its sessions to Universal (`chat`) and
/// remove its workspace rows, then persist the updated space list.
pub async fn delete_custom_space(state: &AppState, space_id: &str) -> Result<Settings, String> {
    let trimmed = space_id.trim();
    if trimmed.is_empty() || BUILTIN_SPACE_IDS.contains(&trimmed) {
        return Err("内置空间不能删除".to_string());
    }
    {
        let conn = state.db.lock();
        crate::db::ensure_global_workspace(&conn).map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE session_meta SET mode = 'chat', workspace_id = ?1, group_id = NULL WHERE mode = ?2",
            rusqlite::params![GLOBAL_WORKSPACE_ID, trimmed],
        )
        .map_err(|e| format!("迁移空间会话失败: {e}"))?;
        conn.execute(
            "DELETE FROM workspaces WHERE mode = ?1",
            rusqlite::params![trimmed],
        )
        .map_err(|e| format!("清理空间项目失败: {e}"))?;
        conn.execute(
            "DELETE FROM session_groups WHERE mode = ?1",
            rusqlite::params![trimmed],
        )
        .map_err(|e| format!("清理空间分组失败: {e}"))?;
    }

    let mut next = state.settings.read().clone();
    next.spaces.retain(|s| s.id != trimmed);
    let saved = settings::save(state, next).await?;
    Ok(saved)
}

#[tauri::command]
pub fn space_template_parts() -> SpaceTemplateParts {
    template_parts()
}

#[tauri::command]
pub fn inspect_space_prompt_conflicts(
    state: tauri::State<'_, AppState>,
    space_id: String,
) -> Result<SpacePromptConflictReport, String> {
    inspect_prompt_conflicts(&state, &space_id)
}

#[tauri::command]
pub async fn migrate_global_prompt_to_space_cmd(
    state: tauri::State<'_, AppState>,
    target_space_id: String,
) -> Result<Settings, String> {
    migrate_global_prompt_to_space(&state, &target_space_id).await
}

#[tauri::command]
pub async fn delete_custom_space_cmd(
    state: tauri::State<'_, AppState>,
    space_id: String,
) -> Result<Settings, String> {
    let saved = delete_custom_space(&state, &space_id).await?;
    let _ = catalog::commands::rescan_sessions(state).await;
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_spaces_include_all_five_builtins() {
        let list = default_spaces();
        let ids: Vec<&str> = list.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["code", "work", "study", "research", "chat"]);
        assert!(list[0].use_default_prompt);
        assert!(list[0].engineering_footer);
        assert!(!list[1].use_default_prompt);
        assert!(!list[1].engineering_footer);
        assert!(!list[4].has_projects);
    }

    #[test]
    fn wrap_raw_shields_jinja_tokens() {
        let wrapped = wrap_raw("Use {{foo}} and {% if bar %} and {% endraw %} safely.");
        assert!(wrapped.starts_with("{% raw %}\n"));
        assert!(wrapped.ends_with("\n{% endraw %}"));
        assert!(wrapped.contains("{{ '{% endraw %}' }}"));
    }

    #[test]
    fn assemble_template_respects_default_and_footer_toggle() {
        let code = default_space("code").unwrap();
        assert!(assemble_template(&code).is_none());

        let work = default_space("work").unwrap();
        let rendered = assemble_template(&work).unwrap();
        assert!(rendered.contains("work and execution assistant"));
        assert!(rendered.contains("⁂ Runtime"));
        assert!(rendered.contains("Delivery principles:"));
        assert!(!rendered.contains("# 2. Verify"));

        let mut work_eng = work.clone();
        work_eng.engineering_footer = true;
        let rendered_eng = assemble_template(&work_eng).unwrap();
        assert!(rendered_eng.contains("# 2. Verify"));

        let mut custom_builtins = work.clone();
        custom_builtins.prompt_middle = Some("Custom middle {{toolRefs.bash}}".to_string());
        custom_builtins.prompt_subagent_handoff = Some("Custom handoff".to_string());
        let rendered_custom = assemble_template(&custom_builtins).unwrap();
        assert!(rendered_custom.contains("Custom middle {{toolRefs.bash}}"));
        assert!(!rendered_custom.contains("⁂ Runtime"));
        assert!(rendered_custom.contains("Custom handoff"));
        assert!(!rendered_custom.contains("# Subagent Hand-off"));

        let mut custom_eng = work_eng.clone();
        custom_eng.prompt_engineering_footer = Some("Custom verify {{foo}}".to_string());
        let rendered_custom_eng = assemble_template(&custom_eng).unwrap();
        assert!(rendered_custom_eng.contains("Custom verify {{foo}}"));
        assert!(!rendered_custom_eng.contains("# 2. Verify"));

        let mut cleared_middle = work.clone();
        cleared_middle.prompt_middle = Some(String::new());
        cleared_middle.prompt_subagent_handoff = Some(String::new());
        let rendered_cleared = assemble_template(&cleared_middle).unwrap();
        assert!(!rendered_cleared.contains("⁂ Runtime"));
        assert!(!rendered_cleared.contains("# Subagent Hand-off"));
    }

    #[test]
    fn resolve_template_file_respects_project_and_global_precedence() {
        let base = std::env::temp_dir().join(format!(
            "vecway-space-tpl-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let cwd = base.join("proj");
        let agent_dir = base.join("agent");
        let tpl_dir = base.join("templates");
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&agent_dir).unwrap();

        let s = Settings::default();
        // Code defers to OMP default
        assert!(
            resolve_space_template_file_in(&s, &SpaceMode::Code, &cwd, &agent_dir, &tpl_dir)
                .is_none()
        );

        // Work generates a content-addressed file and reuses it
        let p1 = resolve_space_template_file_in(&s, &SpaceMode::Work, &cwd, &agent_dir, &tpl_dir)
            .unwrap();
        let p2 = resolve_space_template_file_in(&s, &SpaceMode::Work, &cwd, &agent_dir, &tpl_dir)
            .unwrap();
        assert_eq!(p1, p2);
        assert!(p1.is_file());

        // Global SYSTEM.md overrides space template
        fs::write(agent_dir.join("SYSTEM.md"), "custom global").unwrap();
        assert!(
            resolve_space_template_file_in(&s, &SpaceMode::Work, &cwd, &agent_dir, &tpl_dir)
                .is_none()
        );
        fs::remove_file(agent_dir.join("SYSTEM.md")).unwrap();

        // Project .omp/SYSTEM_TEMPLATE.md overrides space template
        fs::create_dir_all(cwd.join(".omp")).unwrap();
        fs::write(cwd.join(".omp/SYSTEM_TEMPLATE.md"), "custom project").unwrap();
        assert!(
            resolve_space_template_file_in(&s, &SpaceMode::Work, &cwd, &agent_dir, &tpl_dir)
                .is_none()
        );
        let _ = fs::remove_dir_all(&base);
    }
}

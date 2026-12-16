//! Scoped identity changes for model roles and agent definitions.
use super::*;
use crate::state::AppState;
use discovery::{DiscoveryCtx, LoadedConfigs};
use serde::Deserialize;
use std::collections::BTreeSet;
use std::io::ErrorKind;

#[path = "role_migration.rs"]
pub(crate) mod role_migration;

pub(crate) fn agent_frontmatter_name(content: &str) -> Option<String> {
    discovery::read_frontmatter(content)
        .remove("name")
        .and_then(|value| {
            value
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .map(str::to_owned)
        })
}

pub(crate) fn agent_edit_name(content: &str) -> Result<String, String> {
    let mut fields = discovery::read_frontmatter(content);
    let valid = |value: Value| {
        value
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(str::to_owned)
    };
    let error = "子代理定义必须保留有效的 name 与 description";
    let name = fields.remove("name").and_then(valid).ok_or(error)?;
    if fields.remove("description").and_then(valid).is_none()
        || matches!(name.trim().to_ascii_lowercase().as_str(), "main" | "sub")
    {
        return Err(error.into());
    }
    Ok(name)
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(crate) enum Change {
    Rename { to: String },
    Delete,
    Reset,
}

#[derive(Serialize)]
pub(crate) struct AgentDirs {
    global: String,
    project: Option<String>,
}

fn agent_dirs(ctx: &Ctx) -> (PathBuf, Option<PathBuf>) {
    (
        ctx.agent_dir.join("agents"),
        ctx.project_dir.as_ref().map(|cwd| {
            discovery::nearest_project_agents_dir(cwd)
                .unwrap_or_else(|| cwd.join(".omp").join("agents"))
        }),
    )
}

#[tauri::command]
pub(crate) async fn omp_agent_dirs(cwd: Option<String>) -> Result<AgentDirs, String> {
    run_blocking(move || {
        let (global, project) = agent_dirs(&Ctx::resolve(cwd.as_deref())?);
        Ok(AgentDirs {
            global: path_text(&global),
            project: project.as_deref().map(path_text),
        })
    })
    .await
}

fn validate_change(change: &Change, name: &str, builtin: bool) -> Result<Option<String>, String> {
    match (change, builtin) {
        (Change::Reset, true) | (Change::Delete, false) => Ok(None),
        (Change::Rename { to }, false) if to != name => validate_name(to).map(Some),
        (Change::Rename { .. } | Change::Delete, true) => Err("内置定义只能恢复默认".into()),
        (Change::Reset, false) => Err("自定义定义没有内置默认值".into()),
        _ => Err("新名称必须与当前名称不同".into()),
    }
}

#[derive(Clone, Copy)]
struct AgentNames<'a>(&'a str, Option<&'a str>);

impl AgentNames<'_> {
    fn matches(self, text: &str) -> bool {
        text == self.0 || self.1 == Some(text)
    }
    fn bare(self, value: &str) -> bool {
        value.split(',').any(|part| self.matches(part.trim()))
    }

    fn config_ref(self, value: &Value, key: &str, bare: bool) -> bool {
        match value {
            Value::String(text) => bare && self.bare(text),
            Value::Sequence(values) => values.iter().any(|value| self.config_ref(value, key, bare)),
            Value::Mapping(map) => map.iter().any(|(k, value)| {
                let field = k.as_str().unwrap_or_default();
                let named_key = key.starts_with("agent");
                let bare_field = matches!(
                    field,
                    "spawns"
                        | "agentNames"
                        | "availableAgents"
                        | "enabledAgents"
                        | "disabledAgents"
                        | "agent"
                        | "agents"
                );
                (named_key && self.matches(field))
                    || self.config_ref(value, field, bare || bare_field)
            }),
            Value::Tagged(tagged) => self.config_ref(&tagged.value, key, bare),
            _ => false,
        }
    }
}

fn reference_error(path: &Path) -> String {
    format!(
        "名称仍被引用，或新名称已在使用。请先处理 {} 中的引用；未修改任何文件",
        path.display()
    )
}

fn reference_projects(state: &AppState, ctx: &Ctx) -> Result<Vec<PathBuf>, String> {
    let db = state.db.lock();
    let mut statement = db
        .prepare("SELECT path FROM workspaces WHERE kind <> 'global'")
        .map_err(|_| "无法读取工作区以检查引用")?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| "无法读取工作区以检查引用")?;
    let mut out: BTreeSet<PathBuf> = ctx.project_dir.iter().cloned().collect();
    for path in rows {
        let dir = PathBuf::from(path.map_err(|_| "无法读取工作区以检查引用")?);
        if dir.is_absolute() && dir.is_dir() {
            out.insert(dir);
        }
    }
    Ok(out.into_iter().collect())
}

fn config_root(path: &Path, label: &str) -> Result<Value, String> {
    let file = read_config(path, label)?;
    let mut root = parse_yaml(&file.text, label)?;
    root.apply_merge()
        .map_err(|_| format!("{label}包含无法检查的 YAML 合并键"))?;
    Ok(root)
}

fn check_refs(
    state: &AppState,
    ctx: &Ctx,
    names: AgentNames<'_>,
    source: &Path,
    renaming: bool,
) -> Result<(), String> {
    let global_path = global_config_path(ctx);
    if !global_path.exists() && ctx.agent_dir.join(LEGACY_SETTINGS_NAME).exists() {
        return Err("检测到旧版 settings.json；请先让 omp 迁移配置以检查引用".into());
    }
    let global = config_root(&global_path, GLOBAL_LABEL)?;
    if names.config_ref(&global, "", false) {
        return Err(reference_error(&global_path));
    }
    // Project agent folders may be inherited by more than one registered workspace.
    let projects = reference_projects(state, ctx)?;
    let mut dirs = BTreeSet::new();
    let discovery_ctx = |project_dir| DiscoveryCtx {
        home: ctx.home.clone(),
        agent_dir: ctx.agent_dir.clone(),
        project_dir,
    };
    dirs.insert(ctx.agent_dir.join("agents"));
    dirs.extend(discovery::reference_dirs(
        &discovery_ctx(None),
        LoadedConfigs {
            user_yaml: Some(&global),
            project_yaml: None,
        },
    ));
    for project in projects {
        let path = project_config_file(&project);
        let root = config_root(&path, PROJECT_LABEL)?;
        if names.config_ref(&root, "", false) {
            return Err(reference_error(&path));
        }
        if let Some(dir) = discovery::nearest_project_agents_dir(&project) {
            dirs.insert(dir);
        }
        dirs.extend(discovery::reference_dirs(
            &discovery_ctx(Some(project)),
            LoadedConfigs {
                user_yaml: Some(&global),
                project_yaml: Some(&root),
            },
        ));
    }
    for dir in dirs {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(_) => return Err(format!("无法检查子代理目录：{}", dir.display())),
        };
        for entry in entries {
            let entry = entry.map_err(|_| format!("无法检查子代理目录：{}", dir.display()))?;
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("md")
                || (!renaming && path == source)
            {
                continue;
            }
            if !fs::metadata(&path)
                .map_err(|_| format!("无法检查子代理定义：{}", path.display()))?
                .is_file()
            {
                continue;
            }
            let content = crate::services::files::read_text(&path)
                .map_err(|_| format!("无法检查子代理定义：{}", path.display()))?;
            let meta = discovery::read_frontmatter(&content);
            let referenced = meta
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|id| names.1 == Some(id))
                || meta
                    .get("spawns")
                    .is_some_and(|v| names.config_ref(v, "spawns", true));
            if referenced {
                return Err(reference_error(&path));
            }
        }
    }
    Ok(())
}

fn agent_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_CHARS
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        && !name.eq_ignore_ascii_case("main")
        && !name.eq_ignore_ascii_case("sub")
}

fn rename_agent_text(text: &str, old: &str, to: &str) -> Result<String, String> {
    let error = "无法安全重命名：请先修复定义中包含 name 的 YAML frontmatter";
    let mut lines = text.split_inclusive('\n');
    let first = lines
        .next()
        .filter(|line| line.trim_end_matches(['\r', '\n']) == "---")
        .ok_or(error)?;
    let mut end = first.len();
    for line in lines {
        if line.trim_end_matches(['\r', '\n']) == "---" {
            let metadata = &text[first.len()..end];
            let mut expected = parse_yaml(metadata, "子代理 frontmatter")?;
            if expected["name"].as_str() != Some(old) {
                return Err(error.into());
            }
            let file = YamlFile::from_str(metadata).map_err(|_| error)?;
            let root = file
                .document()
                .and_then(|doc| doc.as_mapping())
                .ok_or(error)?;
            let parts = entry_parts(metadata, &root, "name", "子代理 frontmatter")?.ok_or(error)?;
            let (start, stop) = parts.value.filter(|_| !parts.sequence).ok_or(error)?;
            let next = apply_splices(
                metadata,
                vec![Splice {
                    start,
                    end: stop,
                    text: format!("\"{to}\""),
                }],
                "子代理 frontmatter",
            )?;
            expected["name"] = Value::String(to.to_string());
            if parse_yaml(&next, "子代理 frontmatter")? != expected {
                return Err(error.into());
            }
            return Ok(format!("{first}{next}{}", &text[end..]));
        }
        end += line.len();
    }
    Err(error.into())
}

fn agent_change(
    state: &AppState,
    ctx: &Ctx,
    scope: Scope,
    name: &str,
    expected: &str,
    change: Change,
) -> Result<(), String> {
    if name.is_empty() || name.starts_with('.') || name.contains(['/', '\\', '\0']) {
        return Err("子代理文件名无效".into());
    }
    let (global, project) = agent_dirs(ctx);
    let dir = match scope {
        Scope::Global => &global,
        Scope::Project => project.as_ref().ok_or("请先选择项目")?,
    };
    let path = dir.join(format!("{name}.md"));
    let _settings_guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let lock = crate::services::files::write_lock(&path);
    let _file_guard = lock.lock();
    let meta = fs::symlink_metadata(&path).map_err(|_| "未找到所选层的子代理文件")?;
    if !meta.is_file() {
        return Err("不能移动或移除符号链接及非普通文件".into());
    }
    let current = crate::omp_files::read_stamped(&path)?;
    if current.stamp.as_deref() != Some(expected) {
        return Err("子代理文件已更改，请刷新后再试".into());
    }
    let text = current.content.ok_or("未找到所选层的子代理文件")?;
    let metadata = discovery::read_frontmatter(&text);
    let id = metadata.get("name").and_then(Value::as_str).unwrap_or(name);
    let builtin = discovery::is_builtin_agent(name) && id == name;
    let to = validate_change(&change, name, builtin || discovery::is_builtin_agent(id))?;
    if matches!(change, Change::Reset) && !builtin {
        return Err("文件名与内置子代理的 name 不一致".into());
    }
    let inherited = scope == Scope::Project
        && fs::read_to_string(global.join(format!("{name}.md")))
            .ok()
            .is_some_and(|text| {
                discovery::read_frontmatter(&text)
                    .get("name")
                    .and_then(Value::as_str)
                    == Some(id)
            });
    if !matches!(change, Change::Reset) && (!inherited || to.is_some()) {
        check_refs(
            state,
            ctx,
            AgentNames(id, to.as_deref()),
            &path,
            to.is_some(),
        )?;
    }
    if let Some(to) = to {
        if !agent_name_ok(&to) || discovery::is_builtin_agent(&to) {
            return Err("名称无效或已被内置子代理使用".into());
        }
        let next = rename_agent_text(&text, id, &to)?;
        let dest = dir.join(format!("{to}.md"));
        let dest_lock = crate::services::files::write_lock(&dest);
        let _dest_guard = dest_lock.lock();
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let tmp = dir.join(format!(".omp-agent-{}-{nonce}.tmp", std::process::id()));
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("无法准备重命名：{e}"))?;
        let result = (|| {
            file.write_all(next.as_bytes())
                .and_then(|_| file.set_permissions(meta.permissions()))
                .and_then(|_| file.sync_all())
                .map_err(|e| format!("无法准备重命名：{e}"))?;
            if crate::omp_files::stamp_of(&path).as_deref() != Some(expected) {
                return Err("子代理文件已更改，请刷新后再试".into());
            }
            fs::hard_link(&tmp, &dest).map_err(|e| format!("无法建立新文件（名称可能已存在）：{e}"))
        })();
        drop(file);
        let _ = fs::remove_file(tmp);
        result?;
        if let Err(error) = fs::remove_file(&path) {
            if fs::remove_file(&dest).is_err() {
                return Err("无法移除原文件和回滚新文件，请检查两份文件".into());
            }
            return Err(format!("无法移除原文件：{error}"));
        }
    } else {
        if crate::omp_files::stamp_of(&path).as_deref() != Some(expected) {
            return Err("子代理文件已更改，请刷新后再试".into());
        }
        fs::remove_file(path).map_err(|e| format!("无法移除子代理文件：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn omp_agent_definition_change(
    state: tauri::State<'_, crate::state::AppState>,
    cwd: Option<String>,
    scope: String,
    name: String,
    expected: String,
    change: Change,
) -> Result<(), String> {
    let state = state.inner().clone();
    run_blocking(move || {
        agent_change(
            &state,
            &Ctx::resolve(cwd.as_deref())?,
            Scope::parse(&scope)?,
            &name,
            &expected,
            change,
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references_distinguish_agent_keys_from_role_aliases() {
        let value = serde_yaml_ng::from_str("task:\n  agentModelOverrides: { reviewer: 'p/m' }\nmodelRoles: { helper: '@analysis:high, p/m' }\n").unwrap();
        assert!(AgentNames("reviewer", None).config_ref(&value, "", false));
        assert!(!AgentNames("analysis", None).config_ref(&value, "", false));
    }

    #[test]
    fn renames_only_the_agent_definition_identity() {
        let agent = "---\r\nname: 'old' # Keep\r\ndescription: old\r\n---\r\nDispatch old.\r\n";
        assert_eq!(
            rename_agent_text(agent, "old", "new").unwrap(),
            agent.replacen("'old'", "\"new\"", 1)
        );
    }
}

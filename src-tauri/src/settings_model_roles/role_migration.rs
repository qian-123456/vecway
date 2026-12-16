use super::*;
use sha2::{Digest, Sha256};

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(crate) enum RoleChange {
    Rename { to: String },
    Delete { replacement: Option<String> },
    Reset,
}

impl RoleChange {
    fn target(&self, name: &str) -> Result<Option<&str>, String> {
        let builtin = BUILTIN_ROLES.contains(&name);
        let target = match self {
            Self::Reset if builtin => None,
            Self::Reset => return Err("自定义角色没有内置默认值".into()),
            Self::Rename { .. } | Self::Delete { .. } if builtin => {
                return Err("内置角色只能恢复默认".into());
            }
            Self::Rename { to } => Some(to.as_str()),
            Self::Delete { replacement } => replacement.as_deref(),
        };
        if let Some(target) = target {
            validate_name(target)?;
            if target == name {
                return Err("目标角色必须与当前角色不同".into());
            }
        }
        Ok(target)
    }

    fn is_rename(&self) -> bool {
        matches!(self, Self::Rename { .. })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RolePreview {
    files: Vec<PreviewFile>,
    blockers: Vec<String>,
    can_replace: bool,
    token: String,
}

#[derive(Serialize)]
struct PreviewFile {
    path: String,
    changes: Vec<String>,
}

struct FileEdit {
    owners: BTreeSet<PathBuf>,
    before: String,
    after: String,
    changes: Vec<String>,
}

struct Plan {
    digest: Sha256,
    edits: BTreeMap<PathBuf, FileEdit>,
    unchanged: BTreeSet<PathBuf>,
    notices: BTreeMap<PathBuf, Vec<String>>,
    references: BTreeSet<String>,
    blockers: BTreeSet<String>,
}

impl Plan {
    fn new(scope: Scope, name: &str, expected: &str, change: &RoleChange) -> Self {
        let mut plan = Self {
            digest: Sha256::new(),
            edits: BTreeMap::new(),
            unchanged: BTreeSet::new(),
            notices: BTreeMap::new(),
            references: BTreeSet::new(),
            blockers: BTreeSet::new(),
        };
        plan.stamp(format!("{scope:?}/{change:?}").as_bytes());
        plan.stamp(name.as_bytes());
        plan.stamp(expected.as_bytes());
        plan
    }

    fn stamp(&mut self, bytes: &[u8]) {
        self.digest.update((bytes.len() as u64).to_le_bytes());
        self.digest.update(bytes);
    }

    fn observe(&mut self, path: &Path, target: &Path, text: Option<&str>) {
        self.stamp(path.as_os_str().as_encoded_bytes());
        self.stamp(target.as_os_str().as_encoded_bytes());
        self.stamp(&[u8::from(text.is_some())]);
        self.stamp(text.unwrap_or_default().as_bytes());
    }

    fn block(&mut self, path: &Path, field: &str, reason: &str) {
        self.blockers
            .insert(format!("{} · {field}：{reason}", path.display()));
    }

    fn note(&mut self, path: &Path, change: String) {
        self.notices
            .entry(path.to_path_buf())
            .or_default()
            .push(change);
    }

    fn keep(&mut self, owner: &Path, target: &Path) {
        if self.edits.contains_key(target) {
            self.block(owner, "共享文件", "同一文件在此范围需要保留原样");
        } else {
            self.unchanged.insert(target.to_path_buf());
        }
    }

    fn record(
        &mut self,
        owner: &Path,
        target: &Path,
        before: &str,
        after: String,
        changes: Vec<String>,
    ) {
        if before == after {
            self.keep(owner, target);
        } else if let Some(existing) = self.edits.get_mut(target) {
            if existing.before == before && existing.after == after {
                existing.owners.insert(owner.to_path_buf());
            } else {
                self.block(owner, "共享文件", "同一文件在不同范围内需要不同的修改");
            }
        } else if self.unchanged.contains(target) {
            self.block(owner, "共享文件", "同一文件在其他范围内需要保留原样");
        } else {
            self.edits.insert(
                target.to_path_buf(),
                FileEdit {
                    owners: BTreeSet::from([owner.to_path_buf()]),
                    before: before.to_string(),
                    after,
                    changes,
                },
            );
        }
    }

    fn token(&self) -> String {
        let mut digest = self.digest.clone();
        for (path, edit) in &self.edits {
            digest.update((path.as_os_str().len() as u64).to_le_bytes());
            digest.update(path.as_os_str().as_encoded_bytes());
            digest.update((edit.after.len() as u64).to_le_bytes());
            digest.update(edit.after.as_bytes());
        }
        for blocker in self.blockers.iter().chain(&self.references) {
            digest.update((blocker.len() as u64).to_le_bytes());
            digest.update(blocker.as_bytes());
        }
        format!("{:x}", digest.finalize())
    }

    fn preview(&self) -> RolePreview {
        let mut files = self.notices.clone();
        for edit in self.edits.values() {
            for owner in &edit.owners {
                files
                    .entry(owner.clone())
                    .or_default()
                    .extend(edit.changes.iter().cloned());
            }
        }
        RolePreview {
            files: files
                .into_iter()
                .map(|(path, changes)| PreviewFile {
                    path: path_text(&path),
                    changes,
                })
                .collect(),
            blockers: self
                .blockers
                .iter()
                .chain(&self.references)
                .cloned()
                .collect(),
            can_replace: self.blockers.is_empty() && !self.references.is_empty(),
            token: self.token(),
        }
    }

    fn apply(self, token: Option<&str>, requires_preview: bool) -> Result<(), String> {
        self.apply_with(token, requires_preview, write_guarded)
    }

    fn apply_with(
        self,
        token: Option<&str>,
        requires_preview: bool,
        write: impl Fn(&Path, Option<&[u8]>, &str) -> Result<(), String>,
    ) -> Result<(), String> {
        if (requires_preview || token.is_some()) && token != Some(self.token().as_str()) {
            return Err("角色配置已更改或未确认预览，请重新预览".into());
        }
        if !self.blockers.is_empty() || !self.references.is_empty() {
            return Err(self
                .blockers
                .iter()
                .chain(&self.references)
                .cloned()
                .collect::<Vec<_>>()
                .join("\n"));
        }
        let locks: Vec<_> = self
            .edits
            .keys()
            .map(|path| crate::services::files::write_lock(path))
            .collect();
        let _guards: Vec<_> = locks.iter().map(|lock| lock.lock()).collect();
        for (target, edit) in &self.edits {
            for owner in &edit.owners {
                if fs::canonicalize(owner).ok().as_deref() != Some(target.as_path()) {
                    return Err(format!("{} 已更改，请重新预览", owner.display()));
                }
            }
            if fs::read(target).ok().as_deref() != Some(edit.before.as_bytes()) {
                return Err(format!("{} 已更改，请重新预览", target.display()));
            }
        }
        let mut applied: Vec<(&PathBuf, &FileEdit)> = Vec::new();
        for (path, edit) in &self.edits {
            if let Err(error) = write(path, Some(edit.before.as_bytes()), &edit.after) {
                let mut errors = vec![format!("{}：{error}", path.display())];
                for (path, done) in applied.into_iter().rev() {
                    if let Err(error) = write(path, Some(done.after.as_bytes()), &done.before) {
                        errors.push(format!("{} 回滚失败：{error}", path.display()));
                    }
                }
                return Err(errors.join("\n"));
            }
            applied.push((path, edit));
        }
        Ok(())
    }
}

struct Config {
    path: PathBuf,
    target: PathBuf,
    file: ConfigFile,
    root: Value,
    roles: BTreeMap<String, String>,
}

impl Config {
    fn read(path: PathBuf, plan: &mut Plan) -> Result<Self, String> {
        let owner = path_text(&path);
        let file = read_config(&path, &owner)?;
        let target = if file.exists {
            fs::canonicalize(&path).map_err(|e| format!("{}：{e}", path.display()))?
        } else {
            path.clone()
        };
        plan.observe(&path, &target, file.exists.then_some(file.text.as_str()));
        let root = merged_yaml(&file.text, &owner)?;
        let roles = project_layer(&root).model_roles;
        Ok(Self {
            path,
            target,
            file,
            root,
            roles,
        })
    }
}

fn merged_yaml(text: &str, owner: &str) -> Result<Value, String> {
    let mut root = parse_yaml(text, owner)?;
    root.apply_merge()
        .map_err(|_| format!("{owner} 包含无法检查的 YAML 合并键"))?;
    Ok(root)
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Step {
    Key(String),
    Item(usize),
}

type Field = Vec<Step>;

fn field_path(path: &[&str]) -> Field {
    path.iter()
        .map(|key| Step::Key((*key).to_string()))
        .collect()
}

fn child(path: &[Step], step: Step) -> Field {
    let mut result = path.to_vec();
    result.push(step);
    result
}

fn field_label(path: &[Step]) -> String {
    let mut label = String::new();
    for step in path {
        match step {
            Step::Key(key) => {
                if !label.is_empty() {
                    label.push('.');
                }
                if key.chars().any(char::is_control) {
                    label.push_str(&format!("{key:?}"));
                } else {
                    label.push_str(key);
                }
            }
            Step::Item(index) => label.push_str(&format!("[{}]", index + 1)),
        }
    }
    label
}

fn value_at<'a>(mut node: &'a Value, path: &[Step]) -> Option<&'a Value> {
    for step in path {
        node = match step {
            Step::Key(key) => node.get(key.as_str())?,
            Step::Item(index) => node.get(*index)?,
        };
    }
    Some(node)
}

fn value_at_mut<'a>(mut node: &'a mut Value, path: &[Step]) -> Option<&'a mut Value> {
    for step in path {
        node = match step {
            Step::Key(key) => node.as_mapping_mut()?.get_mut(key.as_str())?,
            Step::Item(index) => node.as_sequence_mut()?.get_mut(*index)?,
        };
    }
    Some(node)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReferenceKind {
    Alias,
    Pattern,
    Bare,
    MapKey,
}

struct Reference {
    field: Field,
    kind: ReferenceKind,
    name: String,
    supported: bool,
}

fn alias_parts(selector: &str) -> Option<(&str, &str)> {
    let prefix = if selector.starts_with('@') {
        "@"
    } else if selector.starts_with("pi/") {
        "pi/"
    } else {
        return None;
    };
    Some((prefix, split_level(&selector[prefix.len()..]).0))
}

fn candidate_name(candidate: &str, kind: ReferenceKind) -> Option<&str> {
    match kind {
        ReferenceKind::Pattern if candidate.contains(',') => None,
        ReferenceKind::Alias | ReferenceKind::Pattern => {
            alias_parts(candidate).map(|(_, name)| name)
        }
        ReferenceKind::Bare | ReferenceKind::MapKey => Some(candidate),
    }
}

fn names_selector(value: &str, name: &str) -> bool {
    value
        .split(',')
        .any(|part| candidate_name(part.trim(), ReferenceKind::Alias) == Some(name))
}

fn retarget_value(value: &str, kind: ReferenceKind, old: &str, new: &str) -> String {
    let mut result = String::with_capacity(value.len());
    for (index, part) in value.split(',').enumerate() {
        if index != 0 {
            result.push(',');
        }
        let candidate = part.trim();
        if candidate_name(candidate, kind) != Some(old) {
            result.push_str(part);
            continue;
        }
        let start = part.len() - part.trim_start().len();
        let prefix = alias_parts(candidate)
            .filter(|_| matches!(kind, ReferenceKind::Alias | ReferenceKind::Pattern))
            .map_or("", |(prefix, _)| prefix);
        let end = start + prefix.len() + old.len();
        result.push_str(&part[..start + prefix.len()]);
        result.push_str(new);
        result.push_str(&part[end..]);
    }
    result
}

struct Scan<'a> {
    names: &'a [&'a str],
    references: Vec<Reference>,
}

impl Scan<'_> {
    fn selectors(&mut self, value: &Value, path: &[Step], kind: ReferenceKind, supported: bool) {
        match value {
            Value::String(text) => {
                let mut seen = BTreeSet::new();
                let limit = if kind == ReferenceKind::Alias {
                    usize::MAX
                } else {
                    1
                };
                for part in text.splitn(limit, ',') {
                    if let Some(name) = candidate_name(part.trim(), kind) {
                        if self.names.contains(&name) && seen.insert(name) {
                            self.references.push(Reference {
                                field: path.to_vec(),
                                kind,
                                name: name.into(),
                                supported,
                            });
                        }
                    }
                }
            }
            Value::Sequence(seq) => {
                for (index, item) in seq.iter().enumerate() {
                    self.selectors(
                        item,
                        &child(path, Step::Item(index)),
                        kind,
                        supported && item.is_string(),
                    );
                }
            }
            Value::Tagged(tag) => self.selectors(&tag.value, path, kind, false),
            _ => {}
        }
    }

    fn map(&mut self, root: &Value, path: &[Step], keys: bool, selectors: bool, supported: bool) {
        let Some(map) = value_at(root, path).and_then(Value::as_mapping) else {
            return;
        };
        for (key, value) in map {
            let Some(key) = key.as_str() else {
                continue;
            };
            let field = child(path, Step::Key(key.to_string()));
            if keys && self.names.contains(&key) {
                self.references.push(Reference {
                    field: field.clone(),
                    kind: ReferenceKind::MapKey,
                    name: key.into(),
                    supported,
                });
            }
            if selectors {
                self.selectors(value, &field, ReferenceKind::Alias, supported);
            }
        }
    }

    fn config(&mut self, root: &Value) {
        self.map(root, &field_path(&["modelRoles"]), false, true, true);
        self.map(root, &field_path(&["modelTags"]), true, false, true);
        for name in [
            "agentModelOverrides",
            "agentPrewalk",
            "agentPrewalkAuto",
            "agentAdvisor",
        ] {
            self.map(root, &field_path(&["task", name]), false, true, true);
        }
        self.map(
            root,
            &field_path(&["retry", "fallbackChains"]),
            true,
            true,
            true,
        );
        for name in ["from", "into", "autoTarget"] {
            let path = field_path(&["prewalk", name]);
            if let Some(value) = value_at(root, &path) {
                if name != "autoTarget" || value.as_str().map(str::trim) != Some("@initial") {
                    self.selectors(value, &path, ReferenceKind::Alias, true);
                }
            }
        }
        let cycle = field_path(&["cycleOrder"]);
        if let Some(value) = value_at(root, &cycle) {
            self.selectors(value, &cycle, ReferenceKind::Bare, true);
        }
        if let Some(models) = root["enabledModels"].as_sequence() {
            for (index, entry) in models.iter().enumerate() {
                let path = vec![Step::Key("enabledModels".into()), Step::Item(index)];
                if entry.is_mapping() {
                    for key in ["models", "values", "items"] {
                        if let Some(value) = entry.get(key) {
                            self.selectors(
                                value,
                                &child(&path, Step::Key(key.into())),
                                ReferenceKind::Pattern,
                                true,
                            );
                        }
                    }
                } else {
                    self.selectors(entry, &path, ReferenceKind::Pattern, true);
                }
            }
        }
        if let Some(presets) = root["modelPresets"].as_mapping() {
            for key in presets.keys().filter_map(Value::as_str) {
                self.map(
                    root,
                    &field_path(&["modelPresets", key, "modelRoles"]),
                    true,
                    true,
                    false,
                );
            }
        }
    }

    fn agent(&mut self, metadata: &Value, use_model: bool) {
        for key in ["model", "prewalk", "advisor"] {
            if key == "model" && !use_model {
                continue;
            }
            if let Some(value) = metadata.get(key) {
                self.selectors(value, &field_path(&[key]), ReferenceKind::Alias, true);
            }
        }
    }
}

struct YamlEdit {
    field: Field,
    replacement: String,
    key: bool,
}

fn yaml_node_at(mut node: YamlNode, path: &[Step]) -> Option<YamlNode> {
    for step in path {
        node = match (node, step) {
            (YamlNode::Mapping(map), Step::Key(key)) => {
                map.find_entry_by_key(key.as_str())?.value_node()?
            }
            (YamlNode::Sequence(seq), Step::Item(index)) => seq.values().nth(*index)?,
            _ => return None,
        };
    }
    Some(node)
}

fn qualified_splice(
    text: &str,
    root: &YamlNode,
    edit: &YamlEdit,
    owner: &str,
) -> Result<Splice, String> {
    let field = field_label(&edit.field);
    let missing = || format!("{field} 无法在原文中定位（可能来自 YAML 锚点或合并键）");
    let node = if edit.key {
        let (Step::Key(key), parent) = edit.field.split_last().ok_or_else(missing)? else {
            return Err(missing());
        };
        let Some(YamlNode::Mapping(map)) = yaml_node_at(root.clone(), parent) else {
            return Err(missing());
        };
        map.find_entry_by_key(key.as_str())
            .and_then(|entry| entry.key_node())
    } else {
        yaml_node_at(root.clone(), &edit.field)
    }
    .ok_or_else(missing)?;
    let (start, end) = scalar_span(text, &node, &field)?;
    let raw = &text[start..end];
    let replacement = if raw.starts_with('\'') {
        format!("'{}'", edit.replacement.replace('\'', "''"))
    } else if edit.key && !raw.starts_with('"') {
        key_text(&edit.replacement)
    } else {
        serde_json::to_string(&edit.replacement).map_err(|_| format!("{owner} 无法写入 {field}"))?
    };
    Ok(Splice {
        start,
        end,
        text: replacement,
    })
}

fn apply_semantic(root: &mut Value, edits: &[YamlEdit]) -> Option<()> {
    for edit in edits.iter().filter(|edit| !edit.key) {
        let value = value_at_mut(root, &edit.field)?;
        if !value.is_string() {
            return None;
        }
        *value = Value::String(edit.replacement.clone());
    }
    for edit in edits.iter().filter(|edit| edit.key) {
        let (Step::Key(key), path) = edit.field.split_last()? else {
            return None;
        };
        let map = value_at_mut(root, path)?.as_mapping_mut()?;
        if map.contains_key(edit.replacement.as_str()) {
            return None;
        }
        let value = map.remove(key.as_str())?;
        map.insert(Value::String(edit.replacement.clone()), value);
    }
    Some(())
}

fn splice_yaml(text: &str, edits: &[YamlEdit], owner: &str) -> Result<String, String> {
    if edits.is_empty() {
        return Ok(text.to_owned());
    }
    let file = YamlFile::from_str(text).map_err(|_| "无法解析 YAML")?;
    let root = YamlNode::Mapping(
        file.document()
            .and_then(|doc| doc.as_mapping())
            .ok_or("YAML 根节点不是映射")?,
    );
    let mut splices = Vec::with_capacity(edits.len());
    for edit in edits {
        splices.push(qualified_splice(text, &root, edit, owner)?);
    }
    let next = apply_splices(text, splices, owner)?;
    let mut expected = parse_yaml(text, owner)?;
    let mut expected_merged = merged_yaml(text, owner)?;
    let next_file = YamlFile::from_str(&next).map_err(|_| "修改后无法解析 YAML")?;
    if apply_semantic(&mut expected, edits).is_none()
        || apply_semantic(&mut expected_merged, edits).is_none()
        || parse_yaml(&next, owner)? != expected
        || merged_yaml(&next, owner)? != expected_merged
        || !file
            .comments()
            .map(|comment| comment.text().to_string())
            .eq(next_file
                .comments()
                .map(|comment| comment.text().to_string()))
    {
        return Err("修改会影响其他 YAML 字段或注释".into());
    }
    Ok(next)
}

fn remove_definition(text: &str, name: &str, owner: &str) -> Result<String, String> {
    let op = EditOp::Remove {
        table: Table::ModelRoles,
        name: name.to_string(),
    };
    let next = plan_edit(text, &op, owner)?.ok_or("未找到可移除的模型角色")?;
    let mut expected = merged_yaml(text, owner)?;
    expected["modelRoles"]
        .as_mapping_mut()
        .ok_or("无法检查角色定义")?
        .remove(name);
    let actual = merged_yaml(&next, owner)?;
    if expected["modelRoles"]
        .as_mapping()
        .is_some_and(|roles| roles.is_empty())
        && actual["modelRoles"].is_null()
    {
        let map = expected.as_mapping_mut().ok_or("无法检查角色定义")?;
        if actual.get("modelRoles").is_some() {
            map.insert(Value::String("modelRoles".into()), Value::Null);
        } else {
            map.remove("modelRoles");
        }
    }
    // Removing the only table can leave an empty or comment-only document.
    let empty = expected.as_mapping().is_some_and(|map| map.is_empty()) && actual.is_null();
    if expected != actual && !empty {
        return Err("移除角色会影响其他 YAML 字段或注释".into());
    }
    Ok(next)
}

struct Project {
    dir: PathBuf,
    config: Config,
    affected: bool,
}

#[derive(Default)]
struct ExternalRefs {
    preferences: Vec<(&'static str, String)>,
    schedules: Vec<(String, String, String, String)>,
    plugin_root: Option<PathBuf>,
}

impl ExternalRefs {
    fn from_state(state: &AppState) -> Result<Self, String> {
        let settings = state.settings.read();
        let preferences = [
            ("newSessionModel", settings.new_session_model.as_deref()),
            ("sideChatModel", settings.side_chat_model.as_deref()),
            (
                "automationDefaultModel",
                settings.automation_default_model.as_deref(),
            ),
            ("doctorModel", Some(settings.doctor_model.as_str())),
        ]
        .into_iter()
        .filter_map(|(field, value)| Some((field, value?.to_owned())))
        .collect();
        drop(settings);
        let schedules = crate::schedules::store::list(&state.db.lock())
            .map_err(|_| "无法读取自动化以检查角色引用")?
            .into_iter()
            .filter_map(|s| Some((s.id, s.name, s.cwd, s.model?)))
            .collect();
        Ok(Self {
            preferences,
            schedules,
            plugin_root: Some(crate::settings_plugins::user_plugins_root()),
        })
    }

    fn inspect(&self, plan: &mut Plan, migration: &Migration<'_>, projects: &[Project]) {
        let matches = |value: &str| {
            migration
                .names()
                .iter()
                .any(|name| names_selector(value, name))
        };
        for (field, value) in &self.preferences {
            if matches(value.as_str()) {
                plan.stamp(field.as_bytes());
                plan.stamp(value.as_bytes());
                plan.block(Path::new("Vecway 设置"), field, "请先更新此模型偏好");
            }
        }
        for (id, name, cwd, value) in &self.schedules {
            if !matches(value.as_str()) {
                continue;
            }
            let dir = canonical_project(Path::new(cwd));
            let project = projects.iter().find(|project| project.dir == dir);
            let affected =
                project.map_or(migration.scope == Scope::Global, |project| project.affected);
            if affected {
                plan.stamp(id.as_bytes());
                plan.stamp(cwd.as_bytes());
                plan.stamp(value.as_bytes());
                plan.block(
                    Path::new(&format!("Vecway 自动化 {name} ({id})")),
                    "model",
                    "请先更新此自动化的模型",
                );
            }
        }
    }
}

struct Migration<'a> {
    scope: Scope,
    name: &'a str,
    target: Option<&'a str>,
    rename: bool,
}

impl Migration<'_> {
    fn names(&self) -> [&str; 2] {
        [
            self.name,
            self.target.filter(|_| self.rename).unwrap_or(self.name),
        ]
    }

    fn config(&self, plan: &mut Plan, config: &Config, define: bool, affected: bool, shared: bool) {
        let names = self.names();
        let mut scan = Scan {
            names: &names,
            references: Vec::new(),
        };
        if affected {
            scan.config(&config.root);
        }
        let mut changes = Vec::new();
        if define {
            let field = field_path(&["modelRoles", self.name]);
            if self.rename {
                scan.references.push(Reference {
                    field,
                    kind: ReferenceKind::MapKey,
                    name: self.name.to_string(),
                    supported: true,
                });
            } else {
                changes.push(format!("移除 modelRoles.{}", self.name));
                scan.references
                    .retain(|reference| !reference.field.starts_with(&field));
            }
        }
        let edits = self.reference_edits(
            plan,
            &config.path,
            &config.root,
            scan.references,
            shared,
            &mut changes,
        );
        if edits.is_empty() && !(define && !self.rename) {
            plan.keep(&config.path, &config.target);
            return;
        }
        let label = path_text(&config.path);
        let next = (if edits.is_empty() {
            Ok(config.file.text.clone())
        } else {
            splice_yaml(&config.file.text, &edits, &label).map(|next| {
                if self.target.is_some() {
                    next
                } else {
                    config.file.text.clone()
                }
            })
        })
        .and_then(|text| {
            if define && !self.rename {
                remove_definition(&text, self.name, &label)
                    .map_err(|reason| format!("modelRoles.{} · {reason}", self.name))
            } else {
                Ok(text)
            }
        });
        match next {
            Ok(next) => plan.record(
                &config.path,
                &config.target,
                &config.file.text,
                next,
                changes,
            ),
            Err(error) => {
                for edit in &edits {
                    plan.block(&config.path, &field_label(&edit.field), &error);
                }
                if edits.is_empty() || (define && !self.rename) {
                    plan.block(&config.path, &format!("modelRoles.{}", self.name), &error);
                }
            }
        }
    }

    fn reference_edits(
        &self,
        plan: &mut Plan,
        owner: &Path,
        root: &Value,
        references: Vec<Reference>,
        shared: bool,
        changes: &mut Vec<String>,
    ) -> Vec<YamlEdit> {
        let mut edits = Vec::new();
        for reference in references {
            let field = field_label(&reference.field);
            if reference.name != self.name {
                plan.block(owner, &field, "已使用目标角色名称");
                continue;
            }
            if !reference.supported || shared {
                let reason = if shared {
                    "此引用也用于其他范围，请先手动处理"
                } else {
                    "此来源无法安全修改，请先手动处理"
                };
                plan.block(owner, &field, reason);
                continue;
            }
            let key = reference.kind == ReferenceKind::MapKey;
            let replacement = if key {
                if let Some(to) = self.target {
                    let parent = &reference.field[..reference.field.len() - 1];
                    if value_at(root, parent).is_some_and(|map| map.get(to).is_some()) {
                        plan.block(owner, &field, &format!("目标键 {to} 已存在"));
                        continue;
                    }
                }
                self.target.unwrap_or(self.name).to_owned()
            } else {
                let Some(value) = value_at(root, &reference.field).and_then(Value::as_str) else {
                    plan.block(owner, &field, "无法定位可编辑的模型选择器");
                    continue;
                };
                retarget_value(
                    value,
                    reference.kind,
                    self.name,
                    self.target.unwrap_or(self.name),
                )
            };
            if let Some(to) = self.target {
                changes.push(format!("{field} · {} → {to}", self.name));
            } else {
                plan.references
                    .insert(format!("{} · {field}", owner.display()));
            }
            edits.push(YamlEdit {
                field: reference.field,
                replacement,
                key,
            });
        }
        edits
    }
}

fn replacement_is_usable(roles: &Layered<'_>, old: &str, new: &str) -> bool {
    // Check all reachable alternatives. A later candidate can be used when an earlier model
    // is unavailable, so checking only the first resolved model misses cycles in fallbacks.
    let mut stack = vec![(new, false)];
    let mut visiting = BTreeSet::new();
    let mut visited = BTreeSet::new();
    let mut literal = false;
    while let Some((role, done)) = stack.pop() {
        if done {
            visiting.remove(role);
            visited.insert(role);
            continue;
        }
        if visited.contains(role) {
            continue;
        }
        if !visiting.insert(role) {
            return false;
        }
        stack.push((role, true));
        let Some((value, _)) = roles.role(role) else {
            if !BUILTIN_ROLES.contains(&role) {
                return false;
            }
            continue;
        };
        for selector in value
            .split(',')
            .map(str::trim)
            .filter(|selector| !selector.is_empty())
        {
            if let Some((alias, _)) = alias_target(roles, selector) {
                stack.push((if alias == old { new } else { alias }, false));
            } else {
                literal = true;
            }
        }
    }
    literal
}

fn check_replacement(
    plan: &mut Plan,
    migration: &Migration<'_>,
    global: &Config,
    projects: &[Project],
) {
    let Some(target) = migration.target.filter(|_| !migration.rename) else {
        return;
    };
    let roles = |project| Layered {
        global: &global.roles,
        project,
    };
    let reason = "替代角色在此范围没有可用模型，或其模型别名包含循环";
    if migration.scope == Scope::Global
        && !replacement_is_usable(&roles(None), migration.name, target)
    {
        plan.block(&global.path, &format!("modelRoles.{target}"), reason);
    }
    for project in projects.iter().filter(|project| project.affected) {
        if !replacement_is_usable(&roles(Some(&project.config.roles)), migration.name, target) {
            plan.block(
                &project.config.path,
                &format!("modelRoles.{target}"),
                reason,
            );
        }
    }
}

fn canonical_project(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn project_is_affected(
    migration: &Migration<'_>,
    dir: &Path,
    selected: Option<&Path>,
    global: &Config,
    config: &Config,
) -> bool {
    match migration.scope {
        Scope::Global => migration.rename || !config.roles.contains_key(migration.name),
        Scope::Project => {
            selected == Some(dir)
                && (migration.rename
                    || migration.target.is_some()
                    || !global.roles.contains_key(migration.name))
        }
    }
}

fn inspect_legacy(
    plan: &mut Plan,
    migration: &Migration<'_>,
    project: &Project,
) -> Result<(), String> {
    let path = project.dir.join(OMP_DIR).join(LEGACY_SETTINGS_NAME);
    let config = Config::read(path, plan)?;
    if !config.file.exists {
        return Ok(());
    }
    let names = migration.names();
    let mut scan = Scan {
        names: &names,
        references: Vec::new(),
    };
    scan.config(&config.root);
    for reference in &scan.references {
        plan.block(
            &config.path,
            &field_label(&reference.field),
            "旧版项目设置需要手动处理",
        );
    }
    for name in names {
        if config.root["modelRoles"].get(name).is_some() {
            plan.block(
                &config.path,
                &format!("modelRoles.{name}"),
                "旧版项目角色需要手动处理",
            );
        }
    }
    Ok(())
}

#[derive(Default)]
struct AgentUse {
    affected: bool,
    unaffected: bool,
    editable: bool,
}

fn agent_dirs_for_migration(
    ctx: &Ctx,
    global: &Config,
    projects: &[Project],
    scope: Scope,
    plugin_root: &Path,
) -> BTreeMap<(PathBuf, bool), AgentUse> {
    let mut dirs: BTreeMap<(PathBuf, bool), AgentUse> = BTreeMap::new();
    let mut add = |project: Option<&Project>, affected: bool| {
        let discovery_ctx = DiscoveryCtx {
            home: ctx.home.clone(),
            agent_dir: ctx.agent_dir.clone(),
            project_dir: project.map(|project| project.dir.clone()),
        };
        let native_project =
            project.and_then(|project| discovery::nearest_project_agents_dir(&project.dir));
        let native_user = ctx.agent_dir.join("agents");
        for (path, ignore_model) in discovery::role_reference_dirs(
            &discovery_ctx,
            LoadedConfigs {
                user_yaml: Some(&global.root),
                project_yaml: project.map(|project| &project.config.root),
            },
            plugin_root,
        ) {
            let use_ = dirs.entry((path.clone(), ignore_model)).or_default();
            use_.affected |= affected;
            use_.unaffected |= !affected;
            use_.editable |= path == native_user || native_project.as_ref() == Some(&path);
        }
    };
    add(None, scope == Scope::Global);
    for project in projects {
        add(Some(project), project.affected);
    }
    dirs
}

fn frontmatter_range(content: &str) -> Option<std::ops::Range<usize>> {
    let mut lines = content.split_inclusive('\n');
    let open = lines.next()?.strip_suffix('\n')?.trim_end_matches('\r');
    if open != "---" {
        return None;
    }
    let start = open.len() + if content.starts_with("---\r\n") { 2 } else { 1 };
    let mut end = start;
    for line in lines {
        if line.trim_end_matches(['\r', '\n']) == "---" {
            return Some(start..end);
        }
        end += line.len();
    }
    None
}

fn inspect_agents(
    plan: &mut Plan,
    migration: &Migration<'_>,
    ctx: &Ctx,
    global: &Config,
    projects: &[Project],
    plugin_root: &Path,
) -> Result<(), String> {
    let names = migration.names();
    for ((dir, ignore_model), usage) in
        agent_dirs_for_migration(ctx, global, projects, migration.scope, plugin_root)
    {
        plan.stamp(dir.as_os_str().as_encoded_bytes());
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("无法检查子代理目录 {}：{error}", dir.display())),
        };
        let mut entries = entries
            .map(|entry| entry.map(|entry| entry.path()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("无法检查子代理目录 {}：{error}", dir.display()))?;
        entries.sort();
        for path in entries {
            if path.extension().and_then(|extension| extension.to_str()) != Some("md") {
                continue;
            }
            let meta = fs::metadata(&path)
                .map_err(|error| format!("无法检查子代理定义 {}：{error}", path.display()))?;
            if !meta.is_file() {
                continue;
            }
            let target =
                fs::canonicalize(&path).map_err(|error| format!("{}：{error}", path.display()))?;
            let text = crate::services::files::read_text(&path)?;
            plan.observe(&path, &target, Some(&text));
            let discovered = discovery::read_frontmatter(&text);
            let valid = |key| {
                discovered
                    .get(key)
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.trim().is_empty())
            };
            if !valid("name")
                || !valid("description")
                || matches!(
                    discovered["name"]
                        .as_str()
                        .unwrap_or_default()
                        .trim()
                        .to_ascii_lowercase()
                        .as_str(),
                    "main" | "sub"
                )
            {
                continue;
            }
            if !usage.affected {
                plan.keep(&path, &target);
                continue;
            }
            let fields = Value::Mapping(
                discovered
                    .into_iter()
                    .map(|(key, value)| (Value::String(key), value))
                    .collect(),
            );
            let mut scan = Scan {
                names: &names,
                references: Vec::new(),
            };
            scan.agent(&fields, !ignore_model);
            let regular = fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file());
            if !usage.editable || !regular {
                for reference in &mut scan.references {
                    reference.supported = false;
                }
            }
            let mut changes = Vec::new();
            let edits = migration.reference_edits(
                plan,
                &path,
                &fields,
                scan.references,
                usage.unaffected,
                &mut changes,
            );
            if edits.is_empty() {
                plan.keep(&path, &target);
                continue;
            }
            let next = frontmatter_range(&text).and_then(|span| {
                let next = splice_yaml(&text[span.clone()], &edits, &path_text(&path)).ok()?;
                let next = format!("{}{next}{}", &text[..span.start], &text[span.end..]);
                let mut expected = fields;
                apply_semantic(&mut expected, &edits)?;
                let actual: serde_yaml_ng::Mapping = discovery::read_frontmatter(&next)
                    .into_iter()
                    .map(|(key, value)| (Value::String(key), value))
                    .collect();
                (Value::Mapping(actual) == expected).then_some(next)
            });
            if let Some(next) = next {
                let next = if migration.target.is_some() {
                    next
                } else {
                    text.clone()
                };
                plan.record(&path, &target, &text, next, changes);
            } else {
                for edit in &edits {
                    plan.block(
                        &path,
                        &field_label(&edit.field),
                        "无法安全编辑子代理 frontmatter",
                    );
                }
            }
        }
    }
    Ok(())
}

fn prepare_plan(
    ctx: &Ctx,
    registered: &[PathBuf],
    external: &ExternalRefs,
    scope: Scope,
    name: &str,
    expected: &str,
    change: &RoleChange,
) -> Result<Plan, String> {
    validate_name(name)?;
    let target = change.target(name)?;
    let migration = Migration {
        scope,
        name,
        target,
        rename: change.is_rename(),
    };
    let mut plan = Plan::new(scope, name, expected, change);
    let selected = ctx.project_dir.as_deref().map(canonical_project);
    if let Some(dir) = &selected {
        plan.stamp(dir.as_os_str().as_encoded_bytes());
    }
    let global = Config::read(global_config_path(ctx), &mut plan)?;
    if !global.file.exists && ctx.agent_dir.join(LEGACY_SETTINGS_NAME).exists() {
        plan.block(
            &ctx.agent_dir.join(LEGACY_SETTINGS_NAME),
            "modelRoles",
            "请先让 omp 迁移旧版全局设置",
        );
    }
    let reset = matches!(change, RoleChange::Reset);
    let dirs: BTreeSet<_> = if reset {
        selected
            .iter()
            .cloned()
            .filter(|_| scope == Scope::Project)
            .collect()
    } else {
        registered
            .iter()
            .map(|dir| canonical_project(dir))
            .chain(selected.iter().cloned())
            .collect()
    };
    let mut projects = Vec::with_capacity(dirs.len());
    for dir in dirs {
        let path = project_config_file(&dir);
        let config = Config::read(path, &mut plan)?;
        let affected = project_is_affected(&migration, &dir, selected.as_deref(), &global, &config);
        projects.push(Project {
            dir,
            config,
            affected,
        });
    }
    let source = match scope {
        Scope::Global => &global,
        Scope::Project => {
            &projects
                .iter()
                .find(|project| Some(&project.dir) == selected.as_ref())
                .ok_or("请先选择项目")?
                .config
        }
    };
    if source.roles.get(name).map(String::as_str) != Some(expected) {
        return Err("所选层的角色已更改或不存在，请刷新后再试".into());
    }
    if reset {
        migration.config(&mut plan, source, true, false, false);
        return Ok(plan);
    }
    if let Some(to) = target.filter(|_| migration.rename) {
        if BUILTIN_ROLES.contains(&to) || global.root["modelRoles"].get(to).is_some() {
            plan.block(&global.path, &format!("modelRoles.{to}"), "目标角色已存在");
        }
        for project in projects.iter().filter(|project| project.affected) {
            if project.config.root["modelRoles"].get(to).is_some() {
                plan.block(
                    &project.config.path,
                    &format!("modelRoles.{to}"),
                    "目标角色已存在",
                );
            }
        }
    }
    let any_affected = scope == Scope::Global || projects.iter().any(|project| project.affected);
    let global_shared = scope == Scope::Project || projects.iter().any(|project| !project.affected);
    migration.config(
        &mut plan,
        &global,
        scope == Scope::Global,
        any_affected,
        global_shared,
    );
    for project in &projects {
        if project.affected {
            inspect_legacy(&mut plan, &migration, project)?;
        }
        let define = match scope {
            Scope::Global => {
                migration.rename && project.config.root["modelRoles"].get(name).is_some()
            }
            Scope::Project => Some(&project.dir) == selected.as_ref(),
        };
        if !project.affected && (scope == Scope::Global || define) {
            let reason = match scope {
                Scope::Global => "保留项目自己的角色定义与引用",
                Scope::Project => "移除后，该项目将继承全局定义并保留现有引用",
            };
            plan.note(
                &project.config.path,
                format!("modelRoles.{name} · {reason}"),
            );
        }
        migration.config(&mut plan, &project.config, define, project.affected, false);
    }
    check_replacement(&mut plan, &migration, &global, &projects);
    if any_affected {
        external.inspect(&mut plan, &migration, &projects);
        let local_plugins = ctx.home.join(".omp/plugins");
        inspect_agents(
            &mut plan,
            &migration,
            ctx,
            &global,
            &projects,
            external.plugin_root.as_deref().unwrap_or(&local_plugins),
        )?;
    }
    Ok(plan)
}

fn plan_from_state(
    state: &AppState,
    ctx: &Ctx,
    scope: Scope,
    name: &str,
    expected: &str,
    change: &RoleChange,
) -> Result<Plan, String> {
    let projects = if matches!(change, RoleChange::Reset) {
        Vec::new()
    } else {
        reference_projects(state, ctx)?
    };
    let external = if matches!(change, RoleChange::Reset) {
        ExternalRefs::default()
    } else {
        ExternalRefs::from_state(state)?
    };
    prepare_plan(ctx, &projects, &external, scope, name, expected, change)
}

#[tauri::command]
pub(crate) async fn omp_model_role_definition_preview(
    state: tauri::State<'_, AppState>,
    cwd: Option<String>,
    scope: String,
    name: String,
    expected: String,
    change: RoleChange,
) -> Result<RolePreview, String> {
    let state = state.inner().clone();
    run_blocking(move || {
        let ctx = Ctx::resolve(cwd.as_deref())?;
        let scope = Scope::parse(&scope)?;
        let _guard = WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        Ok(plan_from_state(&state, &ctx, scope, &name, &expected, &change)?.preview())
    })
    .await
}

#[tauri::command]
pub(crate) async fn omp_model_role_definition_change(
    state: tauri::State<'_, AppState>,
    cwd: Option<String>,
    scope: String,
    name: String,
    expected: String,
    change: RoleChange,
    session_model: Option<String>,
    token: Option<String>,
) -> Result<ModelRoleSnapshot, String> {
    let state = state.inner().clone();
    run_blocking(move || {
        let ctx = Ctx::resolve(cwd.as_deref())?;
        let scope = Scope::parse(&scope)?;
        let _guard = WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let plan = plan_from_state(&state, &ctx, scope, &name, &expected, &change)?;
        plan.apply(token.as_deref(), !matches!(change, RoleChange::Reset))?;
        build_snapshot(&ctx, normalize_session(session_model).as_deref())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
        ctx: Ctx,
        projects: Vec<PathBuf>,
    }

    impl Fixture {
        fn new(global: &str, configs: &[&str]) -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "vecway-role-migration-{}-{nonce}",
                std::process::id()
            ));
            fs::create_dir(&root).unwrap();
            let ctx = Ctx {
                home: root.join("home"),
                agent_dir: root.join("agent"),
                project_dir: None,
            };
            let projects: Vec<_> = (0..configs.len())
                .map(|index| root.join(format!("project-{index}")))
                .collect();
            write(&ctx.agent_dir.join("config.yml"), global);
            for (project, config) in projects.iter().zip(configs) {
                write(&project_config_file(project), config);
            }
            Self {
                root,
                ctx,
                projects,
            }
        }

        fn plan(&self, scope: Scope, expected: &str, change: RoleChange) -> Result<Plan, String> {
            prepare_plan(
                &self.ctx,
                &self.projects,
                &ExternalRefs::default(),
                scope,
                "worker",
                expected,
                &change,
            )
        }

        fn global(&self) -> PathBuf {
            self.ctx.agent_dir.join("config.yml")
        }

        fn project(&self, index: usize) -> PathBuf {
            project_config_file(&self.projects[index])
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap()
    }

    fn rename() -> RoleChange {
        RoleChange::Rename {
            to: "runner".into(),
        }
    }

    fn retarget() -> RoleChange {
        RoleChange::Delete {
            replacement: Some("backup".into()),
        }
    }

    #[test]
    fn global_rename_moves_local_override_and_only_known_references() {
        let fixture = Fixture::new(
            "# global\nmodelRoles:\n  worker: p/global # keep\n  next: ['@worker:high', p/spare]\ncycleOrder: [smol, worker]\nmodelTags: { worker: { name: Worker, color: dim } }\n",
            &[
                "# override\nmodelRoles: { worker: p/project }\ntask:\n  agentModelOverrides: { task: 'pi/worker:low, p/other' }\nnotes: '@worker'\n",
                "retry:\n  fallbackChains:\n    worker: [p/backup]\n    p/primary: ['@worker', p/literal]\nenabledModels: [{ paths: ['./a'], models: ['@worker', p/worker] }]\n",
            ],
        );
        let agent = fixture.projects[1].join(".omp/agents/reviewer.md");
        let agent_before = "---\r\nname: reviewer\r\ndescription: '@worker'\r\nmodel: ['@worker:high', p/other] # keep\r\nprewalk: 'pi/worker'\r\nadvisor: '@worker'\r\n---\r\nLeave @worker in the prompt.\r\n";
        write(&agent, agent_before);
        let plan = fixture.plan(Scope::Global, "p/global", rename()).unwrap();
        let preview = plan.preview();
        assert!(preview.blockers.is_empty(), "{:?}", preview.blockers);
        assert_eq!(preview.files.len(), 4);
        plan.apply(Some(&preview.token), true).unwrap();
        assert_eq!(read(&fixture.global()), "# global\nmodelRoles:\n  runner: p/global # keep\n  next: ['@runner:high', p/spare]\ncycleOrder: [smol, \"runner\"]\nmodelTags: { runner: { name: Worker, color: dim } }\n");
        assert_eq!(read(&fixture.project(0)), "# override\nmodelRoles: { runner: p/project }\ntask:\n  agentModelOverrides: { task: 'pi/runner:low, p/other' }\nnotes: '@worker'\n");
        let references = read(&fixture.project(1));
        assert!(references.contains("runner: [p/backup]"));
        assert!(references.contains("p/primary: ['@runner', p/literal]"));
        assert!(references.contains("models: ['@runner', p/worker]"));
        assert_eq!(
            read(&agent),
            agent_before
                .replace("'@worker:high'", "'@runner:high'")
                .replace("'pi/worker'", "'pi/runner'")
                .replace("advisor: '@worker'", "advisor: '@runner'")
        );
    }

    #[test]
    fn global_delete_retargets_inheriting_project_and_preserves_local_override() {
        let inherited = "task: { agentModelOverrides: { review: '@worker:high' } }\n";
        let local = "modelRoles: { worker: p/local }\ntask: { agentModelOverrides: { review: '@worker' } }\n";
        let fixture = Fixture::new(
            "modelRoles:\n  worker: p/global\n  backup: p/fallback\n",
            &[inherited, local],
        );
        let blocked = fixture
            .plan(
                Scope::Global,
                "p/global",
                RoleChange::Delete { replacement: None },
            )
            .unwrap();
        let preview = blocked.preview();
        assert!(preview.can_replace);
        assert_eq!(preview.blockers.len(), 1);
        assert!(preview.blockers[0].contains("task.agentModelOverrides.review"));
        assert!(blocked.apply(Some(&preview.token), true).is_err());
        assert_eq!(read(&fixture.project(0)), inherited);

        let plan = fixture.plan(Scope::Global, "p/global", retarget()).unwrap();
        let preview = plan.preview();
        assert!(preview.blockers.is_empty(), "{:?}", preview.blockers);
        let retained_path = project_config_file(&canonical_project(&fixture.projects[1]));
        assert!(preview
            .files
            .iter()
            .any(|file| file.path == path_text(&retained_path)));
        plan.apply(Some(&preview.token), true).unwrap();
        assert_eq!(
            read(&fixture.global()),
            "modelRoles:\n  backup: p/fallback\n"
        );
        assert_eq!(
            read(&fixture.project(0)),
            inherited.replace("@worker", "@backup")
        );
        assert_eq!(read(&fixture.project(1)), local);
    }

    #[test]
    fn project_delete_inherits_without_retargeting_and_project_rename_stays_local() {
        let global = "modelRoles: { worker: p/global }\n";
        let project = "modelRoles:\n  worker: p/local\ntask: { agentModelOverrides: { review: '@worker' } }\n";
        let mut fixture = Fixture::new(global, &[project, project]);
        fixture.ctx.project_dir = Some(fixture.projects[0].clone());
        let plan = fixture.plan(Scope::Project, "p/local", rename()).unwrap();
        let preview = plan.preview();
        assert!(preview.blockers.is_empty(), "{:?}", preview.blockers);
        plan.apply(Some(&preview.token), true).unwrap();
        assert_eq!(
            read(&fixture.project(0)),
            project.replace("worker", "runner")
        );
        assert_eq!(read(&fixture.project(1)), project);
        assert_eq!(read(&fixture.global()), global);

        write(&fixture.project(0), project);
        let plan = fixture
            .plan(
                Scope::Project,
                "p/local",
                RoleChange::Delete { replacement: None },
            )
            .unwrap();
        let preview = plan.preview();
        assert!(preview.blockers.is_empty(), "{:?}", preview.blockers);
        plan.apply(Some(&preview.token), true).unwrap();
        assert_eq!(
            read(&fixture.project(0)),
            "task: { agentModelOverrides: { review: '@worker' } }\n"
        );
        assert_eq!(read(&fixture.global()), global);
    }

    #[test]
    fn destination_collision_and_scope_local_cycle_are_reported_at_owner() {
        let global = "modelRoles:\n  worker: p/global\n  backup: p/direct\n";
        let project =
            "modelRoles: { runner: p/conflict, backup: 'p/direct, @hop', hop: '@worker' }\n";
        let fixture = Fixture::new(global, &[project]);
        let plan = fixture.plan(Scope::Global, "p/global", rename()).unwrap();
        let preview = plan.preview();
        assert!(preview
            .blockers
            .iter()
            .any(|error| error.contains("project-0/.omp/config.yml · modelRoles.runner")));
        assert!(plan.apply(Some(&preview.token), true).is_err());
        let plan = fixture.plan(Scope::Global, "p/global", retarget()).unwrap();
        let preview = plan.preview();
        assert!(preview
            .blockers
            .iter()
            .any(|error| error.contains("project-0/.omp/config.yml · modelRoles.backup")));
        assert!(plan.apply(Some(&preview.token), true).is_err());
        assert!(fixture
            .plan(
                Scope::Global,
                "p/global",
                RoleChange::Delete {
                    replacement: Some("worker".into())
                }
            )
            .is_err());
        assert_eq!(read(&fixture.global()), global);
        assert_eq!(read(&fixture.project(0)), project);
    }

    #[test]
    fn preview_is_read_only_and_stale_token_rejects_later_apply() {
        let global = "modelRoles:\n  worker: p/global\n";
        let project = "task: { agentModelOverrides: { review: '@worker' } }\n";
        let fixture = Fixture::new(global, &[project]);
        let plan = fixture.plan(Scope::Global, "p/global", rename()).unwrap();
        let preview = plan.preview();
        assert!(preview.blockers.is_empty(), "{:?}", preview.blockers);
        drop(plan);
        assert_eq!(read(&fixture.global()), global);
        assert_eq!(read(&fixture.project(0)), project);
        let revised = format!("# external edit\n{project}");
        write(&fixture.project(0), &revised);
        let updated = fixture.plan(Scope::Global, "p/global", rename()).unwrap();
        assert!(updated.apply(Some(&preview.token), true).is_err());
        assert_eq!(read(&fixture.global()), global);
        assert_eq!(read(&fixture.project(0)), revised);
        let unconfirmed = fixture.plan(Scope::Global, "p/global", rename()).unwrap();
        assert!(unconfirmed.apply(None, true).is_err());
    }

    #[test]
    fn failed_later_file_rolls_back_an_earlier_replacement() {
        let global = "modelRoles:\n  worker: p/global\n";
        let project = "task: { agentModelOverrides: { review: '@worker' } }\n";
        let fixture = Fixture::new(global, &[project]);
        let plan = fixture.plan(Scope::Global, "p/global", rename()).unwrap();
        let preview = plan.preview();
        assert!(preview.blockers.is_empty(), "{:?}", preview.blockers);
        let global_path = fs::canonicalize(fixture.global()).unwrap();
        let project_path = fs::canonicalize(fixture.project(0)).unwrap();
        let error = plan
            .apply_with(Some(&preview.token), true, |path, before, after| {
                if path == project_path {
                    assert!(read(&global_path).contains("runner: p/global"));
                    return Err("fixture write failed".into());
                }
                write_guarded(path, before, after)
            })
            .unwrap_err();
        assert!(error.contains("fixture write failed"));
        assert_eq!(read(&global_path), global);
        assert_eq!(read(&project_path), project);
    }

    #[cfg(unix)]
    #[test]
    fn shared_project_config_is_previewed_at_each_owner_and_written_once() {
        let global = "modelRoles:\n  worker: p/global\n";
        let project = "modelRoles:\n  worker: p/project\n";
        let fixture = Fixture::new(global, &[project, project]);
        fs::remove_file(fixture.project(1)).unwrap();
        std::os::unix::fs::symlink(fixture.project(0), fixture.project(1)).unwrap();
        let plan = fixture.plan(Scope::Global, "p/global", rename()).unwrap();
        let preview = plan.preview();
        assert!(preview.blockers.is_empty(), "{:?}", preview.blockers);
        assert_eq!(preview.files.len(), 3);
        plan.apply(Some(&preview.token), true).unwrap();
        assert_eq!(
            read(&fixture.project(1)),
            "modelRoles:\n  runner: p/project\n"
        );
    }
}

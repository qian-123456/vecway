use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_yaml_ng::{Mapping, Value};
use sha2::{Digest, Sha256};

use super::models_yml_write::{commit_text, edit_override_text};

const INPUT: &str = "input";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelImageInputOverride {
    provider_id: String,
    model_id: String,
    image_input: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelImageInputEdit {
    provider_id: String,
    model_id: String,
    // Distinguish an intentional reset from a missing required argument.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    image_input: Option<bool>,
}

#[tauri::command]
pub async fn omp_model_image_input_overrides() -> Result<Vec<ModelImageInputOverride>, String> {
    let path = super::models_yml_providers::models_yml_path();
    tokio::task::spawn_blocking(move || read_overrides(&path))
        .await
        .map_err(|e| format!("读取任务失败: {e}"))?
}

fn read_overrides(path: &Path) -> Result<Vec<ModelImageInputOverride>, String> {
    let Some(text) = read_text(path)? else {
        return Ok(Vec::new());
    };
    let mut root = parse_original(&text)?;
    resolve_merges(&mut root)?;
    Ok(declarations(&root)
        .into_iter()
        .map(|((provider_id, model_id), input)| ModelImageInputOverride {
            provider_id: provider_id.to_owned(),
            model_id: model_id.to_owned(),
            image_input: input
                .as_sequence()
                .is_some_and(|items| items.iter().any(|item| item.as_str() == Some("image"))),
        })
        .collect())
}

#[tauri::command]
pub async fn omp_set_model_image_inputs(
    entries: Vec<ModelImageInputEdit>,
    undo_revision: Option<String>,
) -> Result<String, String> {
    let guard = super::MUTATION_LOCK.lock().await;
    let path = super::models_yml_providers::models_yml_path();
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        apply_checked(&path, &entries, undo_revision.as_deref())
    })
    .await
    .map_err(|e| format!("写入任务失败: {e}"))?
}

fn read_text(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取 models.yml 失败: {}", e.kind())),
    }
}

fn parse_original(text: &str) -> Result<Value, String> {
    serde_yaml_ng::from_str(text).map_err(|_| "现有 models.yml 无法解析，未做修改".into())
}

fn resolve_merges(root: &mut Value) -> Result<(), String> {
    root.apply_merge()
        .map_err(|_| "现有 models.yml 的 YAML 合并无法安全解析".into())
}

fn contains_yaml_merge(root: &Value) -> bool {
    match root {
        Value::Mapping(map) => map.contains_key("<<") || map.values().any(contains_yaml_merge),
        Value::Sequence(list) => list.iter().any(contains_yaml_merge),
        Value::Tagged(tag) => contains_yaml_merge(&tag.value),
        _ => false,
    }
}

fn declarations(root: &Value) -> BTreeMap<(&str, &str), &Value> {
    let mut out = BTreeMap::new();
    let Some(providers) = root.get("providers").and_then(Value::as_mapping) else {
        return out;
    };
    for (provider_id, provider) in providers {
        let Some(provider_id) = provider_id.as_str() else {
            continue;
        };
        if let Some(models) = provider.get("models") {
            if let Some(items) = models.as_sequence() {
                for model in items {
                    if let (Some(id), Some(input)) =
                        (model.get("id").and_then(Value::as_str), model.get(INPUT))
                    {
                        out.insert((provider_id, id), input);
                    }
                }
            } else if let Some(items) = models.as_mapping() {
                for (id, model) in items {
                    if let (Some(id), Some(input)) = (id.as_str(), model.get(INPUT)) {
                        out.insert((provider_id, id), input);
                    }
                }
            }
        }
        if let Some(overrides) = provider.get("modelOverrides").and_then(Value::as_mapping) {
            for (id, model) in overrides {
                if let (Some(id), Some(input)) = (id.as_str(), model.get(INPUT)) {
                    out.insert((provider_id, id), input);
                }
            }
        }
    }
    out
}

fn input_path<'a>(provider: &'a str, model: &'a str) -> [&'a str; 4] {
    ["providers", provider, "modelOverrides", model]
}

fn explicit_override<'a>(root: &'a Value, path: &[&str]) -> Option<&'a Value> {
    path.iter()
        .try_fold(root, |value, key| value.get(*key))?
        .get(INPUT)
}

// Keep the default OMP shape and preserve other modalities if a config already
// lists them. Never flatten a non-sequence or non-string declaration on write.
fn updated_input(existing: Option<&Value>, image_input: bool) -> Result<(Value, String), String> {
    let mut items = vec![Value::from("text")];
    let mut rendered = String::from("[text");
    if image_input {
        items.push(Value::from("image"));
        rendered.push_str(", image");
    }
    if let Some(existing) = existing {
        let invalid = || "无法安全编辑现有的模型输入声明".to_string();
        for item in existing.as_sequence().ok_or_else(invalid)? {
            let modality = item.as_str().ok_or_else(invalid)?;
            if !matches!(modality, "text" | "image") {
                rendered.push_str(", ");
                rendered.push_str(&serde_json::to_string(modality).map_err(|_| invalid())?);
                items.push(item.clone());
            }
        }
    }
    rendered.push(']');
    Ok((Value::Sequence(items), rendered))
}

// Build the exact semantic result separately from the byte-level edit. A parse
// and complete comparison of the staged file catches edits through YAML aliases
// and unusual syntax that would otherwise change unrelated settings.
fn set_expected(root: &mut Value, path: &[&str], input: Value) -> Result<(), String> {
    let mut node = root;
    for key in path.iter().copied().chain([INPUT]) {
        if node.is_null() {
            *node = Value::Mapping(Mapping::new());
        }
        node = node
            .as_mapping_mut()
            .ok_or_else(|| "models.yml 不是可安全编辑的块结构".to_string())?
            .entry(Value::from(key))
            .or_insert(Value::Null);
    }
    *node = input;
    Ok(())
}

fn remove_expected(root: &mut Value, path: &[&str]) {
    let Some(map) = root.as_mapping_mut() else {
        return;
    };
    let Some((key, tail)) = path.split_first() else {
        map.remove(INPUT);
        return;
    };
    if let Some(child) = map.get_mut(*key) {
        remove_expected(child, tail);
        if tail.len() <= 1 && child.as_mapping().is_some_and(Mapping::is_empty) {
            map.remove(*key);
        }
    }
}

fn revision(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

// Undo is valid only against the exact document produced by the preceding apply.
fn apply_checked(
    path: &Path,
    entries: &[ModelImageInputEdit],
    undo_revision: Option<&str>,
) -> Result<String, String> {
    apply_batch(
        path,
        entries,
        undo_revision.map_or(EditMode::Enable, EditMode::Undo),
    )
}

enum EditMode<'a> {
    Enable,
    Undo(&'a str),
    #[cfg(test)]
    Manual(bool),
}

#[cfg(test)]
fn apply_to_file(
    path: &Path,
    entries: &[ModelImageInputEdit],
    only_if_absent: bool,
) -> Result<(), String> {
    apply_batch(path, entries, EditMode::Manual(only_if_absent)).map(|_| ())
}

fn apply_batch(
    path: &Path,
    entries: &[ModelImageInputEdit],
    mode: EditMode<'_>,
) -> Result<String, String> {
    if entries.is_empty() {
        return Err("没有选择模型".into());
    }
    let original = read_text(path)?;
    let source = original.as_deref().unwrap_or_default();
    if matches!(mode, EditMode::Undo(token) if token != revision(source)) {
        return Err("模型设置已更改，未撤销。请重新检查。".into());
    }
    let mut expected = parse_original(source)?;
    let merged = if contains_yaml_merge(&expected) {
        let mut root = expected.clone();
        resolve_merges(&mut root)?;
        Some(root)
    } else {
        None
    };
    let declared = declarations(merged.as_ref().unwrap_or(&expected));
    let mut seen = HashSet::new();
    let mut edits = Vec::new();
    for entry in entries.iter().rev() {
        let provider = entry.provider_id.as_str();
        let model = entry.model_id.as_str();
        if provider.trim().is_empty() || model.trim().is_empty() {
            return Err("供应商或模型 ID 为空".into());
        }
        if !seen.insert((provider, model)) {
            continue;
        }
        let configured = declared.get(&(provider, model)).copied();
        let overridden = explicit_override(&expected, &input_path(provider, model));
        match mode {
            EditMode::Undo(_)
                if entry.image_input.is_some()
                    || overridden != Some(&updated_input(None, true)?.0) =>
            {
                return Err("图片设置已更改，未撤销。".into());
            }
            EditMode::Enable if entry.image_input != Some(true) || configured.is_some() => {
                return Err("已有图片设置，未覆盖。请刷新后重新检查。".into());
            }
            #[cfg(test)]
            EditMode::Manual(true) if configured.is_some() => continue,
            _ => {}
        }
        let desired = match entry.image_input {
            Some(enabled) => {
                let (input, rendered) = updated_input(configured, enabled)?;
                if overridden == Some(&input) {
                    continue;
                }
                Some((input, rendered))
            }
            None if overridden.is_none() => continue,
            None => None,
        };
        edits.push((provider, model, desired));
    }
    if edits.is_empty() {
        return Ok(revision(source));
    }
    if original.is_none() {
        // Creating the primary file would hide an existing OMP fallback file.
        for ext in ["yaml", "json"] {
            if path
                .with_extension(ext)
                .try_exists()
                .map_err(|e| format!("检查 OMP 模型配置失败: {}", e.kind()))?
            {
                return Err("检测到备用 OMP 模型配置，未创建 models.yml".into());
            }
        }
    }
    let mut text = std::borrow::Cow::Borrowed(source);
    for (provider, model, desired) in edits.into_iter().rev() {
        let field_path = input_path(provider, model);
        let rendered = match desired {
            Some((input, rendered)) => {
                set_expected(&mut expected, &field_path, input)?;
                Some(rendered)
            }
            None => {
                remove_expected(&mut expected, &field_path);
                None
            }
        };
        text = std::borrow::Cow::Owned(edit_override_text(
            &text,
            provider,
            model,
            INPUT,
            rendered.as_deref(),
            true,
        )?);
    }
    commit_text(path, original.is_some(), &text, &|written| {
        let staged: Value = serde_yaml_ng::from_str(written)
            .map_err(|_| "写入后 models.yml 无法解析".to_string())?;
        if staged != expected {
            return Err("写入后模型图片输入校验失败".into());
        }
        Ok(())
    })?;
    Ok(revision(&text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(text: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("vecway-image-input-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&dir).unwrap();
            let path = dir.join("models.yml");
            std::fs::write(&path, text).unwrap();
            Self(path)
        }

        fn read(&self) -> String {
            std::fs::read_to_string(&self.0).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    fn edit(provider: &str, model: &str, image_input: Option<bool>) -> ModelImageInputEdit {
        ModelImageInputEdit {
            provider_id: provider.into(),
            model_id: model.into(),
            image_input,
        }
    }

    #[test]
    fn undo_does_not_overwrite_intervening_edits() {
        let file = Fixture::new("providers:\n  relay: {}\n");
        let enable = [edit("relay", "m", Some(true))];
        let reset = [edit("relay", "m", None)];
        let token = apply_checked(&file.0, &enable, None).unwrap();
        assert!(apply_checked(&file.0, &enable, None).is_err());
        let changed = file.read().replace("text, image", "text");
        std::fs::write(&file.0, &changed).unwrap();
        assert!(apply_checked(&file.0, &reset, Some(&token)).is_err());
        assert_eq!(file.read(), changed);
    }

    #[test]
    fn bulk_respects_latest_static_and_override_inputs_including_richer_shapes() {
        let source = "# model configuration\nproviders:\n  relay:\n    apiKey: FAKE\n    models:\n      - id: manual-static\n        input: [text]\n      - id: unconfigured\n    modelOverrides:\n      manual-override:\n        input: [text, image, audio]\n      unknown-shape:\n        input: {audio: true}\n  another:\n    models:\n      map-static: {input: [audio]}\n";
        let file = Fixture::new(source);
        apply_to_file(
            &file.0,
            &[
                edit("relay", "manual-static", Some(true)),
                edit("relay", "manual-override", Some(false)),
                edit("relay", "unknown-shape", Some(true)),
                edit("another", "map-static", Some(true)),
                edit("relay", "unconfigured", Some(true)),
            ],
            true,
        )
        .unwrap();
        assert_eq!(
            file.read(),
            source.replace(
                "  another:",
                "      unconfigured:\n        input: [text, image]\n  another:",
            )
        );
        let declarations = read_overrides(&file.0).unwrap();
        let capability = |provider: &str, model: &str| {
            declarations
                .iter()
                .find(|row| row.provider_id == provider && row.model_id == model)
                .map(|row| row.image_input)
        };
        assert_eq!(capability("another", "map-static"), Some(false));
        assert_eq!(capability("relay", "manual-override"), Some(true));
        assert_eq!(capability("relay", "unconfigured"), Some(true));
    }

    #[test]
    fn manual_edit_preserves_other_modalities_and_reset_reveals_static_input() {
        let file = Fixture::new("providers:\n  relay:\n    models:\n      - id: m\n        input: [text, image, audio]\n    modelOverrides:\n      m:\n        input:\n        - text\n        - image\n        - audio\n        contextWindow: 4096 # keep\n");
        apply_to_file(&file.0, &[edit("relay", "m", Some(false))], false).unwrap();
        let disabled = file.read();
        assert!(disabled
            .contains("        input: [text, \"audio\"]\n        contextWindow: 4096 # keep\n"));
        assert!(disabled.contains("        input: [text, image, audio]\n"));
        let rows = read_overrides(&file.0).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].image_input);
        apply_to_file(&file.0, &[edit("relay", "m", None)], false).unwrap();
        assert_eq!(file.read(), "providers:\n  relay:\n    models:\n      - id: m\n        input: [text, image, audio]\n    modelOverrides:\n      m:\n        contextWindow: 4096 # keep\n");
        assert!(read_overrides(&file.0).unwrap()[0].image_input);
    }

    #[test]
    fn failed_batch_does_not_publish_earlier_edits_or_change_aliases() {
        let source = "providers:\n  relay:\n    modelOverrides:\n      anchored:\n        input: &decl [text, image]\n      other:\n        input: *decl\n";
        let file = Fixture::new(source);
        assert!(apply_to_file(
            &file.0,
            &[
                edit("relay", "first", Some(true)),
                edit("relay", "anchored", Some(false)),
            ],
            false,
        )
        .is_err());
        assert_eq!(file.read(), source);
        assert!(!super::super::models_yml_write::backup_path(&file.0).exists());
    }

    #[test]
    fn reset_does_not_create_an_override_and_removes_only_the_existing_input() {
        let source =
            "providers:\n  relay:\n    models:\n      - id: m\n        input: [text, image]\n";
        let file = Fixture::new(source);
        apply_to_file(&file.0, &[edit("relay", "m", None)], false).unwrap();
        assert_eq!(file.read(), source);
        apply_to_file(&file.0, &[edit("relay", "m", Some(false))], false).unwrap();
        assert!(file.read().ends_with("        input: [text]\n"));
        apply_to_file(&file.0, &[edit("relay", "m", None)], false).unwrap();
        assert_eq!(file.read(), source);
    }

    #[test]
    fn bulk_keeps_input_from_yaml_merge_and_skips_reset() {
        let source = "providers:\n  relay:\n    modelOverrides:\n      donor: &vision\n        input: [text, image]\n      inherited:\n        <<: *vision\n";
        let file = Fixture::new(source);
        apply_to_file(
            &file.0,
            &[
                edit("relay", "inherited", Some(false)),
                edit("relay", "donor", None),
            ],
            true,
        )
        .unwrap();
        assert_eq!(file.read(), source);
        assert_eq!(read_overrides(&file.0).unwrap().len(), 2);
    }

    #[test]
    fn deleting_the_last_override_leaves_an_editable_empty_provider_map() {
        let source =
            "# provider comments stay intact\nproviders:\n  \"new: provider\": {} # keep\n";
        let file = Fixture::new(source);
        let (provider, model) = ("new: provider", "version \"2026\"");
        apply_to_file(&file.0, &[edit(provider, model, Some(true))], false).unwrap();
        assert_eq!(read_overrides(&file.0).unwrap()[0].model_id, model);
        apply_to_file(&file.0, &[edit(provider, model, None)], false).unwrap();
        assert_eq!(file.read(), source);
        apply_to_file(&file.0, &[edit(provider, model, Some(false))], false).unwrap();
        assert!(!read_overrides(&file.0).unwrap()[0].image_input);
    }

    #[test]
    fn omitted_input_is_not_an_implicit_reset() {
        let identifiers = serde_json::json!({ "providerId": "relay", "modelId": "m" });
        assert!(serde_json::from_value::<ModelImageInputEdit>(identifiers.clone()).is_err());
        let mut reset = identifiers;
        reset["imageInput"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<ModelImageInputEdit>(reset)
            .unwrap()
            .image_input
            .is_none());
    }
}

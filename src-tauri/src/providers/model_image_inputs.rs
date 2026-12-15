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
    if entries.is_empty() {
        return Err("没有选择模型".into());
    }
    let original = read_text(path)?;
    let source = original.as_deref().unwrap_or_default();
    if undo_revision.is_some_and(|token| token != revision(source)) {
        return Err("模型设置已更改，未撤销。请重新检查。".into());
    }
    let mut expected = parse_original(source)?;
    let merged = if undo_revision.is_none() && contains_yaml_merge(&expected) {
        let mut root = expected.clone();
        resolve_merges(&mut root)?;
        Some(root)
    } else {
        None
    };
    let declared = undo_revision
        .is_none()
        .then(|| declarations(merged.as_ref().unwrap_or(&expected)));
    let enabled = Value::Sequence(vec![Value::from("text"), Value::from("image")]);
    let mut seen = HashSet::with_capacity(entries.len());
    for entry in entries {
        let provider = entry.provider_id.as_str();
        let model = entry.model_id.as_str();
        if provider.trim().is_empty() || model.trim().is_empty() {
            return Err("供应商或模型 ID 为空".into());
        }
        if !seen.insert((provider, model)) {
            return Err("请勿重复选择同一个供应商的模型".into());
        }
        if let Some(declared) = &declared {
            if entry.image_input != Some(true) || declared.contains_key(&(provider, model)) {
                return Err("已有图片设置，未覆盖。请刷新后重新检查。".into());
            }
        } else if entry.image_input.is_some()
            || explicit_override(&expected, &input_path(provider, model)) != Some(&enabled)
        {
            return Err("图片设置已更改，未撤销。".into());
        }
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
    for entry in entries {
        let provider = entry.provider_id.as_str();
        let model = entry.model_id.as_str();
        let field_path = input_path(provider, model);
        if undo_revision.is_some() {
            remove_expected(&mut expected, &field_path);
        } else {
            set_expected(&mut expected, &field_path, enabled.clone())?;
        }
        text = std::borrow::Cow::Owned(edit_override_text(
            &text,
            provider,
            model,
            INPUT,
            undo_revision.is_none().then_some("[text, image]"),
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
        for (provider, model) in [
            ("relay", "manual-static"),
            ("relay", "manual-override"),
            ("relay", "unknown-shape"),
            ("another", "map-static"),
        ] {
            let batch = [
                edit("relay", "unconfigured", Some(true)),
                edit(provider, model, Some(true)),
            ];
            assert!(apply_checked(&file.0, &batch, None).is_err());
            assert_eq!(file.read(), source);
        }
        apply_checked(&file.0, &[edit("relay", "unconfigured", Some(true))], None).unwrap();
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
    fn batch_undo_preserves_sibling_overrides_and_comments() {
        let source = "providers:\n  relay:\n    modelOverrides:\n      m:\n        contextWindow: 4096 # keep\n      other:\n        input: [text, image, audio]\n  second: {}\n";
        let file = Fixture::new(source);
        let batch = [
            edit("relay", "m", Some(true)),
            edit("second", "m", Some(true)),
        ];
        let revision = apply_checked(&file.0, &batch, None).unwrap();
        assert_eq!(file.read().matches("input: [text, image]").count(), 2);
        let reset = [edit("relay", "m", None), edit("second", "m", None)];
        apply_checked(&file.0, &reset, Some(&revision)).unwrap();
        assert_eq!(file.read(), source);
    }

    #[test]
    fn failed_batch_does_not_publish_earlier_edits_or_change_aliases() {
        let source = "providers:\n  relay:\n    modelOverrides:\n      anchored:\n        input: &decl [text, image]\n      other:\n        input: *decl\n";
        let file = Fixture::new(source);
        assert!(apply_checked(
            &file.0,
            &[
                edit("relay", "first", Some(true)),
                edit("relay", "anchored", Some(true)),
            ],
            None,
        )
        .is_err());
        assert_eq!(file.read(), source);
        assert!(!super::super::models_yml_write::backup_path(&file.0).exists());
    }

    #[test]
    fn undo_cannot_remove_static_or_richer_input() {
        let source = "providers:\n  relay:\n    models:\n      - id: m\n        input: [text, image]\n    modelOverrides:\n      rich:\n        input: [text, image, audio]\n";
        let file = Fixture::new(source);
        for id in ["m", "rich"] {
            assert!(
                apply_checked(&file.0, &[edit("relay", id, None)], Some(&revision(source)))
                    .is_err()
            );
            assert_eq!(file.read(), source);
        }
    }

    #[test]
    fn bulk_respects_input_inherited_from_yaml_merge() {
        let source = "providers:\n  relay:\n    modelOverrides:\n      donor: &vision\n        input: [text, image]\n      inherited:\n        <<: *vision\n";
        let file = Fixture::new(source);
        assert!(apply_checked(&file.0, &[edit("relay", "inherited", Some(true))], None).is_err());
        assert_eq!(file.read(), source);
        assert_eq!(read_overrides(&file.0).unwrap().len(), 2);
    }

    #[test]
    fn deleting_the_last_override_leaves_an_editable_empty_provider_map() {
        let source =
            "# provider comments stay intact\nproviders:\n  \"new: provider\": {} # keep\n";
        let file = Fixture::new(source);
        let (provider, model) = ("new: provider", "version \"2026\"");
        let token = apply_checked(&file.0, &[edit(provider, model, Some(true))], None).unwrap();
        assert_eq!(read_overrides(&file.0).unwrap()[0].model_id, model);
        apply_checked(&file.0, &[edit(provider, model, None)], Some(&token)).unwrap();
        assert_eq!(file.read(), source);
        apply_checked(&file.0, &[edit(provider, model, Some(true))], None).unwrap();
        assert!(read_overrides(&file.0).unwrap()[0].image_input);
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

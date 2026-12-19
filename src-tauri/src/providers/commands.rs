//! [providers] Tauri commands over OMP's own provider state: rows, enable
//! toggle, upsert, delete, probes and the `.env` export. Keys arrive as command
//! arguments, go to `models.yml` as plaintext (OMP's own format) and are never
//! logged or returned to the frontend (except the explicit clipboard export).

use std::collections::HashSet;
use std::future::Future;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};

use crate::contracts::{
    BuiltinOverride, ProviderApi, ProviderKeyKind, ProviderProbeDraft, ProviderRow,
    ProviderTestResult, ProviderUpsert,
};

use super::ops::{self, Env};
use super::{config_yml, models_yml_providers, omp_config, rows, vault};

fn with_env<T>(f: impl FnOnce(&Env) -> Result<T, String>) -> Result<T, String> {
    let models_yml = models_yml_providers::models_yml_path();
    f(&Env {
        models_yml: &models_yml,
    })
}

fn process_env(name: &str) -> Option<String> {
    match vault::read_env_var(name) {
        Ok(Some(v)) if !v.trim().is_empty() => return Some(v),
        Ok(_) => {}
        Err(e) => tracing::warn!("vault: failed to read env var {name}: {e}"),
    }
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

trait VaultEnvStore {
    fn contains(&self, name: &str) -> bool;
    fn read(&self, name: &str) -> Result<Option<String>, String>;
    fn write(&self, name: &str, secret: &str) -> Result<(), String>;
    fn remove(&self, name: &str) -> Result<(), String>;
}

struct RealVaultEnv;

impl VaultEnvStore for RealVaultEnv {
    fn contains(&self, name: &str) -> bool {
        vault::contains_env_var(name)
    }
    fn read(&self, name: &str) -> Result<Option<String>, String> {
        vault::read_env_var(name)
    }
    fn write(&self, name: &str, secret: &str) -> Result<(), String> {
        vault::write_env_var(name, secret)
    }
    fn remove(&self, name: &str) -> Result<(), String> {
        vault::remove_env_var(name)
    }
}

fn provider_env_var(id: &str) -> Option<String> {
    let yml =
        models_yml_providers::read_providers(&models_yml_providers::models_yml_path()).ok()?;
    let p = yml.into_iter().find(|p| p.id == id)?;
    if p.auth_none {
        return None;
    }
    let key = p.api_key.as_deref()?.trim();
    rows::is_env_name(key).then(|| key.to_string())
}

fn env_var_still_referenced(var_name: &str) -> bool {
    let Ok(all) = models_yml_providers::read_providers(&models_yml_providers::models_yml_path())
    else {
        return true;
    };
    all.iter()
        .any(|p| !p.auth_none && p.api_key.as_deref().is_some_and(|k| k.trim() == var_name))
}

fn resolve_target_env_var(
    old_env_var: Option<&str>,
    new_api_key: Option<&str>,
    auth_none: bool,
) -> Option<String> {
    if auth_none {
        return None;
    }
    match new_api_key.map(str::trim).filter(|k| !k.is_empty()) {
        Some(k) => rows::is_env_name(k).then(|| k.to_string()),
        None => old_env_var.map(str::to_string),
    }
}

fn run_with_vault_env<T>(
    store: &dyn VaultEnvStore,
    old_env_var: Option<String>,
    target_env_var: Option<String>,
    env_secret: Option<&str>,
    mutate_yml: impl FnOnce() -> Result<T, String>,
    still_referenced: impl FnOnce(&str) -> bool,
) -> Result<T, String> {
    let trimmed_secret = env_secret.map(str::trim).filter(|s| !s.is_empty());
    let mut rollback: Option<(String, Option<String>)> = None;

    if let Some(target_var) = &target_env_var {
        if let Some(secret) = trimmed_secret {
            let prev = if store.contains(target_var) {
                store.read(target_var)?
            } else {
                None
            };
            store.write(target_var, secret)?;
            rollback = Some((target_var.clone(), prev));
        } else if let Some(old_var) = &old_env_var {
            if old_var != target_var && store.contains(old_var) && !store.contains(target_var) {
                if let Some(val) = store.read(old_var)? {
                    store.write(target_var, &val)?;
                    rollback = Some((target_var.clone(), None));
                }
            }
        }
    }

    match mutate_yml() {
        Ok(res) => {
            if let Some(old_var) = &old_env_var {
                if target_env_var.as_deref() != Some(old_var.as_str()) && !still_referenced(old_var)
                {
                    if let Err(e) = store.remove(old_var) {
                        tracing::warn!("vault: failed to remove unused env var {old_var}: {e}");
                    }
                }
            }
            Ok(res)
        }
        Err(err) => {
            if let Some((var, prev)) = rollback {
                let restore = match prev {
                    Some(v) => store.write(&var, &v),
                    None => store.remove(&var),
                };
                if let Err(e) = restore {
                    tracing::warn!("vault: failed to rollback env var {var}: {e}");
                }
            }
            Err(err)
        }
    }
}

fn row_of(id: &str) -> Result<ProviderRow, String> {
    rows::load_rows()?
        .into_iter()
        .find(|r| r.id == id)
        .ok_or_else(|| "供应商不存在".to_string())
}

#[tauri::command]
pub async fn provider_rows() -> Result<Vec<ProviderRow>, String> {
    rows::load_rows()
}

/// Hide / show a provider in new OMP sessions (`disabledProviders` in config.yml).
#[tauri::command]
pub async fn provider_set_enabled(id: String, enabled: bool) -> Result<(), String> {
    let _guard = super::MUTATION_LOCK.lock().await;
    config_yml::set_disabled(&id, !enabled)
}

/// Create / edit a custom provider block. `api_key` None keeps the current key.
#[tauri::command]
pub async fn provider_upsert(
    input: ProviderUpsert,
    api_key: Option<String>,
    env_secret: Option<String>,
) -> Result<ProviderRow, String> {
    let _guard = super::MUTATION_LOCK.lock().await;
    let old_id = input
        .original_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let old_env_var = old_id.and_then(provider_env_var);
    let target_env_var =
        resolve_target_env_var(old_env_var.as_deref(), api_key.as_deref(), input.auth_none);
    let id = run_with_vault_env(
        &RealVaultEnv,
        old_env_var,
        target_env_var,
        env_secret.as_deref(),
        || with_env(|env| ops::upsert(env, &input, api_key.as_deref())),
        env_var_still_referenced,
    )?;
    if let Some(old) = old_id {
        if old != id && config_yml::read_disabled().contains(old) {
            config_yml::set_disabled(old, false)?;
            config_yml::set_disabled(&id, true)?;
        }
    }
    row_of(&id)
}

/// Set the key of any row; a built-in gets an override-only models.yml block.
#[tauri::command]
pub async fn provider_set_key(
    id: String,
    api_key: String,
    env_secret: Option<String>,
) -> Result<ProviderRow, String> {
    let _guard = super::MUTATION_LOCK.lock().await;
    let old_env_var = provider_env_var(&id);
    let target_env_var = resolve_target_env_var(old_env_var.as_deref(), Some(&api_key), false);
    run_with_vault_env(
        &RealVaultEnv,
        old_env_var,
        target_env_var,
        env_secret.as_deref(),
        || with_env(|env| ops::apply_key(env, &id, &api_key)),
        env_var_still_referenced,
    )?;
    row_of(&id)
}

/// Create / update / drop the override block of a built-in provider.
/// `api_key` None keeps the current key.
#[tauri::command]
pub async fn provider_save_builtin(
    input: BuiltinOverride,
    api_key: Option<String>,
    env_secret: Option<String>,
) -> Result<ProviderRow, String> {
    let _guard = super::MUTATION_LOCK.lock().await;
    let id = input.id.trim().to_string();
    let default_base_url = rows::load_rows()?
        .into_iter()
        .find(|r| r.id == id)
        .and_then(|r| r.default_base_url);
    let old_env_var = provider_env_var(&id);
    let target_env_var =
        resolve_target_env_var(old_env_var.as_deref(), api_key.as_deref(), input.auth_none);
    run_with_vault_env(
        &RealVaultEnv,
        old_env_var,
        target_env_var,
        env_secret.as_deref(),
        || {
            with_env(|env| {
                ops::save_builtin(env, &input, default_base_url.as_deref(), api_key.as_deref())
            })
        },
        env_var_still_referenced,
    )?;
    row_of(&id)
}

/// Delete the models.yml block (custom / override).
#[tauri::command]
pub async fn provider_delete(id: String) -> Result<(), String> {
    let _guard = super::MUTATION_LOCK.lock().await;
    let old_env_var = provider_env_var(&id);
    with_env(|env| ops::delete(env, &id))?;
    if let Some(old_var) = old_env_var {
        if !env_var_still_referenced(&old_var) {
            if let Err(e) = vault::remove_env_var(&old_var) {
                tracing::warn!("vault: failed to remove unused env var {old_var}: {e}");
            }
        }
    }
    config_yml::set_disabled(&id, false)
}

/// What a probe talks to, or the finished result when it cannot run.
struct Target {
    base_url: String,
    api: ProviderApi,
    key: Option<String>,
}

fn blocked(detail: &str) -> ProviderTestResult {
    ProviderTestResult {
        ok: false,
        latency_ms: 0,
        detail: detail.to_string(),
    }
}

fn probe_target(id: &str) -> Result<Result<Target, ProviderTestResult>, String> {
    let row = row_of(id)?;
    let api = row.api.as_deref().and_then(map_provider_api);
    probe_target_from_config(id, row.base_url, api, row.key.kind)
}

fn probe_target_from_config(
    id: &str,
    base_url: Option<String>,
    api: Option<ProviderApi>,
    key_kind: ProviderKeyKind,
) -> Result<Result<Target, ProviderTestResult>, String> {
    let Some(base_url) = base_url else {
        return Ok(Err(blocked("缺少 Base URL，无法测试")));
    };
    let Some(api) = api else {
        return Ok(Err(blocked("该供应商的协议暂不支持测试")));
    };
    let key = match key_kind {
        ProviderKeyKind::Plaintext | ProviderKeyKind::EnvVar => {
            with_env(|env| ops::resolve_key(env, id, &process_env))?
        }
        ProviderKeyKind::LoginStored => {
            omp_config::read_agent_api_key(&omp_config::home_agent_dir().join("agent.db"), id)
        }
        _ => None,
    };
    if key.is_none() && api != ProviderApi::Ollama {
        let detail = match key_kind {
            ProviderKeyKind::None => None,
            ProviderKeyKind::Command => Some("密钥由命令获取，暂无法测试"),
            ProviderKeyKind::Oauth => Some("该供应商使用账号登录，暂无法测试连接"),
            _ => Some("尚未配置 API 密钥"),
        };
        if let Some(detail) = detail {
            return Ok(Err(blocked(detail)));
        }
    }
    Ok(Ok(Target { base_url, api, key }))
}

/// `GET` request listing a provider's models.
fn list_models_request(
    client: &reqwest::Client,
    base: &str,
    api: ProviderApi,
    key: Option<&str>,
) -> reqwest::RequestBuilder {
    let base = base.trim().trim_end_matches('/');
    match api {
        ProviderApi::OpenaiCompletions | ProviderApi::OpenaiResponses => {
            let mut req = client.get(format!("{base}/models"));
            if let Some(k) = key {
                req = req.bearer_auth(k);
            }
            req
        }
        ProviderApi::Anthropic => {
            let root = base.strip_suffix("/v1").unwrap_or(base);
            let mut req = client
                .get(format!("{root}/v1/models"))
                .header("anthropic-version", "2023-06-01");
            if let Some(k) = key {
                req = req.header("x-api-key", k);
            }
            req
        }
        ProviderApi::Gemini => {
            let url = if base.ends_with("/v1beta") || base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1beta/models")
            };
            let mut req = client.get(url);
            if let Some(k) = key {
                req = req.header("x-goog-api-key", k);
            }
            req
        }
        ProviderApi::Ollama => client.get(format!("{base}/api/tags")),
    }
}

/// Real HTTP probe (10s timeout). Returns a concise Chinese detail; key
/// material never appears in errors or results.
#[tauri::command]
pub async fn provider_test(id: String) -> Result<ProviderTestResult, String> {
    let target = match probe_target(&id)? {
        Ok(t) => t,
        Err(done) => return Ok(done),
    };
    test_endpoint(&target.base_url, target.api, target.key.as_deref()).await
}

async fn test_endpoint(
    base_url: &str,
    api: ProviderApi,
    key: Option<&str>,
) -> Result<ProviderTestResult, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

    let started = Instant::now();
    let response = list_models_request(&client, base_url, api, key)
        .send()
        .await;
    let latency_ms = started.elapsed().as_millis() as u64;

    let response = match response {
        Ok(response) => response,
        Err(e) => {
            return Ok(ProviderTestResult {
                ok: false,
                latency_ms,
                detail: format!("连接失败: {}", e.without_url()),
            });
        }
    };
    let status = response.status();
    if !status.is_success() {
        let detail = match status.as_u16() {
            401 | 403 => "鉴权失败：密钥无效或无权限".to_string(),
            404 => "接口不存在：请检查 Base URL".to_string(),
            429 => "请求过于频繁或额度受限".to_string(),
            _ => format!("HTTP {status}"),
        };
        return Ok(ProviderTestResult {
            ok: false,
            latency_ms,
            detail,
        });
    }
    let body = response.text().await.unwrap_or_default();
    let detail = match count_models(&body, api) {
        Some(n) => format!("连接成功，发现 {n} 个模型"),
        None => "连接成功".to_string(),
    };
    Ok(ProviderTestResult {
        ok: true,
        latency_ms,
        detail,
    })
}

/// Best-effort model count from a `{data|models: [...]}` JSON body.
fn count_models(body: &str, api: ProviderApi) -> Option<usize> {
    let value = serde_json::from_str::<serde_json::Value>(body).ok()?;
    let list = match api {
        ProviderApi::Gemini | ProviderApi::Ollama => value.get("models")?,
        ProviderApi::OpenaiCompletions | ProviderApi::OpenaiResponses | ProviderApi::Anthropic => {
            value.get("data")?
        }
    };
    list.as_array().map(|a| a.len())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModel {
    pub id: String,
    pub name: Option<String>,
    /// `"chat"` / `"other"` when the provider's own listing metadata says so; `None` = unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Input modalities advertised by this endpoint, not inferred from the model ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Vec<String>>,
}

/// Classify a model-list item from the provider's own metadata (never from the id).
/// Gemini: `supportedGenerationMethods`; OpenRouter-style: `architecture.output_modalities`
/// / `output_modalities`; Together/Cohere-style: `type`.
pub(crate) fn discovered_kind(item: &serde_json::Value) -> Option<String> {
    let chat = || Some("chat".to_string());
    let other = || Some("other".to_string());
    if let Some(methods) = item
        .get("supportedGenerationMethods")
        .and_then(|m| m.as_array())
    {
        let has = |name: &str| methods.iter().any(|m| m.as_str() == Some(name));
        if has("generateContent") || has("streamGenerateContent") {
            return chat();
        }
        if !methods.is_empty() {
            return other();
        }
    }
    let outputs = item
        .get("architecture")
        .and_then(|a| a.get("output_modalities"))
        .or_else(|| item.get("output_modalities"))
        .and_then(|m| m.as_array());
    if let Some(outputs) = outputs {
        if !outputs.is_empty() {
            return if outputs.iter().any(|m| m.as_str() == Some("text")) {
                chat()
            } else {
                other()
            };
        }
    }
    if let Some(kind) = item.get("type").and_then(|t| t.as_str()) {
        match kind.to_ascii_lowercase().as_str() {
            "chat" | "language" | "llm" | "text" | "completion" => return chat(),
            "embedding" | "embeddings" | "image" | "audio" | "rerank" | "moderation" | "video"
            | "tts" | "stt" | "transcribe" => return other(),
            _ => {}
        }
    }
    None
}

fn discovered_input(item: &serde_json::Value) -> Option<Vec<String>> {
    let values = item
        .get("architecture")
        .and_then(|a| a.get("input_modalities"))
        .or_else(|| item.get("input_modalities"))
        .or_else(|| item.get("input"))?
        .as_array()?;
    let mut input = Vec::new();
    for value in values {
        let modality = value.as_str()?;
        // OMP's supported catalog input modalities. Do not save unsupported
        // provider extensions (like video or file) into models.yml.
        if matches!(modality, "text" | "image" | "audio") && !input.iter().any(|m| m == modality) {
            input.push(modality.to_owned());
        }
    }
    (!input.is_empty()).then_some(input)
}

/// Reuse a provider's stored API key for model discovery only when the
/// requested Base URL matches the provider's configured Base URL.
fn resolve_stored_fetch_key(
    requested_base_url: &str,
    target_base_url: &str,
    target_key: Option<String>,
) -> Option<String> {
    if ops::same_base_url(target_base_url, requested_base_url) {
        target_key
    } else {
        None
    }
}

fn resolve_fetch_key(
    base_url: &str,
    api_key: Option<&str>,
    env_var: Option<&str>,
    id: Option<&str>,
    env_lookup: impl FnOnce(&str) -> Option<String>,
    stored_lookup: impl FnOnce(&str) -> Option<Target>,
) -> Option<String> {
    api_key
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            env_var
                .map(str::trim)
                .filter(|name| rows::is_env_name(name))
                .and_then(env_lookup)
        })
        .or_else(|| {
            let target = id.and_then(stored_lookup)?;
            resolve_stored_fetch_key(base_url, &target.base_url, target.key)
        })
}

/// Fetches available models directly from the provider's API endpoint (without CORS restrictions).
/// Uses an explicit key, then the named environment variable, then the stored key for a matching Base URL.
#[tauri::command]
pub async fn provider_fetch_models(
    base_url: String,
    api: String,
    api_key: Option<String>,
    id: Option<String>,
    env_var: Option<String>,
) -> Result<Vec<DiscoveredModel>, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("Base URL 不能为空".to_string());
    }
    let api = map_provider_api(&api).ok_or_else(|| "该协议暂不支持获取模型列表".to_string())?;

    let key = resolve_fetch_key(
        base,
        api_key.as_deref(),
        env_var.as_deref(),
        id.as_deref(),
        process_env,
        |id| probe_target(id).ok()?.ok(),
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

    let response = list_models_request(&client, base, api, key.as_deref())
        .send()
        .await;

    let response = response.map_err(|e| format!("请求失败: {}", e.without_url()))?;
    let status = response.status();
    if !status.is_success() {
        let detail = match status.as_u16() {
            401 | 403 => "鉴权失败：密钥无效或无权限".to_string(),
            404 => "接口不存在：请检查 Base URL 是否正确".to_string(),
            429 => "请求过于频繁或额度受限".to_string(),
            code => format!("HTTP {code}"),
        };
        return Err(format!("获取模型失败 ({detail})"));
    }

    let body = response
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {e}"))?;
    let value: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("响应非有效 JSON: {e}"))?;

    let mut models = Vec::new();
    let mut seen = HashSet::new();

    match api {
        ProviderApi::Gemini => {
            if let Some(list) = value.get("models").and_then(|v| v.as_array()) {
                for item in list {
                    if let Some(name) = item.get("name").and_then(|s| s.as_str()) {
                        let id = name.strip_prefix("models/").unwrap_or(name).to_string();
                        let display_name = item
                            .get("displayName")
                            .and_then(|s| s.as_str())
                            .map(|s| s.to_string());
                        if seen.insert(id.clone()) {
                            models.push(DiscoveredModel {
                                id,
                                name: display_name,
                                kind: discovered_kind(item),
                                input: discovered_input(item),
                            });
                        }
                    }
                }
            }
        }
        ProviderApi::Ollama => {
            if let Some(list) = value.get("models").and_then(|v| v.as_array()) {
                for item in list {
                    if let Some(name) = item.get("name").and_then(|s| s.as_str()) {
                        let id = name.to_string();
                        if seen.insert(id.clone()) {
                            models.push(DiscoveredModel {
                                id,
                                name: None,
                                kind: None,
                                input: discovered_input(item),
                            });
                        }
                    }
                }
            }
        }
        ProviderApi::OpenaiCompletions | ProviderApi::OpenaiResponses | ProviderApi::Anthropic => {
            let list = value
                .get("data")
                .or_else(|| value.get("models"))
                .and_then(|v| v.as_array())
                .or_else(|| value.as_array());

            if let Some(items) = list {
                for item in items {
                    let id_opt = item
                        .get("id")
                        .or_else(|| item.get("name"))
                        .and_then(|s| s.as_str());
                    if let Some(raw_id) = id_opt {
                        let id = raw_id.to_string();
                        let display = item
                            .get("display_name")
                            .or_else(|| item.get("name"))
                            .and_then(|s| s.as_str())
                            .filter(|d| *d != raw_id)
                            .map(|s| s.to_string());
                        if seen.insert(id.clone()) {
                            models.push(DiscoveredModel {
                                id,
                                name: display,
                                kind: discovered_kind(item),
                                input: discovered_input(item),
                            });
                        }
                    }
                }
            }
        }
    }

    models.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(models)
}

fn resolve_draft_probe_target(
    id: &str,
    draft: &ProviderProbeDraft,
    env_lookup: impl FnOnce(&str) -> Option<String>,
    stored_lookup: impl FnOnce(&str) -> Option<Target>,
) -> Result<Target, ProviderTestResult> {
    let base_url = draft.base_url.trim();
    if base_url.is_empty() {
        return Err(blocked("缺少 Base URL，无法测试"));
    }
    let Some(api) = map_provider_api(&draft.api) else {
        return Err(blocked("该供应商的协议暂不支持测试"));
    };
    let key = if draft.auth_none {
        None
    } else {
        resolve_fetch_key(
            base_url,
            draft.api_key.as_deref(),
            draft.env_var.as_deref(),
            (!id.trim().is_empty()).then_some(id.trim()),
            env_lookup,
            stored_lookup,
        )
    };
    if key.is_none() && !draft.auth_none && api != ProviderApi::Ollama {
        if let Some(var_name) = draft
            .env_var
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
        {
            if rows::is_env_name(var_name) {
                return Err(blocked(&format!(
                    "环境变量 {var_name} 尚未设置，请先填写 API 密钥"
                )));
            }
            return Err(blocked("环境变量名格式无效"));
        }
        return Err(blocked("尚未配置 API 密钥"));
    }
    Ok(Target {
        base_url: base_url.to_string(),
        api,
        key,
    })
}

/// Real HTTP probe for a specific model (30s timeout).
/// Returns a concise Chinese detail; key material never appears in errors or results.
#[tauri::command]
pub async fn provider_test_model(
    id: String,
    model_id: String,
    draft: Option<ProviderProbeDraft>,
) -> Result<ProviderTestResult, String> {
    let model_id = model_id.trim();
    if model_id.is_empty() {
        return Err("模型 ID 不能为空".to_string());
    }
    let target = match draft {
        Some(d) => match resolve_draft_probe_target(&id, &d, process_env, |pid| {
            probe_target(pid).ok()?.ok()
        }) {
            Ok(t) => t,
            Err(done) => return Ok(done),
        },
        None => match probe_target(&id)? {
            Ok(t) => t,
            Err(done) => return Ok(done),
        },
    };
    let (api, base_url, key) = (target.api, target.base_url, target.key);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

    let req = model_probe_request(&client, api, &base_url, model_id, key.as_deref(), None);

    let started = Instant::now();
    let response = req.send().await;
    let latency_ms = started.elapsed().as_millis() as u64;

    let response = match response {
        Ok(res) => res,
        Err(e) => {
            let mut err_msg = format!("连接失败: {}", e.without_url());
            if let Some(k) = key.as_deref() {
                let trimmed_k = k.trim();
                if !trimmed_k.is_empty() {
                    err_msg = err_msg.replace(trimmed_k, "[REDACTED]");
                }
            }
            return Ok(ProviderTestResult {
                ok: false,
                latency_ms,
                detail: err_msg,
            });
        }
    };

    let status = response.status();
    if status.is_success() {
        let raw_body = response.text().await.unwrap_or_default();
        match probe_body_verdict(api, &raw_body) {
            ProbeVerdict::Ok => {}
            ProbeVerdict::Empty => {
                return Ok(ProviderTestResult {
                    ok: false,
                    latency_ms,
                    detail: "API 返回空响应（0 token，stopReason=stop）— 该模型在当前中转站可能无可用上游渠道".into(),
                });
            }
            ProbeVerdict::Malformed => {
                let snippet = sanitize_error_detail(status, &raw_body, key.as_deref());
                return Ok(ProviderTestResult {
                    ok: false,
                    latency_ms,
                    detail: format!(
                        "API 返回了无法识别的响应（不是有效的对话补全 JSON）— {snippet}"
                    ),
                });
            }
        }
        Ok(ProviderTestResult {
            ok: true,
            latency_ms,
            detail: format!("模型可用 · {status}"),
        })
    } else {
        let raw_body = response.text().await.unwrap_or_default();
        let detail = sanitize_error_detail(status, &raw_body, key.as_deref());
        Ok(ProviderTestResult {
            ok: false,
            latency_ms,
            detail,
        })
    }
}

/// Test only the selected model on the configured endpoint. A valid reply without
/// the exact pixel challenge is inconclusive, not evidence of a text-only model.
#[tauri::command]
pub async fn omp_provider_test_image_input(
    provider_id: String,
    model_id: String,
) -> Result<ImageInputProbeVerdict, String> {
    if model_id.trim().is_empty() {
        return Err("模型 ID 不能为空".to_string());
    }
    let Target { base_url, api, key } = {
        let _guard = super::MUTATION_LOCK.lock().await;
        image_probe_target(&provider_id, &model_id)?
    };
    let endpoint = reqwest::Url::parse(&base_url).map_err(|_| "Base URL 无效，无法测试图片输入")?;
    if !matches!(endpoint.scheme(), "https" | "http")
        || endpoint.query().is_some()
        || endpoint.fragment().is_some()
    {
        return Err("图片测试需要不含查询参数或片段的 HTTP(S) Base URL".to_string());
    }
    if api == ProviderApi::Gemini {
        let name = model_id.strip_prefix("models/").unwrap_or(&model_id);
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            || matches!(name, "." | "..")
        {
            return Err("该 Gemini 模型 ID 无法用于图片测试".to_string());
        }
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| "无法创建图片测试的 HTTP 客户端".to_string())?;
    let code = image_probe_code()?;
    let png = encode_image_probe(&code)?;
    let connection_error = |e: reqwest::Error| {
        let detail = format!("图片测试连接失败: {}", e.without_url());
        match key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            Some(k) => detail.replace(k, "[REDACTED]"),
            None => detail,
        }
    };
    let response = model_probe_request(
        &client,
        api,
        &base_url,
        &model_id,
        key.as_deref(),
        Some(&png),
    )
    .send()
    .await
    .map_err(connection_error)?;
    let status = response.status();
    let body = response.text().await.map_err(connection_error)?;
    image_probe_verdict(api, status, &body, &code, key.as_deref())
}

fn image_probe_target(id: &str, model_id: &str) -> Result<Target, String> {
    let row = row_of(id)?;
    let configured = with_env(|env| env.provider(id))?;
    let (configured_url, configured_api) = configured.map_or((None, None), |provider| {
        let model_api = provider.models.into_iter().find_map(|entry| match entry {
            crate::contracts::ModelEntry::Spec(spec) if spec.id == model_id => spec.api,
            _ => None,
        });
        (provider.base_url, model_api.or(provider.api))
    });
    // The normal provider row summarizes the first cached model. Don't borrow
    // another model's route; use this model's cached route or the provider preset.
    let (cached_url, cached_api) = if configured_url.is_none() || configured_api.is_none() {
        rusqlite::Connection::open_with_flags(
            omp_config::home_agent_dir().join("models.db"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .ok()
        .and_then(|conn| cached_model_probe_route(&conn, id, model_id))
        .unwrap_or_default()
    } else {
        (None, None)
    };
    let preset = super::presets::find(id);
    let base_url = configured_url.or(cached_url).or_else(|| {
        row.base_url.filter(|base| {
            preset.is_some_and(|p| p.base_url.trim_end_matches('/') == base.trim_end_matches('/'))
        })
    });
    let api = match configured_api.or(cached_api) {
        Some(api) => map_provider_api(&api),
        None => row
            .api
            .as_deref()
            .and_then(map_provider_api)
            .filter(|api| preset.is_some_and(|p| p.api == *api)),
    };
    let allow_keyless = row.key.kind == ProviderKeyKind::None;
    let target = probe_target_from_config(id, base_url, api, row.key.kind)?
        .map_err(|blocked| blocked.detail)?;
    if target.key.is_none() && !allow_keyless {
        return Err("无法读取当前供应商的 API 密钥，未发送图片".to_string());
    }
    Ok(target)
}

fn cached_model_probe_route(
    conn: &rusqlite::Connection,
    provider_id: &str,
    model_id: &str,
) -> Option<(Option<String>, Option<String>)> {
    conn.query_row(
        "SELECT NULLIF(TRIM(model.value->>'baseUrl'), ''), NULLIF(TRIM(model.value->>'api'), '')
         FROM model_cache AS cache, json_each(cache.models) AS model
         WHERE cache.provider_id = ?1 AND model.value->>'id' = ?2",
        [provider_id, model_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .ok()
}

const IMAGE_PROBE_PROMPT: &str =
    "Read the eight digits printed in the image. Reply with just those digits, including any leading zeros.";
const IMAGE_PROBE_TOKENS: u32 = 512;

fn image_probe_code() -> Result<String, String> {
    loop {
        let mut random = [0; 4];
        getrandom::fill(&mut random).map_err(|_| "无法生成图片测试验证码".to_string())?;
        let random = u32::from_ne_bytes(random);
        // Reject the incomplete final range so all eight-digit codes are equally likely.
        if random < 4_200_000_000 {
            return Ok(format!("{:08}", random % 100_000_000));
        }
    }
}

fn encode_image_probe(code: &str) -> Result<String, String> {
    use image::{codecs::png::PngEncoder, ExtendedColorType, GrayImage, ImageEncoder, Luma};

    const DIGITS: [[u8; 7]; 10] = [
        [14, 17, 17, 17, 17, 17, 14],
        [4, 12, 4, 4, 4, 4, 14],
        [14, 17, 1, 2, 4, 8, 31],
        [30, 1, 1, 14, 1, 1, 30],
        [2, 6, 10, 18, 31, 2, 2],
        [31, 16, 16, 30, 1, 1, 30],
        [14, 16, 16, 30, 17, 17, 14],
        [31, 1, 2, 4, 8, 8, 8],
        [14, 17, 17, 14, 17, 17, 14],
        [14, 17, 17, 15, 1, 1, 14],
    ];
    const SCALE: u32 = 8;
    const PADDING: u32 = 16;
    const ADVANCE: u32 = 7 * SCALE;
    let width = 2 * PADDING + code.len() as u32 * ADVANCE - 2 * SCALE;
    let height = 2 * PADDING + 7 * SCALE;
    let mut pixels = GrayImage::from_pixel(width, height, Luma([255]));
    for (i, digit) in code.bytes().enumerate() {
        let left = PADDING + i as u32 * ADVANCE;
        for (row, mask) in DIGITS[usize::from(digit - b'0')].iter().enumerate() {
            for column in 0..5 {
                if mask & (1 << (4 - column)) == 0 {
                    continue;
                }
                let x = left + column * SCALE;
                let y = PADDING + row as u32 * SCALE;
                for dy in 0..SCALE {
                    for dx in 0..SCALE {
                        pixels.put_pixel(x + dx, y + dy, Luma([0]));
                    }
                }
            }
        }
    }
    let mut png = Vec::new();
    PngEncoder::new(&mut png)
        .write_image(pixels.as_raw(), width, height, ExtendedColorType::L8)
        .map_err(|_| "无法编码图片测试验证码".to_string())?;
    Ok(STANDARD.encode(png))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageInputProbeVerdict {
    Supported,
    Inconclusive,
}

fn image_probe_verdict(
    api: ProviderApi,
    status: reqwest::StatusCode,
    raw_body: &str,
    code: &str,
    key: Option<&str>,
) -> Result<ImageInputProbeVerdict, String> {
    if !status.is_success() {
        return Err(sanitize_error_detail(status, raw_body, key));
    }
    let Ok(body) = serde_json::from_str::<Value>(raw_body) else {
        return Ok(ImageInputProbeVerdict::Inconclusive);
    };
    if body.get("error").is_some_and(|error| !error.is_null())
        || body["type"] == "error"
        || body["status"] == "failed"
    {
        return Err(sanitize_error_detail(status, raw_body, key));
    }
    let answer = match api {
        ProviderApi::OpenaiCompletions => body["choices"][0]["message"]["content"].as_str(),
        ProviderApi::OpenaiResponses => only_probe_answer(
            array_items(&body["output"])
                .filter(|message| message["type"] == "message" && message["role"] == "assistant")
                .flat_map(|message| array_items(&message["content"]))
                .filter(|part| part["type"] == "output_text")
                .filter_map(|part| part["text"].as_str()),
        ),
        ProviderApi::Anthropic => only_probe_answer(
            array_items(&body["content"])
                .filter(|part| part["type"] == "text")
                .filter_map(|part| part["text"].as_str()),
        ),
        ProviderApi::Gemini => only_probe_answer(
            array_items(&body["candidates"][0]["content"]["parts"])
                .filter(|part| part["thought"] != true)
                .filter_map(|part| part["text"].as_str()),
        ),
        ProviderApi::Ollama => body["response"].as_str(),
    };
    Ok(if answer.is_some_and(|text| text.trim() == code) {
        ImageInputProbeVerdict::Supported
    } else {
        ImageInputProbeVerdict::Inconclusive
    })
}

fn array_items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn only_probe_answer<'a>(mut texts: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let answer = texts.next()?;
    texts.next().is_none().then_some(answer)
}

/// Outcome of inspecting a 2xx probe body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProbeVerdict {
    /// Real output: text, reasoning, tool call, or a billed token.
    Ok,
    /// Well-formed but carries no output (or a wrapped upstream `error`): empty relay channel.
    Empty,
    /// Not JSON, or not the protocol's completion shape (e.g. an HTML error page served with 200).
    Malformed,
}

/// A 2xx status alone is not proof of a live upstream: relay stations return HTML, empty
/// completions or wrapped errors with 200.
pub(crate) fn probe_body_verdict(api: ProviderApi, raw_body: &str) -> ProbeVerdict {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw_body) else {
        return ProbeVerdict::Malformed;
    };
    if !v.is_object() {
        return ProbeVerdict::Malformed;
    }
    // Relay stations sometimes wrap upstream failures in a 200 `{"error": ...}` body.
    if v.get("error").is_some_and(|e| !e.is_null()) {
        return ProbeVerdict::Empty;
    }
    let shaped = match api {
        ProviderApi::OpenaiCompletions => v.get("choices").is_some_and(|c| c.is_array()),
        ProviderApi::Anthropic => v.get("content").is_some_and(|c| c.is_array()),
        ProviderApi::Gemini => v.get("candidates").is_some_and(|c| c.is_array()),
        ProviderApi::OpenaiResponses => v.get("output").is_some_and(|c| c.is_array()),
        ProviderApi::Ollama => v.get("response").is_some_and(|c| c.is_string()),
    };
    if !shaped {
        return ProbeVerdict::Malformed;
    }
    if probe_json_is_empty(api, &v) {
        ProbeVerdict::Empty
    } else {
        ProbeVerdict::Ok
    }
}

fn probe_json_is_empty(api: ProviderApi, v: &serde_json::Value) -> bool {
    let non_empty_str = |x: Option<&serde_json::Value>| {
        x.and_then(|s| s.as_str())
            .is_some_and(|s| !s.trim().is_empty())
    };
    let non_empty_arr =
        |x: Option<&serde_json::Value>| x.and_then(|a| a.as_array()).is_some_and(|a| !a.is_empty());
    match api {
        ProviderApi::OpenaiCompletions => {
            let Some(choices) = v.get("choices").and_then(|c| c.as_array()) else {
                return false;
            };
            if choices.is_empty() {
                return true;
            }
            choices.iter().all(|c| {
                let m = c.get("message").or_else(|| c.get("delta"));
                let has_content = m.is_some_and(|m| {
                    let content = m.get("content");
                    non_empty_str(content)
                        || non_empty_arr(content)
                        || non_empty_str(m.get("reasoning_content"))
                        || non_empty_str(m.get("reasoning"))
                        || non_empty_arr(m.get("tool_calls"))
                        || m.get("function_call").is_some_and(|f| !f.is_null())
                });
                let tokens = v
                    .get("usage")
                    .and_then(|u| u.get("completion_tokens"))
                    .and_then(|t| t.as_u64())
                    .unwrap_or(0);
                let finish = c
                    .get("finish_reason")
                    .and_then(|f| f.as_str())
                    .unwrap_or("");
                // max_tokens=1 can legitimately end with "length"; only flag stop/error/missing.
                !has_content && tokens == 0 && matches!(finish, "stop" | "error" | "")
            })
        }
        ProviderApi::Anthropic => {
            let Some(content) = v.get("content").and_then(|c| c.as_array()) else {
                return false;
            };
            let tokens = v
                .get("usage")
                .and_then(|u| u.get("output_tokens"))
                .and_then(|t| t.as_u64())
                .unwrap_or(0);
            content.is_empty() && tokens == 0
        }
        ProviderApi::Gemini => {
            let Some(cands) = v.get("candidates").and_then(|c| c.as_array()) else {
                return false;
            };
            cands.is_empty()
                || cands.iter().all(|c| {
                    let parts = c.get("content").and_then(|x| x.get("parts"));
                    !non_empty_arr(parts)
                        && v.get("usageMetadata")
                            .and_then(|u| u.get("candidatesTokenCount"))
                            .and_then(|t| t.as_u64())
                            .unwrap_or(0)
                            == 0
                })
        }
        ProviderApi::OpenaiResponses => {
            let Some(output) = v.get("output").and_then(|o| o.as_array()) else {
                return false;
            };
            let tokens = v
                .get("usage")
                .and_then(|u| u.get("output_tokens"))
                .and_then(|t| t.as_u64())
                .unwrap_or(0);
            output.is_empty() && tokens == 0
        }
        ProviderApi::Ollama => {
            v.get("response")
                .and_then(|r| r.as_str())
                .is_some_and(|r| r.trim().is_empty())
                && v.get("eval_count").and_then(|t| t.as_u64()).unwrap_or(0) == 0
        }
    }
}

pub(crate) fn sanitize_error_detail(
    status: reqwest::StatusCode,
    raw_body: &str,
    key: Option<&str>,
) -> String {
    let mut body = raw_body.to_string();
    if let Some(k) = key {
        let trimmed_k = k.trim();
        if !trimmed_k.is_empty() {
            body = body.replace(trimmed_k, "[REDACTED]");
        }
    }
    let trimmed = body.trim();
    let first_200: String = trimmed.chars().take(200).collect();
    if first_200.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status}: {first_200}")
    }
}

pub(crate) fn model_probe_request(
    client: &reqwest::Client,
    api: ProviderApi,
    base_url: &str,
    model: &str,
    key: Option<&str>,
    image: Option<&str>,
) -> reqwest::RequestBuilder {
    let base = base_url.trim_end_matches('/');
    let prompt = if image.is_some() {
        IMAGE_PROBE_PROMPT
    } else {
        "hi"
    };
    match api {
        ProviderApi::OpenaiCompletions => {
            let content = match image {
                Some(png) => json!([
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{png}")}}
                ]),
                None => json!(prompt),
            };
            let body = json!({
                "model": model,
                "max_tokens": if image.is_some() { IMAGE_PROBE_TOKENS } else { 1 },
                "messages": [{"role": "user", "content": content}]
            });
            let mut req = client.post(format!("{base}/chat/completions")).json(&body);
            if let Some(k) = key {
                req = req.bearer_auth(k);
            }
            req
        }
        ProviderApi::OpenaiResponses => {
            let input = match image {
                Some(png) => json!([{"role": "user", "content": [
                    {"type": "input_text", "text": prompt},
                    {"type": "input_image", "image_url": format!("data:image/png;base64,{png}"), "detail": "auto"}
                ]}]),
                None => json!(prompt),
            };
            let body = json!({
                "model": model,
                "input": input,
                "max_output_tokens": if image.is_some() { IMAGE_PROBE_TOKENS } else { 16 }
            });
            let mut req = client.post(format!("{base}/responses")).json(&body);
            if let Some(k) = key {
                req = req.bearer_auth(k);
            }
            req
        }
        ProviderApi::Anthropic => {
            let content = match image {
                Some(png) => json!([
                    {"type": "text", "text": prompt},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": png}}
                ]),
                None => json!(prompt),
            };
            let body = json!({
                "model": model,
                "max_tokens": if image.is_some() { IMAGE_PROBE_TOKENS } else { 1 },
                "messages": [{"role": "user", "content": content}]
            });
            let url = if let Some(b) = base.strip_suffix("/v1") {
                format!("{b}/v1/messages")
            } else {
                format!("{base}/v1/messages")
            };
            let mut req = client
                .post(url)
                .header("anthropic-version", "2023-06-01")
                .json(&body);
            if let Some(k) = key {
                req = req.header("x-api-key", k);
            }
            req
        }
        ProviderApi::Gemini => {
            let body = match image {
                Some(png) => json!({
                    "contents": [{"parts": [
                        {"text": prompt},
                        {"inlineData": {"mimeType": "image/png", "data": png}}
                    ]}],
                    "generationConfig": {"maxOutputTokens": IMAGE_PROBE_TOKENS}
                }),
                None => json!({"contents": [{"parts": [{"text": prompt}]}]}),
            };
            let model_path = if model.starts_with("models/") {
                model.to_string()
            } else {
                format!("models/{model}")
            };
            let url = if base.ends_with("/v1beta") || base.ends_with("/v1") {
                format!("{base}/{model_path}:generateContent")
            } else {
                format!("{base}/v1beta/{model_path}:generateContent")
            };
            let mut req = client.post(url).json(&body);
            if let Some(k) = key {
                req = req.header("x-goog-api-key", k);
            }
            req
        }
        ProviderApi::Ollama => {
            let mut body = json!({
                "model": model,
                "prompt": prompt,
                "stream": false,
                "options": {"num_predict": if image.is_some() { IMAGE_PROBE_TOKENS } else { 8 }}
            });
            if let Some(png) = image {
                body["images"] = json!([png]);
            }
            let base_api = if let Some(b) = base.strip_suffix("/api") {
                format!("{b}/api/generate")
            } else {
                format!("{base}/api/generate")
            };
            let mut req = client.post(base_api).json(&body);
            if let Some(k) = key.filter(|_| image.is_some()) {
                req = req.bearer_auth(k);
            }
            req
        }
    }
}

/// `<SLUG_UPPER>_API_KEY=<key>` lines for the explicit "复制 .env" button
/// (clipboard only — the app never writes this to disk). `ids` fixes selection
/// and order; otherwise every models.yml provider with a resolvable key.
#[tauri::command]
pub async fn provider_export_env_text(ids: Option<Vec<String>>) -> Result<String, String> {
    with_env(|env| ops::export_env_text(env, ids.as_deref(), &process_env))
}

/// Query available login providers via probe RPC process.
#[tauri::command]
pub async fn oauth_login_providers(
    state: tauri::State<'_, crate::state::AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    let (binary, use_local_agy) = {
        let s = state.settings.read();
        (s.omp_binary.clone(), s.use_local_agy)
    };
    super::oauth::oauth_login_providers(&binary, use_local_agy).await
}

/// Start an OAuth / account login flow for a provider.
#[tauri::command]
pub async fn oauth_login_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::state::AppState>,
    provider_id: String,
) -> Result<(), String> {
    let (binary, use_local_agy) = {
        let s = state.settings.read();
        (s.omp_binary.clone(), s.use_local_agy)
    };
    super::oauth::oauth_login_start(app, provider_id, &binary, use_local_agy).await
}

/// Respond to an active OAuth/RPC prompt.
#[tauri::command]
pub async fn oauth_login_respond(payload: serde_json::Value) -> Result<(), String> {
    super::oauth::oauth_login_respond(payload).await
}

/// Cancel the active OAuth login process.
#[tauri::command]
pub async fn oauth_login_cancel(app: tauri::AppHandle) -> Result<(), String> {
    super::oauth::oauth_login_cancel(app).await
}

/// Open a URL explicitly in the user's default browser (must be HTTP/HTTPS).
#[tauri::command]
pub async fn oauth_login_open_url(url: String) -> Result<(), String> {
    super::oauth::oauth_login_open_url(url).await
}

/// Retrieve the current login status snapshot.
#[tauri::command]
pub async fn oauth_login_status() -> Result<Option<serde_json::Value>, String> {
    super::oauth::oauth_login_status().await
}

/// Log out of a provider account (soft-disable its stored credentials).
#[tauri::command]
pub async fn oauth_logout(
    state: tauri::State<'_, crate::state::AppState>,
    provider_id: String,
    email: Option<String>,
    account_id: Option<String>,
    logout_all: bool,
) -> Result<u32, String> {
    super::oauth::oauth_logout(
        &state,
        &provider_id,
        email.as_deref(),
        account_id.as_deref(),
        logout_all,
    )
    .await
}

/// Query live subscription quota and coding plans via `omp usage --json`.
#[tauri::command]
pub async fn omp_usage_report(
    state: tauri::State<'_, crate::state::AppState>,
    refresh: Option<bool>,
) -> Result<serde_json::Value, String> {
    run_usage_report_with_reset_warnings(state.inner(), refresh.unwrap_or(false)).await
}

#[derive(PartialEq, Eq)]
struct UsageReportKey {
    binary: String,
    agent: std::path::PathBuf,
    // Never retain vault contents or credentials in a cache key.
    inputs: [Option<(std::time::SystemTime, u64)>; 5],
}

impl UsageReportKey {
    fn new(binary: String) -> Self {
        let agent = omp_config::home_agent_dir();
        let inputs = [
            agent.join("agent.db"),
            agent.join("agent.db-wal"),
            agent.join("models.yml"),
            agent.join("config.yml"),
            vault::vault_path(),
        ]
        .map(|path| {
            let meta = std::fs::metadata(path).ok()?;
            Some((meta.modified().ok()?, meta.len()))
        });
        Self {
            binary,
            agent,
            inputs,
        }
    }
}

struct UsageReportSnapshot {
    key: UsageReportKey,
    finished: Instant,
    refreshed: bool,
    result: Result<Value, String>,
}

type UsageReportGate = tokio::sync::Mutex<Option<UsageReportSnapshot>>;

async fn cached_usage_report(
    gate: &UsageReportGate,
    key: UsageReportKey,
    refresh: bool,
    fetch: impl Future<Output = Result<Value, String>>,
) -> Result<Value, String> {
    let requested = Instant::now();
    let mut last = gate.lock().await;
    crate::diagnostics::record_slow_phase("omp_usage_report", "queue", requested.elapsed());
    if let Some(prev) = last.as_ref() {
        // Share failures only with concurrent waiters. A new retry must run, and
        // a forced refresh can only join another forced refresh, never a read.
        let joined = prev.finished >= requested && (!refresh || prev.refreshed);
        let fresh =
            !refresh && prev.result.is_ok() && prev.finished.elapsed() < Duration::from_secs(30);
        if prev.key == key && (joined || fresh) {
            return prev.result.clone();
        }
    }
    *last = None;
    let result = fetch.await;
    *last = Some(UsageReportSnapshot {
        key,
        finished: Instant::now(),
        refreshed: refresh,
        result: result.clone(),
    });
    result
}

/// Core of [`omp_usage_report`], shared with the quota switch poller
/// (`model_templates::usage::fetch_usage`), which always reads the CLI cache (`refresh=false`).
pub(crate) async fn run_usage_report(
    state: &crate::state::AppState,
    refresh: bool,
) -> Result<serde_json::Value, String> {
    static REPORT: UsageReportGate = tokio::sync::Mutex::const_new(None);
    let binary = state.settings.read().omp_binary.clone();
    let started = Instant::now();
    let key = tokio::task::spawn_blocking(move || UsageReportKey::new(binary))
        .await
        .map_err(|e| format!("读取 OMP 配置失败: {e}"))?;
    crate::diagnostics::record_slow_phase("omp_usage_report", "cache", started.elapsed());
    let bin = key.binary.clone();
    cached_usage_report(&REPORT, key, refresh, query_usage_report(bin, refresh)).await
}

pub(crate) async fn run_usage_report_with_reset_warnings(
    state: &crate::state::AppState,
    refresh: bool,
) -> Result<Value, String> {
    let mut report = run_usage_report(state, refresh).await?;
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        super::resets::annotate_usage_reset_warnings(&mut report, &db.lock())
            .map_err(|e| format!("读取配额重置结果失败: {e}"))?;
        Ok(report)
    })
    .await
    .map_err(|e| format!("读取配额重置结果失败: {e}"))?
}

async fn query_usage_report(bin: String, refresh: bool) -> Result<Value, String> {
    // Login-shell discovery and vault reads are synchronous. Do them only for
    // the leader and never block a Tokio runtime thread.
    let started = Instant::now();
    let (path, bin, vault_envs) = tokio::task::spawn_blocking(move || {
        let path = crate::terminal::env::augmented_path();
        let bin = if bin.trim().is_empty() {
            crate::todos::omp::resolve_binary("omp", &path)
        } else {
            std::path::PathBuf::from(bin)
        };
        (path, bin, vault::list_env_vars())
    })
    .await
    .map_err(|e| format!("读取 OMP 环境失败: {e}"))?;
    crate::diagnostics::record_slow_phase("omp_usage_report", "read", started.elapsed());
    let command = || {
        let mut cmd = tokio::process::Command::new(&bin);
        cmd.kill_on_drop(true)
            .env("PATH", &path)
            .envs(vault_envs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .current_dir(std::env::temp_dir());
        cmd
    };
    if refresh {
        let started = Instant::now();
        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            command().args(["usage", "invalidate"]).output(),
        )
        .await;
        crate::diagnostics::record_slow_phase("omp_usage_report", "refresh", started.elapsed());
    }

    let started = Instant::now();
    let output = tokio::time::timeout(
        Duration::from_secs(15),
        command().args(["usage", "--json"]).output(),
    )
    .await;
    crate::diagnostics::record_slow_phase("omp_usage_report", "cli", started.elapsed());
    let output = output
        .map_err(|_| "获取 OMP 配额超时".to_string())?
        .map_err(|e| format!("执行 omp usage 失败: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("omp usage 退出异常 ({}): {stderr}", output.status));
    }

    let started = Instant::now();
    let result =
        serde_json::from_slice(&output.stdout).map_err(|e| format!("解析 omp usage 输出失败: {e}"));
    crate::diagnostics::record_slow_phase("omp_usage_report", "parse", started.elapsed());
    result
}

/// Map an OMP `api` string to a workbench protocol. `None` = not a protocol
/// the workbench can talk to (OMP-proprietary such as `typesafe`/`devin`).
pub fn map_provider_api(api_str: &str) -> Option<ProviderApi> {
    let s = api_str.trim();
    let is = |names: &[&str]| names.iter().any(|n| s.eq_ignore_ascii_case(n));
    if is(&[
        "openai-completions",
        "openai_completions",
        "chat-completions",
    ]) {
        Some(ProviderApi::OpenaiCompletions)
    } else if is(&["openai-responses", "openai_responses", "responses"]) {
        Some(ProviderApi::OpenaiResponses)
    } else if is(&["anthropic", "anthropic-messages", "anthropic_messages"]) {
        Some(ProviderApi::Anthropic)
    } else if is(&["gemini", "google-generative-ai", "google_generative_ai"]) {
        Some(ProviderApi::Gemini)
    } else if is(&["ollama"]) {
        Some(ProviderApi::Ollama)
    } else {
        None
    }
}

/// Slug rule shared with the frontend (`sanitizeSlug` in `envparse.ts`): an id
/// made only of `[A-Za-z0-9_-]` (no leading/trailing `-`) is kept as is.
/// Otherwise every run of other chars becomes one `-`, edges are trimmed (empty →
/// `provider`) and `-<8-hex FNV-1a 32 of the UTF-8 id>` is appended, so two ids
/// that sanitize alike (`聪明 AI-散户` / `别的 AI`) never share a workbench record.
pub fn sanitize_slug(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    let mut in_bad_run = false;
    for c in id.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
            in_bad_run = false;
        } else if !in_bad_run {
            out.push('-');
            in_bad_run = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if !trimmed.is_empty() && trimmed == id {
        return id.to_string();
    }
    let base = if trimmed.is_empty() {
        "provider"
    } else {
        trimmed
    };
    let hash = id.bytes().fold(0x811c_9dc5_u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(0x0100_0193)
    });
    format!("{base}-{hash:08x}")
}

const MAX_ENV_FILE_BYTES: u64 = 256 * 1024;

/// Read a user-chosen `.env` file for the import dialog. Content is never logged.
#[tauri::command]
pub fn provider_read_env_file(path: String) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("请输入文件路径".to_string());
    }
    let expanded = if trimmed == "~" || trimmed.starts_with("~/") {
        let home = dirs::home_dir().ok_or_else(|| "无法确定用户主目录".to_string())?;
        home.join(trimmed.trim_start_matches('~').trim_start_matches('/'))
    } else {
        std::path::PathBuf::from(trimmed)
    };
    let meta = std::fs::metadata(&expanded)
        .map_err(|e| format!("无法读取 {}：{e}", expanded.display()))?;
    if !meta.is_file() {
        return Err(format!("{} 不是普通文件", expanded.display()));
    }
    if meta.len() > MAX_ENV_FILE_BYTES {
        return Err(format!(
            "文件过大（{} 字节），上限为 {} KiB",
            meta.len(),
            MAX_ENV_FILE_BYTES / 1024
        ));
    }
    let bytes =
        std::fs::read(&expanded).map_err(|e| format!("无法读取 {}：{e}", expanded.display()))?;
    String::from_utf8(bytes).map_err(|_| "文件不是有效的 UTF-8 文本".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usage_key(binary: &str) -> UsageReportKey {
        UsageReportKey {
            binary: binary.into(),
            agent: "profile".into(),
            inputs: [None; 5],
        }
    }

    #[tokio::test]
    async fn usage_reads_join_but_only_refreshes_can_satisfy_a_forced_refresh() {
        let gate = UsageReportGate::new(None);
        let read = cached_usage_report(&gate, usage_key("omp"), false, async {
            tokio::task::yield_now().await;
            Ok(json!(1))
        });
        let refresh = cached_usage_report(&gate, usage_key("omp"), true, async {
            tokio::task::yield_now().await;
            Ok(json!(2))
        });
        let duplicate = cached_usage_report(&gate, usage_key("omp"), true, async {
            panic!("concurrent refresh ran a second CLI")
        });
        let (a, b, c) = tokio::join!(biased; read, refresh, duplicate);
        assert_eq!(
            (a.unwrap(), b.unwrap(), c.unwrap()),
            (json!(1), json!(2), json!(2))
        );
        let cached = cached_usage_report(&gate, usage_key("omp"), false, async {
            panic!("a recent refreshed report was discarded")
        });
        assert_eq!(cached.await.unwrap(), json!(2));
        let different =
            cached_usage_report(&gate, usage_key("other-omp"), false, async { Ok(json!(3)) });
        assert_eq!(different.await.unwrap(), json!(3));
    }

    #[tokio::test]
    async fn failed_usage_refresh_does_not_mask_retry_with_an_old_report() {
        let gate = UsageReportGate::new(None);
        cached_usage_report(&gate, usage_key("omp"), false, async { Ok(json!(1)) })
            .await
            .unwrap();
        let err = cached_usage_report(&gate, usage_key("omp"), true, async {
            Err("offline".to_owned())
        });
        assert_eq!(err.await.unwrap_err(), "offline");
        let retry = cached_usage_report(&gate, usage_key("omp"), false, async { Ok(json!(2)) });
        assert_eq!(retry.await.unwrap(), json!(2));
    }

    #[test]
    fn count_models_reads_data_and_models_arrays() {
        assert_eq!(
            count_models(
                r#"{"data":[{"id":"a"},{"id":"b"}]}"#,
                ProviderApi::OpenaiCompletions
            ),
            Some(2)
        );
        assert_eq!(
            count_models(r#"{"models":[{"name":"m"}]}"#, ProviderApi::Ollama),
            Some(1)
        );
        assert_eq!(count_models("not json", ProviderApi::Gemini), None);
    }

    #[test]
    fn test_map_provider_api_table() {
        use ProviderApi::*;
        for (s, want) in [
            ("openai-completions", OpenaiCompletions),
            ("openai_completions", OpenaiCompletions),
            ("chat-completions", OpenaiCompletions),
            ("openai-responses", OpenaiResponses),
            ("openai_responses", OpenaiResponses),
            ("responses", OpenaiResponses),
            ("anthropic", Anthropic),
            ("anthropic-messages", Anthropic),
            ("gemini", Gemini),
            ("google-generative-ai", Gemini),
            ("ollama", Ollama),
        ] {
            assert_eq!(map_provider_api(s), Some(want), "{s}");
        }
        assert_eq!(map_provider_api("unknown-custom-api"), None);
        assert_eq!(map_provider_api("typesafe"), None);
    }

    #[test]
    fn sanitize_slug_rule() {
        assert_eq!(sanitize_slug("zhipu-coding-plan"), "zhipu-coding-plan");
        assert_eq!(sanitize_slug("a__b"), "a__b");
        // Same vectors as `sanitizeSlug` in envparse.test.ts.
        assert_eq!(sanitize_slug("CTAI-luna+plus"), "CTAI-luna-plus-cb5cc89e");
        assert_eq!(sanitize_slug("a  +  b"), "a-b-a1a5485d");
        assert_eq!(sanitize_slug("聪明 AI-散户"), "AI-5d1cd3b8");
        assert_eq!(sanitize_slug("别的 AI"), "AI-6910b992");
        assert_eq!(sanitize_slug("聪明"), "provider-1d828678");
        assert_eq!(sanitize_slug(""), "provider-811c9dc5");
    }

    #[test]
    fn read_env_file_validates() {
        let dir = std::env::temp_dir().join(format!("ompws-envfile-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.env");
        std::fs::write(&f, "A=1\n").unwrap();
        assert_eq!(
            provider_read_env_file(f.to_string_lossy().to_string()).unwrap(),
            "A=1\n"
        );
        assert!(provider_read_env_file(dir.to_string_lossy().to_string()).is_err());
        assert!(provider_read_env_file(dir.join("nope").to_string_lossy().to_string()).is_err());
        let big = dir.join("big.env");
        std::fs::write(&big, vec![b'a'; 256 * 1024 + 1]).unwrap();
        assert!(provider_read_env_file(big.to_string_lossy().to_string()).is_err());
        let bin = dir.join("bin.env");
        std::fs::write(&bin, [0xff, 0xfe]).unwrap();
        assert!(provider_read_env_file(bin.to_string_lossy().to_string()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_model_probe_request_construction() {
        let client = reqwest::Client::builder().build().unwrap();

        // OpenaiCompletions
        let req = model_probe_request(
            &client,
            ProviderApi::OpenaiCompletions,
            "https://api.openai.com/v1",
            "gpt-4o",
            Some("sk-openai-secret"),
            None,
        )
        .build()
        .unwrap();
        assert_eq!(
            req.url().as_str(),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(req.method(), reqwest::Method::POST);
        assert_eq!(
            req.headers()
                .get("authorization")
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer sk-openai-secret"
        );
        let body: serde_json::Value =
            serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["model"], "gpt-4o");
        assert_eq!(body["max_tokens"], 1);
        assert_eq!(body["messages"][0]["content"], "hi");

        // OpenaiResponses
        let req = model_probe_request(
            &client,
            ProviderApi::OpenaiResponses,
            "https://api.openai.com/v1",
            "gpt-4o",
            Some("sk-resp-secret"),
            None,
        )
        .build()
        .unwrap();
        assert_eq!(req.url().as_str(), "https://api.openai.com/v1/responses");
        assert_eq!(
            req.headers()
                .get("authorization")
                .unwrap()
                .to_str()
                .unwrap(),
            "Bearer sk-resp-secret"
        );
        let body: serde_json::Value =
            serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["model"], "gpt-4o");
        assert_eq!(body["input"], "hi");
        assert_eq!(body["max_output_tokens"], 16);

        // Anthropic
        let req = model_probe_request(
            &client,
            ProviderApi::Anthropic,
            "https://api.anthropic.com",
            "claude-3-5-sonnet",
            Some("sk-ant-secret"),
            None,
        )
        .build()
        .unwrap();
        assert_eq!(req.url().as_str(), "https://api.anthropic.com/v1/messages");
        assert_eq!(
            req.headers().get("x-api-key").unwrap().to_str().unwrap(),
            "sk-ant-secret"
        );
        assert_eq!(
            req.headers()
                .get("anthropic-version")
                .unwrap()
                .to_str()
                .unwrap(),
            "2023-06-01"
        );
        let body: serde_json::Value =
            serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["model"], "claude-3-5-sonnet");
        assert_eq!(body["max_tokens"], 1);

        // Gemini
        let req = model_probe_request(
            &client,
            ProviderApi::Gemini,
            "https://generativelanguage.googleapis.com",
            "gemini-1.5-flash",
            Some("gemini-secret-key"),
            None,
        )
        .build()
        .unwrap();
        assert_eq!(
            req.url().as_str(),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent"
        );
        assert_eq!(
            req.headers()
                .get("x-goog-api-key")
                .unwrap()
                .to_str()
                .unwrap(),
            "gemini-secret-key"
        );
        let body: serde_json::Value =
            serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["contents"][0]["parts"][0]["text"], "hi");

        // Ollama
        let req = model_probe_request(
            &client,
            ProviderApi::Ollama,
            "http://localhost:11434",
            "llama3.2",
            None,
            None,
        )
        .build()
        .unwrap();
        assert_eq!(req.url().as_str(), "http://localhost:11434/api/generate");
        let body: serde_json::Value =
            serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["model"], "llama3.2");
        assert_eq!(body["prompt"], "hi");
        assert_eq!(body["stream"], false);
        assert_eq!(body["options"]["num_predict"], 8);
    }

    #[test]
    fn image_probe_uses_text_transport_without_leaking_the_pixel_code() {
        let client = reqwest::Client::new();
        let code = "01234567";
        let png = encode_image_probe(code).unwrap();
        let decoded = image::load_from_memory(&STANDARD.decode(&png).unwrap())
            .unwrap()
            .into_luma8();
        // Top row of the leading zero and a row of the final seven.
        let top_row = [20, 28, 36, 44, 52].map(|x| decoded.get_pixel(x, 20).0[0]);
        assert_eq!(top_row, [255, 0, 0, 0, 255]);
        assert_eq!(decoded.get_pixel(412, 20).0[0], 0);
        assert_eq!(decoded.get_pixel(412, 60).0[0], 255);
        assert_eq!(decoded.get_pixel(420, 60).0[0], 0);

        let data_url = format!("data:image/png;base64,{png}");
        let cases = [
            (
                ProviderApi::OpenaiCompletions,
                "/messages/0/content/1/image_url/url",
                data_url.as_str(),
            ),
            (
                ProviderApi::OpenaiResponses,
                "/input/0/content/1/image_url",
                data_url.as_str(),
            ),
            (
                ProviderApi::Anthropic,
                "/messages/0/content/1/source/data",
                png.as_str(),
            ),
            (
                ProviderApi::Gemini,
                "/contents/0/parts/1/inlineData/data",
                png.as_str(),
            ),
            (ProviderApi::Ollama, "/images/0", png.as_str()),
        ];
        for (api, image_path, expected_image) in cases {
            let base = "https://relay.invalid/upstream";
            let key = (api != ProviderApi::Ollama).then_some("synthetic-test-key");
            let text = model_probe_request(&client, api, base, "model-abc", key, None)
                .build()
                .unwrap();
            let vision = model_probe_request(&client, api, base, "model-abc", key, Some(&png))
                .build()
                .unwrap();
            assert_eq!(vision.url(), text.url(), "{api:?}");
            assert_eq!(vision.headers(), text.headers(), "{api:?}");
            let mut body: Value =
                serde_json::from_slice(vision.body().unwrap().as_bytes().unwrap()).unwrap();
            let transmitted_image = body.pointer_mut(image_path).unwrap().take();
            assert_eq!(transmitted_image, expected_image, "{api:?}");
            assert!(!body.to_string().contains(code), "{api:?}");
        }
    }

    #[test]
    fn image_probe_requires_the_exact_answer_from_public_reply_text() {
        use reqwest::StatusCode;
        use ImageInputProbeVerdict::{Inconclusive, Supported};

        let code = "01234567";
        let check = |api, body: Value| {
            image_probe_verdict(api, StatusCode::OK, &body.to_string(), code, None).unwrap()
        };
        for (api, body) in [
            (
                ProviderApi::OpenaiCompletions,
                json!({"choices": [{"message": {"content": format!(" {code}\n")}}]}),
            ),
            (
                ProviderApi::OpenaiResponses,
                json!({"output": [
                    {"type": "reasoning", "summary": [{"text": "guess"}]},
                    {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": code}]}
                ]}),
            ),
            (
                ProviderApi::Anthropic,
                json!({"content": [{"type": "text", "text": code}]}),
            ),
            (
                ProviderApi::Gemini,
                json!({"candidates": [{"content": {"parts": [
                    {"thought": true, "text": "guess"}, {"text": code}
                ]}}]}),
            ),
            (ProviderApi::Ollama, json!({"response": code})),
        ] {
            assert_eq!(check(api, body), Supported, "{api:?}");
        }
        for (api, body) in [
            (
                ProviderApi::Ollama,
                json!({"response": format!("00000000 or {code}")}),
            ),
            (ProviderApi::Ollama, json!({"response": "1234567"})),
            (
                ProviderApi::OpenaiCompletions,
                json!({"choices": [{"message": {"reasoning_content": code}}]}),
            ),
            (
                ProviderApi::OpenaiResponses,
                json!({"output": [{"type": "message", "role": "user", "content": [{"type": "output_text", "text": code}]}]}),
            ),
            (
                ProviderApi::Anthropic,
                json!({"content": [{"type": "text", "text": "00000000"}, {"type": "text", "text": code}]}),
            ),
            (
                ProviderApi::Gemini,
                json!({"candidates": [{"content": {"parts": [{"thought": true, "text": code}]}}]}),
            ),
        ] {
            assert_eq!(check(api, body), Inconclusive, "{api:?}");
        }
        assert_eq!(
            image_probe_verdict(
                ProviderApi::Ollama,
                StatusCode::OK,
                "<html>relay error</html>",
                code,
                None,
            )
            .unwrap(),
            Inconclusive,
        );
    }

    #[test]
    fn image_probe_propagates_api_errors_without_leaking_credentials() {
        use reqwest::StatusCode;

        let key = "synthetic-test-key";
        let code = "01234567";
        let body = json!({"error": {"message": format!("Image input rejected for {key}")}, "response": code});
        for status in [StatusCode::BAD_REQUEST, StatusCode::OK] {
            let err = image_probe_verdict(
                ProviderApi::Ollama,
                status,
                &body.to_string(),
                code,
                Some(key),
            )
            .unwrap_err();
            assert!(err.contains("Image input rejected for [REDACTED]"));
            assert!(!err.contains(key));
        }
    }

    #[test]
    fn image_probe_cache_never_uses_another_models_endpoint() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE model_cache (provider_id TEXT, models TEXT)",
            [],
        )
        .unwrap();
        for (provider, models) in [
            (
                "relay",
                json!([
                    {"id": "other", "baseUrl": "https://wrong.invalid/v1", "api": "openai-completions"},
                    {"id": "shared-model", "baseUrl": "https://right.invalid/v1", "api": "openai-responses"}
                ]),
            ),
            (
                "another-relay",
                json!([
                    {"id": "shared-model", "baseUrl": "https://different.invalid/v1", "api": "anthropic"}
                ]),
            ),
        ] {
            conn.execute(
                "INSERT INTO model_cache VALUES (?1, ?2)",
                [provider, &models.to_string()],
            )
            .unwrap();
        }
        assert_eq!(
            cached_model_probe_route(&conn, "relay", "shared-model"),
            Some((
                Some("https://right.invalid/v1".into()),
                Some("openai-responses".into()),
            )),
        );
        assert_eq!(cached_model_probe_route(&conn, "relay", "missing"), None);
    }

    #[test]
    fn test_sanitize_error_detail() {
        let status = reqwest::StatusCode::UNAUTHORIZED;
        let secret = "super-secret-key-12345";
        let raw = format!("Error: invalid key '{secret}' was provided by client");
        let sanitized = sanitize_error_detail(status, &raw, Some(secret));
        assert!(!sanitized.contains(secret));
        assert!(sanitized.contains("[REDACTED]"));
        assert!(sanitized.starts_with("HTTP 401 Unauthorized"));

        // Limit first 200 chars
        let long_body = "x".repeat(500);
        let detail = sanitize_error_detail(reqwest::StatusCode::BAD_REQUEST, &long_body, None);
        assert!(detail.len() <= 230); // "HTTP 400 Bad Request: " + 200 chars
    }

    #[tokio::test]
    async fn probe_does_not_follow_redirects_with_credentials() {
        use axum::{response::Redirect, routing::get, Router};
        use std::future::IntoFuture;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let hits = Arc::new(AtomicUsize::new(0));
        let target_hits = hits.clone();
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!("http://{}/models", target.local_addr().unwrap());
        let target_task = tokio::spawn(
            axum::serve(
                target,
                Router::new().route(
                    "/models",
                    get(move || async move {
                        target_hits.fetch_add(1, Ordering::SeqCst);
                        "{}"
                    }),
                ),
            )
            .into_future(),
        );
        let source = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", source.local_addr().unwrap());
        let source_task = tokio::spawn(
            axum::serve(
                source,
                Router::new().route(
                    "/v1beta/models",
                    get(move || async move { Redirect::temporary(&location) }),
                ),
            )
            .into_future(),
        );
        let result = test_endpoint(&base, ProviderApi::Gemini, Some("secret-test-key"))
            .await
            .unwrap();
        target_task.abort();
        source_task.abort();
        assert!(!result.ok);
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert!(!result.detail.contains("secret-test-key"));
    }

    #[test]
    fn list_models_url_per_protocol() {
        let client = reqwest::Client::new();
        let url = |base: &str, api| {
            list_models_request(&client, base, api, None)
                .build()
                .unwrap()
                .url()
                .to_string()
        };
        use ProviderApi::*;
        assert_eq!(
            url("https://a.dev/v1/", OpenaiCompletions),
            "https://a.dev/v1/models"
        );
        assert_eq!(url("https://a.dev", Anthropic), "https://a.dev/v1/models");
        assert_eq!(
            url("https://a.dev/v1", Anthropic),
            "https://a.dev/v1/models"
        );
        assert_eq!(url("https://g.dev", Gemini), "https://g.dev/v1beta/models");
        assert_eq!(
            url("https://g.dev/v1beta", Gemini),
            "https://g.dev/v1beta/models"
        );
        assert_eq!(url("http://l:11434", Ollama), "http://l:11434/api/tags");
    }
    #[test]
    fn probe_detects_empty_and_error_200_bodies() {
        use ProviderApi::*;
        // Empty completion: stop with no content and 0 tokens.
        assert_eq!(
            probe_body_verdict(
                OpenaiCompletions,
                r#"{"choices":[{"message":{"role":"assistant","content":""},"finish_reason":"stop"}],"usage":{"completion_tokens":0}}"#
            ),
            ProbeVerdict::Empty
        );
        assert_eq!(
            probe_body_verdict(OpenaiCompletions, r#"{"choices":[]}"#),
            ProbeVerdict::Empty
        );
        // 200 carrying an upstream error.
        assert_eq!(
            probe_body_verdict(OpenaiCompletions, r#"{"error":{"message":"no channel"}}"#),
            ProbeVerdict::Empty
        );
        assert_eq!(
            probe_body_verdict(Anthropic, r#"{"content":[],"usage":{"output_tokens":0}}"#),
            ProbeVerdict::Empty
        );
        assert_eq!(
            probe_body_verdict(Gemini, r#"{"candidates":[]}"#),
            ProbeVerdict::Empty
        );
        assert_eq!(
            probe_body_verdict(
                OpenaiResponses,
                r#"{"output":[],"usage":{"output_tokens":0}}"#
            ),
            ProbeVerdict::Empty
        );
    }

    #[test]
    fn probe_accepts_content_reasoning_and_tool_calls() {
        use ProviderApi::*;
        assert_eq!(
            probe_body_verdict(
                OpenaiCompletions,
                r#"{"choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]}"#
            ),
            ProbeVerdict::Ok
        );
        assert_eq!(
            probe_body_verdict(
                OpenaiCompletions,
                r#"{"choices":[{"message":{"content":"","reasoning_content":"thinking"},"finish_reason":"length"}]}"#
            ),
            ProbeVerdict::Ok
        );
        assert_eq!(
            probe_body_verdict(
                OpenaiCompletions,
                r#"{"choices":[{"message":{"content":null,"tool_calls":[{"id":"1"}]},"finish_reason":"tool_calls"}]}"#
            ),
            ProbeVerdict::Ok
        );
        // max_tokens=1 truncation with a real token is still a live upstream.
        assert_eq!(
            probe_body_verdict(
                OpenaiCompletions,
                r#"{"choices":[{"message":{"content":""},"finish_reason":"length"}],"usage":{"completion_tokens":1}}"#
            ),
            ProbeVerdict::Ok
        );
        assert_eq!(
            probe_body_verdict(
                Anthropic,
                r#"{"content":[{"type":"text","text":"h"}],"usage":{"output_tokens":1}}"#
            ),
            ProbeVerdict::Ok
        );
        assert_eq!(
            probe_body_verdict(
                Gemini,
                r#"{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}"#
            ),
            ProbeVerdict::Ok
        );
        // Non-JSON body: cannot prove emptiness.
        assert_eq!(
            probe_body_verdict(OpenaiCompletions, "ok"),
            ProbeVerdict::Malformed
        );
        assert_eq!(
            probe_body_verdict(
                OpenaiCompletions,
                "<html><body>502 Bad Gateway</body></html>"
            ),
            ProbeVerdict::Malformed
        );
        assert_eq!(
            probe_body_verdict(Anthropic, r#"{"id":"x"}"#),
            ProbeVerdict::Malformed
        );
    }

    #[test]
    fn discovered_kind_prefers_provider_metadata() {
        let v = |s: &str| serde_json::from_str::<serde_json::Value>(s).unwrap();
        assert_eq!(
            discovered_kind(&v(r#"{"supportedGenerationMethods":["embedContent"]}"#)).as_deref(),
            Some("other")
        );
        assert_eq!(
            discovered_kind(&v(r#"{"supportedGenerationMethods":["generateContent"]}"#)).as_deref(),
            Some("chat")
        );
        assert_eq!(
            discovered_kind(&v(r#"{"architecture":{"output_modalities":["image"]}}"#)).as_deref(),
            Some("other")
        );
        assert_eq!(
            discovered_kind(&v(
                r#"{"architecture":{"output_modalities":["text","image"]}}"#
            ))
            .as_deref(),
            Some("chat")
        );
        assert_eq!(
            discovered_kind(&v(r#"{"type":"rerank"}"#)).as_deref(),
            Some("other")
        );
        assert_eq!(discovered_kind(&v(r#"{"id":"x"}"#)), None);
    }

    #[test]
    fn discovered_input_preserves_advertised_modalities_without_guessing() {
        use serde_json::json;
        assert_eq!(
            discovered_input(&json!({
                "architecture": {"input_modalities": ["text", "image", "file", "image"]}
            })),
            Some(vec!["text".into(), "image".into()])
        );
        assert_eq!(
            discovered_input(&json!({"input": ["text", "audio"]})),
            Some(vec!["text".into(), "audio".into()])
        );
        for item in [
            json!({"id": "vision", "architecture": {"output_modalities": ["image"]}}),
            json!({"input_modalities": ["video"]}),
            json!({"input_modalities": ["text", null]}),
            json!({"input_modalities": []}),
        ] {
            assert_eq!(discovered_input(&item), None);
        }
    }

    #[test]
    fn explicit_fetch_key_takes_precedence_over_environment_and_storage() {
        assert_eq!(
            resolve_fetch_key(
                "https://api.example.com/v1",
                Some("  fetch-only-key \n"),
                Some("PROVIDER_API_KEY"),
                Some("provider"),
                |_| panic!("environment lookup should not run"),
                |_| panic!("stored lookup should not run"),
            )
            .as_deref(),
            Some("fetch-only-key")
        );
    }

    #[test]
    fn fetch_key_uses_the_named_environment_variable_when_no_explicit_key_is_given() {
        for api_key in [None, Some(" \n")] {
            assert_eq!(
                resolve_fetch_key(
                    "https://api.example.com/v1",
                    api_key,
                    Some("  PROVIDER_API_KEY \n"),
                    Some("provider"),
                    |name| (name == "PROVIDER_API_KEY").then(|| "env-key".to_owned()),
                    |_| panic!("stored lookup should not run"),
                )
                .as_deref(),
                Some("env-key")
            );
        }
    }

    #[test]
    fn invalid_fetch_env_names_are_not_looked_up() {
        for name in [" ", "provider_api_key", "PROVIDER-API-KEY", "1_API_KEY"] {
            assert_eq!(
                resolve_fetch_key(
                    "https://api.example.com/v1",
                    None,
                    Some(name),
                    None,
                    |_| panic!("invalid environment name: {name:?}"),
                    |_| panic!("no stored provider ID was given"),
                ),
                None
            );
        }
    }

    #[test]
    fn stored_fetch_key_is_never_sent_to_a_different_base_url() {
        let resolve = |base_url| {
            resolve_fetch_key(
                base_url,
                None,
                Some("UNSET_PROVIDER_API_KEY"),
                Some("provider"),
                |_| None,
                |id| {
                    (id == "provider").then(|| Target {
                        base_url: "https://API.EXAMPLE.COM:443/v1".to_owned(),
                        api: ProviderApi::OpenaiCompletions,
                        key: Some("stored-key".to_owned()),
                    })
                },
            )
        };
        assert_eq!(
            resolve("https://api.example.com/v1/").as_deref(),
            Some("stored-key")
        );
        for other in [
            "https://evil.example.com/v1",
            "http://api.example.com/v1",
            "https://api.example.com:8443/v1",
            "https://api.example.com/v2",
        ] {
            assert_eq!(resolve(other), None, "{other}");
        }
    }

    #[test]
    fn draft_probe_resolves_explicit_key_env_var_and_stored_key_safely() {
        let draft = ProviderProbeDraft {
            base_url: "https://api.example.com/v1".to_string(),
            api: "openai-completions".to_string(),
            api_key: Some("sk-draft".to_string()),
            env_var: Some("SUBQ_API_KEY".to_string()),
            auth_none: false,
        };
        let target = resolve_draft_probe_target(
            "",
            &draft,
            |_| panic!("env should not run when explicit key is set"),
            |_| panic!("stored lookup should not run"),
        )
        .unwrap();
        assert_eq!(target.key.as_deref(), Some("sk-draft"));
        assert_eq!(target.api, ProviderApi::OpenaiCompletions);

        // Env var resolution for unsaved new provider
        let env_draft = ProviderProbeDraft {
            base_url: "https://api.example.com/v1".to_string(),
            api: "anthropic".to_string(),
            api_key: None,
            env_var: Some("SUBQ_API_KEY".to_string()),
            auth_none: false,
        };
        let target = resolve_draft_probe_target(
            "",
            &env_draft,
            |name| (name == "SUBQ_API_KEY").then(|| "sk-vault".to_string()),
            |_| None,
        )
        .unwrap();
        assert_eq!(target.key.as_deref(), Some("sk-vault"));
        assert_eq!(target.api, ProviderApi::Anthropic);

        // Editing existing provider reuses stored key only for matching base URL
        let edit_draft = ProviderProbeDraft {
            base_url: "https://api.example.com/v1/".to_string(),
            api: "openai-responses".to_string(),
            api_key: None,
            env_var: None,
            auth_none: false,
        };
        let stored = |pid: &str| {
            (pid == "subq").then(|| Target {
                base_url: "https://api.example.com/v1".to_string(),
                api: ProviderApi::OpenaiCompletions,
                key: Some("sk-saved".to_string()),
            })
        };
        let target = resolve_draft_probe_target("subq", &edit_draft, |_| None, stored).unwrap();
        assert_eq!(target.key.as_deref(), Some("sk-saved"));
        assert_eq!(target.api, ProviderApi::OpenaiResponses);

        // Changed base URL without a new key must NOT reuse stored key
        let moved_draft = ProviderProbeDraft {
            base_url: "https://other.example.com/v1".to_string(),
            ..edit_draft.clone()
        };
        let blocked = resolve_draft_probe_target("subq", &moved_draft, |_| None, stored)
            .err()
            .unwrap();
        assert!(!blocked.ok);
        assert!(blocked.detail.contains("密钥"));

        // auth_none and Ollama work without a key
        let none_draft = ProviderProbeDraft {
            base_url: "http://127.0.0.1:8000/v1".to_string(),
            api: "openai-completions".to_string(),
            api_key: None,
            env_var: None,
            auth_none: true,
        };
        let target = resolve_draft_probe_target("", &none_draft, |_| None, |_| None).unwrap();
        assert_eq!(target.key, None);

        let ollama_draft = ProviderProbeDraft {
            base_url: "http://127.0.0.1:11434".to_string(),
            api: "ollama".to_string(),
            api_key: None,
            env_var: None,
            auth_none: false,
        };
        let target = resolve_draft_probe_target("", &ollama_draft, |_| None, |_| None).unwrap();
        assert_eq!(target.api, ProviderApi::Ollama);
        assert_eq!(target.key, None);

        // Empty URL and unsupported API are blocked
        let empty_url = ProviderProbeDraft {
            base_url: "   ".to_string(),
            ..none_draft.clone()
        };
        assert!(resolve_draft_probe_target("", &empty_url, |_| None, |_| None).is_err());

        let bad_api = ProviderProbeDraft {
            api: "typesafe".to_string(),
            ..none_draft
        };
        assert!(resolve_draft_probe_target("", &bad_api, |_| None, |_| None).is_err());
    }

    #[test]
    fn vault_env_transaction_writes_rolls_back_renames_and_cleans_up() {
        use std::cell::RefCell;
        use std::collections::HashMap;

        struct FakeVault(RefCell<HashMap<String, String>>);
        impl VaultEnvStore for FakeVault {
            fn contains(&self, name: &str) -> bool {
                self.0.borrow().contains_key(name)
            }
            fn read(&self, name: &str) -> Result<Option<String>, String> {
                Ok(self.0.borrow().get(name).cloned())
            }
            fn write(&self, name: &str, secret: &str) -> Result<(), String> {
                self.0
                    .borrow_mut()
                    .insert(name.to_string(), secret.to_string());
                Ok(())
            }
            fn remove(&self, name: &str) -> Result<(), String> {
                self.0.borrow_mut().remove(name);
                Ok(())
            }
        }

        let store = FakeVault(RefCell::new(HashMap::new()));

        // 1. Write new env var secret
        run_with_vault_env(
            &store,
            None,
            Some("SUBQ_API_KEY".to_string()),
            Some("sk-initial"),
            || Ok(()),
            |_| false,
        )
        .unwrap();
        assert_eq!(
            store.read("SUBQ_API_KEY").unwrap().as_deref(),
            Some("sk-initial")
        );

        // 2. Rollback restores previous value on models.yml failure
        let err = run_with_vault_env(
            &store,
            Some("SUBQ_API_KEY".to_string()),
            Some("SUBQ_API_KEY".to_string()),
            Some("sk-bad-update"),
            || Err::<(), String>("disk error".to_string()),
            |_| false,
        );
        assert!(err.is_err());
        assert_eq!(
            store.read("SUBQ_API_KEY").unwrap().as_deref(),
            Some("sk-initial")
        );

        // 3. Rename env var without typing a new secret copies secret & cleans up old if unused
        run_with_vault_env(
            &store,
            Some("SUBQ_API_KEY".to_string()),
            Some("RENAMED_KEY".to_string()),
            None,
            || Ok(()),
            |_| false,
        )
        .unwrap();
        assert_eq!(
            store.read("RENAMED_KEY").unwrap().as_deref(),
            Some("sk-initial")
        );
        assert_eq!(store.read("SUBQ_API_KEY").unwrap(), None);

        // 4. Switching away keeps old var if another provider still references it
        run_with_vault_env(
            &store,
            Some("RENAMED_KEY".to_string()),
            None,
            None,
            || Ok(()),
            |var| var == "RENAMED_KEY",
        )
        .unwrap();
        assert_eq!(
            store.read("RENAMED_KEY").unwrap().as_deref(),
            Some("sk-initial")
        );

        // 5. Switching away removes old var when no provider references it
        run_with_vault_env(
            &store,
            Some("RENAMED_KEY".to_string()),
            None,
            None,
            || Ok(()),
            |_| false,
        )
        .unwrap();
        assert_eq!(store.read("RENAMED_KEY").unwrap(), None);
    }
}

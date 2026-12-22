//! Settings persistence, serialization, and validation.
//!
//! Enforces thread-safe, serialized settings updates and pure validation
//! before persisting to SQLite and updating in-memory AppState.

use std::path::Path;
use std::str::FromStr;
use std::time::Duration;
use tokio::sync::Mutex;

use serde::{Deserialize, Deserializer, Serialize};

use crate::contracts::{AutomationOverlapPolicy, ScheduleResultMode, Settings};
use crate::db;
use crate::state::AppState;
use tauri::Manager as _;
use tauri_plugin_global_shortcut::Shortcut;

/// Process-local async lock serializing full validate -> persist -> memory-update cycles.
/// Avoids holding parking_lot synchronization guards across asynchronous await points.
static SAVE_LOCK: Mutex<()> = Mutex::const_new(());

/// Single-flight async lock serializing LaunchAgent reconciliation through completion.
static LAUNCH_AGENT_SYNC_LOCK: Mutex<()> = Mutex::const_new(());

/// Validates settings and persists them atomically to both the database and in-memory state.
///
/// Execution is serialized using a process-local async mutex. On validation or persistence failure,
/// the database and in-memory state remain unmutated.
pub async fn save(state: &AppState, settings: Settings) -> Result<Settings, String> {
    let _guard = SAVE_LOCK.lock().await;
    apply_locked(state, settings)
}

/// Atomically updates only the `mobile_enabled` setting using the shared `SAVE_LOCK`.
///
/// Clones the current in-memory settings under the lock, sets `mobile_enabled`,
/// and executes the serialized validate -> persist -> memory-update cycle.
pub async fn set_mobile_enabled(state: &AppState, enabled: bool) -> Result<(), String> {
    let _guard = SAVE_LOCK.lock().await;

    let mut settings = state.settings.read().clone();
    settings.mobile_enabled = enabled;
    apply_locked(state, settings)?;

    Ok(())
}

/// Atomically updates only the `mobile_ipv6_enabled` setting using the shared `SAVE_LOCK`.
pub async fn set_mobile_ipv6_enabled(state: &AppState, enabled: bool) -> Result<(), String> {
    let _guard = SAVE_LOCK.lock().await;

    let mut settings = state.settings.read().clone();
    settings.mobile_ipv6_enabled = enabled;
    apply_locked(state, settings)?;

    Ok(())
}

/// Atomically updates only `default_approval_mode` (validated by [`validate`]).
pub async fn set_default_approval_mode(state: &AppState, mode: &str) -> Result<(), String> {
    let _guard = SAVE_LOCK.lock().await;

    let mut settings = state.settings.read().clone();
    settings.default_approval_mode = mode.to_string();
    apply_locked(state, settings)?;

    Ok(())
}

/// Phone edits share the full-settings writer's lock and preserve every other key.
pub async fn set_automation_overlap_policy(
    state: &AppState,
    policy: crate::contracts::AutomationOverlapPolicy,
) -> Result<(), String> {
    let _guard = SAVE_LOCK.lock().await;
    let mut settings = state.settings.read().clone();
    settings.automation_overlap_policy = policy;
    apply_locked(state, settings)?;
    Ok(())
}

/// Deserialize an optional patch field distinguishing absent (`None`) from explicit `null` (`Some(None)`).
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Ok(Some(Option::<T>::deserialize(deserializer)?))
}

fn normalize_optional_trimmed(raw: Option<String>) -> Option<String> {
    raw.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn normalize_optional_template(raw: Option<String>) -> Option<String> {
    raw.filter(|s| !s.trim().is_empty())
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSettingsPatch {
    pub automation_background_enabled: Option<bool>,
    pub automation_overlap_policy: Option<AutomationOverlapPolicy>,
    pub automation_default_result_mode: Option<ScheduleResultMode>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub automation_default_model: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub automation_default_thinking: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub automation_prompt_mock_test: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub automation_prompt_real_once_test: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub automation_prompt_real_loop_test: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub automation_prompt_adjust: Option<Option<String>>,
}

/// Apply a partial automation settings patch in memory; returns whether
/// `automation_background_enabled` changed.
pub fn apply_automation_patch(settings: &mut Settings, patch: AutomationSettingsPatch) -> bool {
    let prev_bg = settings.automation_background_enabled;
    if let Some(bg) = patch.automation_background_enabled {
        settings.automation_background_enabled = bg;
    }
    if let Some(policy) = patch.automation_overlap_policy {
        settings.automation_overlap_policy = policy;
    }
    if let Some(mode) = patch.automation_default_result_mode {
        settings.automation_default_result_mode = mode;
    }
    if let Some(model) = patch.automation_default_model {
        settings.automation_default_model = normalize_optional_trimmed(model);
    }
    if let Some(thinking) = patch.automation_default_thinking {
        settings.automation_default_thinking =
            normalize_optional_trimmed(thinking).map(|t| t.to_ascii_lowercase());
    }
    if let Some(v) = patch.automation_prompt_mock_test {
        settings.automation_prompt_mock_test = normalize_optional_template(v);
    }
    if let Some(v) = patch.automation_prompt_real_once_test {
        settings.automation_prompt_real_once_test = normalize_optional_template(v);
    }
    if let Some(v) = patch.automation_prompt_real_loop_test {
        settings.automation_prompt_real_loop_test = normalize_optional_template(v);
    }
    if let Some(v) = patch.automation_prompt_adjust {
        settings.automation_prompt_adjust = normalize_optional_template(v);
    }
    settings.automation_background_enabled != prev_bg
}
/// Apply an automation settings patch to explicit DB and memory stores under `SAVE_LOCK`.
pub(crate) async fn update_automation_in_stores(
    db_lock: &parking_lot::Mutex<rusqlite::Connection>,
    mem_lock: &parking_lot::RwLock<Settings>,
    patch: AutomationSettingsPatch,
) -> Result<(Settings, bool), String> {
    let _guard = SAVE_LOCK.lock().await;
    let mut settings = mem_lock.read().clone();
    let bg_changed = apply_automation_patch(&mut settings, patch);
    let saved = apply_to_stores(db_lock, mem_lock, settings)?;
    Ok((saved, bg_changed))
}

/// Atomically update any subset of the 9 global automation settings using `SAVE_LOCK`,
/// then serialize LaunchAgent reconciliation through completion when `automation_background_enabled` changed.
pub async fn update_automation_settings(
    state: &AppState,
    patch: AutomationSettingsPatch,
) -> Result<Settings, String> {
    let (saved, bg_changed) =
        update_automation_in_stores(&state.db, &state.settings, patch).await?;
    if bg_changed {
        reconcile_launch_agent(state).await;
    }
    Ok(saved)
}

fn automation_settings_changed(prev: &Settings, next: &Settings) -> bool {
    prev.automation_background_enabled != next.automation_background_enabled
        || prev.automation_overlap_policy != next.automation_overlap_policy
        || prev.automation_default_result_mode != next.automation_default_result_mode
        || prev.automation_default_model != next.automation_default_model
        || prev.automation_default_thinking != next.automation_default_thinking
        || prev.automation_prompt_mock_test != next.automation_prompt_mock_test
        || prev.automation_prompt_real_once_test != next.automation_prompt_real_once_test
        || prev.automation_prompt_real_loop_test != next.automation_prompt_real_loop_test
        || prev.automation_prompt_adjust != next.automation_prompt_adjust
}

fn merge_settings_patch(current: &Settings, patch: serde_json::Value) -> Result<Settings, String> {
    let patch_obj = patch
        .as_object()
        .ok_or_else(|| "设置补丁必须是 JSON 对象".to_string())?;
    let mut base_val =
        serde_json::to_value(current).map_err(|e| format!("序列化当前设置失败：{e}"))?;
    let base_map = base_val
        .as_object_mut()
        .ok_or_else(|| "当前设置不是 JSON 对象".to_string())?;
    for (key, value) in patch_obj {
        if !base_map.contains_key(key) {
            return Err(format!("未知的设置项：{key}"));
        }
        base_map.insert(key.clone(), value.clone());
    }
    serde_json::from_value(base_val).map_err(|e| format!("解析设置补丁失败：{e}"))
}

/// Atomically merge a partial JSON patch onto the current settings under `SAVE_LOCK`.
pub(crate) async fn patch_in_stores(
    db_lock: &parking_lot::Mutex<rusqlite::Connection>,
    mem_lock: &parking_lot::RwLock<Settings>,
    patch: serde_json::Value,
) -> Result<(Settings, bool, bool), String> {
    let _guard = SAVE_LOCK.lock().await;
    let prev = mem_lock.read().clone();
    let next = merge_settings_patch(&prev, patch)?;
    let saved = apply_to_stores(db_lock, mem_lock, next)?;
    let bg_changed = prev.automation_background_enabled != saved.automation_background_enabled;
    let auto_changed = automation_settings_changed(&prev, &saved);
    Ok((saved, bg_changed, auto_changed))
}

/// Server-side atomic partial settings update under `SAVE_LOCK`.
/// Preserves unrelated fields written concurrently (e.g. from mobile automation settings).
#[tauri::command]
pub async fn patch_settings(
    state: tauri::State<'_, AppState>,
    patch: serde_json::Value,
) -> Result<Settings, String> {
    let (saved, bg_changed, auto_changed) =
        patch_in_stores(&state.db, &state.settings, patch).await?;
    crate::notify::refresh_badge(&state).await;
    apply_window_title(&state);
    if bg_changed {
        reconcile_launch_agent(&state).await;
    }
    if auto_changed {
        crate::state::emit_schedules_changed(&state);
    }
    Ok(saved)
}
/// Serializes LaunchAgent reconciliation, re-reading the latest persisted value
/// inside the lock so rapid enable -> disable updates never land out of order.
pub async fn reconcile_launch_agent_with<R, S>(read_latest: R, sync_fn: S) -> Result<bool, String>
where
    R: FnOnce() -> bool + Send + 'static,
    S: FnOnce(bool) -> Result<bool, String> + Send + 'static,
{
    let _guard = LAUNCH_AGENT_SYNC_LOCK.lock().await;
    let enabled = read_latest();
    tokio::task::spawn_blocking(move || sync_fn(enabled))
        .await
        .map_err(|e| format!("sync launch agent join error: {e}"))?
}

pub async fn reconcile_launch_agent(state: &AppState) {
    let settings = state.settings.clone();
    if let Err(e) = reconcile_launch_agent_with(
        move || settings.read().automation_background_enabled,
        crate::schedules::daemon::sync_launch_agent_blocking,
    )
    .await
    {
        tracing::warn!("sync launch agent failed: {e}");
    }
}

/// Validates, persists, and updates memory while the caller holds `SAVE_LOCK`.
/// Avoids holding parking_lot synchronization guards across asynchronous await points.
fn apply_to_stores(
    db_lock: &parking_lot::Mutex<rusqlite::Connection>,
    mem_lock: &parking_lot::RwLock<Settings>,
    mut settings: Settings,
) -> Result<Settings, String> {
    settings.spaces = crate::spaces::normalize_spaces(settings.spaces);
    settings.ideas_dispatch_presets = crate::backlog::prompt::normalize_dispatch_presets(
        settings.ideas_dispatch_presets,
        &mut settings.ideas_dispatch_preset_id,
    );
    settings.ideas_export_dir = settings
        .ideas_export_dir
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    validate(&settings)?;

    // Persist to database; scoped to ensure parking_lot MutexGuard is dropped immediately.
    {
        let conn = db_lock.lock();
        db::save_settings(&conn, &settings)?;
    }

    // The saved preference takes effect only after persistence succeeds, while
    // SAVE_LOCK still serializes this transition with every settings writer.
    crate::diagnostics::set_enabled(settings.diagnostics_enabled);

    // Update in-memory state; scoped to ensure parking_lot RwLockWriteGuard is dropped immediately.
    {
        let mut mem = mem_lock.write();
        *mem = settings.clone();
    }
    crate::schedules::scheduler::notify_scheduler();

    Ok(settings)
}

fn apply_locked(state: &AppState, settings: Settings) -> Result<Settings, String> {
    apply_to_stores(&state.db, &state.settings, settings)
}
/// Pure validation of user settings.
///
/// Returns `Ok(())` if all invariants hold, or an actionable Chinese error description.
pub fn validate(settings: &Settings) -> Result<(), String> {
    // 1. Approval mode
    match settings.default_approval_mode.as_str() {
        "always-ask" | "write" | "yolo" => {}
        other => {
            return Err(format!(
                "不支持的默认审批模式 \"{other}\"，仅支持 always-ask、write 或 yolo"
            ));
        }
    }

    // 2. Tunnel mode
    match settings.tunnel_mode.as_str() {
        "off" | "quick" | "named" => {}
        other => {
            return Err(format!(
                "不支持的隧道模式 \"{other}\"，仅支持 off、quick 或 named"
            ));
        }
    }

    // 3. Mobile port
    if settings.mobile_port == 0 {
        return Err("移动端端口号不能为 0".to_string());
    }
    if settings.mobile_ipv6_port < 1024 {
        return Err("移动端 IPv6 端口号必须在 1024 到 65535 之间".to_string());
    }
    if settings.mobile_ipv6_port == settings.mobile_port {
        return Err("移动端 IPv6 端口号不能与 IPv4 端口号相同".to_string());
    }
    if settings.mobile_lan_tls_port < 1024 {
        return Err("移动端局域网 TLS 端口号必须在 1024 到 65535 之间".to_string());
    }
    if settings.mobile_lan_tls_port == settings.mobile_port {
        return Err("移动端局域网 TLS 端口号不能与 HTTP 端口号相同".to_string());
    }
    if settings.mobile_lan_tls_port == settings.mobile_ipv6_port {
        return Err("移动端局域网 TLS 端口号不能与 IPv6 端口号相同".to_string());
    }

    // 4. OMP binary & model non-blank
    let omp_bin = settings.omp_binary.trim();
    if omp_bin.is_empty() {
        return Err("OMP 可执行文件路径不能为空".to_string());
    }
    if has_nul_or_newline(&settings.omp_binary) {
        return Err("OMP 可执行文件路径不能包含空字符 (NUL) 或换行符".to_string());
    }

    if has_nul_or_newline(&settings.doctor_model) {
        return Err("诊断模型名称不能包含空字符 (NUL) 或换行符".to_string());
    }
    if settings.doctor_model.trim().starts_with('-') {
        return Err("诊断模型名称不能以 '-' 开头".to_string());
    }
    if !matches!(
        settings.doctor_auto_mode.as_str(),
        "manual" | "idle" | "scheduled"
    ) {
        return Err("自动体检模式必须为 manual、idle 或 scheduled".to_string());
    }
    if !(1..=10080).contains(&settings.doctor_idle_minutes) {
        return Err("体检闲置分钟必须在 1–10080 之间".to_string());
    }
    let valid_hhmm = settings
        .doctor_schedule_time
        .split_once(':')
        .is_some_and(|(h, m)| {
            h.len() == 2
                && m.len() == 2
                && h.parse::<u8>().is_ok_and(|h| h < 24)
                && m.parse::<u8>().is_ok_and(|m| m < 60)
        });
    if !valid_hhmm {
        return Err("每日体检时间需要 HH:MM 格式".to_string());
    }

    // 5. Process arguments validation (tunnel_name)
    if let Some(name) = &settings.tunnel_name {
        if has_nul_or_newline(name) {
            return Err("隧道名称不能包含空字符 (NUL) 或换行符".to_string());
        }
        if name.trim().starts_with('-') {
            return Err("隧道名称不能以 '-' 开头（防止选项参数注入）".to_string());
        }
    }

    // 6. Named tunnel requirements
    if settings.tunnel_mode == "named" {
        let name_missing = settings
            .tunnel_name
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty();
        if name_missing {
            return Err("命名隧道模式下必须配置隧道名称 (tunnel_name)".to_string());
        }

        let host_missing = settings
            .tunnel_hostname
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty();
        if host_missing {
            return Err("命名隧道模式下必须配置公网域名 (tunnel_hostname)".to_string());
        }
    }

    // 7. Validate tunnel_hostname if provided
    if let Some(raw_host) = &settings.tunnel_hostname {
        let trimmed = raw_host.trim();
        if !trimmed.is_empty() {
            validate_hostname(trimmed)?;
        }
    }

    // Validate ddns_hostname if provided
    if let Some(raw_host) = &settings.ddns_hostname {
        let trimmed = raw_host.trim();
        if trimmed.is_empty() {
            return Err("Cloudflare DDNS 域名不能为空".to_string());
        }
        validate_hostname(trimmed)?;
    }

    // Validate ddns_zone_id if provided (must be 32 lowercase hex characters)
    if let Some(raw_zone) = &settings.ddns_zone_id {
        let trimmed = raw_zone.trim();
        let is_32_lower_hex = trimmed.len() == 32
            && trimmed
                .chars()
                .all(|c| c.is_ascii_digit() || matches!(c, 'a'..='f'));
        if !is_32_lower_hex {
            return Err("Cloudflare Zone ID 必须为 32 位小写十六进制字符串".to_string());
        }
    }

    // 8. Global shortcut: allow empty string to disable; otherwise parse via Shortcut API
    let shortcut = settings.quick_capture_shortcut.trim();
    if !shortcut.is_empty() {
        Shortcut::from_str(shortcut).map_err(|e| format!("快捷键格式无效 \"{shortcut}\": {e}"))?;
    }

    // 9. App notification volume, as a percentage.
    if settings.notify_sound_volume > 100 {
        return Err("通知提示音音量必须在 0 到 100 之间".to_string());
    }

    // 10. Notification quiet hours: "HH:MM", both bounds set together.
    match (&settings.notify_quiet_from, &settings.notify_quiet_to) {
        (Some(from), Some(to)) => {
            validate_hhmm(from).map_err(|e| format!("免打扰开始时间无效：{e}"))?;
            validate_hhmm(to).map_err(|e| format!("免打扰结束时间无效：{e}"))?;
        }
        (Some(_), None) | (None, Some(_)) => {
            return Err("免打扰时段需要同时设置开始与结束时间".to_string());
        }
        (None, None) => {}
    }

    // 11. Default model for new sessions (eventually passed as --model).
    if let Some(model) = &settings.new_session_model {
        let trimmed = model.trim();
        if has_nul_or_newline(model) {
            return Err("新会话默认模型不能包含空字符 (NUL) 或换行符".to_string());
        }
        if !trimmed.is_empty() && trimmed.starts_with('-') {
            return Err("新会话默认模型不能以 '-' 开头（防止选项参数注入）".to_string());
        }
    }

    // 12. Side-chat dedicated model (passed as --model to the fork).
    if let Some(model) = &settings.side_chat_model {
        let trimmed = model.trim();
        if has_nul_or_newline(model) {
            return Err("侧聊专属模型不能包含空字符 (NUL) 或换行符".to_string());
        }
        if !trimmed.is_empty() && trimmed.starts_with('-') {
            return Err("侧聊专属模型不能以 '-' 开头（防止选项参数注入）".to_string());
        }
    }

    // 13. Composer send shortcut and follow-up behavior. Validated on save so invalid
    // values never reach the frontend.
    match settings.send_shortcut.as_str() {
        "enter" | "mod-enter" => {}
        other => {
            return Err(format!(
                "不支持的发送快捷键 \"{other}\"，仅支持 enter 或 mod-enter"
            ));
        }
    }
    match settings.follow_up_behavior.as_str() {
        "steer" | "queue" | "interrupt" => {}
        other => {
            return Err(format!(
                "不支持的任务进行中发送方式 \"{other}\"，仅支持 steer、queue 或 interrupt"
            ));
        }
    }

    // 14. Global automation defaults and prompt templates.
    if let Some(model) = &settings.automation_default_model {
        let trimmed = model.trim();
        if has_nul_or_newline(model) {
            return Err("自动化默认模型不能包含空字符 (NUL) 或换行符".to_string());
        }
        if trimmed.len() > 400 {
            return Err("自动化默认模型名称过长（上限 400 字符）".to_string());
        }
        if !trimmed.is_empty() && trimmed.starts_with('-') {
            return Err("自动化默认模型不能以 '-' 开头（防止选项参数注入）".to_string());
        }
    }
    if let Some(thinking) = &settings.automation_default_thinking {
        let trimmed = thinking.trim();
        if has_nul_or_newline(thinking) {
            return Err("自动化默认思考等级不能包含空字符 (NUL) 或换行符".to_string());
        }
        if !trimmed.is_empty()
            && (trimmed.len() > 32
                || !trimmed
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        {
            return Err("自动化默认思考等级无效".to_string());
        }
    }
    for (label, value) in [
        ("模拟测试提示词模板", &settings.automation_prompt_mock_test),
        (
            "单次真测提示词模板",
            &settings.automation_prompt_real_once_test,
        ),
        (
            "迭代调试提示词模板",
            &settings.automation_prompt_real_loop_test,
        ),
        ("AI 调整提示词模板", &settings.automation_prompt_adjust),
    ] {
        if let Some(text) = value {
            if text.bytes().any(|b| b == 0) {
                return Err(format!("{label}不能包含空字符 (NUL)"));
            }
            if text.len() > 16 * 1024 {
                return Err(format!("{label}长度不能超过 16 KiB"));
            }
        }
    }

    // 15. Ideas Markdown export directory.
    if let Some(dir) = &settings.ideas_export_dir {
        if has_nul_or_newline(dir) {
            return Err("想法导出目录不能包含空字符 (NUL) 或换行符".to_string());
        }
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            let resolved = crate::services::files::resolve(trimmed)
                .map_err(|_| "想法导出目录需要使用绝对路径（支持 ~ 开头）".to_string())?;
            crate::services::files::ensure_not_protected(&resolved)?;
        }
    }

    // 15b. Ideas dispatch prompt presets.
    let mut preset_ids = std::collections::HashSet::new();
    for preset in &settings.ideas_dispatch_presets {
        let id = preset.id.trim();
        if id.is_empty()
            || id.len() > 64
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(format!("无效的派发预设标识 \"{id}\""));
        }
        if !preset_ids.insert(id.to_string()) {
            return Err(format!("存在重复的派发预设标识 \"{id}\""));
        }
        let label = preset.label.trim();
        if label.is_empty() || label.chars().count() > 64 || has_nul_or_newline(label) {
            return Err("派发预设名称不能为空且长度不能超过 64 个字符".to_string());
        }
        for (field_label, text) in [
            ("前置提示词", &preset.prefix),
            ("后置提示词", &preset.suffix),
        ] {
            if text.bytes().any(|b| b == 0) {
                return Err(format!(
                    "派发预设「{label}」的{field_label}不能包含空字符 (NUL)"
                ));
            }
            if text.len() > 8 * 1024 {
                return Err(format!(
                    "派发预设「{label}」的{field_label}长度不能超过 8 KiB"
                ));
            }
        }
    }
    if !preset_ids.contains(settings.ideas_dispatch_preset_id.trim()) {
        return Err("默认派发预设不存在".to_string());
    }

    // 16. Space configurations.
    for space in &settings.spaces {
        let id = space.id.trim();
        if id.is_empty()
            || id.len() > 64
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(format!("无效的空间标识 \"{id}\""));
        }
        if has_nul_or_newline(&space.name) || space.name.trim().is_empty() {
            return Err("空间名称不能为空或包含换行符".to_string());
        }
        if space.prompt_header.bytes().any(|b| b == 0)
            || space.prompt_footer.bytes().any(|b| b == 0)
        {
            return Err("空间提示词不能包含空字符 (NUL)".to_string());
        }
        if space.prompt_header.len() > 64 * 1024 || space.prompt_footer.len() > 32 * 1024 {
            return Err("空间提示词长度超出上限".to_string());
        }
        if let Some(model) = &space.default_model {
            let trimmed = model.trim();
            if has_nul_or_newline(model) || trimmed.starts_with('-') {
                return Err(format!("空间「{}」的默认模型配置无效", space.name));
            }
        }
        if let Some(thinking) = &space.default_thinking {
            let trimmed = thinking.trim();
            if has_nul_or_newline(thinking)
                || (!trimmed.is_empty()
                    && (trimmed.len() > 32
                        || !trimmed
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')))
            {
                return Err(format!("空间「{}」的默认思考等级无效", space.name));
            }
        }
        if let Some(approval) = &space.default_approval_mode {
            match approval.trim() {
                "" | "always-ask" | "write" | "yolo" => {}
                other => {
                    return Err(format!(
                        "空间「{}」不支持审批模式 \"{other}\"，仅支持 always-ask、write 或 yolo",
                        space.name
                    ));
                }
            }
        }
    }

    Ok(())
}

/// Checks whether a string contains NUL, LF, or CR characters.
fn has_nul_or_newline(s: &str) -> bool {
    s.bytes().any(|b| b == 0 || b == b'\n' || b == b'\r')
}

/// Validates a "HH:MM" 24-hour clock time string.
fn validate_hhmm(s: &str) -> Result<(), String> {
    let bad = || format!("需要 HH:MM 格式的 24 小时制时间 (当前 \"{s}\")");
    let mut parts = s.split(':');
    let (Some(h), Some(m), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(bad());
    };
    if h.len() != 2 || m.len() != 2 {
        return Err(bad());
    }
    let (Ok(hh), Ok(mm)) = (h.parse::<u32>(), m.parse::<u32>()) else {
        return Err(bad());
    };
    if hh > 23 || mm > 59 {
        return Err(bad());
    }
    Ok(())
}

/// Validates that a hostname is a syntactically valid DNS hostname and not an arbitrary URL or CLI option.
fn validate_hostname(host: &str) -> Result<(), String> {
    if host.is_empty() {
        return Err("公网域名不能为空".to_string());
    }

    // Reject CLI options / command-line argument injection
    if host.starts_with('-') {
        return Err("公网域名不能以 '-' 开头（禁止选项参数注入）".to_string());
    }

    // Reject URLs with schemes
    if host.contains("://") {
        return Err(
            "公网域名不能包含协议前缀 (如 https://)，请输入纯域名 (例如 tunnel.example.com)"
                .to_string(),
        );
    }

    // Reject paths, ports, query params, fragments, userinfo
    if host.contains('/') {
        return Err("公网域名不能包含路径分隔符 '/'".to_string());
    }
    if host.contains(':') {
        return Err("公网域名不能包含端口号或冒号 ':'".to_string());
    }
    if host.contains('?') || host.contains('#') {
        return Err("公网域名不能包含查询参数 '?' 或锚点 '#'".to_string());
    }
    if host.contains('@') {
        return Err("公网域名不能包含 '@'".to_string());
    }
    if host.contains(char::is_whitespace) {
        return Err("公网域名不能包含空白字符".to_string());
    }
    if host.contains('\0') {
        return Err("公网域名不能包含空字符 (NUL)".to_string());
    }

    // RFC 1035 / RFC 1123 overall length limit
    if host.len() > 253 {
        return Err(format!(
            "公网域名长度不能超过 253 个字符 (当前长度 {})",
            host.len()
        ));
    }

    // Strip optional trailing dot for FQDN
    let clean = host.strip_suffix('.').unwrap_or(host);
    if clean.is_empty() {
        return Err("公网域名不能仅为点号 '.'".to_string());
    }

    // Validate each DNS label
    for label in clean.split('.') {
        if label.is_empty() {
            return Err("公网域名不能包含连续的点号 '.' 或以点号开头".to_string());
        }
        if label.len() > 63 {
            return Err(format!(
                "域名标签 \"{label}\" 长度不能超过 63 个字符 (当前长度 {})",
                label.len()
            ));
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err(format!("域名标签 \"{label}\" 不能以连字符 '-' 开头或结尾"));
        }
        if !label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err(format!(
                "域名标签 \"{label}\" 包含非法字符，仅允许 ASCII 字母、数字和连字符 '-'"
            ));
        }
    }

    Ok(())
}

// ---- OS window title (§9 D helper; called from lib.rs setup + save_settings) ----

/// Applies `settings.window_worktree_title` to the main window's OS title.
///
/// Enabled: `<configured title> · <name>` where `<name>` is the git branch of the
/// repository the process was launched from (HEAD's symbolic ref; the worktree's
/// own directory name when HEAD is detached). The identity is resolved from the
/// process cwd, which under `tauri dev` is `src-tauri/` inside the worktree.
/// Disabled, no git repository reachable, or no main window: the original
/// `tauri.conf.json` title is restored or kept — the lookup never errors out.
pub fn apply_window_title(state: &AppState) {
    let enabled = state.settings.read().window_worktree_title;
    let identity = enabled.then(|| {
        let cwd = std::env::current_dir().ok()?;
        worktree_identity(&cwd)
    });
    let Some(identity) = identity.flatten() else {
        return;
    };
    if let Some(window) = state.app.get_webview_window("main") {
        let base = default_window_title(state);
        if !base.is_empty() {
            let _ = window.set_title(&window_title(&base, &identity));
        }
    }
}

/// The configured main-window title ("title" in tauri.conf.json, falling back to
/// productName exactly like the initial window title does).
fn default_window_title(state: &AppState) -> String {
    let config = state.app.config();
    config
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .map(|w| w.title.clone())
        .filter(|t| !t.is_empty())
        .or_else(|| config.product_name.clone())
        .unwrap_or_default()
}

/// `<base> · <identity>`; `identity` empty or equal to `base` yields `base`.
fn window_title(base: &str, identity: &str) -> String {
    if identity.is_empty() || identity == base {
        base.to_string()
    } else {
        format!("{base} · {identity}")
    }
}

/// Name identifying the worktree containing `dir`: the current branch, or the
/// worktree's top-level directory name when HEAD is detached. `None` outside a
/// work tree or when git is unavailable.
pub(crate) fn worktree_identity(dir: &Path) -> Option<String> {
    // symbolic-ref exits non-zero on a detached HEAD — that is the signal to
    // fall back to the worktree's own directory name, not a lookup failure.
    let branch = git_stdout(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if let Some(branch) = branch.filter(|b| !b.is_empty()) {
        return Some(branch);
    }
    git_stdout(dir, &["rev-parse", "--show-toplevel"]).and_then(|top| worktree_dir_name(&top))
}

/// Runs `git -C <dir> <args>` and returns trimmed stdout on a zero exit code.
fn git_stdout(dir: &Path, args: &[&str]) -> Option<String> {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then_some(output.stdout)
        .map(|b| String::from_utf8_lossy(&b).trim().to_string())
}

/// Last path component of a worktree root; `None` for root or empty paths.
fn worktree_dir_name(toplevel: &str) -> Option<String> {
    Path::new(toplevel)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
}

// ---- OMP config bridge (`omp config list/set/reset`, §7 D) ----

/// Timeout for one `omp config` invocation.
const OMP_CONFIG_TIMEOUT: Duration = Duration::from_secs(20);

/// One `omp config list --json` entry, parsed defensively.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpConfigEntry {
    pub key: String,
    /// Current effective value; None when unset. Omitted by omp for credentials.
    pub value: Option<serde_json::Value>,
    /// "boolean" | "number" | "string" | "enum" | "array" | "record".
    pub value_type: String,
    pub description: String,
    /// Credential field: omp masks the value; the UI renders a write-only input.
    pub redacted: bool,
    /// Official settings tab from `omp config list` human output
    /// (appearance/context/…); keys missing there fall back to "internal".
    pub tab: String,
}

/// Result of `omp config list --json`; `found: false` means the binary was missing,
/// the command failed, or its JSON output was invalid (`error` carries the reason).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpConfigListResult {
    pub found: bool,
    pub entries: Vec<OmpConfigEntry>,
    pub error: Option<String>,
}

/// Raw JSON shape of one `omp config list --json` entry.
#[derive(Debug, Default, serde::Deserialize)]
struct RawOmpConfigEntry {
    #[serde(default)]
    value: Option<serde_json::Value>,
    #[serde(default, rename = "type")]
    value_type: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    redacted: bool,
}

/// Parses `omp config list --json` output: `{ key: { value, type, description, redacted } }`.
/// Skips malformed entries; missing fields fall back to sensible defaults.
/// `tabs` maps a key to its official settings tab (from `parse_omp_config_tabs`).
fn parse_omp_config_list(
    json: &str,
    tabs: &std::collections::HashMap<String, String>,
) -> Result<Vec<OmpConfigEntry>, String> {
    let map = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(json).map_err(
        |err| {
            format!(
                "无法解析 OMP 配置列表（JSON 第 {} 行，第 {} 列）",
                err.line(),
                err.column()
            )
        },
    )?;
    let mut entries = Vec::new();
    for (key, raw) in map {
        if !raw.is_object() {
            continue;
        }
        let Ok(entry) = serde_json::from_value::<RawOmpConfigEntry>(raw) else {
            continue;
        };
        entries.push(OmpConfigEntry {
            tab: tabs
                .get(&key)
                .cloned()
                .unwrap_or_else(|| "internal".to_string()),
            key,
            value: entry.value,
            value_type: entry
                .value_type
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| "string".to_string()),
            description: entry.description.unwrap_or_default(),
            redacted: entry.redacted,
        });
    }
    entries.sort_by(|a, b| a.key.cmp(&b.key));
    Ok(entries)
}

/// Parses `omp config list` (human) output into a key → tab map.
/// Format: `[tabname]` headers at column 0, entries indented exactly two spaces
/// as `key = value (type)`. Later duplicates keep their first tab; lines that do
/// not look like a schema key are ignored.
fn parse_omp_config_tabs(human: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    let mut current: Option<String> = None;
    for line in human.lines() {
        let line = line.trim_end();
        if let Some(tab) = line
            .strip_prefix('[')
            .and_then(|rest| rest.strip_suffix(']'))
        {
            if !tab.is_empty() {
                current = Some(tab.to_string());
            }
            continue;
        }
        let (Some(tab), true) = (&current, line.starts_with("  ") && !line.starts_with("   "))
        else {
            continue;
        };
        let Some((key, _)) = line.trim_start().split_once(" = ") else {
            continue;
        };
        let key = key.trim();
        let looks_like_key = !key.is_empty()
            && key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_');
        if looks_like_key && !map.contains_key(key) {
            map.insert(key.to_string(), tab.clone());
        }
    }
    map
}

/// Validates a config key: schema paths are dot-separated identifiers.
fn validate_config_key(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("配置键不能为空".to_string());
    }
    if has_nul_or_newline(key) {
        return Err("配置键不能包含空字符 (NUL) 或换行符".to_string());
    }
    if key.starts_with('-') {
        return Err("配置键不能以 '-' 开头（防止选项参数注入）".to_string());
    }
    if !key
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
    {
        return Err("配置键只能包含字母、数字、点号、连字符或下划线".to_string());
    }
    Ok(())
}

/// Validates a config value before handing it to `omp config set`.
fn validate_config_value(key: &str, value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err("值不能为空，如需恢复默认请使用重置".to_string());
    }
    if has_nul_or_newline(value) {
        return Err(format!("配置 {key} 的值不能包含空字符 (NUL) 或换行符"));
    }
    if value.starts_with('-') {
        let is_numeric = value.parse::<f64>().map(|v| v.is_finite()).unwrap_or(false);
        if !is_numeric {
            return Err(format!(
                "配置 {key} 的值不能以 '-' 开头（防止选项参数注入）"
            ));
        }
    }
    Ok(())
}

/// Resolves the configured omp binary against the augmented PATH.
pub(crate) fn omp_exe(state: &AppState) -> (std::path::PathBuf, String) {
    let bin = state.settings.read().omp_binary.clone();
    let path = crate::todos::omp::augmented_path();
    let exe = crate::todos::omp::resolve_binary(&bin, &path);
    (exe, path)
}

/// Runs `omp config <args...>` without a shell and returns trimmed stdout.
async fn run_omp_config(
    exe: &std::path::Path,
    path_env: &str,
    args: &[&str],
) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.current_dir(neutral_cwd()?);
    cmd.args(["config"])
        .args(args)
        .env("PATH", path_env)
        .envs(crate::providers::vault::list_env_vars())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 {}：{e}", exe.display()))?;
    let out = tokio::time::timeout(OMP_CONFIG_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| "omp config 超时".to_string())?
        .map_err(|e| format!("omp config 执行失败：{e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let tail: String = stderr
            .chars()
            .rev()
            .take(400)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return Err(format!("omp config 失败 ({}): {}", out.status, tail.trim()));
    }
    Ok(stdout)
}

/// `omp_config_list` (§7 D): snapshot of OMP's own settings schema + current values.
#[tauri::command]
pub async fn omp_config_list(
    state: tauri::State<'_, AppState>,
) -> Result<OmpConfigListResult, String> {
    let (exe, path) = omp_exe(&state);
    if !exe.is_file() {
        return Ok(OmpConfigListResult {
            found: false,
            entries: Vec::new(),
            error: Some(format!(
                "未找到 OMP 命令行程序 \"{}\"",
                state.settings.read().omp_binary
            )),
        });
    }
    // Official tab grouping lives only in the human listing; values come from --json.
    let (json_res, human_res) = tokio::join!(
        run_omp_config(&exe, &path, &["list", "--json"]),
        run_omp_config(&exe, &path, &["list"]),
    );
    let entries = json_res.and_then(|stdout| {
        let tabs = human_res
            .map(|human| parse_omp_config_tabs(&human))
            .unwrap_or_default();
        parse_omp_config_list(&stdout, &tabs)
    });
    match entries {
        Ok(entries) => Ok(OmpConfigListResult {
            found: true,
            entries,
            error: None,
        }),
        Err(e) => Ok(OmpConfigListResult {
            found: false,
            entries: Vec::new(),
            error: Some(e),
        }),
    }
}

/// `omp_config_set` (§7 D): writes one key to OMP's global config via `omp config set`.
#[tauri::command]
pub async fn omp_config_set(
    state: tauri::State<'_, AppState>,
    key: String,
    value: String,
) -> Result<(), String> {
    set_omp_config_value(&state, &key, &value).await
}

/// Writes one whole config value through `omp config set <key> <value>`.
///
/// Record-typed keys (`retry.fallbackChains`) are rewritten as a whole: the caller reads
/// the current value, edits it, and passes the serialized result here.
pub(crate) async fn set_omp_config_value(
    state: &AppState,
    key: &str,
    value: &str,
) -> Result<(), String> {
    validate_config_key(key)?;
    validate_config_value(key, value)?;
    let (exe, path) = omp_exe(state);
    if !exe.is_file() {
        return Err(format!(
            "未找到 OMP 命令行程序 \"{}\"",
            state.settings.read().omp_binary
        ));
    }
    let args: Vec<&str> = if value.starts_with('-') {
        vec!["set", key, "--", value]
    } else {
        vec!["set", key, value]
    };
    run_omp_config(&exe, &path, &args).await?;
    Ok(())
}

/// `omp_config_reset` (§7 D): restores one key's schema default via `omp config reset`.
#[tauri::command]
pub async fn omp_config_reset(
    state: tauri::State<'_, AppState>,
    key: String,
) -> Result<(), String> {
    validate_config_key(&key)?;
    let (exe, path) = omp_exe(&state);
    if !exe.is_file() {
        return Err(format!(
            "未找到 OMP 命令行程序 \"{}\"",
            state.settings.read().omp_binary
        ));
    }
    run_omp_config(&exe, &path, &["reset", &key]).await?;
    Ok(())
}

/// Dedicated empty working directory for `omp config` so omp's project layer
/// (`<cwd>/.omp/config.yml`) never merges in: results reflect global settings only.
pub(crate) fn neutral_cwd() -> Result<std::path::PathBuf, String> {
    let dir = std::env::temp_dir().join("ompws-omp-config-cwd");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建中立工作目录：{e}"))?;
    let stray = dir.join(".omp");
    if stray.exists() {
        let _ = std::fs::remove_dir_all(&stray);
    }
    Ok(dir)
}

/// Raw contents of a project-level omp config (`<cwd>/.omp/config.yml`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OmpProjectConfigFile {
    pub path: String,
    pub exists: bool,
    pub content: String,
}

/// Validates `cwd` (absolute, existing directory) and returns `<cwd>/.omp/config.yml`.
fn project_config_path(cwd: &str) -> Result<std::path::PathBuf, String> {
    let dir = crate::services::files::resolve(cwd.trim())?;
    if !dir.is_dir() {
        return Err(format!("项目目录不存在：{}", dir.display()));
    }
    Ok(dir.join(".omp").join("config.yml"))
}

fn project_config_read_blocking(cwd: &str) -> Result<OmpProjectConfigFile, String> {
    let path = project_config_path(cwd)?;
    let display = path.to_string_lossy().into_owned();
    if !path.exists() {
        return Ok(OmpProjectConfigFile {
            path: display,
            exists: false,
            content: String::new(),
        });
    }
    let content = crate::services::files::read_text(&path)?;
    Ok(OmpProjectConfigFile {
        path: display,
        exists: true,
        content,
    })
}

/// `omp_project_config_read` (§7 D): reads `<cwd>/.omp/config.yml`; missing → `exists: false`.
#[tauri::command]
pub async fn omp_project_config_read(cwd: String) -> Result<OmpProjectConfigFile, String> {
    tokio::task::spawn_blocking(move || project_config_read_blocking(&cwd))
        .await
        .map_err(|e| format!("读取项目配置失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_test_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::path::PathBuf::from(format!("/tmp/ompws-test-d/{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_project_config_read_missing() {
        let dir = project_test_dir("read-missing");
        let r = project_config_read_blocking(dir.to_str().unwrap()).unwrap();
        assert!(!r.exists);
        assert!(r.content.is_empty());
        assert!(r.path.ends_with(".omp/config.yml"));
    }

    #[test]
    fn test_validate_default_settings() {
        let defaults = Settings::default();
        assert!(validate(&defaults).is_ok());
    }

    #[test]
    fn test_validate_send_shortcut_and_follow_up_behavior() {
        let mut settings = Settings::default();

        for shortcut in ["enter", "mod-enter"] {
            settings.send_shortcut = shortcut.to_string();
            for behavior in ["steer", "queue", "interrupt"] {
                settings.follow_up_behavior = behavior.to_string();
                assert!(
                    validate(&settings).is_ok(),
                    "Expected valid: {shortcut}/{behavior}"
                );
            }
        }

        settings.follow_up_behavior = "steer".to_string();
        for invalid in ["", "Enter", "mod_enter", "cmd-enter"] {
            settings.send_shortcut = invalid.to_string();
            let err = validate(&settings).unwrap_err();
            assert!(err.contains("不支持的发送快捷键"), "{err}");
        }

        settings.send_shortcut = "enter".to_string();
        for invalid in ["", "append", "STEER"] {
            settings.follow_up_behavior = invalid.to_string();
            let err = validate(&settings).unwrap_err();
            assert!(err.contains("不支持的任务进行中发送方式"), "{err}");
        }
    }

    #[test]
    fn test_send_shortcut_and_follow_up_behavior_serde_defaults() {
        // Stored settings JSON predating these keys must deserialize to the defaults.
        let mut value = serde_json::to_value(Settings::default()).unwrap();
        let map = value.as_object_mut().unwrap();
        map.remove("sendShortcut");
        map.remove("followUpBehavior");
        let parsed: Settings = serde_json::from_value(value).unwrap();
        assert_eq!(parsed.send_shortcut, "enter");
        assert_eq!(parsed.follow_up_behavior, "steer");
    }

    #[test]
    fn test_ideas_export_settings_validation_and_defaults() {
        let mut settings = Settings::default();
        assert_eq!(settings.ideas_export_dir, None);
        assert!(validate(&settings).is_ok());

        settings.ideas_export_dir = Some("~/Documents/AgentTasks".to_string());
        assert!(validate(&settings).is_ok());

        settings.ideas_export_dir = Some("relative/path".to_string());
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("绝对路径"), "{err}");

        let mut value = serde_json::to_value(Settings::default()).unwrap();
        let map = value.as_object_mut().unwrap();
        map.remove("ideasExportDir");
        let parsed: Settings = serde_json::from_value(value).unwrap();
        assert_eq!(parsed.ideas_export_dir, None);
    }

    #[test]
    fn diagnostics_enabled_defaults_true_and_false_persists_in_sqlite() {
        let mut value = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(value["diagnosticsEnabled"], true);
        value.as_object_mut().unwrap().remove("diagnosticsEnabled");
        let mut settings: Settings = serde_json::from_value(value).unwrap();
        assert!(settings.diagnostics_enabled);

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        settings.diagnostics_enabled = false;
        db::save_settings(&conn, &settings).unwrap();
        assert!(!db::load_settings(&conn).diagnostics_enabled);
        settings.diagnostics_enabled = true;
        db::save_settings(&conn, &settings).unwrap();
        assert!(db::load_settings(&conn).diagnostics_enabled);
    }

    #[test]
    fn idle_suspend_minutes_defaults_to_5_and_preserves_persisted_values() {
        assert_eq!(Settings::default().idle_suspend_minutes, 5);

        let mut value = serde_json::to_value(Settings::default()).unwrap();
        assert_eq!(value["idleSuspendMinutes"], 5);
        value.as_object_mut().unwrap().remove("idleSuspendMinutes");
        let parsed: Settings = serde_json::from_value(value).unwrap();
        assert_eq!(parsed.idle_suspend_minutes, 5);

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            .unwrap();
        // Empty DB uses the new default of 5 minutes.
        assert_eq!(db::load_settings(&conn).idle_suspend_minutes, 5);

        // Persisted user choices (including legacy 10, custom 15, or disabled 0) are never overwritten.
        for preserved in [0u32, 10, 15] {
            let settings = Settings {
                idle_suspend_minutes: preserved,
                ..Settings::default()
            };
            db::save_settings(&conn, &settings).unwrap();
            assert_eq!(db::load_settings(&conn).idle_suspend_minutes, preserved);
        }
    }

    #[test]
    fn test_validate_approval_modes() {
        let mut settings = Settings::default();

        for valid_mode in ["always-ask", "write", "yolo"] {
            settings.default_approval_mode = valid_mode.to_string();
            assert!(validate(&settings).is_ok(), "Expected valid: {valid_mode}");
        }

        for invalid_mode in ["", "never", "prompt", "UNKNOWN"] {
            settings.default_approval_mode = invalid_mode.to_string();
            let err = validate(&settings).unwrap_err();
            assert!(err.contains("不支持的默认审批模式"));
        }
    }

    #[test]
    fn test_validate_tunnel_modes() {
        let mut settings = Settings {
            tunnel_mode: "off".to_string(),
            ..Default::default()
        };

        // "off" and "quick" valid with defaults
        assert!(validate(&settings).is_ok());

        settings.tunnel_mode = "quick".to_string();
        assert!(validate(&settings).is_ok());

        // Invalid tunnel mode
        settings.tunnel_mode = "direct".to_string();
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("不支持的隧道模式"));
    }

    #[test]
    fn test_validate_mobile_port() {
        let mut settings = Settings {
            mobile_port: 0,
            ..Default::default()
        };

        let err = validate(&settings).unwrap_err();
        assert!(err.contains("移动端端口号不能为 0"));

        settings.mobile_port = 8080;
        assert!(validate(&settings).is_ok());
    }

    #[test]
    fn test_validate_mobile_ipv6_port() {
        let mut settings = Settings {
            mobile_port: 7788,
            mobile_ipv6_port: 7788,
            ..Settings::default()
        };
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("不能与 IPv4 端口号相同"));

        settings.mobile_ipv6_port = 1023;
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("必须在 1024 到 65535 之间"));

        settings.mobile_ipv6_port = 7789;
        assert!(validate(&settings).is_ok());
    }

    #[test]
    fn test_validate_mobile_lan_tls_port() {
        let mut settings = Settings {
            mobile_port: 7788,
            mobile_ipv6_port: 7789,
            mobile_lan_tls_port: 7788,
            ..Settings::default()
        };
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("不能与 HTTP 端口号相同"));

        settings.mobile_lan_tls_port = 7789;
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("不能与 IPv6 端口号相同"));

        settings.mobile_lan_tls_port = 1023;
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("必须在 1024 到 65535 之间"));

        settings.mobile_lan_tls_port = 0;
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("必须在 1024 到 65535 之间"));

        settings.mobile_lan_tls_port = 7790;
        assert!(validate(&settings).is_ok());
        assert_eq!(Settings::default().mobile_lan_tls_port, 7790);

        // Existing serialized settings without mobileLanTlsPort deserialize to 7790.
        let mut v = serde_json::to_value(Settings::default()).unwrap();
        v.as_object_mut().unwrap().remove("mobileLanTlsPort");
        let decoded: Settings = serde_json::from_value(v).unwrap();
        assert_eq!(decoded.mobile_lan_tls_port, 7790);
    }

    #[test]
    fn test_validate_ddns_settings() {
        // Empty ddns_hostname rejected
        let mut settings = Settings {
            ddns_hostname: Some("   ".to_string()),
            ..Settings::default()
        };
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("Cloudflare DDNS 域名不能为空"));

        // Invalid hostname format rejected
        settings.ddns_hostname = Some("-invalid.example.com".to_string());
        assert!(validate(&settings).is_err());

        // Valid hostname accepted
        settings.ddns_hostname = Some("ddns.example.com".to_string());
        assert!(validate(&settings).is_ok());

        // Invalid ddns_zone_id: length not 32
        settings.ddns_zone_id = Some("abc123".to_string());
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("32 位小写十六进制"));

        // Invalid ddns_zone_id: uppercase hex rejected
        settings.ddns_zone_id = Some("0123456789abcdef0123456789ABCDEF".to_string());
        let err = validate(&settings).unwrap_err();
        assert!(err.contains("32 位小写十六进制"));

        // Valid ddns_zone_id accepted
        settings.ddns_zone_id = Some("0123456789abcdef0123456789abcdef".to_string());
        assert!(validate(&settings).is_ok());
    }

    #[test]
    fn test_validate_omp_binary_and_model_blank() {
        let mut settings = Settings {
            omp_binary: "".to_string(),
            ..Default::default()
        };

        assert!(validate(&settings)
            .unwrap_err()
            .contains("OMP 可执行文件路径不能为空"));

        settings.omp_binary = "   ".to_string();
        assert!(validate(&settings)
            .unwrap_err()
            .contains("OMP 可执行文件路径不能为空"));
        settings.omp_binary = "omp".to_string();
    }

    #[test]
    fn test_validate_process_args_nul_and_newlines() {
        let mut settings = Settings {
            omp_binary: "omp\0test".to_string(),
            ..Default::default()
        };

        assert!(validate(&settings)
            .unwrap_err()
            .contains("不能包含空字符 (NUL) 或换行符"));

        settings.omp_binary = "omp\narg".to_string();
        assert!(validate(&settings)
            .unwrap_err()
            .contains("不能包含空字符 (NUL) 或换行符"));

        settings.omp_binary = "omp\rarg".to_string();
        assert!(validate(&settings)
            .unwrap_err()
            .contains("不能包含空字符 (NUL) 或换行符"));
        settings.omp_binary = "omp".to_string();

        settings.tunnel_name = Some("my\0tunnel".to_string());
        assert!(validate(&settings)
            .unwrap_err()
            .contains("不能包含空字符 (NUL) 或换行符"));

        settings.tunnel_name = Some("my\ntunnel".to_string());
        assert!(validate(&settings)
            .unwrap_err()
            .contains("不能包含空字符 (NUL) 或换行符"));

        settings.tunnel_name = Some("-option-flag".to_string());
        assert!(validate(&settings).unwrap_err().contains("不能以 '-' 开头"));
    }

    #[test]
    fn test_validate_named_tunnel_requirements() {
        let mut settings = Settings {
            tunnel_mode: "named".to_string(),
            ..Default::default()
        };

        // Missing both
        settings.tunnel_name = None;
        settings.tunnel_hostname = None;
        assert!(validate(&settings)
            .unwrap_err()
            .contains("必须配置隧道名称"));

        // Name only
        settings.tunnel_name = Some("my-tunnel".to_string());
        assert!(validate(&settings)
            .unwrap_err()
            .contains("必须配置公网域名"));

        // Blank name
        settings.tunnel_name = Some("  ".to_string());
        settings.tunnel_hostname = Some("tunnel.example.com".to_string());
        assert!(validate(&settings)
            .unwrap_err()
            .contains("必须配置隧道名称"));

        // Valid named tunnel
        settings.tunnel_name = Some("my-tunnel".to_string());
        settings.tunnel_hostname = Some("tunnel.example.com".to_string());
        assert!(validate(&settings).is_ok());
    }

    #[test]
    fn test_validate_hostname_format() {
        let mut settings = Settings::default();

        // Valid hostnames
        for valid in [
            "example.com",
            "tunnel.example.com",
            "my-sub-domain.cf.org",
            "localhost",
            "192.168.1.1",
            "tunnel.example.com.",
        ] {
            settings.tunnel_hostname = Some(valid.to_string());
            assert!(
                validate(&settings).is_ok(),
                "Expected valid hostname: {valid}"
            );
        }

        // Invalid hostname inputs: URL schemes, paths, options, special chars
        let invalid_cases = [
            ("-o", "不能以 '-' 开头"),
            ("--config", "不能以 '-' 开头"),
            ("https://example.com", "不能包含协议前缀"),
            ("http://tunnel.org", "不能包含协议前缀"),
            ("example.com/path", "不能包含路径分隔符"),
            ("example.com:8080", "不能包含端口号或冒号"),
            ("example.com?query=1", "不能包含查询参数"),
            ("example.com#hash", "不能包含查询参数"),
            ("user@example.com", "不能包含 '@'"),
            ("my domain.com", "不能包含空白字符"),
            ("example..com", "不能包含连续的点号"),
            ("-example.com", "不能以 '-' 开头"),
            ("example-.com", "不能以连字符 '-' 开头或结尾"),
            ("exam_ple.com", "包含非法字符"),
        ];

        for (invalid_host, expected_err) in invalid_cases {
            settings.tunnel_hostname = Some(invalid_host.to_string());
            let err = validate(&settings).unwrap_err();
            assert!(
                err.contains(expected_err),
                "For input '{invalid_host}', expected error containing '{expected_err}', got '{err}'"
            );
        }
    }

    #[test]
    fn test_validate_quick_capture_shortcut() {
        let mut settings = Settings {
            quick_capture_shortcut: "".to_string(),
            ..Default::default()
        };

        // Empty string / whitespace opt-out
        assert!(validate(&settings).is_ok());

        settings.quick_capture_shortcut = "   ".to_string();
        assert!(validate(&settings).is_ok());

        // Valid shortcuts
        settings.quick_capture_shortcut = "CommandOrControl+Shift+I".to_string();
        assert!(validate(&settings).is_ok());

        settings.quick_capture_shortcut = "Ctrl+Shift+K".to_string();
        assert!(validate(&settings).is_ok());

        settings.quick_capture_shortcut = "Alt+Space".to_string();
        assert!(validate(&settings).is_ok());

        // Formats produced by the settings key recorder (ShortcutRecorder.tsx).
        for s in [
            "CommandOrControl+Shift+Space",
            "CommandOrControl+Control+Alt+Shift+K",
            "Super+Alt+7",
            "CommandOrControl+BracketLeft",
            "CommandOrControl+ArrowUp",
            "F5",
        ] {
            settings.quick_capture_shortcut = s.to_string();
            assert!(validate(&settings).is_ok(), "{s}");
        }

        // Invalid shortcut formats
        settings.quick_capture_shortcut = "InvalidKeyComboThatCannotParse".to_string();
        assert!(validate(&settings).unwrap_err().contains("快捷键格式无效"));

        settings.quick_capture_shortcut = "Ctrl++".to_string();
        assert!(validate(&settings).unwrap_err().contains("快捷键格式无效"));
    }

    #[test]
    fn test_validate_notify_sound_volume() {
        let mut settings = Settings {
            notify_sound_volume: 0,
            ..Settings::default()
        };
        assert!(validate(&settings).is_ok());
        settings.notify_sound_volume = 100;
        assert!(validate(&settings).is_ok());
        settings.notify_sound_volume = 101;
        assert!(validate(&settings).unwrap_err().contains("音量"));
    }

    #[test]
    fn test_validate_quiet_hours() {
        let mut settings = Settings::default();
        assert!(validate(&settings).is_ok());

        settings.notify_quiet_from = Some("23:00".to_string());
        settings.notify_quiet_to = Some("07:30".to_string());
        assert!(validate(&settings).is_ok());

        // Both None is fine, but only one set is rejected.
        settings.notify_quiet_to = None;
        assert!(validate(&settings)
            .unwrap_err()
            .contains("同时设置开始与结束时间"));

        settings.notify_quiet_to = Some("7:30".to_string());
        settings.notify_quiet_from = None;
        assert!(validate(&settings)
            .unwrap_err()
            .contains("同时设置开始与结束时间"));

        // Format errors
        settings.notify_quiet_from = Some("24:00".to_string());
        settings.notify_quiet_to = Some("07:30".to_string());
        assert!(validate(&settings)
            .unwrap_err()
            .contains("免打扰开始时间无效"));

        settings.notify_quiet_from = Some("ab:cd".to_string());
        assert!(validate(&settings)
            .unwrap_err()
            .contains("免打扰开始时间无效"));

        settings.notify_quiet_from = Some("23:00".to_string());
        settings.notify_quiet_to = Some("07:60".to_string());
        assert!(validate(&settings)
            .unwrap_err()
            .contains("免打扰结束时间无效"));
    }

    #[test]
    fn test_validate_new_session_model() {
        let mut settings = Settings::default();
        assert!(validate(&settings).is_ok());

        settings.new_session_model = Some("gpt-5.6-sol".to_string());
        assert!(validate(&settings).is_ok());

        settings.new_session_model = Some("".to_string());
        assert!(validate(&settings).is_ok());

        settings.new_session_model = Some("bad\nmodel".to_string());
        assert!(validate(&settings).unwrap_err().contains("新会话默认模型"));

        settings.new_session_model = Some("--yolo".to_string());
        assert!(validate(&settings).unwrap_err().contains("不能以 '-' 开头"));
    }

    #[test]
    fn test_parse_omp_config_list_fixture() {
        let fixture = r#"{
            "setupVersion": { "value": 2, "type": "number", "description": "" },
            "autoResume": { "value": false, "type": "boolean",
                "description": "Automatically resume the most recent session" },
            "shellPath": { "type": "string", "description": "" },
            "power.sleepPrevention": { "value": "idle", "type": "enum",
                "description": "Prevent the system sleeping." },
            "extensions": { "value": [], "type": "array", "description": "" },
            "auth.broker.token": { "type": "string", "description": "", "redacted": true },
            "modelRoles": { "value": { "smol": "m1" }, "type": "record", "description": "" },
            "broken": "not-an-object",
            "brokenArray": [],
            "brokenType": { "type": [] },
            "untyped": { "value": "x" }
        }"#;
        let mut tabs = std::collections::HashMap::new();
        tabs.insert("power.sleepPrevention".to_string(), "internal".to_string());
        let entries = parse_omp_config_list(fixture, &tabs).unwrap();
        assert_eq!(entries.len(), 8);
        let get = |k: &str| entries.iter().find(|e| e.key == k).unwrap();

        let v = get("setupVersion");
        assert_eq!(v.value_type, "number");
        assert_eq!(v.value.as_ref().and_then(|x| x.as_i64()), Some(2));
        assert!(!v.redacted);

        // Tab comes from the human listing; keys missing there fall back to "internal".
        assert_eq!(get("power.sleepPrevention").tab, "internal");
        assert_eq!(get("setupVersion").tab, "internal");

        // Unset entry: no value, still listed.
        let shell = get("shellPath");
        assert_eq!(shell.value_type, "string");
        assert!(shell.value.is_none());

        // Credential entry: value omitted by omp, redacted flag set.
        let token = get("auth.broker.token");
        assert!(token.redacted);
        assert!(token.value.is_none());

        // Missing/blank type falls back to "string"; malformed entries are skipped.
        assert_eq!(get("untyped").value_type, "string");
        assert!(get("modelRoles").value.is_some());
        assert!(entries.iter().all(|e| !e.key.starts_with("broken")));

        // Sorted output.
        let sorted = entries.iter().map(|e| e.key.as_str()).collect::<Vec<_>>();
        let mut expected = sorted.clone();
        expected.sort_unstable();
        assert_eq!(sorted, expected);
    }

    #[test]
    fn test_parse_omp_config_list_garbage() {
        let no_tabs = std::collections::HashMap::new();
        for invalid in ["", "not json at all", "[]", "null"] {
            assert!(parse_omp_config_list(invalid, &no_tabs).is_err());
        }
        assert!(parse_omp_config_list("{}", &no_tabs).unwrap().is_empty());
    }

    #[test]
    fn test_validate_config_key() {
        assert!(validate_config_key("autoResume").is_ok());
        assert!(validate_config_key("power.sleepPrevention").is_ok());
        assert!(validate_config_key("providers.openai-codex.codeMode").is_ok());

        assert!(validate_config_key("").is_err());
        assert!(validate_config_key("bad\nkey").is_err());
        assert!(validate_config_key("-flag").is_err());
        assert!(validate_config_key("key with space").is_err());
        assert!(validate_config_key("key;rm -rf").is_err());
        assert!(validate_config_key("键").is_err());
    }

    #[test]
    fn test_validate_config_value() {
        assert!(validate_config_value("k", "hello world").is_ok());
        assert!(validate_config_value("k", "true").is_ok());
        assert!(validate_config_value("k", "{\"a\":1}").is_ok());

        // Negative numeric values are allowed (e.g. presencePenalty = -0.5 or -1)
        assert!(validate_config_value("presencePenalty", "-0.5").is_ok());
        assert!(validate_config_value("presencePenalty", "-1").is_ok());
        assert!(validate_config_value("presencePenalty", "-100.25").is_ok());

        assert!(validate_config_value("k", "").is_err());
        assert!(validate_config_value("k", "line\nbreak").is_err());
        assert!(validate_config_value("k", "nul\0byte").is_err());
        assert!(validate_config_value("k", "-x").is_err());
        assert!(validate_config_value("k", "--help").is_err());
        assert!(validate_config_value("k", "-").is_err());
        assert!(validate_config_value("k", "-inf").is_err());
        assert!(validate_config_value("k", "--version").is_err());
    }

    #[test]
    fn test_validate_hhmm() {
        for ok in ["00:00", "23:59", "07:30"] {
            assert!(validate_hhmm(ok).is_ok(), "expected valid: {ok}");
        }
        for bad in ["", "7:30", "07:30:00", "24:00", "23:60", "ab:cd", "07-30"] {
            assert!(validate_hhmm(bad).is_err(), "expected invalid: {bad}");
        }
    }

    #[test]
    fn test_parse_omp_config_tabs() {
        let human = "Settings:\n\n[appearance]\n  theme.dark = dark (string)\n  symbolPreset = unicode (unicode|nerd|ascii)\n\n[model]\n  temperature = 1.0 (number)\n  very.deep.key = x (string)\n\n[providers]\n  providers.anthropic.apiKey = ******** (string)\n";
        let tabs = parse_omp_config_tabs(human);
        assert_eq!(
            tabs.get("theme.dark").map(String::as_str),
            Some("appearance")
        );
        assert_eq!(
            tabs.get("symbolPreset").map(String::as_str),
            Some("appearance")
        );
        assert_eq!(tabs.get("temperature").map(String::as_str), Some("model"));
        assert_eq!(tabs.get("very.deep.key").map(String::as_str), Some("model"));
        // Redacted credentials still carry their tab.
        assert_eq!(
            tabs.get("providers.anthropic.apiKey").map(String::as_str),
            Some("providers")
        );
        assert_eq!(tabs.len(), 5);
    }

    #[test]
    fn test_parse_omp_config_tabs_garbage_lines() {
        // Deeper-indented continuation lines and column-0 noise must not become keys.
        let human = "[model]\n  temperature = 1.0 (number)\n      wrapped continuation\nSettings: noise\n  not a schema key = 1\n  key-without-value\n";
        let tabs = parse_omp_config_tabs(human);
        assert_eq!(tabs.len(), 1);
        assert!(tabs.contains_key("temperature"));
    }

    #[test]
    fn automation_settings_patch_persists_all_9_fields_and_validates() {
        use crate::contracts::{AutomationOverlapPolicy, ScheduleResultMode};
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();

        let mut settings = Settings::default();
        let patch: AutomationSettingsPatch = serde_json::from_value(serde_json::json!({
            "automationBackgroundEnabled": false,
            "automationOverlapPolicy": "queue",
            "automationDefaultResultMode": "llm_summary",
            "automationDefaultModel": " anthropic/claude-sonnet-4 ",
            "automationDefaultThinking": "HIGH",
            "automationPromptMockTest": "mock {{name}}",
            "automationPromptRealOnceTest": "once {{name}}",
            "automationPromptRealLoopTest": "loop {{name}}",
            "automationPromptAdjust": "adjust {{name}}",
        }))
        .unwrap();

        let bg_changed = apply_automation_patch(&mut settings, patch);
        assert!(bg_changed);
        assert!(!settings.automation_background_enabled);
        assert_eq!(
            settings.automation_overlap_policy,
            AutomationOverlapPolicy::Queue
        );
        assert_eq!(
            settings.automation_default_result_mode,
            ScheduleResultMode::LlmSummary
        );
        assert_eq!(
            settings.automation_default_model.as_deref(),
            Some("anthropic/claude-sonnet-4")
        );
        assert_eq!(
            settings.automation_default_thinking.as_deref(),
            Some("high")
        );
        assert_eq!(
            settings.automation_prompt_mock_test.as_deref(),
            Some("mock {{name}}")
        );
        assert_eq!(
            settings.automation_prompt_real_once_test.as_deref(),
            Some("once {{name}}")
        );
        assert_eq!(
            settings.automation_prompt_real_loop_test.as_deref(),
            Some("loop {{name}}")
        );
        assert_eq!(
            settings.automation_prompt_adjust.as_deref(),
            Some("adjust {{name}}")
        );

        validate(&settings).unwrap();
        db::save_settings(&conn, &settings).unwrap();
        let loaded = db::load_settings(&conn);
        assert!(!loaded.automation_background_enabled);
        assert_eq!(
            loaded.automation_overlap_policy,
            AutomationOverlapPolicy::Queue
        );
        assert_eq!(
            loaded.automation_default_result_mode,
            ScheduleResultMode::LlmSummary
        );
        assert_eq!(
            loaded.automation_default_model.as_deref(),
            Some("anthropic/claude-sonnet-4")
        );
        assert_eq!(loaded.automation_default_thinking.as_deref(), Some("high"));
        assert_eq!(
            loaded.automation_prompt_adjust.as_deref(),
            Some("adjust {{name}}")
        );

        // Partial patch leaves omitted fields intact and clears explicit nulls.
        let clear_patch: AutomationSettingsPatch = serde_json::from_value(serde_json::json!({
            "automationDefaultModel": null,
            "automationPromptMockTest": "   ",
        }))
        .unwrap();
        assert!(!apply_automation_patch(&mut settings, clear_patch));
        assert!(settings.automation_default_model.is_none());
        assert!(settings.automation_prompt_mock_test.is_none());
        assert_eq!(
            settings.automation_prompt_adjust.as_deref(),
            Some("adjust {{name}}")
        );

        // Invalid model / thinking / oversized template fail validation.
        let mut bad = settings.clone();
        bad.automation_default_model = Some("--flag".into());
        assert!(validate(&bad).is_err());

        let mut bad_thinking = settings.clone();
        bad_thinking.automation_default_thinking = Some("high level".into());
        assert!(validate(&bad_thinking).is_err());

        let mut bad_prompt = settings;
        bad_prompt.automation_prompt_adjust = Some("x".repeat(16 * 1024 + 1));
        assert!(validate(&bad_prompt).is_err());
    }
    #[tokio::test]
    async fn reconcile_launch_agent_serializes_rapid_enable_then_disable() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = project_test_dir("reconcile-launch-agent");
        let agents = dir.join("LaunchAgents");
        let exe = dir.join("vecway");
        let log = dir.join("daemon.log");

        let latest = Arc::new(AtomicBool::new(true));
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_concurrent = Arc::new(AtomicUsize::new(0));
        let observed = Arc::new(parking_lot::Mutex::new(Vec::<bool>::new()));

        let l1 = latest.clone();
        let inf1 = in_flight.clone();
        let max1 = max_concurrent.clone();
        let obs1 = observed.clone();
        let a1 = agents.clone();
        let e1 = exe.clone();
        let log1 = log.clone();
        let t1 = tokio::spawn(async move {
            reconcile_launch_agent_with(
                move || l1.load(Ordering::SeqCst),
                move |enabled| {
                    let cur = inf1.fetch_add(1, Ordering::SeqCst) + 1;
                    max1.fetch_max(cur, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(40));
                    obs1.lock().push(enabled);
                    let res = crate::schedules::daemon::sync_launch_agent_in(
                        &a1, &e1, &log1, enabled, false,
                    );
                    inf1.fetch_sub(1, Ordering::SeqCst);
                    res
                },
            )
            .await
        });

        // Flip to disabled shortly after the first reconciliation starts.
        tokio::time::sleep(Duration::from_millis(10)).await;
        latest.store(false, Ordering::SeqCst);
        let l2 = latest.clone();
        let inf2 = in_flight.clone();
        let max2 = max_concurrent.clone();
        let obs2 = observed.clone();
        let a2 = agents.clone();
        let e2 = exe.clone();
        let log2 = log.clone();
        let t2 = tokio::spawn(async move {
            reconcile_launch_agent_with(
                move || l2.load(Ordering::SeqCst),
                move |enabled| {
                    let cur = inf2.fetch_add(1, Ordering::SeqCst) + 1;
                    max2.fetch_max(cur, Ordering::SeqCst);
                    obs2.lock().push(enabled);
                    let res = crate::schedules::daemon::sync_launch_agent_in(
                        &a2, &e2, &log2, enabled, false,
                    );
                    inf2.fetch_sub(1, Ordering::SeqCst);
                    res
                },
            )
            .await
        });

        t1.await.unwrap().unwrap();
        t2.await.unwrap().unwrap();

        assert_eq!(max_concurrent.load(Ordering::SeqCst), 1);
        let calls = observed.lock().clone();
        assert_eq!(calls.last().copied(), Some(false));
        assert!(
            !agents
                .join(format!(
                    "{}.plist",
                    crate::schedules::daemon::LAUNCH_AGENT_LABEL
                ))
                .exists(),
            "final plist must be removed after enable -> disable"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn patch_settings_preserves_concurrent_mobile_automation_change_and_rejects_unknown_keys()
    {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        let initial = Settings::default();
        db::save_settings(&conn, &initial).unwrap();

        let db_lock = parking_lot::Mutex::new(conn);
        let mem_lock = parking_lot::RwLock::new(initial);

        // Simulate concurrent mobile update setting automationBackgroundEnabled = false,
        // followed by a desktop partial patch updating an unrelated field (notifySound = false).
        let (after_mobile, bg_changed) = update_automation_in_stores(
            &db_lock,
            &mem_lock,
            AutomationSettingsPatch {
                automation_background_enabled: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(bg_changed);
        assert!(!after_mobile.automation_background_enabled);

        let (after_desktop, bg_changed_2, auto_changed_2) = patch_in_stores(
            &db_lock,
            &mem_lock,
            serde_json::json!({ "notifySound": false }),
        )
        .await
        .unwrap();
        assert!(!bg_changed_2);
        assert!(!auto_changed_2);
        assert!(!after_desktop.notify_sound);
        assert!(!after_desktop.automation_background_enabled);
        let persisted = db::load_settings(&db_lock.lock());
        assert!(!persisted.automation_background_enabled);
        assert!(!persisted.notify_sound);

        // Rejects non-object and unknown keys without mutating persisted settings.
        assert!(
            patch_in_stores(&db_lock, &mem_lock, serde_json::json!("bad"))
                .await
                .is_err()
        );
        assert!(
            patch_in_stores(&db_lock, &mem_lock, serde_json::json!({ "unknownKey": 1 }))
                .await
                .is_err()
        );
        assert!(!mem_lock.read().notify_sound);
        assert!(!mem_lock.read().automation_background_enabled);

        // Patching an automation field marks auto_changed = true.
        let (after_auto, bg_changed_3, auto_changed_3) = patch_in_stores(
            &db_lock,
            &mem_lock,
            serde_json::json!({ "automationOverlapPolicy": "queue" }),
        )
        .await
        .unwrap();
        assert!(!bg_changed_3);
        assert!(auto_changed_3);
        assert_eq!(
            after_auto.automation_overlap_policy,
            AutomationOverlapPolicy::Queue
        );
    }
}

/// Return value of `omp_info`: where omp lives and which version answers.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpInfo {
    /// The resolved binary exists on disk.
    pub found: bool,
    /// Resolved absolute path (or the raw setting when unresolved).
    pub resolved_path: String,
    /// First line of `omp --version`; None when not found or the call failed.
    pub version: Option<String>,
    /// omp agent dir (`~/.omp/agent`, honoring PI_CODING_AGENT_DIR / profiles).
    pub agent_dir: String,
    /// Global config file `<agentDir>/config.yml`.
    pub config_path: String,
    pub config_exists: bool,
}

/// `omp_info` (§7): resolves the configured omp binary and probes `omp --version`.
#[tauri::command]
pub async fn omp_info(state: tauri::State<'_, AppState>) -> Result<OmpInfo, String> {
    let (exe, path) = omp_exe(&state);
    probe_omp_info(exe, &path).await
}

/// Probes `exe --version` and collects the omp location info (shared by `omp_info` and the
/// installer's post-run re-probe).
pub(crate) async fn probe_omp_info(exe: std::path::PathBuf, path: &str) -> Result<OmpInfo, String> {
    let agent_dir = crate::paths::agent_dir();
    let config = agent_dir.join("config.yml");
    let found = exe.is_file();
    let version = if found {
        let mut cmd = tokio::process::Command::new(&exe);
        cmd.current_dir(neutral_cwd()?)
            .arg("--version")
            .env("PATH", path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        match cmd.spawn() {
            Ok(child) => {
                match tokio::time::timeout(OMP_CONFIG_TIMEOUT, child.wait_with_output()).await {
                    Ok(Ok(out)) if out.status.success() => String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty())
                        .map(str::to_string),
                    _ => None,
                }
            }
            Err(_) => None,
        }
    } else {
        None
    };
    Ok(OmpInfo {
        found,
        resolved_path: exe.to_string_lossy().to_string(),
        version,
        agent_dir: agent_dir.to_string_lossy().to_string(),
        config_exists: config.is_file(),
        config_path: config.to_string_lossy().to_string(),
    })
}

/// Return value of `agy_info`: full transparency into Antigravity CLI (`agy`) resolution.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyInfo {
    pub use_local_agy: bool,
    /// `"env"` | `"local"` | `"managed"`
    pub effective_source: String,
    pub effective_path: Option<String>,
    pub effective_version: Option<String>,
    pub env_override: Option<String>,
    pub env_override_exists: bool,
    pub env_override_version: Option<String>,
    pub local_path: Option<String>,
    pub local_version: Option<String>,
    pub managed_dir: String,
    pub managed_path: Option<String>,
    pub managed_version: Option<String>,
    pub gemini_dir: String,
    pub gemini_dir_exists: bool,
}

async fn probe_agy_version(exe: &std::path::Path, path_env: &str) -> Option<String> {
    if !exe.is_file() {
        return None;
    }
    let cwd = neutral_cwd().ok()?;
    let mut cmd = tokio::process::Command::new(exe);
    cmd.current_dir(cwd)
        .arg("--version")
        .env("PATH", path_env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = cmd.spawn().ok()?;
    let out = tokio::time::timeout(Duration::from_secs(5), child.wait_with_output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

/// `agy_info`: probes `PI_AGY_PATH`, local `agy`, and OMP's managed `agy` copy.
#[tauri::command]
pub async fn agy_info(state: tauri::State<'_, AppState>) -> Result<AgyInfo, String> {
    let use_local_agy = state.settings.read().use_local_agy;
    let path_env = crate::terminal::env::augmented_path();
    let env_override = std::env::var("PI_AGY_PATH")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_override_exists = env_override
        .as_deref()
        .is_some_and(|p| std::path::Path::new(p).is_file());

    let local_path = crate::terminal::env::find_agy_on_system(&path_env);
    let agy_root = crate::paths::omp_root_dir().join("antigravity-cli");
    let managed_dir = agy_root.join("bin");
    let managed_path = crate::terminal::env::find_managed_agy_binary(&managed_dir);
    let gemini_dir = agy_root.join("gemini");
    let gemini_dir_exists = gemini_dir.is_dir();

    let (env_override_version, local_version, managed_version) = tokio::join!(
        async {
            match env_override.as_deref() {
                Some(p) if env_override_exists => {
                    probe_agy_version(std::path::Path::new(p), &path_env).await
                }
                _ => None,
            }
        },
        async {
            match local_path.as_deref() {
                Some(p) => probe_agy_version(std::path::Path::new(p), &path_env).await,
                None => None,
            }
        },
        async {
            match managed_path.as_deref() {
                Some(p) => probe_agy_version(std::path::Path::new(p), &path_env).await,
                None => None,
            }
        },
    );

    let (effective_source, effective_path, effective_version) = if let Some(p) = &env_override {
        (
            "env".to_string(),
            Some(p.clone()),
            env_override_version.clone(),
        )
    } else if use_local_agy && local_path.is_some() {
        (
            "local".to_string(),
            local_path.clone(),
            local_version.clone(),
        )
    } else {
        (
            "managed".to_string(),
            managed_path.clone(),
            managed_version.clone(),
        )
    };

    Ok(AgyInfo {
        use_local_agy,
        effective_source,
        effective_path,
        effective_version,
        env_override,
        env_override_exists,
        env_override_version,
        local_path,
        local_version,
        managed_dir: managed_dir.to_string_lossy().to_string(),
        managed_path,
        managed_version,
        gemini_dir: gemini_dir.to_string_lossy().to_string(),
        gemini_dir_exists,
    })
}

const OMP_UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// `omp update` downloads the ~200 MB standalone binary; at ~0.6 MB/s (typical
/// without a fast GitHub route) that already takes ~5 min, so keep generous headroom.
const OMP_UPDATE_RUN_TIMEOUT: Duration = Duration::from_secs(1800);

/// Return value of `omp_update_check`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OmpUpdateStatus {
    pub current: Option<String>,
    pub latest: Option<String>,
    pub update_available: bool,
    /// ANSI-stripped combined stdout+stderr.
    pub output: String,
}

/// Return value of `omp_update_run`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmpUpdateResult {
    pub success: bool,
    pub output: String,
    /// First line of `omp --version` after the update.
    pub version_after: Option<String>,
    #[serde(default)]
    pub rolled_back: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_test: Option<crate::contracts::OmpSelfTestReport>,
}

fn value_after<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    let idx = line.find(prefix)?;
    let v = line[idx + prefix.len()..].trim();
    let v = v.split_whitespace().next()?;
    Some(v.trim_start_matches('v'))
}

/// Parses `omp update --check` output (already ANSI-stripped).
fn parse_update_check(output: &str) -> OmpUpdateStatus {
    let mut current = None;
    let mut latest = None;
    let mut up_to_date = false;
    for line in output.lines() {
        if let Some(v) = value_after(line, "Current version:") {
            current = Some(v.to_string());
        } else if let Some(v) = value_after(line, "New version available:") {
            latest = Some(v.to_string());
        } else if line.contains("Already up to date") {
            up_to_date = true;
        }
    }
    let update_available = latest.is_some() && latest != current;
    if latest.is_none() && up_to_date {
        latest = current.clone();
    }
    OmpUpdateStatus {
        current,
        latest,
        update_available,
        output: output.trim().to_string(),
    }
}

/// Builds the error message for a failed omp update invocation.
fn update_error(output: &str) -> String {
    let trimmed = output.trim();
    let lower = trimmed.to_lowercase();
    let mut msg = if trimmed.is_empty() {
        "omp update 执行失败".to_string()
    } else {
        trimmed.to_string()
    };
    if lower.contains("rate limit") {
        msg.push_str("\n（GitHub API 速率限制，请稍后再试）");
    }
    msg
}

/// Runs omp with `args`; returns (exit success, ANSI-stripped stdout+stderr).
async fn run_omp_capture(
    state: &AppState,
    args: &[&str],
    timeout: Duration,
) -> Result<(bool, String), String> {
    let (exe, path) = omp_exe(state);
    let mut cmd = tokio::process::Command::new(&exe);
    cmd.current_dir(neutral_cwd()?)
        .args(args)
        .env("PATH", &path)
        .envs(crate::providers::vault::list_env_vars())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 {}：{e}", exe.display()))?;
    let out = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("omp {} 超时", args.join(" ")))?
        .map_err(|e| format!("omp {} 失败：{e}", args.join(" ")))?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    let err = String::from_utf8_lossy(&out.stderr);
    if !err.trim().is_empty() {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&err);
    }
    Ok((out.status.success(), crate::git::tm::strip_ansi(&text)))
}

/// `omp_update_check` (§7): runs `omp update --check` and parses current/latest versions.
#[tauri::command]
pub async fn omp_update_check(
    state: tauri::State<'_, AppState>,
) -> Result<OmpUpdateStatus, String> {
    let (ok, output) =
        run_omp_capture(&state, &["update", "--check"], OMP_UPDATE_CHECK_TIMEOUT).await?;
    if !ok {
        return Err(update_error(&output));
    }
    Ok(parse_update_check(&output))
}

fn emit_omp_update_stage(state: &AppState, stage: &str, detail: Option<String>) {
    use tauri::Emitter as _;
    let _ = state.app.emit(
        "omp:update-stage",
        crate::contracts::OmpUpdateStageEvent {
            stage: stage.to_string(),
            detail,
        },
    );
}

async fn probe_omp_version(state: &AppState) -> Option<String> {
    match run_omp_capture(state, &["--version"], OMP_CONFIG_TIMEOUT).await {
        Ok((true, v)) => v
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

fn format_critical_failure_output(
    rollback_note: &str,
    report: &crate::contracts::OmpSelfTestReport,
    update_output: &str,
) -> String {
    let mut lines = vec![rollback_note.to_string()];
    for check in report
        .checks
        .iter()
        .filter(|c| !c.passed && c.severity == "critical")
    {
        match check.detail.as_deref().filter(|d| !d.trim().is_empty()) {
            Some(detail) => lines.push(format!("- {}：{}", check.label, detail.trim())),
            None => lines.push(format!("- {}：未通过", check.label)),
        }
    }
    let trimmed_update = update_output.trim();
    if !trimmed_update.is_empty() {
        lines.push(String::new());
        lines.push(trimmed_update.to_string());
    }
    lines.join("\n")
}

/// Attempts to restore a standalone backup and verifies via `omp --version` that the configured
/// launcher actually recovered. Keeps the backup file on disk whenever restore fails or recovery
/// cannot be verified, returning `(rolled_back, version_after, note)`.
async fn attempt_verified_rollback(
    state: &AppState,
    backup_outcome: &crate::omp_verify::OmpBackupOutcome,
    version_before: Option<&str>,
    broken_version: Option<&str>,
    reason_prefix: &str,
) -> (bool, Option<String>, String) {
    use crate::omp_verify::OmpBackupOutcome;

    match backup_outcome {
        OmpBackupOutcome::BackedUp {
            target_path,
            backup_path,
            ..
        } => {
            emit_omp_update_stage(
                state,
                "rolling_back",
                Some("正在从备份恢复先前的 OMP 版本并验证".to_string()),
            );
            let target_owned = target_path.clone();
            let bak_owned = backup_path.clone();
            let restore_res = tokio::task::spawn_blocking(move || {
                crate::omp_verify::restore_omp_backup(&target_owned, &bak_owned)
            })
            .await;

            match restore_res {
                Ok(Ok(())) => {
                    let version_after = probe_omp_version(state).await;
                    if crate::omp_verify::is_rollback_verified(
                        version_before,
                        broken_version,
                        version_after.as_deref(),
                    ) {
                        crate::omp_verify::cleanup_omp_backup(backup_path);
                        let note = format!(
                            "{reason_prefix}，已自动回滚并验证恢复至 OMP {}。",
                            version_after.as_deref().unwrap_or("原版本")
                        );
                        (true, version_after, note)
                    } else {
                        let note = format!(
                            "{reason_prefix}；已尝试恢复二进制文件，但回滚后版本校验未确认恢复（更新前：{}，当前：{}）。已保留备份文件供手动恢复：{}",
                            version_before.unwrap_or("未知"),
                            version_after.as_deref().unwrap_or("无法执行"),
                            backup_path.display()
                        );
                        (false, version_after, note)
                    }
                }
                Ok(Err(err)) => {
                    let version_after = probe_omp_version(state).await;
                    (
                        false,
                        version_after,
                        format!(
                            "{reason_prefix}，且自动回滚失败：{err}。已保留备份文件供手动恢复：{}",
                            backup_path.display()
                        ),
                    )
                }
                Err(err) => {
                    let version_after = probe_omp_version(state).await;
                    (
                        false,
                        version_after,
                        format!(
                            "{reason_prefix}，且回滚任务异常：{err}。已保留备份文件供手动恢复：{}",
                            backup_path.display()
                        ),
                    )
                }
            }
        }
        OmpBackupOutcome::ManagedInstall { reason, .. } => {
            let version_after = probe_omp_version(state).await;
            (
                false,
                version_after,
                format!("{reason_prefix}，无法自动回滚：{reason}"),
            )
        }
        OmpBackupOutcome::Unavailable { reason } => {
            let version_after = probe_omp_version(state).await;
            (
                false,
                version_after,
                format!("{reason_prefix}，无法自动回滚（{reason}）。"),
            )
        }
    }
}

/// `omp_update_run` (§7): backs up standalone binary, runs `omp update`, verifies with offline
/// zero-token self-test, and automatically rolls back (with version verification) on failure
/// unless `force` is true.
#[tauri::command]
pub async fn omp_update_run(
    state: tauri::State<'_, AppState>,
    force: Option<bool>,
) -> Result<OmpUpdateResult, String> {
    use crate::omp_verify::OmpBackupOutcome;

    let force = force.unwrap_or(false);

    emit_omp_update_stage(
        &state,
        "backing_up",
        Some("正在检查并备份当前 OMP 二进制文件".to_string()),
    );
    let (exe, _) = omp_exe(&state);
    let version_before = probe_omp_version(&state).await;
    let backup_outcome = {
        let exe_for_backup = exe.clone();
        tokio::task::spawn_blocking(move || crate::omp_verify::prepare_omp_backup(&exe_for_backup))
            .await
            .unwrap_or_else(|err| OmpBackupOutcome::Unavailable {
                reason: format!("备份任务异常：{err}"),
            })
    };

    emit_omp_update_stage(
        &state,
        "updating",
        Some("正在下载并安装新版 OMP".to_string()),
    );
    let update_res = run_omp_capture(&state, &["update"], OMP_UPDATE_RUN_TIMEOUT).await;

    let output = match update_res {
        Ok((true, out)) => out,
        Ok((false, out)) => {
            let err_msg = update_error(&out);
            let version_after_fail = probe_omp_version(&state).await;
            match &backup_outcome {
                OmpBackupOutcome::BackedUp {
                    target_path,
                    backup_path,
                    before_fingerprint,
                } => {
                    if crate::omp_verify::is_binary_still_working(
                        before_fingerprint.as_ref(),
                        target_path,
                        version_before.as_deref(),
                        version_after_fail.as_deref(),
                    ) {
                        crate::omp_verify::cleanup_omp_backup(backup_path);
                        emit_omp_update_stage(&state, "done", None);
                        return Ok(OmpUpdateResult {
                            success: false,
                            output: err_msg,
                            version_after: version_after_fail,
                            rolled_back: false,
                            self_test: None,
                        });
                    }
                    let (rolled_back, version_after, note) = attempt_verified_rollback(
                        &state,
                        &backup_outcome,
                        version_before.as_deref(),
                        version_after_fail.as_deref(),
                        "omp update 失败且检测到二进制状态异常",
                    )
                    .await;
                    emit_omp_update_stage(&state, "done", Some(note.clone()));
                    return Ok(OmpUpdateResult {
                        success: false,
                        output: format!("{note}\n\n{err_msg}"),
                        version_after,
                        rolled_back,
                        self_test: None,
                    });
                }
                _ => {
                    emit_omp_update_stage(&state, "done", None);
                    return Ok(OmpUpdateResult {
                        success: false,
                        output: err_msg,
                        version_after: version_after_fail,
                        rolled_back: false,
                        self_test: None,
                    });
                }
            }
        }
        Err(err) => {
            let version_after_fail = probe_omp_version(&state).await;
            match &backup_outcome {
                OmpBackupOutcome::BackedUp {
                    target_path,
                    backup_path,
                    before_fingerprint,
                } => {
                    if crate::omp_verify::is_binary_still_working(
                        before_fingerprint.as_ref(),
                        target_path,
                        version_before.as_deref(),
                        version_after_fail.as_deref(),
                    ) {
                        crate::omp_verify::cleanup_omp_backup(backup_path);
                        emit_omp_update_stage(&state, "done", Some(err.clone()));
                        return Err(err);
                    }
                    let (rolled_back, version_after, note) = attempt_verified_rollback(
                        &state,
                        &backup_outcome,
                        version_before.as_deref(),
                        version_after_fail.as_deref(),
                        &format!("omp update 异常中断（{err}）"),
                    )
                    .await;
                    emit_omp_update_stage(&state, "done", Some(note.clone()));
                    return Ok(OmpUpdateResult {
                        success: false,
                        output: note,
                        version_after,
                        rolled_back,
                        self_test: None,
                    });
                }
                _ => {
                    emit_omp_update_stage(&state, "done", Some(err.clone()));
                    return Err(err);
                }
            }
        }
    };

    emit_omp_update_stage(
        &state,
        "verifying",
        Some("正在执行离线零 Token 引擎自检".to_string()),
    );
    let report = crate::omp_verify::run_engine_selftest(&state).await;

    if report.critical_failure && !force {
        let (rolled_back, version_after, rollback_note) = attempt_verified_rollback(
            &state,
            &backup_outcome,
            version_before.as_deref(),
            report.version.as_deref(),
            "新版本引擎关键自检未通过",
        )
        .await;
        let failure_output = format_critical_failure_output(&rollback_note, &report, &output);
        emit_omp_update_stage(&state, "done", Some(rollback_note));
        return Ok(OmpUpdateResult {
            success: false,
            output: failure_output,
            version_after,
            rolled_back,
            self_test: Some(report),
        });
    }

    if let OmpBackupOutcome::BackedUp { backup_path, .. } = &backup_outcome {
        crate::omp_verify::cleanup_omp_backup(backup_path);
    }
    let version_after = match report.version.clone() {
        Some(v) => Some(v),
        None => probe_omp_version(&state).await,
    };
    emit_omp_update_stage(&state, "done", None);
    Ok(OmpUpdateResult {
        success: true,
        output: output.trim().to_string(),
        version_after,
        rolled_back: false,
        self_test: Some(report),
    })
}

#[cfg(test)]
mod update_tests {
    use super::*;

    #[test]
    fn parse_up_to_date() {
        let s = parse_update_check("Current version: 18.8.5\n✔ Already up to date\n");
        assert_eq!(s.current.as_deref(), Some("18.8.5"));
        assert_eq!(s.latest.as_deref(), Some("18.8.5"));
        assert!(!s.update_available);
    }

    #[test]
    fn parse_update_available() {
        let s = parse_update_check("Current version: 18.8.5\nNew version available: 18.9.0\n");
        assert_eq!(s.current.as_deref(), Some("18.8.5"));
        assert_eq!(s.latest.as_deref(), Some("18.9.0"));
        assert!(s.update_available);
    }

    #[test]
    fn rate_limit_hint() {
        assert!(update_error("API rate limit exceeded").contains("速率限制"));
    }
}

#[cfg(test)]
mod window_title_tests {
    use super::*;

    #[test]
    fn window_title_appends_identity() {
        assert_eq!(
            window_title("omp-workspace", "bug-fix"),
            "omp-workspace · bug-fix"
        );
        assert_eq!(
            window_title("omp-workspace", "main"),
            "omp-workspace · main"
        );
        assert_eq!(window_title("omp-workspace", ""), "omp-workspace");
        assert_eq!(
            window_title("omp-workspace", "omp-workspace"),
            "omp-workspace"
        );
    }

    #[test]
    fn worktree_dir_name_takes_basename() {
        assert_eq!(
            worktree_dir_name("/repo/.worktrees/bug-fix").as_deref(),
            Some("bug-fix")
        );
        assert_eq!(worktree_dir_name("/repo").as_deref(), Some("repo"));
        assert_eq!(worktree_dir_name("/"), None);
        assert_eq!(worktree_dir_name(""), None);
    }

    #[test]
    fn worktree_identity_outside_repo_is_none() {
        assert_eq!(
            worktree_identity(Path::new("/nonexistent-ompws-path")),
            None
        );
    }

    /// `git -C <dir>` shorthand; skips (passes) when git is not installed.
    fn git(dir: &Path, args: &[&str]) -> bool {
        std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    #[test]
    fn worktree_identity_branch_and_detached_fallback() {
        // Unique empty dir under TMPDIR; basename doubles as the detached fallback.
        let dir = std::env::temp_dir().join(format!("ompws-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        if !git(&dir, &["init", "--quiet", "--initial-branch", "wt-test"]) {
            let _ = std::fs::remove_dir_all(&dir);
            return; // git unavailable: nothing else to verify
        }

        // Unborn branch still reports its name.
        assert_eq!(worktree_identity(&dir).as_deref(), Some("wt-test"));
        // Branch name, not the toplevel directory name.
        assert!(git(&dir, &["checkout", "--quiet", "-b", "feat-1"]));
        assert_eq!(worktree_identity(&dir).as_deref(), Some("feat-1"));

        // Detached HEAD falls back to the worktree directory name.
        assert!(git(&dir, &["config", "user.email", "t@t"]));
        assert!(git(&dir, &["config", "user.name", "t"]));
        assert!(git(
            &dir,
            &["commit", "--quiet", "--allow-empty", "-m", "init"]
        ));
        assert!(git(&dir, &["checkout", "--quiet", "--detach", "HEAD"]));
        let want = dir.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(worktree_identity(&dir).as_deref(), Some(want.as_str()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ideas_dispatch_presets_validation_rejects_missing_default_and_nul() {
        let mut settings = Settings::default();
        assert!(validate(&settings).is_ok());

        settings.ideas_dispatch_preset_id = "nonexistent".to_string();
        assert!(validate(&settings).is_err());

        settings.ideas_dispatch_preset_id = "confirm".to_string();
        settings.ideas_dispatch_presets[0].prefix = "bad\0prefix".to_string();
        assert!(validate(&settings).is_err());
    }
}

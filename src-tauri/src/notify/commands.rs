//! [D] Tauri commands: notifications (docs/ARCHITECTURE.md §7).

use serde::Serialize;

use crate::state::AppState;

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum NotifyTestError {
    #[cfg(target_os = "macos")]
    Unbundled,
    #[cfg(target_os = "macos")]
    Denied,
    System {
        detail: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NotifyAuthStatus {
    Authorized,
    Denied,
    NotDetermined,
    Unbundled,
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    Unsupported,
}

#[tauri::command]
pub async fn notify_test(
    state: tauri::State<'_, AppState>,
    session_id: Option<String>,
) -> Result<(), NotifyTestError> {
    // Manual tests bypass quiet hours, but use the configured notification sound.
    const BODY: &str = "测试通知：通知功能正常";
    #[cfg(target_os = "macos")]
    {
        super::macos::deliver(
            &state,
            "Vecway",
            BODY,
            super::macos::SoundRequest::Test,
            session_id.as_deref(),
        )
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = session_id;
        let sound = state.settings.read().notify_sound;
        super::show_with_plugin(&state, "Vecway", BODY, sound)
    }
}

#[tauri::command]
pub async fn notify_preview_sound(volume: u8) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return super::macos::play_chime(volume).await;

    #[cfg(not(target_os = "macos"))]
    {
        let _ = volume;
        Err("App notification sound is only available on macOS".to_string())
    }
}

#[tauri::command]
pub fn notify_take_session_target(state: tauri::State<'_, AppState>) -> Option<String> {
    state.notification_session_target.lock().take()
}

#[tauri::command]
pub async fn notify_authorization_status() -> Result<NotifyAuthStatus, String> {
    #[cfg(target_os = "macos")]
    return super::macos::authorization_status().await;

    #[cfg(not(target_os = "macos"))]
    Ok(NotifyAuthStatus::Unsupported)
}

#[tauri::command]
pub fn notify_open_system_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return super::macos::open_system_settings();

    #[cfg(not(target_os = "macos"))]
    Err("macOS notification settings are only available on macOS".to_string())
}

#[tauri::command]
pub fn notify_set_viewed_session(state: tauri::State<'_, AppState>, session_id: Option<String>) {
    *state.notification_viewed_session.write() = session_id;
}

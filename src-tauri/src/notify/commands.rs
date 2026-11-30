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

#[tauri::command]
pub async fn notify_test(state: tauri::State<'_, AppState>) -> Result<(), NotifyTestError> {
    let sound = state.settings.read().notify_sound;
    #[cfg(target_os = "macos")]
    return super::macos::deliver("Vecway", "测试通知：通知功能正常", sound).await;

    #[cfg(not(target_os = "macos"))]
    super::show_with_plugin(&state, "Vecway", "测试通知：通知功能正常", sound)
}

#[tauri::command]
pub fn notify_set_viewed_session(state: tauri::State<'_, AppState>, session_id: Option<String>) {
    *state.notification_viewed_session.write() = session_id;
}

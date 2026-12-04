//! [D] Backlog store + prompt assembly + quick-capture shortcut.

pub mod commands;
pub mod export;
pub mod images;
pub mod prompt;
pub mod shortcut;
pub mod store;

use tauri::Emitter as _;

use crate::state::{AppEvent, AppState};

fn run_startup_maintenance(state: &AppState) -> bool {
    let mut changed = false;
    // Idempotent: move backlog images into the durable dir (originals kept).
    let moved = images::migrate(&state.db.lock(), &crate::paths::images_dir());
    match moved {
        Ok(n) if n > 0 => {
            changed = true;
            tracing::info!("backlog: moved images of {n} item(s) to the durable dir");
        }
        Ok(_) => {}
        Err(e) => tracing::warn!("backlog image migration failed: {e}"),
    }
    // Finished items older than 30 days move to the trash first (so they get a fresh 7-day grace).
    let archived = store::archive_finished(&state.db.lock(), chrono::Utc::now());
    match archived {
        Ok(n) if n > 0 => {
            changed = true;
            tracing::info!("backlog: moved {n} old finished item(s) to the trash");
        }
        Ok(_) => {}
        Err(e) => tracing::warn!("backlog finished archive failed: {e}"),
    }
    // Trash keeps 7 days; rows (and their images) older than that go for good.
    let purged = store::purge_expired(&state.db.lock(), chrono::Utc::now());
    match purged {
        Ok(n) if n > 0 => {
            changed = true;
            tracing::info!("backlog: purged {n} expired trashed item(s)");
        }
        Ok(_) => {}
        Err(e) => tracing::warn!("backlog trash purge failed: {e}"),
    }
    changed
}

/// Register the global quick-capture shortcut and defer startup maintenance
/// (image migration, 30-day archive, 7-day trash purge) off the synchronous
/// setup path onto a background blocking task. Dispatched items are completed
/// only manually by the user (no auto-complete on session acceptance).
pub fn init(state: AppState) {
    let released = store::release_interrupted_prompts(&state.db.lock());
    notify_if_changed(&state, released, "releasing interrupted prompts");
    shortcut::spawn(state.clone());
    tauri::async_runtime::spawn(async move {
        let st = state.clone();
        match tokio::task::spawn_blocking(move || run_startup_maintenance(&st)).await {
            Ok(true) => notify_changed(&state),
            Ok(false) => {}
            Err(e) => tracing::warn!("backlog startup maintenance failed: {e}"),
        }
    });
}

/// Admission and settlement are separate. Only the receipt for this request can
/// complete its associated ideas; removing its sender (withdrawal or process
/// exit) releases the same rows back to pending.
pub(crate) async fn track_prompt(
    state: AppState,
    ids: Vec<String>,
    session_id: String,
    receipt: tokio::sync::oneshot::Receiver<serde_json::Value>,
) {
    let request = uuid::Uuid::new_v4().to_string();
    let claimed = store::begin_prompt(&state.db.lock(), &ids, &session_id, &request);
    if !notify_if_changed(&state, claimed, "recording prompt admission") {
        return;
    }
    let completed = receipt
        .await
        .is_ok_and(|frame| successful_prompt_result(&frame));
    let changed = store::finish_prompt(&state.db.lock(), &request, completed);
    notify_if_changed(&state, changed, "recording prompt settlement");
}

fn notify_if_changed(state: &AppState, changed: rusqlite::Result<bool>, operation: &str) -> bool {
    match changed {
        Ok(true) => {
            notify_changed(state);
            true
        }
        Ok(false) => false,
        Err(error) => {
            tracing::warn!("backlog: {operation} failed: {error}");
            false
        }
    }
}

fn successful_prompt_result(frame: &serde_json::Value) -> bool {
    use serde_json::Value;
    frame.get("type").and_then(Value::as_str) == Some("prompt_result")
        && frame.get("agentInvoked").and_then(Value::as_bool) == Some(true)
        && frame.get("status").and_then(Value::as_str) == Some("completed")
}

/// Emit `backlog:changed` (frontend) + `AppEvent::BacklogChanged` (bus).
pub fn notify_changed(state: &AppState) {
    let _ = state.app.emit("backlog:changed", ());
    state.emit(AppEvent::BacklogChanged);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_successful_agent_invocation_is_a_completion() {
        for (kind, status, invoked, expected) in [
            ("response", "completed", true, false),
            ("prompt_result", "completed", false, false),
            ("prompt_result", "error", true, false),
            ("prompt_result", "aborted", true, false),
            ("prompt_result", "completed", true, true),
        ] {
            assert_eq!(
                successful_prompt_result(&json!({
                    "type": kind, "status": status, "agentInvoked": invoked,
                })),
                expected
            );
        }
    }
}

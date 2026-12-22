//! AppState + event bus (docs/ARCHITECTURE.md §5).
// Variants/methods are consumed by module stubs filled in later.
#![allow(dead_code)]

use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::broadcast;

use crate::contracts::{SessionStatus, Settings};

#[derive(Debug, Clone)]
pub enum AppEvent {
    /// Lifecycle metadata internally; original allowed RPC payload on mobile.
    RpcFrame {
        session_id: String,
        frame: Arc<serde_json::Value>,
    },
    RpcProcess {
        session_id: String,
        running: bool,
        exit_code: Option<i32>,
    },
    /// After a UI response was written.
    UiResponded {
        session_id: String,
        request_id: String,
    },
    /// User sent prompt/steer/follow_up.
    PromptSent {
        session_id: String,
    },
    /// A `navigate_tree` moved the session's leaf; clients refetch the
    /// transcript and re-filter to the new root→leaf path. Desktop receives
    /// the `tree:navigated` Tauri event, mobile the SSE `touch` event.
    TreeNavigated {
        session_id: String,
    },
    SessionAccepted {
        session_id: String,
    },
    SessionStatusChanged {
        session_id: String,
        old: SessionStatus,
        new: SessionStatus,
    },
    SessionsChanged {
        ids: Vec<String>,
    },
    TodosChanged,
    BacklogChanged,
    ServicesChanged,
    SchedulesChanged,
    /// Privacy entries mutated; frontend receives `privacy_changed` (no payload).
    PrivacyChanged,
}

/// A slow catalog refresh or notification must not pin streaming snapshots.
/// Only connected SSE clients consume the full mobile wire events.
#[derive(Clone)]
pub struct EventBus {
    native: broadcast::Sender<AppEvent>,
    mobile: broadcast::Sender<AppEvent>,
}

impl EventBus {
    fn new() -> Self {
        Self {
            native: broadcast::channel(1024).0,
            mobile: broadcast::channel(1024).0,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<AppEvent> {
        self.native.subscribe()
    }

    pub fn subscribe_mobile(&self) -> broadcast::Receiver<AppEvent> {
        self.mobile.subscribe()
    }

    fn publish(&self, event: AppEvent) {
        // Publish before native handlers can emit a derived status change.
        if self.mobile.receiver_count() != 0 {
            let forward = match &event {
                AppEvent::RpcFrame { frame, .. } => {
                    crate::mobile::server::rpc_frame_is_forwarded(frame)
                }
                AppEvent::TodosChanged
                | AppEvent::SchedulesChanged
                | AppEvent::SessionStatusChanged { .. }
                | AppEvent::PromptSent { .. }
                | AppEvent::UiResponded { .. }
                | AppEvent::TreeNavigated { .. } => true,
                _ => false,
            };
            if forward {
                let _ = self.mobile.send(event.clone());
            }
        }
        let event = match event {
            AppEvent::RpcFrame { session_id, frame } => {
                let Some(frame) = native_rpc_frame(frame) else {
                    return;
                };
                AppEvent::RpcFrame { session_id, frame }
            }
            other => other,
        };
        let _ = self.native.send(event);
    }
}

/// Keep the clocks and settlement fields read by the catalog, auto-title,
/// idle suspension and schedules. Dialog todos need their complete request.
fn native_rpc_frame(frame: Arc<Value>) -> Option<Arc<Value>> {
    let kind = frame["type"].as_str()?;
    let event = match kind {
        "session_settled" | "subagent_lifecycle" => json!({ "type": kind }),
        "prompt_result" => json!({
            "type": kind, "id": frame["id"], "status": frame["status"],
            "agentInvoked": frame["agentInvoked"], "sessionSettled": frame["sessionSettled"],
        }),
        "extension_ui_request" => {
            let method = frame["method"].as_str()?;
            return (method == "cancel" || crate::rpc::is_dialog_method(method)).then_some(frame);
        }
        "agent_start" | "message_end" | "agent_end" => {
            let message = &frame["message"];
            let mut event = json!({
                "type": kind, "timestamp": frame["timestamp"],
                "message": {
                    "timestamp": message["timestamp"], "role": message["role"],
                    "stopReason": message["stopReason"],
                },
            });
            if kind == "agent_end" {
                event["isTerminal"] = frame["isTerminal"].clone();
                event["awaitingAsyncWork"] = frame["awaitingAsyncWork"].clone();
                if let Some(last) = frame["messages"]
                    .as_array()
                    .and_then(|rows| rows.iter().rev().find(|m| m["role"] == "assistant"))
                {
                    event["messages"] =
                        json!([{"role": "assistant", "stopReason": last["stopReason"]}]);
                }
            }
            event
        }
        _ => return None,
    };
    Some(Arc::new(event))
}

#[derive(Clone)]
pub struct AppState {
    pub app: tauri::AppHandle,
    pub db: Arc<parking_lot::Mutex<rusqlite::Connection>>,
    pub bus: EventBus,
    pub settings: Arc<parking_lot::RwLock<Settings>>,
    pub(crate) notification_viewed_session: Arc<parking_lot::RwLock<Option<String>>>,
    /// Latest notification click, retained until the desktop listener is ready to consume it.
    pub(crate) notification_session_target: Arc<parking_lot::Mutex<Option<String>>>,
}

impl AppState {
    pub fn new(app: tauri::AppHandle, db: rusqlite::Connection, settings: Settings) -> Self {
        Self {
            app,
            db: Arc::new(parking_lot::Mutex::new(db)),
            bus: EventBus::new(),
            settings: Arc::new(parking_lot::RwLock::new(settings)),
            notification_viewed_session: Arc::default(),
            notification_session_target: Arc::default(),
        }
    }

    pub fn emit(&self, event: AppEvent) {
        self.bus.publish(event);
    }
}

/// Emit `schedules:changed` to the desktop webview and `AppEvent::SchedulesChanged` to the mobile SSE bus.
pub fn emit_schedules_changed(state: &AppState) {
    use tauri::Emitter as _;
    let _ = state.app.emit("schedules:changed", ());
    state.emit(AppEvent::SchedulesChanged);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rpc(frame: Arc<Value>) -> AppEvent {
        AppEvent::RpcFrame {
            session_id: "test".into(),
            frame,
        }
    }

    fn next_frame(rx: &mut broadcast::Receiver<AppEvent>) -> Arc<Value> {
        let AppEvent::RpcFrame { frame, .. } = rx.try_recv().unwrap() else {
            panic!("expected an RPC frame");
        };
        frame
    }

    #[test]
    fn stalled_native_reader_does_not_pin_replay_or_lose_settlement_to_deltas() {
        let bus = EventBus::new();
        let mut native = bus.subscribe();
        let replay = Arc::new(json!({
            "type": "agent_end", "timestamp": 17, "isTerminal": false, "awaitingAsyncWork": true,
            "messages": [
                {"role":"assistant", "stopReason":"stop"},
                {"role":"assistant", "content":"x".repeat(1024 * 1024), "stopReason":"error"},
                {"role":"toolResult"}
            ]
        }));
        let weak = Arc::downgrade(&replay);
        bus.publish(rpc(replay));
        assert!(weak.upgrade().is_none());
        for _ in 0..2048 {
            bus.publish(rpc(Arc::new(json!({"type":"message_update"}))));
        }
        let end = next_frame(&mut native);
        assert_eq!(
            end["messages"],
            json!([{"role":"assistant","stopReason":"error"}])
        );
        assert_eq!(end["timestamp"], 17);
        assert_eq!(end["isTerminal"], false);
        assert_eq!(end["awaitingAsyncWork"], true);
        assert!(native.is_empty());
    }

    #[test]
    fn mobile_keeps_full_ordered_stream_but_not_private_dialogs() {
        let bus = EventBus::new();
        let mut native = bus.subscribe();
        let mut mobile = bus.subscribe_mobile();
        let update = Arc::new(json!({"type":"message_update","message":{"content":"full"}}));
        let end = Arc::new(json!({"type":"message_end","message":{
            "timestamp": 42, "role":"assistant", "content":"full", "stopReason":"stop"
        }}));
        let ask = Arc::new(json!({"type":"extension_ui_request","method":"form","html":"private"}));
        bus.publish(rpc(update.clone()));
        bus.publish(rpc(end.clone()));
        bus.publish(rpc(ask.clone()));
        bus.publish(AppEvent::TodosChanged);
        assert!(Arc::ptr_eq(&next_frame(&mut mobile), &update));
        assert!(Arc::ptr_eq(&next_frame(&mut mobile), &end));
        assert!(matches!(mobile.try_recv(), Ok(AppEvent::TodosChanged)));
        let message = next_frame(&mut native);
        assert_eq!(message["message"]["timestamp"], 42);
        assert_eq!(message["message"]["stopReason"], "stop");
        assert!(message["message"].get("content").is_none());
        assert_eq!(next_frame(&mut native), ask);
        assert!(matches!(native.try_recv(), Ok(AppEvent::TodosChanged)));
    }

    #[test]
    fn cancellation_and_automation_completion_reach_only_the_native_consumers() {
        let bus = EventBus::new();
        let mut native = bus.subscribe();
        let mobile = bus.subscribe_mobile();
        bus.publish(rpc(Arc::new(json!({
            "type": "extension_ui_request", "method": "cancel", "targetId": "dialog"
        }))));
        bus.publish(rpc(Arc::new(json!({
            "type": "prompt_result", "id": "run", "agentInvoked": true,
            "status": "completed", "sessionSettled": false, "output": "private"
        }))));
        bus.publish(rpc(Arc::new(json!({"type": "session_settled"}))));
        let cancel = next_frame(&mut native);
        assert_eq!(
            crate::todos::detect::cancel_target(&cancel).as_deref(),
            Some("dialog")
        );
        let result = next_frame(&mut native);
        assert!(result.get("output").is_none());
        assert!(matches!(
            crate::schedules::runner::classify_resume_result(&result, "run"),
            crate::schedules::runner::ResumeResult::CompletedUnsettled
        ));
        assert_eq!(next_frame(&mut native)["type"], "session_settled");
        assert!(mobile.is_empty());
    }

    #[test]
    fn slow_mobile_stream_can_resync_and_reconnect_without_pinning_the_backlog() {
        let bus = EventBus::new();
        let mut mobile = bus.subscribe_mobile();
        let update = Arc::new(json!({"type":"message_update","message":{"content":"partial"}}));
        let weak = Arc::downgrade(&update);
        for _ in 0..2048 {
            bus.publish(rpc(update.clone()));
        }
        drop(update);
        assert!(matches!(
            mobile.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(_))
        ));
        drop(mobile);
        assert!(weak.upgrade().is_none());
        let mut next = bus.subscribe_mobile();
        bus.publish(AppEvent::TreeNavigated {
            session_id: "new".into(),
        });
        assert!(matches!(
            next.try_recv(),
            Ok(AppEvent::TreeNavigated { .. })
        ));
        assert!(next.is_empty());
    }
}

//! JSON and lifecycle bridge between Tauri and the macOS lid controller.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Status,
    Check,
    Stop,
    Rehearse,
    Hotspot,
    Restore,
}

#[tauri::command]
pub(crate) async fn lid_control(request: Value) -> Result<Value, String> {
    let valid = request.as_object().is_some_and(|req| {
        let action = req.get("action").and_then(Value::as_str);
        match action {
            Some("save") => {
                req.get("config").is_some_and(Value::is_object)
                    && req.get("password").is_none_or(Value::is_string)
                    && req
                        .keys()
                        .all(|key| matches!(key.as_str(), "action" | "config" | "password"))
            }
            Some(
                "status" | "check" | "authorize" | "revoke" | "start" | "stop" | "rehearse"
                | "hotspot" | "restore" | "location",
            ) => req.len() == 1,
            _ => false,
        }
    });
    if !valid {
        return Err("无效的合盖控制请求".into());
    }
    dispatch(request).await
}

pub(crate) async fn remote(action: Action, lan: bool) -> Result<Value, String> {
    let request = if lan {
        json!({"action": action, "_lan": true})
    } else {
        json!({"action": action})
    };
    let mut snapshot = dispatch(request).await?;
    if let Some(snapshot) = snapshot.as_object_mut() {
        snapshot.remove("apps");
        if let Some(config) = snapshot.get_mut("config").and_then(Value::as_object_mut) {
            config.remove("pause");
            config.remove("keep");
        }
    }
    Ok(snapshot)
}

async fn dispatch(request: Value) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    return tokio::task::spawn_blocking(move || macos::request(&request))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err("合盖控制仅支持 macOS".into())
    }
}

pub(crate) fn advertise(port: u16) {
    #[cfg(target_os = "macos")]
    // SAFETY: The Swift entry accepts any valid port; zero stops advertising.
    unsafe {
        macos::vecway_lid_advertise(i32::from(port));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = port;
}

#[cfg(target_os = "macos")]
pub(crate) use macos::{finish_exit, init, on_exit_requested, watchdog_entry};

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use crate::state::AppState;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::{Arc, OnceLock};
    use tauri::Emitter as _;

    type ReceiveBytes = extern "C" fn(*const u8, usize, *mut c_void);
    type ReceiveResult = extern "C" fn(bool, *const u8, usize, *mut c_void);
    static DB: OnceLock<Arc<parking_lot::Mutex<rusqlite::Connection>>> = OnceLock::new();
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    // Running, cleanup in progress, or safe to exit.
    static EXIT: AtomicU8 = AtomicU8::new(0);

    unsafe extern "C" {
        fn vecway_lid_request(
            input: *const u8,
            count: usize,
            receive: ReceiveResult,
            context: *mut c_void,
        );
        fn vecway_lid_watchdog(pid: i32, ready: *const u8, count: usize);
        pub(super) fn vecway_lid_advertise(port: i32);
    }

    pub(super) fn request(request: &Value) -> Result<Value, String> {
        let input = serde_json::to_vec(request).map_err(|e| e.to_string())?;
        let mut output: Option<Result<Value, String>> = None;
        // SAFETY: Swift borrows the input and invokes receive synchronously,
        // while the output context is still alive and uniquely borrowed.
        unsafe {
            vecway_lid_request(
                input.as_ptr(),
                input.len(),
                receive,
                std::ptr::from_mut(&mut output).cast(),
            );
        }
        output.unwrap_or_else(|| Err("合盖控制未返回结果".into()))
    }

    extern "C" fn receive(ok: bool, bytes: *const u8, count: usize, context: *mut c_void) {
        // Swift may supply a null pointer for an empty error string.
        let bytes = if count == 0 {
            &[]
        } else {
            // SAFETY: Swift supplies a live buffer for this synchronous call.
            unsafe { std::slice::from_raw_parts(bytes, count) }
        };
        let output = if ok {
            serde_json::from_slice(bytes).map_err(|e| e.to_string())
        } else {
            Err(String::from_utf8_lossy(bytes).into_owned())
        };
        // SAFETY: Context is the unique Option<Result<...>> borrowed above.
        unsafe {
            *context.cast::<Option<Result<Value, String>>>() = Some(output);
        }
    }

    #[no_mangle]
    extern "C" fn vecway_lid_copy_keys(receive: ReceiveBytes, context: *mut c_void) {
        let Some(db) = DB.get() else { return };
        // Read at authentication time so an open BLE link cannot outlive revocation.
        let keys = crate::mobile::auth::lid_bluetooth_keys(&db.lock());
        if !keys.is_empty() {
            let bytes = keys.as_flattened();
            receive(bytes.as_ptr(), bytes.len(), context);
        }
    }

    #[no_mangle]
    extern "C" fn vecway_lid_agents_busy() -> bool {
        crate::rpc::registry().read().values().any(|handle| {
            handle.is_usable()
                && (handle.streaming.load(Ordering::SeqCst) || !handle.pending_ui.lock().is_empty())
        })
    }

    #[no_mangle]
    extern "C" fn vecway_lid_notify(note: *const u8, count: usize) {
        if count == 0 {
            return;
        }
        // SAFETY: Called synchronously with the live UTF-8 buffer in Bridge.swift.
        let body = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(note, count) })
            .into_owned();
        tauri::async_runtime::spawn(async move {
            let _ = crate::notify::deliver_macos_if_authorized("合盖运行", &body, false).await;
        });
    }

    #[no_mangle]
    extern "C" fn vecway_lid_session_active(active: bool) {
        if let Some(app) = APP.get() {
            let _ = app.emit("lid-session-active", active);
        }
    }

    pub(crate) fn init(state: &AppState) {
        let _ = DB.set(state.db.clone());
        let _ = APP.set(state.app.clone());
        tauri::async_runtime::spawn(async {
            if let Err(err) = dispatch(json!({"action": "bootstrap"})).await {
                tracing::warn!("lid bootstrap: {err}");
            }
        });
    }

    pub(crate) fn watchdog_entry() {
        let mut args = std::env::args_os().skip(1);
        if args.next().as_deref() != Some(std::ffi::OsStr::new("--vecway-lid-watchdog")) {
            return;
        }
        let pid = args
            .next()
            .and_then(|value| value.to_str()?.parse::<i32>().ok());
        let ready = args.next().and_then(|value| value.into_string().ok());
        if let (Some(pid), Some(ready)) = (
            pid.filter(|pid| *pid > 1),
            ready.filter(|ready| !ready.is_empty()),
        ) {
            // SAFETY: Swift borrows ready for the duration of this synchronous call.
            unsafe { vecway_lid_watchdog(pid, ready.as_ptr(), ready.len()) };
        }
        std::process::exit(2);
    }

    pub(crate) fn on_exit_requested(
        app: &tauri::AppHandle,
        code: Option<i32>,
        api: &tauri::ExitRequestApi,
    ) {
        if EXIT.load(Ordering::Acquire) == 2 {
            return;
        }
        api.prevent_exit();
        if EXIT
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                cleanup().await;
                app.exit(code.unwrap_or(0));
            });
        }
    }

    async fn cleanup() {
        super::advertise(0);
        if let Err(err) = dispatch(json!({"action": "shutdown"})).await {
            tracing::warn!("lid shutdown: {err}");
        }
        EXIT.store(2, Ordering::Release);
    }

    pub(crate) fn finish_exit() {
        if EXIT.load(Ordering::Acquire) == 2 {
            return;
        }
        // Forced restart can bypass ExitRequested prevention. Give the worker
        // a bounded opportunity to roll back before the crash watchdog takes over.
        tauri::async_runtime::block_on(async {
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), cleanup()).await;
        });
    }
}

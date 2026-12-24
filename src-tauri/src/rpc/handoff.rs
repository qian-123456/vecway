//! Installation reserves the session topology. Only the separate, explicit
//! relaunch transaction may freeze dispatch and bypass normal shutdown.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::SessionHandle;
use crate::state::AppState;
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

#[cfg(target_os = "macos")]
mod keeper;
#[cfg(target_os = "macos")]
pub use keeper::{run_update_keeper, UPDATE_KEEPER_FLAG};
#[cfg(target_os = "macos")]
pub(crate) use keeper::{Snapshot, Transfer};

static TOPOLOGY: RwLock<()> = RwLock::const_new(());
static DISPATCH: RwLock<()> = RwLock::const_new(());
static RESERVATION: parking_lot::Mutex<Option<Reservation>> = parking_lot::Mutex::new(None);
static COMMITTED: AtomicBool = AtomicBool::new(false);
static RECONNECTING: AtomicBool = AtomicBool::new(false);
const BUSY: &str = "App update in progress; try again after it completes";

pub(crate) fn init() {
    #[cfg(target_os = "macos")]
    RECONNECTING.store(keeper::ticket_path().exists(), Ordering::Release);
}

pub(crate) fn enter() -> Result<RwLockReadGuard<'static, ()>, String> {
    if RECONNECTING.load(Ordering::Acquire) {
        return Err(BUSY.into());
    }
    TOPOLOGY.try_read().map_err(|_| BUSY.into())
}

pub(super) fn dispatch() -> Result<RwLockReadGuard<'static, ()>, String> {
    DISPATCH.try_read().map_err(|_| BUSY.into())
}

struct Reservation {
    _topology: RwLockWriteGuard<'static, ()>,
    _dispatch: Option<RwLockWriteGuard<'static, ()>>,
    #[cfg(target_os = "macos")]
    keeper: Option<keeper::Keeper>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preparation {
    blocked: bool,
    session_ids: Vec<String>,
}

fn transferable(handle: &SessionHandle) -> bool {
    #[cfg(not(target_os = "macos"))]
    return false;
    #[cfg(target_os = "macos")]
    {
        handle.is_usable()
            && handle.transfer.available()
            && handle.pending.is_empty()
            && handle.prompt_results.is_empty()
            && !super::automation_resume_guarded(handle.pid)
    }
}

#[tauri::command]
pub(crate) async fn app_update_prepare(relaunch: bool) -> Result<Preparation, String> {
    let mut result = Preparation {
        blocked: true,
        session_ids: Vec::new(),
    };
    let Ok(topology) = TOPOLOGY.try_write() else {
        return Ok(result);
    };
    let dispatch = if relaunch {
        let Ok(guard) = DISPATCH.try_write() else {
            return Ok(result);
        };
        Some(guard)
    } else {
        None
    };
    result.session_ids = crate::terminal::commands::omp_terminal_ids();
    if !result.session_ids.is_empty()
        || RECONNECTING.load(Ordering::Acquire)
        || !super::STOPPING_HANDLES.lock().is_empty()
    {
        return Ok(result);
    }
    let handles: Vec<Arc<SessionHandle>> = super::registry().read().values().cloned().collect();
    result.session_ids = handles
        .iter()
        .map(|h| h.session_id.read().clone())
        .collect();
    if !handles.iter().all(|h| transferable(h)) {
        return Ok(result);
    }
    #[cfg(target_os = "macos")]
    let keeper = if !handles.is_empty() {
        match keeper::Keeper::prepare(handles, relaunch).await {
            Ok(keeper) => keeper,
            Err(error) => {
                tracing::warn!("Update handoff unavailable: {error}");
                return Ok(result);
            }
        }
    } else {
        None
    };
    *RESERVATION.lock() = Some(Reservation {
        _topology: topology,
        _dispatch: dispatch,
        #[cfg(target_os = "macos")]
        keeper,
    });
    result.blocked = false;
    Ok(result)
}

#[tauri::command]
pub(crate) fn app_update_release() {
    if !committed() {
        RESERVATION.lock().take();
    }
}

pub(crate) fn check_keeper() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Some(keeper) = RESERVATION.lock().as_mut().and_then(|r| r.keeper.as_mut()) {
        keeper.check().map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn commit_relaunch() {
    #[cfg(target_os = "macos")]
    if let Some(keeper) = RESERVATION.lock().as_mut().and_then(|r| r.keeper.as_mut()) {
        keeper.commit();
        COMMITTED.store(true, Ordering::Release);
    }
}

pub(crate) fn committed() -> bool {
    COMMITTED.load(Ordering::Acquire)
}

#[tauri::command]
pub(crate) async fn app_update_reconnect(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    if RECONNECTING.load(Ordering::Acquire) {
        static RECONNECT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _guard = RECONNECT.lock().await;
        if RECONNECTING.load(Ordering::Acquire) {
            let result = keeper::reconnect(super::process::sink_from_state(&state)).await;
            RECONNECTING.store(false, Ordering::Release);
            return result.map_err(|e| e.to_string());
        }
    }
    Ok(Vec::new())
}

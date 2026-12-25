//! [B] omp --mode rpc process manager, idle suspend, takeover.
//! Cross-module API per docs/ARCHITECTURE.md §9.
#![allow(dead_code)]

mod automation_ext;
mod autotitle;
pub mod commands;
pub(crate) mod fork;
mod forkcut;
pub(crate) mod frame;
pub(crate) mod frame_batch;
pub(crate) mod handoff;
pub(crate) mod jobs;
mod lifecycle;
#[cfg(test)]
mod live_test;
mod plan_ext;
mod privacy_ext;
mod process;
pub(crate) mod sidechat;
mod space_ext;
pub(crate) mod subagents;
pub mod tree;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::Emitter;

use crate::contracts::{LiveSessionInfo, PendingUiRequest, SessionMeta, StartOpts};
use crate::state::{AppEvent, AppState};
use crate::{catalog, paths};

pub(crate) use process::is_dialog_method;
pub use process::{prompt_shape_args, send_command, SessionHandle};

type ResumeLocks = parking_lot::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>;
static REGISTRY: OnceLock<parking_lot::RwLock<HashMap<String, Arc<SessionHandle>>>> =
    OnceLock::new();
static RESUME_LOCKS: OnceLock<ResumeLocks> = OnceLock::new();
static STARTUP_LOCKS: std::sync::LazyLock<ResumeLocks> = std::sync::LazyLock::new(Default::default);
static STOPPING_HANDLES: std::sync::LazyLock<
    parking_lot::Mutex<HashMap<String, Arc<SessionHandle>>>,
> = std::sync::LazyLock::new(Default::default);
static ACTIVITY_GUARDS: std::sync::LazyLock<parking_lot::Mutex<HashMap<String, HashSet<String>>>> =
    std::sync::LazyLock::new(Default::default);
static IDLE_EVICTION_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
    std::sync::LazyLock::new(Default::default);
// Process-scoped reservation installed under dispatch_lock before a correlated
// automation continuation is submitted. Ordinary mutating commands cannot race it.
static AUTOMATION_RESUME_GUARDS: std::sync::LazyLock<parking_lot::Mutex<HashMap<u32, String>>> =
    std::sync::LazyLock::new(Default::default);
static IN_FLIGHT_STARTUPS: std::sync::LazyLock<parking_lot::Mutex<HashMap<u64, String>>> =
    std::sync::LazyLock::new(Default::default);
static IN_FLIGHT_STARTUP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

struct InFlightStartupGuard {
    id: u64,
}

impl Drop for InFlightStartupGuard {
    fn drop(&mut self) {
        IN_FLIGHT_STARTUPS.lock().remove(&self.id);
    }
}

fn register_in_flight_startup(cwd: String) -> InFlightStartupGuard {
    let id = IN_FLIGHT_STARTUP_SEQ.fetch_add(1, Ordering::Relaxed);
    IN_FLIGHT_STARTUPS.lock().insert(id, cwd);
    InFlightStartupGuard { id }
}

/// `(startup_id, cwd)` pairs for RPC session spawns currently between preflight and registry publication.
pub(crate) fn in_flight_startup_cwds() -> Vec<(String, String)> {
    IN_FLIGHT_STARTUPS
        .lock()
        .iter()
        .map(|(id, cwd)| (format!("starting-{id}"), cwd.clone()))
        .collect()
}

pub(crate) fn automation_resume_guarded(pid: u32) -> bool {
    AUTOMATION_RESUME_GUARDS.lock().contains_key(&pid)
}

pub(crate) fn automation_resume_owned(pid: u32, attempt: &str) -> bool {
    AUTOMATION_RESUME_GUARDS
        .lock()
        .get(&pid)
        .is_some_and(|v| v == attempt)
}

pub(crate) fn clear_automation_resume_guard(pid: u32, attempt: &str) {
    let mut guards = AUTOMATION_RESUME_GUARDS.lock();
    if guards.get(&pid).is_some_and(|v| v == attempt) {
        guards.remove(&pid);
    }
}

pub(crate) fn clear_process_automation_guard(pid: u32) {
    AUTOMATION_RESUME_GUARDS.lock().remove(&pid);
}

pub(crate) async fn reserve_automation_resume(
    state: &AppState,
    session_id: &str,
) -> Result<(Arc<SessionHandle>, String), String> {
    let info = ensure_live(state, session_id, None, None).await?;
    if info.session_id != session_id {
        return Err("恢复的会话与原运行不匹配".to_string());
    }
    let handle = get_handle(session_id).ok_or("会话未运行")?;
    let attempt = uuid::Uuid::new_v4().to_string();
    {
        let _dispatch = handle.dispatch_lock.lock().await;
        if automation_resume_guarded(handle.pid) {
            return Err("该会话已有恢复任务".to_string());
        }
        let response = process::send_command_locked(&handle, json!({"type":"get_state"})).await?;
        let data = response.get("data").unwrap_or(&response);
        let idle = data.get("isSettled").and_then(Value::as_bool) == Some(true)
            && data.get("isStreaming").and_then(Value::as_bool) == Some(false)
            && data.get("hasPendingAsyncWork").and_then(Value::as_bool) == Some(false)
            && data.get("queuedMessageCount").and_then(Value::as_u64) == Some(0);
        if !idle {
            return Err("会话仍在运行或有待处理内容，请完成后重试".to_string());
        }
        AUTOMATION_RESUME_GUARDS
            .lock()
            .insert(handle.pid, attempt.clone());
    }
    Ok((handle, attempt))
}

pub(crate) async fn send_automation_resume(
    state: &AppState,
    handle: &Arc<SessionHandle>,
    attempt: &str,
    text: &str,
) -> Result<Value, String> {
    let response =
        process::send_automation_resume(handle, prompt_command(text, Vec::new(), None), attempt)
            .await?;
    state.emit(AppEvent::PromptSent {
        session_id: handle.session_id.read().clone(),
    });
    Ok(response)
}

pub(crate) fn registry() -> &'static parking_lot::RwLock<HashMap<String, Arc<SessionHandle>>> {
    REGISTRY.get_or_init(Default::default)
}

pub fn session_resume_lock(session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
    RESUME_LOCKS
        .get_or_init(Default::default)
        .lock()
        .entry(session_id.to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

pub fn remove_resume_lock(session_id: &str) {
    if let Some(m) = RESUME_LOCKS.get() {
        let mut locks = m.lock();
        if locks
            .get(session_id)
            .is_some_and(|lock| Arc::strong_count(lock) == 1)
        {
            locks.remove(session_id);
        }
    }
    autotitle::forget(session_id);
}

pub fn get_handle(session_id: &str) -> Option<Arc<SessionHandle>> {
    registry()
        .read()
        .get(session_id)
        .filter(|h| h.is_usable())
        .cloned()
}

pub(crate) fn track_stopping_handle(session_id: &str, handle: &Arc<SessionHandle>) {
    STOPPING_HANDLES
        .lock()
        .insert(session_id.to_string(), handle.clone());
}

pub(crate) fn clear_stopping_handle(session_id: &str, handle: &Arc<SessionHandle>) {
    let mut stopping = STOPPING_HANDLES.lock();
    if stopping
        .get(session_id)
        .is_some_and(|existing| Arc::ptr_eq(existing, handle))
    {
        stopping.remove(session_id);
    }
}

pub(crate) fn get_stopping_handle(session_id: &str) -> Option<Arc<SessionHandle>> {
    STOPPING_HANDLES.lock().get(session_id).cloned()
}

/// Wait for any handle that has started shutting down for `session_id` to finish
/// exiting before spawning a replacement process on the same session file.
async fn wait_for_teardown(session_id: &str) -> Result<(), String> {
    let stopping = get_stopping_handle(session_id).or_else(|| {
        registry()
            .read()
            .get(session_id)
            .filter(|h| !h.is_usable())
            .cloned()
    });
    if let Some(handle) = stopping {
        process::stop_handle_after_signal(&handle).await?;
    }
    Ok(())
}

struct StartupLockGuard {
    key: String,
    _guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for StartupLockGuard {
    fn drop(&mut self) {
        drop(self._guard.take());
        let mut locks = STARTUP_LOCKS.lock();
        if locks
            .get(&self.key)
            .is_some_and(|lock| Arc::strong_count(lock) == 1)
        {
            locks.remove(&self.key);
        }
    }
}

fn startup_lock_key(resume_file: Option<&str>) -> String {
    match resume_file {
        Some(file) => {
            let canonical = std::fs::canonicalize(file)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| file.to_string());
            format!("resume:{canonical}")
        }
        None => format!("new:{}", uuid::Uuid::new_v4()),
    }
}

async fn acquire_startup_lock(key: String) -> StartupLockGuard {
    let lock = STARTUP_LOCKS
        .lock()
        .entry(key.clone())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone();
    let guard = lock.lock_owned().await;
    StartupLockGuard {
        key,
        _guard: Some(guard),
    }
}

/// Install all app-bundled OMP extensions and skill plugins into `<data_dir>`.
pub fn install_bundled_extensions() {
    privacy_ext::install();
    plan_ext::install();
    automation_ext::install();
    space_ext::install();
    crate::visualize::install();
}

/// Settlement starts an event-driven countdown; a low-frequency sweep remains
/// as a fallback for missed events and system sleep. Every actual suspension
/// repeats the complete check under the session's dispatch lock.
pub fn init(state: AppState) {
    install_bundled_extensions();
    autotitle::spawn(state.clone());
    let mut events = state.bus.subscribe();
    let event_state = state.clone();
    // A sweep already checks all idle processes. During slow probes at most
    // one follow-up sweep is needed, even if many children finish together.
    let (wake, mut pending) = tokio::sync::mpsc::channel(1);
    let evict_state = state.clone();
    tauri::async_runtime::spawn(async move {
        while pending.recv().await.is_some() {
            evict_excess_idle_sessions(&evict_state).await;
        }
    });
    tauri::async_runtime::spawn(async move {
        loop {
            match events.recv().await {
                Ok(AppEvent::RpcFrame { session_id, frame }) => {
                    // End-of-work events are candidates only; ordinary stream
                    // frames need not allocate a sleeping task per token.
                    if matches!(
                        frame.get("type").and_then(Value::as_str),
                        Some("session_settled" | "agent_end" | "subagent_lifecycle")
                    ) {
                        schedule_idle_suspend(&event_state, session_id, None);
                        let _ = wake.try_send(());
                    }
                }
                Ok(AppEvent::RpcProcess { running: false, .. }) => {}
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    sweep_idle(&event_state).await;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            sweep_idle(&state).await;
        }
    });
}

async fn sweep_idle(state: &AppState) {
    let ids: Vec<String> = registry().read().keys().cloned().collect();
    for id in ids {
        schedule_idle_suspend(state, id, Some(Duration::ZERO));
    }
    evict_excess_idle_sessions(state).await;
}

fn session_retained(id: &str) -> bool {
    ACTIVITY_GUARDS.lock().contains_key(id)
}

/// An RAII editing guard for non-IPC owners (notably the mobile HTTP client).
/// Owner keys are idempotent, so reconnecting a view cannot leak a second hold.
pub struct SessionActivityGuard {
    session_id: String,
    owner: String,
}

impl Drop for SessionActivityGuard {
    fn drop(&mut self) {
        let mut guards = ACTIVITY_GUARDS.lock();
        if let Some(owners) = guards.get_mut(&self.session_id) {
            owners.remove(&self.owner);
            if owners.is_empty() {
                guards.remove(&self.session_id);
            }
        }
    }
}

pub fn retain_session_activity(session_id: &str, owner: &str) -> SessionActivityGuard {
    ACTIVITY_GUARDS
        .lock()
        .entry(session_id.to_string())
        .or_default()
        .insert(owner.to_string());
    SessionActivityGuard {
        session_id: session_id.to_string(),
        owner: owner.to_string(),
    }
}

pub fn retain_session(session_id: &str) {
    ACTIVITY_GUARDS
        .lock()
        .entry(session_id.to_string())
        .or_default()
        .insert("desktop".to_string());
}

pub fn release_session(session_id: &str) {
    let mut guards = ACTIVITY_GUARDS.lock();
    if let Some(owners) = guards.get_mut(session_id) {
        owners.remove("desktop");
        if owners.is_empty() {
            guards.remove(session_id);
        }
    }
}

pub fn touch_session(session_id: &str) {
    if let Some(handle) = get_handle(session_id) {
        handle.touch();
    }
}

/// Short timeout for background idle-maintenance probes so they never block
/// user dispatches or linger for 120s on a wedged child.
const MAINTENANCE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Convert `idle_suspend_minutes` to a duration, returning `None` when disabled (`0`).
fn idle_suspend_threshold(minutes: u32) -> Option<Duration> {
    (minutes > 0).then(|| Duration::from_secs(u64::from(minutes) * 60))
}

/// Cheap local eligibility. Unknown runtime state is not proof of idleness.
fn maintenance_idle(handle: &SessionHandle) -> bool {
    handle.is_usable()
        && !automation_resume_guarded(handle.pid)
        && !handle.streaming.load(Ordering::SeqCst)
        && handle.settled.load(Ordering::SeqCst)
        && !handle.awaiting_async_work.load(Ordering::SeqCst)
        && handle.active_subagents.lock().is_empty()
        && handle.pending_ui.lock().is_empty()
        && handle.pending.is_empty()
}

fn idle_suspendable(handle: &SessionHandle, threshold: Duration) -> bool {
    let id = handle.session_id.read();
    !session_retained(&id)
        && maintenance_idle(handle)
        && handle.last_activity.lock().elapsed() >= threshold
}

fn schedule_idle_suspend(state: &AppState, session_id: String, delay: Option<Duration>) {
    let Some(handle) = get_handle(&session_id) else {
        return;
    };
    if session_retained(&session_id) || !handle.is_usable() {
        return;
    }
    let Some(configured_delay) = idle_suspend_threshold(state.settings.read().idle_suspend_minutes)
    else {
        return;
    };
    let delay = delay.unwrap_or(configured_delay);
    let Some((version, mut cancelled)) = handle.arm_idle_timer() else {
        return;
    };
    // Sleeping must not retain a stopped process's queues, plans or dialogs.
    let process = Arc::downgrade(&handle);
    let state = state.clone();
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            _ = &mut cancelled => return,
            _ = tokio::time::sleep(delay) => {}
        }
        let Some(handle) = process.upgrade() else {
            return;
        };
        if !handle.is_usable() || handle.activity_version.load(Ordering::SeqCst) != version {
            return;
        }
        let resume = session_resume_lock(&session_id);
        let _resume_guard = resume.lock().await;
        let idle_minutes = state.settings.read().idle_suspend_minutes;
        if let Some(threshold) = idle_suspend_threshold(idle_minutes) {
            if get_handle(&session_id).is_some_and(|current| Arc::ptr_eq(&current, &handle))
                && idle_suspendable(&handle, threshold)
                && suspend_if_idle(&handle, version).await
            {
                set_suspended(&state, &session_id, true);
            }
        }
    });
}

/// Verify authoritative state and active subagents using short-timeout probes
/// without blocking user dispatches across probes, then atomically detach and
/// await process exit under `dispatch_lock`.
async fn suspend_if_idle(handle: &Arc<SessionHandle>, version: u64) -> bool {
    if !idle_suspendable(handle, Duration::ZERO) {
        return false;
    }
    maintenance_shutdown(handle, version, true, "idle_suspension").await
}

const MAX_IDLE_LIVE_SESSIONS: usize = 1;

fn select_idle_evictions(mut candidates: Vec<(String, Duration)>, max_idle: usize) -> Vec<String> {
    let excess = candidates.len().saturating_sub(max_idle);
    if excess == 0 {
        return Vec::new();
    }
    candidates.sort_by(|(id_a, elapsed_a), (id_b, elapsed_b)| {
        elapsed_b.cmp(elapsed_a).then_with(|| id_a.cmp(id_b))
    });
    candidates
        .into_iter()
        .take(excess)
        .map(|(id, _)| id)
        .collect()
}

async fn evict_excess_idle_sessions(state: &AppState) {
    if state.settings.read().idle_suspend_minutes == 0 {
        return;
    }
    let _evict_guard = IDLE_EVICTION_LOCK.lock().await;
    if state.settings.read().idle_suspend_minutes == 0 {
        return;
    }
    let handles: Vec<(String, Arc<SessionHandle>)> = registry()
        .read()
        .iter()
        .map(|(id, handle)| (id.clone(), handle.clone()))
        .collect();
    let candidates: Vec<(String, Duration)> = handles
        .into_iter()
        .filter_map(|(session_id, handle)| {
            if handle.is_usable() && idle_suspendable(&handle, Duration::ZERO) {
                let elapsed = handle.last_activity.lock().elapsed();
                Some((session_id, elapsed))
            } else {
                None
            }
        })
        .collect();
    let evictions = select_idle_evictions(candidates, MAX_IDLE_LIVE_SESSIONS);
    for session_id in evictions {
        let resume = session_resume_lock(&session_id);
        let _guard = resume.lock().await;
        if idle_suspend_threshold(state.settings.read().idle_suspend_minutes).is_none() {
            break;
        }
        let Some(handle) = get_handle(&session_id) else {
            continue;
        };
        if !handle.is_usable() || !idle_suspendable(&handle, Duration::ZERO) {
            continue;
        }
        let version = handle.activity_version.load(Ordering::SeqCst);
        if suspend_if_idle(&handle, version).await {
            set_suspended(state, &session_id, true);
        }
    }
}

fn maintenance_precheck(handle: &SessionHandle, version: u64, respect_retention: bool) -> bool {
    handle.activity_version.load(Ordering::SeqCst) == version
        && maintenance_idle(handle)
        && (!respect_retention || !session_retained(&handle.session_id.read()))
}

async fn maintenance_shutdown(
    handle: &Arc<SessionHandle>,
    version: u64,
    respect_retention: bool,
    source: &str,
) -> bool {
    let Ok(_transition) = handoff::enter() else {
        return false;
    };
    if !maintenance_quiescent_probes(handle, version, respect_retention).await {
        return false;
    }
    let committed = {
        let _dispatch = handle.dispatch_lock.lock().await;
        if !maintenance_precheck(handle, version, respect_retention) {
            false
        } else {
            lifecycle::record(handle, source, None);
            process::mark_shutting_down_and_detach(handle);
            true
        }
    };
    if !committed {
        return false;
    }
    process::stop_handle_after_signal(handle).await.is_ok()
}

/// Probe authoritative upstream state with short timeouts without holding
/// `dispatch_lock` across the RPC round-trips. If any user command or inbound
/// activity arrives meanwhile, `activity_version` advances (or `pending` becomes
/// non-empty) and maintenance aborts cleanly.
async fn maintenance_quiescent_probes(
    handle: &Arc<SessionHandle>,
    version: u64,
    respect_retention: bool,
) -> bool {
    if !maintenance_precheck(handle, version, respect_retention) {
        return false;
    }
    let Ok(state) = process::send_command_with_timeout(
        handle,
        json!({"type": "get_state"}),
        MAINTENANCE_PROBE_TIMEOUT,
    )
    .await
    else {
        return false;
    };
    if handle.activity_version.load(Ordering::SeqCst) != version {
        return false;
    }
    process::apply_state(handle, &state);
    let data = state.get("data").unwrap_or(&state);
    let fully_settled = data.get("isSettled").and_then(Value::as_bool) == Some(true)
        && data.get("isStreaming").and_then(Value::as_bool) == Some(false)
        && data.get("hasPendingAsyncWork").and_then(Value::as_bool) == Some(false)
        && data.get("queuedMessageCount").and_then(Value::as_u64) == Some(0);
    if !fully_settled || !maintenance_precheck(handle, version, respect_retention) {
        return false;
    }
    let Ok(subagents) = process::send_command_with_timeout(
        handle,
        json!({"type": "get_subagents"}),
        MAINTENANCE_PROBE_TIMEOUT,
    )
    .await
    else {
        return false;
    };
    let subagent_data = subagents.get("data").unwrap_or(&subagents);
    let no_active_subagents = subagent_data
        .get("subagents")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items.iter().all(|item| {
                matches!(
                    item.get("status").and_then(Value::as_str),
                    Some("completed" | "failed" | "aborted")
                )
            })
        });
    no_active_subagents && maintenance_precheck(handle, version, respect_retention)
}

/// Stop all app-owned rpc session processes concurrently.
pub async fn shutdown() {
    let mut handles: Vec<Arc<SessionHandle>> = {
        let mut reg = registry().write();
        let list: Vec<Arc<SessionHandle>> = reg.values().cloned().collect();
        reg.clear();
        list
    };
    {
        let mut stopping = STOPPING_HANDLES.lock();
        for handle in stopping.values() {
            if !handles.iter().any(|h| Arc::ptr_eq(h, handle)) {
                handles.push(handle.clone());
            }
        }
        stopping.clear();
    }
    RESUME_LOCKS.get_or_init(Default::default).lock().clear();
    let mut set = tokio::task::JoinSet::new();
    for handle in handles {
        set.spawn(async move {
            let _ = process::stop_handle_with_source(&handle, "app_shutdown").await;
        });
    }
    while set.join_next().await.is_some() {}
}

/// Spawn + handshake + register. Emits `rpc:process` running=true.
/// With `resume_file`, fails with `SESSION_HELD:<pid>` when another process holds it.
/// `opts.mode`/`opts.group_id` (new sessions) are persisted to `session_meta`
/// after the child reports its sessionId; a group requires the 通用对话 (`chat`) mode.
pub async fn start(state: &AppState, opts: &StartOpts) -> Result<LiveSessionInfo, String> {
    start_with_expected(state, opts, None).await
}

async fn start_with_expected(
    state: &AppState,
    opts: &StartOpts,
    expected_session_id: Option<&str>,
) -> Result<LiveSessionInfo, String> {
    let _transition = handoff::enter()?;
    let mut normalized = opts.clone();
    normalized.cwd = crate::services::files::resolve(&opts.cwd)?
        .to_string_lossy()
        .into_owned();
    let target = if let Some(file) = normalized.resume_file.as_deref() {
        catalog::ensure_ready(state).await;
        catalog::resume_target(file)?
    } else {
        None
    };
    if let Some(target) = &target {
        normalized.resume_file = Some(target.file.clone());
    }
    let opts = &normalized;
    let _startup_guard = acquire_startup_lock(startup_lock_key(opts.resume_file.as_deref())).await;
    if let Some(target) = &target {
        omp_terminal_guard(&target.id)?;
        if let Some(handle) = get_handle(&target.id) {
            handle.touch();
            return Ok(handle.info());
        }
        wait_for_teardown(&target.id).await?;
    }
    let mode = opts.mode.clone().unwrap_or_default();
    // Brief mutation gate for fast pre-checks and global workspace init only;
    // never hold the global mutation lock across lsof or 30s-120s child handshakes.
    let _startup_in_flight = {
        let _mutation = catalog::session_mutation_lock().lock().await;
        if crate::git::commands::is_worktree_reserved(&opts.cwd) {
            return Err("该工作树正在合并或清理，请稍后再试".to_string());
        }
        if let Some(file) = &opts.resume_file {
            if !std::path::Path::new(file).is_file() {
                return Err(format!("session file no longer exists: {file}"));
            }
        }
        if let Some(gid) = opts.group_id.as_deref() {
            let ok = {
                let db = state.db.lock();
                catalog::store::get_session_group(&db, gid)
                    .ok()
                    .flatten()
                    .is_some_and(|g| g.mode == mode && mode == crate::contracts::SpaceMode::Chat)
            };
            if !ok {
                return Err("会话分组不存在，或仅通用对话可使用分组".to_string());
            }
        }
        {
            let db = state.db.lock();
            let _ = crate::db::ensure_global_workspace(&db);
        }
        register_in_flight_startup(opts.cwd.clone())
    };
    if let Some(file) = &opts.resume_file {
        ensure_not_held(file).await?;
    }
    let handle = process::spawn(state, opts, target).await?;
    let session_id = handle.session_id.read().clone();
    if session_id.is_empty() {
        let _ = process::stop_handle_with_source(&handle, "startup_missing_session_id").await;
        return Err("omp did not report a sessionId".into());
    }
    if let Some(expected) = expected_session_id {
        if let Err(error) = validate_live_session_id(expected, &handle.info()) {
            let _ = process::stop_handle_with_source(&handle, "resume_identity_mismatch").await;
            return Err(error);
        }
    }
    // Stop any pre-existing live handle outside the global mutation lock.
    let old_handle = registry().read().get(&session_id).cloned();
    if let Some(old) = old_handle {
        if !Arc::ptr_eq(&old, &handle) {
            let _ = process::stop_handle_with_source(&old, "registration_replacement").await;
        }
    }
    // Re-enter the mutation gate briefly for final existence check, DB persistence,
    // and atomic registry publication.
    let mut replaced_old: Option<Arc<SessionHandle>> = None;
    let reg_result: Result<LiveSessionInfo, String> = {
        let _mutation = catalog::session_mutation_lock().lock().await;
        if let Some(file) = &opts.resume_file {
            if !std::path::Path::new(file).is_file() {
                Err(format!("session file no longer exists: {file}"))
            } else {
                Ok(())
            }
        } else {
            Ok(())
        }
        .and_then(|()| {
            if crate::git::commands::is_worktree_reserved(&opts.cwd) {
                return Err("该工作树正在合并或清理，请稍后再试".into());
            }
            if !handle.is_usable() {
                return Err("omp exited before session registration".into());
            }
            if let Some(old) = registry().read().get(&session_id).cloned() {
                if !Arc::ptr_eq(&old, &handle) {
                    replaced_old = Some(old);
                }
            }
            // Spawning an RPC process for the session (new or resumed) makes it
            // app-owned: CLI sessions the user continues here join the inbox.
            {
                let db = state.db.lock();
                if let Err(e) = catalog::store::mark_created_by_app(
                    &db,
                    &session_id,
                    opts.resume_file.is_some(),
                ) {
                    tracing::warn!("mark session app-owned {session_id}: {e}");
                }
                if let Err(e) = catalog::store::set_mode_group(
                    &db,
                    &session_id,
                    opts.mode.clone(),
                    opts.group_id.as_deref(),
                ) {
                    tracing::warn!("persist session mode/group {session_id}: {e}");
                }
            }
            let info = handle.info();
            register_started(&handle, || {
                let _ = state.app.emit(
                    "rpc:process",
                    json!({ "sessionId": session_id, "running": true, "exitCode": null }),
                );
                state.emit(AppEvent::RpcProcess {
                    session_id: session_id.clone(),
                    running: true,
                    exit_code: None,
                });
            })?;
            Ok(info)
        })
    };
    drop(_startup_in_flight);
    let info = match reg_result {
        Ok(info) => info,
        Err(err) => {
            let _ = process::stop_handle_with_source(&handle, "spawn_aborted").await;
            return Err(err);
        }
    };
    if let Some(old) = replaced_old {
        let _ = process::stop_handle_with_source(&old, "registration_replacement").await;
    }
    let evict_state = state.clone();
    tauri::async_runtime::spawn(async move {
        evict_excess_idle_sessions(&evict_state).await;
    });
    Ok(info)
}

fn register_started(handle: &Arc<SessionHandle>, publish: impl FnOnce()) -> Result<(), String> {
    let id = handle.session_id.read().clone();
    let mut reg = registry().write();
    if !handle.is_usable() {
        return Err("omp exited before session registration".into());
    }
    reg.insert(id, handle.clone());
    // Same registry boundary as publish_exit: a start cannot overtake its exit.
    publish();
    Ok(())
}

/// Error prefix the frontend recognizes to pop the "missing cwd" resume dialog.
pub const CWD_MISSING_PREFIX: &str = "CWD_MISSING:";

/// Some(err) when `cwd` cannot host a process (missing directory).
fn cwd_missing_err(cwd: &str) -> Option<String> {
    if cwd.is_empty() || !crate::services::files::resolve(cwd).is_ok_and(|path| path.is_dir()) {
        Some(format!("{CWD_MISSING_PREFIX}{cwd}"))
    } else {
        None
    }
}

/// Error prefix the frontend recognizes when another (non app-owned) omp
/// process already holds the session file: `SESSION_HELD:<pid>`.
pub const SESSION_HELD_PREFIX: &str = "SESSION_HELD:";

/// Some(`SESSION_HELD:<pid>`) when a live process not owned by this app
/// instance (`own_pid` = our pid) holds `file`, per lsof holders + status files.
fn session_held_err(
    holders: HashMap<String, catalog::external::Holder>,
    status: &[catalog::external::StatusFile],
    alive: impl Fn(&catalog::external::StatusFile) -> bool,
    own_pid: u32,
    file: &str,
) -> Option<String> {
    catalog::external::external_map(holders, status, alive, own_pid)
        .get(file)
        .map(|pid| format!("{SESSION_HELD_PREFIX}{pid}"))
}

/// Refuses to spawn `--resume <file>` while another app instance / terminal
/// omp writes the same JSONL (two writers corrupt it). lsof runs off the runtime.
pub(crate) async fn ensure_not_held(file: &str) -> Result<(), String> {
    let file = file.to_string();
    let err = tokio::task::spawn_blocking(move || {
        let holders = catalog::external::lsof_holders(&paths::omp_sessions_dir());
        let status = catalog::external::read_status_files(&paths::status_dir());
        session_held_err(
            holders,
            &status,
            catalog::external::status_validator(catalog::external::process_birth),
            std::process::id(),
            &file,
        )
    })
    .await
    .unwrap_or(None);
    err.map_or(Ok(()), Err)
}

/// Own-instance twin of `SESSION_HELD`: this app's `omp --resume` terminal
/// already writes the session file (it is an own child, so lsof can't tell).
fn omp_terminal_guard(session_id: &str) -> Result<(), String> {
    if crate::terminal::commands::omp_terminal_open(session_id) {
        Err("该会话的 omp 终端仍在运行，请先关闭终端后再继续".to_string())
    } else {
        Ok(())
    }
}

/// Start with `--resume <file>` if not live (suspended/interrupted/idle).
/// Clears the `suspended` flag in session_meta.
///
/// `cwd = Some(dir)`: user-chosen resume directory (e.g. the repo's main dir
/// after its worktree was deleted). Must be an existing directory; it is
/// persisted as `session_meta.cwd_override` and the catalog meta is recomputed.
/// `cwd = None`: resume in the transcript/override cwd; when that directory no
/// longer exists this fails with `CWD_MISSING:<cwd>` instead of spawning.
/// `model`: only an explicit user choice; None preserves the saved model.
/// Fails with `SESSION_HELD:<pid>` when another process holds the file.
pub async fn ensure_live(
    state: &AppState,
    session_id: &str,
    cwd: Option<String>,
    model: Option<String>,
) -> Result<LiveSessionInfo, String> {
    let started = std::time::Instant::now();
    let mut reused = true;
    let diagnostic = |name| {
        let mut event = crate::diagnostics::DiagnosticEvent::new(name, "rpc");
        event.session_id = uuid::Uuid::parse_str(session_id)
            .ok()
            .map(|_| session_id.to_owned());
        event
    };
    crate::diagnostics::emit(diagnostic("rpc.resume_started"));
    let result = async {
        if let Some(handle) = get_handle(session_id) {
            handle.touch();
            return Ok(handle.info());
        }
        let lock = session_resume_lock(session_id);
        let _guard = lock.lock().await;
        if let Some(handle) = get_handle(session_id) {
            handle.touch();
            return Ok(handle.info());
        }
        wait_for_teardown(session_id).await?;
        reused = false;
        omp_terminal_guard(session_id)?;
        let (file, found_cwd) = find_session_file(state, session_id)
            .await
            .ok_or_else(|| format!("cannot locate session file for {session_id}"))?;
        let cwd = match cwd {
            Some(dir) => {
                let dir = crate::services::files::resolve(&dir)?
                    .to_string_lossy()
                    .into_owned();
                let _mutation = catalog::session_mutation_lock().lock().await;
                if crate::git::commands::is_worktree_reserved(&dir) {
                    return Err("该工作树正在合并或清理，请稍后再试".to_string());
                }
                if !std::path::Path::new(&dir).is_dir() {
                    return Err(format!("目录不存在: {dir}"));
                }
                catalog::set_cwd_override(state, session_id, &dir).await;
                dir
            }
            None => {
                if let Some(err) = cwd_missing_err(&found_cwd) {
                    return Err(err);
                }
                crate::services::files::resolve(&found_cwd)?
                    .to_string_lossy()
                    .into_owned()
            }
        };
        let persisted_mode = {
            let db = state.db.lock();
            Some(catalog::store::load_meta_row(&db, session_id).mode)
        };
        // Ordinary resume never terminates an external writer. `start` refuses the
        // held file with SESSION_HELD; only explicit `takeover_external` may stop it.
        let info = start_with_expected(
            state,
            &StartOpts {
                cwd,
                resume_file: Some(file),
                model,
                mode: persisted_mode,
                ..Default::default()
            },
            Some(session_id),
        )
        .await?;
        if let Err(error) = validate_live_session_id(session_id, &info) {
            // A resume that reports another physical session must never publish
            // frames under an unrequested key. Stop the just-started handle before
            // returning so callers can retry without leaving an orphan process.
            if let Some(handle) = get_handle(&info.session_id) {
                let _ = process::stop_handle_with_source(&handle, "resume_identity_mismatch").await;
            }
            return Err(error);
        }
        set_suspended(state, session_id, false);
        Ok(info)
    }
    .await;
    let mut event = diagnostic("rpc.resume_finished");
    event.duration_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
    event.outcome = Some(
        match &result {
            Ok(_) if reused => "reused",
            Ok(_) => "resumed",
            Err(_) => "error",
        }
        .into(),
    );
    event.code = result
        .as_ref()
        .err()
        .map(|error| crate::diagnostics::classify_error(error).into());
    if let Ok(info) = &result {
        event.child_pid = Some(info.pid);
    }
    crate::diagnostics::emit(event);
    result
}

fn validate_live_session_id(requested: &str, info: &LiveSessionInfo) -> Result<(), String> {
    if info.session_id == requested {
        Ok(())
    } else {
        Err("OMP resumed a different session than the requested conversation".into())
    }
}

/// The omp `prompt` command: `images` are native `ImageContent` blocks.
/// Always carry the busy-turn policy: a turn can start after the host's cached
/// streaming check or while upstream prepares the prompt and its images.
pub(crate) fn prompt_command(text: &str, images: Vec<Value>, behavior: Option<&str>) -> Value {
    let mut command = json!({"type": "prompt", "message": text, "streamingBehavior": behavior.unwrap_or("followUp")});
    if !images.is_empty() {
        command["images"] = Value::Array(images);
    }
    command
}

/// Read local image files into omp `ImageContent` blocks, reusing the mobile
/// prompt pipeline's validation (`build_images`: png/jpeg/gif/webp, base64).
/// Any unreadable or unsupported file is an error: images are never dropped.
pub fn image_blocks_from_paths(paths: &[String]) -> Result<Vec<Value>, String> {
    use base64::Engine as _;
    let mut images = Vec::with_capacity(paths.len());
    let images_dir = crate::paths::images_dir();
    for path in paths {
        let resolved = crate::paths::resolve_image_path_in(path, &images_dir)
            .unwrap_or_else(|| std::path::PathBuf::from(path));
        let bytes = std::fs::read(&resolved).map_err(|e| format!("无法读取图片 {path}：{e}"))?;
        let mime = crate::mobile::api::media::sniff(&bytes)
            .ok_or_else(|| format!("不支持的图片格式（仅 png/jpeg/gif/webp）：{path}"))?;
        images.push(crate::mobile::api::chat::ImageIn {
            mime: mime.to_string(),
            data: base64::engine::general_purpose::STANDARD.encode(&bytes),
        });
    }
    crate::mobile::api::chat::build_images(&images).map_err(|e| e.1)
}

/// ensure_live + prompt (followUp when streaming).
pub async fn send_prompt(state: &AppState, session_id: &str, text: &str) -> Result<(), String> {
    send_prompt_with_images(state, session_id, text, &[]).await
}

/// [`send_prompt`] carrying `ImageContent` blocks (see [`image_blocks_from_paths`]).
pub async fn send_prompt_with_images(
    state: &AppState,
    session_id: &str,
    text: &str,
    images: &[Value],
) -> Result<(), String> {
    let info = ensure_live(state, session_id, None, None).await?;
    let handle = refresh_privacy(state, &info.session_id).await?;
    let command = prompt_command(text, images.to_vec(), None);
    handle.touch();
    process::send_command(&handle, command).await?;
    state.emit(AppEvent::PromptSent {
        session_id: info.session_id,
    });
    Ok(())
}

/// Live handle for a prompt write. When the native secrets snapshot changed since
/// spawn and no turn is in flight, restarts the process (resume same file) first so
/// compaction summaries stay masked; while streaming the extension guard cancels compaction.
pub async fn refresh_privacy(
    state: &AppState,
    session_id: &str,
) -> Result<Arc<SessionHandle>, String> {
    let lock = session_resume_lock(session_id);
    let _resume = lock.lock().await;
    let handle = get_handle(session_id).ok_or("session is not live")?;
    if automation_resume_guarded(handle.pid) {
        return Ok(handle);
    }
    if !privacy_ext::needs_restart(&handle.native_hash, &crate::privacy::native_hash(), false) {
        return Ok(handle);
    }
    omp_terminal_guard(session_id)?;
    if !stop_for_privacy_refresh(&handle).await {
        return Ok(handle);
    }
    let info = restart_locked(state, session_id, "privacy_refresh").await?;
    get_handle(&info.session_id).ok_or_else(|| "session not live after restart".to_string())
}

async fn stop_for_privacy_refresh(handle: &Arc<SessionHandle>) -> bool {
    // OMP has no file to resume before the first assistant message is persisted.
    // Normal context masking already reloads changes; the extension blocks
    // compaction until the native snapshot is current.
    if !std::path::Path::new(handle.session_file.read().as_str()).is_file() {
        return false;
    }
    let version = handle.activity_version.load(Ordering::SeqCst);
    maintenance_shutdown(handle, version, false, "privacy_refresh").await
}

/// Write an `extension_ui_response`, emit `UiResponded`.
pub async fn ui_respond(state: &AppState, session_id: &str, response: Value) -> Result<(), String> {
    let handle = get_handle(session_id).ok_or("session is not live")?;
    let mut frame = json!({});
    if let Value::Object(map) = response {
        for (k, v) in map {
            frame[k] = v;
        }
    }
    frame["type"] = json!("extension_ui_response");
    let request_id = frame
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    process::send_raw(&handle, frame).await?;
    handle.touch();
    if !request_id.is_empty() {
        state.emit(AppEvent::UiResponded {
            session_id: session_id.to_string(),
            request_id,
        });
    }
    Ok(())
}

/// Outstanding dialog requests (select/confirm/input/editor).
pub async fn pending_ui(_state: &AppState, session_id: &str) -> Vec<PendingUiRequest> {
    get_handle(session_id)
        .map(|h| h.pending_ui.lock().clone())
        .unwrap_or_default()
}

pub fn is_live(session_id: &str) -> bool {
    get_handle(session_id).is_some()
}

/// Close stdin, wait ≤5s, then kill. Used by terminal view (E) and idle suspend.
pub async fn stop(handle: &Arc<SessionHandle>) -> Result<(), String> {
    process::stop_handle(handle).await
}

/// Resolve an external single-writer conflict, even when the session is busy.
pub(crate) async fn stop_external_conflict(handle: &Arc<SessionHandle>) -> Result<(), String> {
    process::stop_handle_with_source(handle, "external_writer_conflict").await
}

/// Release an unused draft only if authoritative state still proves it idle.
pub(crate) async fn stop_unused_draft(handle: &Arc<SessionHandle>) -> bool {
    let version = handle.activity_version.load(Ordering::SeqCst);
    maintenance_shutdown(handle, version, false, "unused_draft_release").await
}

/// Restart the session RPC process (the `/fresh` equivalent): terminates any
/// active child process and resumes with `--resume <file>`, resetting all
/// provider streams and active connection state without altering transcript history.
pub async fn restart(state: &AppState, session_id: &str) -> Result<LiveSessionInfo, String> {
    let lock = session_resume_lock(session_id);
    let _guard = lock.lock().await;
    restart_locked(state, session_id, "explicit_restart").await
}

async fn restart_locked(
    state: &AppState,
    session_id: &str,
    source: &str,
) -> Result<LiveSessionInfo, String> {
    omp_terminal_guard(session_id)?;
    let existing = registry()
        .read()
        .get(session_id)
        .cloned()
        .or_else(|| get_stopping_handle(session_id));
    if let Some(handle) = existing {
        process::stop_handle_with_source(&handle, source).await?;
    }
    wait_for_teardown(session_id).await?;
    if get_handle(session_id).is_some() {
        return Err("旧进程尚未退出，请稍后重试".to_string());
    }
    let (file, cwd) = find_session_file(state, session_id)
        .await
        .ok_or_else(|| format!("cannot locate session file for {session_id}"))?;
    if let Some(err) = cwd_missing_err(&cwd) {
        return Err(err);
    }
    let info = start(
        state,
        &StartOpts {
            cwd,
            resume_file: Some(file),
            ..Default::default()
        },
    )
    .await?;
    set_suspended(state, session_id, false);
    Ok(info)
}

/// SIGTERM the external holder, wait ≤5s (SIGKILL after), then resume.
pub async fn takeover_external(
    state: &AppState,
    session_id: &str,
) -> Result<LiveSessionInfo, String> {
    let meta: Option<SessionMeta> = catalog::get(state, session_id).await;
    if let Some(meta) = meta.as_ref() {
        terminate_session_holder(meta).await;
    }
    ensure_live(state, session_id, None, None).await
}

async fn terminate_session_holder(meta: &SessionMeta) {
    if let Some(pid) = meta.external_pid {
        let file = meta.file.clone();
        let still_owned = tokio::task::spawn_blocking(move || {
            let holders = catalog::external::lsof_holders(&paths::omp_sessions_dir());
            let statuses = catalog::external::read_status_files(&paths::status_dir());
            catalog::external::external_map(
                holders,
                &statuses,
                catalog::external::status_validator(catalog::external::process_birth),
                std::process::id(),
            )
            .get(&file)
            .copied()
                == Some(pid)
        })
        .await
        .unwrap_or(false);
        if still_owned {
            terminate_pid(pid).await;
        }
    }
}

/// SIGTERM then SIGKILL after the grace window.
async fn terminate_pid(pid: u32) {
    if pid <= 1 || !pid_looks_like_omp(pid) {
        return;
    }
    let Some(birth) = catalog::external::process_birth(pid) else {
        return;
    };
    // SAFETY: send SIGTERM to external process.
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
    for _ in 0..50 {
        if !pid_alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if catalog::external::process_birth(pid).as_ref() != Some(&birth) || !pid_looks_like_omp(pid) {
        return;
    }
    // SAFETY: send SIGKILL after grace period.
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGKILL);
    }
}

/// Only exact executable/script tokens identify omp, never substring matches.
fn pid_looks_like_omp(pid: u32) -> bool {
    std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "args="])
        .output()
        .map(|o| o.status.success() && ps_line_looks_like_omp(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or(false)
}

fn ps_line_looks_like_omp(line: &str) -> bool {
    let mut tokens = line.split_whitespace();
    let executable = tokens
        .next()
        .and_then(|token| std::path::Path::new(token).file_name())
        .and_then(|name| name.to_str());
    match executable {
        Some("omp" | "omp.exe") => true,
        Some("bun" | "node" | "nodejs") => tokens
            .next()
            .and_then(|token| std::path::Path::new(token).file_name())
            .and_then(|name| name.to_str())
            .is_some_and(|name| matches!(name, "omp" | "omp.exe")),
        _ => false,
    }
}

#[cfg(test)]
mod pid_guard_tests {
    use super::*;

    #[test]
    fn process_exited_before_registration_never_publishes_started() {
        let handle = Arc::new(SessionHandle::for_test());
        let id = format!("dead-before-register-{}", uuid::Uuid::new_v4());
        *handle.session_id.write() = id.clone();
        handle.alive.store(false, Ordering::SeqCst);
        assert!(register_started(&handle, || panic!("dead process published running")).is_err());
        assert!(!registry().read().contains_key(&id));
    }

    #[test]
    fn suspension_publishes_after_exit_even_without_watcher() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE session_meta(session_id TEXT PRIMARY KEY, suspended INTEGER); INSERT INTO session_meta VALUES('s', 0);").unwrap();
        let statuses = std::cell::RefCell::new(Vec::new());
        for suspended in [true, false] {
            persist_suspension(&db, "s", suspended, || {
                let stored: bool = db
                    .query_row(
                        "SELECT suspended FROM session_meta WHERE session_id='s'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                statuses.borrow_mut().push(
                    catalog::status::derive(&catalog::status::DeriveInput {
                        suspended: stored,
                        ..Default::default()
                    })
                    .0,
                );
            })
            .unwrap();
        }
        assert_eq!(
            *statuses.borrow(),
            vec![
                crate::contracts::SessionStatus::Suspended,
                crate::contracts::SessionStatus::Idle
            ]
        );
        persist_suspension(&db, "missing", true, || {
            panic!("deleted session must not republish")
        })
        .unwrap();
    }

    #[tokio::test]
    async fn deleting_session_retains_resume_lock_with_waiters() {
        let id = format!("resume-lock-{}", uuid::Uuid::new_v4());
        let first = session_resume_lock(&id);
        let held = first.lock().await;
        let waiting = session_resume_lock(&id);
        remove_resume_lock(&id);
        let next = session_resume_lock(&id);
        assert!(Arc::ptr_eq(&first, &next));
        assert!(waiting.try_lock().is_err());
        drop(held);
        drop(first);
        drop(waiting);
        drop(next);
        remove_resume_lock(&id);
    }

    #[test]
    fn ps_line_matching() {
        assert!(ps_line_looks_like_omp(
            "bun /home/u/.bun/bin/omp --mode rpc"
        ));
        assert!(!ps_line_looks_like_omp("firefox /Applications/Firefox.app"));
        assert!(!ps_line_looks_like_omp("/usr/bin/compile"));
        assert!(!ps_line_looks_like_omp("/bin/echo omp"));
        assert!(!ps_line_looks_like_omp("node /tmp/omp-imposter.js"));
        assert!(!ps_line_looks_like_omp(""));
    }
}

fn pid_alive(pid: u32) -> bool {
    if pid <= 1 {
        return false;
    }
    // SAFETY: kill(pid, 0) checks process existence without delivering a signal.
    unsafe {
        libc::kill(pid as libc::pid_t, 0) == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

pub(crate) fn set_suspended(state: &AppState, session_id: &str, suspended: bool) {
    let publish_state = state.clone();
    let id = session_id.to_string();
    let db = state.db.lock();
    let _ = persist_suspension(&db, session_id, suspended, move || {
        tauri::async_runtime::spawn(async move {
            catalog::recompute_async(&publish_state, Some(vec![id])).await;
        });
    });
}

/// Publish every changed suspension fact after persistence, including when the
/// exit event has already recomputed the session as Idle.
fn persist_suspension(
    db: &rusqlite::Connection,
    session_id: &str,
    suspended: bool,
    publish: impl FnOnce(),
) -> rusqlite::Result<()> {
    let changed = db.execute(
        "UPDATE session_meta SET suspended = ?1 WHERE session_id = ?2",
        rusqlite::params![suspended as i32, session_id],
    )?;
    if changed > 0 {
        publish();
    }
    Ok(())
}

/// Locate the session jsonl + cwd for resume: catalog first, then a filename
/// scan of `~/.omp/agent/sessions/*/​*_<id>.jsonl` with a header fallback.
pub(crate) async fn find_session_file(
    state: &AppState,
    session_id: &str,
) -> Option<(String, String)> {
    if let Some(meta) = catalog::get(state, session_id).await {
        return Some((meta.file, meta.cwd));
    }
    let root = paths::omp_sessions_dir();
    let suffix = format!("_{session_id}.jsonl");
    let buckets = std::fs::read_dir(&root).ok()?;
    for bucket in buckets.flatten() {
        let Ok(entries) = std::fs::read_dir(bucket.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.ends_with(&suffix) {
                continue;
            }
            let file = entry.path().to_string_lossy().to_string();
            let raw_cwd = session_header_cwd(&file)
                .unwrap_or_else(|| paths::global_dir().to_string_lossy().to_string());
            let cwd = crate::catalog::remap_cwd_using_db(state, &raw_cwd);
            return Some((file, cwd));
        }
    }
    None
}

/// Read the `type:"session"` header line for its cwd.
fn session_header_cwd(file: &str) -> Option<String> {
    use std::io::BufRead;
    let f = std::fs::File::open(file).ok()?;
    let reader = std::io::BufReader::new(f);
    for line in reader.lines().take(8) {
        let Ok(line) = line else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if v.get("type").and_then(Value::as_str) == Some("session") {
            return v.get("cwd").and_then(Value::as_str).map(str::to_string);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn automation_resume_guard_blocks_other_mutations_and_is_attempt_scoped() {
        let mut handle = SessionHandle::for_test();
        handle.pid = 4_000_000_001;
        let handle = Arc::new(handle);
        AUTOMATION_RESUME_GUARDS
            .lock()
            .insert(handle.pid, "first".to_string());
        assert!(
            process::send_command(&handle, json!({"type":"prompt","message":"other"}))
                .await
                .is_err()
        );
        assert!(
            process::send_command(&handle, json!({"type":"navigate_tree"}))
                .await
                .is_err()
        );
        assert!(
            process::send_automation_resume(&handle, json!({"type":"prompt"}), "wrong")
                .await
                .is_err()
        );
        clear_automation_resume_guard(handle.pid, "wrong");
        assert!(automation_resume_owned(handle.pid, "first"));
        AUTOMATION_RESUME_GUARDS
            .lock()
            .insert(handle.pid, "second".to_string());
        clear_automation_resume_guard(handle.pid, "first");
        assert!(automation_resume_owned(handle.pid, "second"));
        clear_automation_resume_guard(handle.pid, "second");
    }

    fn maintenance_test_handle() -> (
        Arc<SessionHandle>,
        tokio::sync::mpsc::Receiver<process::StdinMessage>,
        tokio::sync::watch::Receiver<bool>,
    ) {
        let (handle, rx, shutdown_rx) = SessionHandle::for_test_bounded(16);
        (Arc::new(handle), rx, shutdown_rx)
    }

    fn reply(handle: &SessionHandle, msg: &process::StdinMessage, data: Value) {
        let command: Value = serde_json::from_str(&msg.line).unwrap();
        assert!(handle.pending.resolve(
            command["id"].as_str().unwrap(),
            json!({"success": true, "data": data})
        ));
    }

    #[tokio::test]
    async fn maintenance_rejects_busy_and_queued_work() {
        let (handle, mut rx, shutdown) = maintenance_test_handle();
        handle.streaming.store(true, Ordering::SeqCst);
        assert!(!maintenance_shutdown(&handle, 1, false, "privacy_refresh").await);
        handle.streaming.store(false, Ordering::SeqCst);
        let pending = handle.pending.insert("compact".into());
        assert!(!maintenance_shutdown(&handle, 1, false, "privacy_refresh").await);
        handle.pending.remove("compact");
        drop(pending);
        handle.awaiting_async_work.store(true, Ordering::SeqCst);
        assert!(!maintenance_shutdown(&handle, 1, false, "privacy_refresh").await);
        handle.awaiting_async_work.store(false, Ordering::SeqCst);
        let h = handle.clone();
        let probe =
            tokio::spawn(
                async move { maintenance_shutdown(&h, 1, false, "privacy_refresh").await },
            );
        let state = rx.recv().await.unwrap();
        reply(
            &handle,
            &state,
            json!({"isSettled":true,"isStreaming":false,"hasPendingAsyncWork":false,"queuedMessageCount":1}),
        );
        assert!(!probe.await.unwrap());
        assert!(!*shutdown.borrow());
    }

    #[tokio::test]
    async fn maintenance_probes_do_not_block_concurrent_prompt_and_abort_cleanly() {
        let (handle, mut rx, shutdown) = maintenance_test_handle();
        let h = handle.clone();
        let maintenance =
            tokio::spawn(
                async move { maintenance_shutdown(&h, 1, false, "idle_suspension").await },
            );
        let state = rx.recv().await.unwrap();
        // A user prompt arriving while maintenance probes are in flight must not
        // be blocked on dispatch_lock and must cancel idle suspension.
        let h = handle.clone();
        let prompt = tokio::spawn(async move {
            process::send_command(&h, json!({"type":"prompt","message":"test"})).await
        });
        let prompt_msg = rx.recv().await.unwrap();
        let prompt_cmd: Value = serde_json::from_str(&prompt_msg.line).unwrap();
        assert_eq!(prompt_cmd["type"], "prompt");
        reply(&handle, &prompt_msg, json!({"accepted": true}));
        assert!(prompt.await.unwrap().is_ok());

        reply(
            &handle,
            &state,
            json!({"isSettled":true,"isStreaming":false,"hasPendingAsyncWork":false,"queuedMessageCount":0}),
        );
        assert!(!maintenance.await.unwrap());
        assert!(!*shutdown.borrow());
    }

    #[tokio::test]
    async fn maintenance_shutdown_detaches_registry_and_blocks_subsequent_dispatch() {
        let (handle, mut rx, shutdown) = maintenance_test_handle();
        let id = format!("maint-detach-{}", uuid::Uuid::new_v4());
        *handle.session_id.write() = id.clone();
        registry().write().insert(id.clone(), handle.clone());

        let h = handle.clone();
        let maintenance =
            tokio::spawn(
                async move { maintenance_shutdown(&h, 1, false, "idle_suspension").await },
            );
        let state = rx.recv().await.unwrap();
        reply(
            &handle,
            &state,
            json!({"isSettled":true,"isStreaming":false,"hasPendingAsyncWork":false,"queuedMessageCount":0}),
        );
        let subagents = rx.recv().await.unwrap();
        reply(&handle, &subagents, json!({"subagents":[]}));
        assert!(maintenance.await.unwrap());
        assert!(*shutdown.borrow());
        assert!(get_handle(&id).is_none());
        assert!(!registry().read().contains_key(&id));
        assert!(
            process::send_command(&handle, json!({"type":"prompt","message":"late"}))
                .await
                .is_err()
        );
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn maintenance_aborts_promptly_on_probe_timeout() {
        let (handle, mut rx, shutdown) = maintenance_test_handle();
        let h = handle.clone();
        let started = tokio::time::Instant::now();
        let maintenance =
            tokio::spawn(
                async move { maintenance_shutdown(&h, 1, false, "idle_suspension").await },
            );
        let state_msg = rx.recv().await.unwrap();
        // Never reply to get_state: probe must time out at MAINTENANCE_PROBE_TIMEOUT, not 120s.
        assert!(!maintenance.await.unwrap());
        assert!(!*shutdown.borrow());
        assert!(state_msg.is_cancelled());
        assert!(started.elapsed() < Duration::from_secs(30));
    }

    #[tokio::test]
    async fn maintenance_does_not_stop_when_activity_arrives_during_probes() {
        let (handle, mut rx, shutdown) = maintenance_test_handle();
        let h = handle.clone();
        let maintenance =
            tokio::spawn(
                async move { maintenance_shutdown(&h, 1, false, "privacy_refresh").await },
            );
        let state = rx.recv().await.unwrap();
        reply(
            &handle,
            &state,
            json!({"isSettled":true,"isStreaming":false,"hasPendingAsyncWork":false,"queuedMessageCount":0}),
        );
        let subagents = rx.recv().await.unwrap();
        handle.touch();
        reply(&handle, &subagents, json!({"subagents":[]}));
        assert!(!maintenance.await.unwrap());
        assert!(!*shutdown.borrow());
    }

    #[tokio::test(start_paused = true)]
    async fn privacy_refresh_preserves_draft_until_transcript_is_written() {
        let (handle, mut rx, shutdown) = maintenance_test_handle();
        let name = format!("rpc-draft-{}.jsonl", uuid::Uuid::new_v4());
        let file = TempFile(std::env::temp_dir().join(name));
        *handle.session_file.write() = file.0.to_str().unwrap().to_owned();

        assert!(!stop_for_privacy_refresh(&handle).await);
        assert!(rx.try_recv().is_err(), "no restart probes for an unwritten draft");
        assert!(!*shutdown.borrow());

        let h = handle.clone();
        let send = tokio::spawn(async move {
            process::send_command(&h, json!({"type":"prompt","message":"first message"})).await
        });
        let prompt = rx.recv().await.unwrap();
        let command: Value = serde_json::from_str(&prompt.line).unwrap();
        assert_eq!(command["message"], "first message");
        reply(&handle, &prompt, Value::Null);
        send.await.unwrap().unwrap();

        std::fs::write(&file.0, "{}\n").unwrap();
        let h = handle.clone();
        let maintenance = tokio::spawn(async move { stop_for_privacy_refresh(&h).await });
        let state = rx.recv().await.unwrap();
        reply(
            &handle,
            &state,
            json!({"isSettled":true,"isStreaming":false,"hasPendingAsyncWork":false,"queuedMessageCount":0}),
        );
        let subagents = rx.recv().await.unwrap();
        reply(&handle, &subagents, json!({"subagents":[]}));
        assert!(maintenance.await.unwrap());
        assert!(*shutdown.borrow());
    }

    #[test]
    fn idle_countdown_is_replaced_on_activity_and_released_on_exit() {
        use tokio::sync::oneshot::error::TryRecvError;
        let (handle, _commands, _shutdown) = maintenance_test_handle();
        let (_, mut waiting) = handle.arm_idle_timer().unwrap();
        for _ in 0..1000 {
            assert!(handle.arm_idle_timer().is_none());
            handle.touch();
            let (_, next) = handle.arm_idle_timer().unwrap();
            assert_eq!(waiting.try_recv(), Err(TryRecvError::Closed));
            waiting = next;
        }
        drop(waiting);
        let (_, mut last) = handle.arm_idle_timer().unwrap();
        assert_eq!(last.try_recv(), Err(TryRecvError::Empty));
        drop(handle);
        assert_eq!(last.try_recv(), Err(TryRecvError::Closed));
    }

    #[test]
    fn idle_suspend_threshold_zero_disables_suspension() {
        assert_eq!(idle_suspend_threshold(0), None);
        assert_eq!(idle_suspend_threshold(10), Some(Duration::from_secs(600)));
    }

    #[tokio::test]
    async fn startup_locks_parallelize_distinct_sessions_and_serialize_same_file() {
        let key_a = format!("resume:/tmp/a-{}", uuid::Uuid::new_v4());
        let key_b = format!("resume:/tmp/b-{}", uuid::Uuid::new_v4());
        let guard_a = acquire_startup_lock(key_a.clone()).await;
        // Distinct key acquires immediately without waiting on key_a.
        let guard_b = tokio::time::timeout(
            Duration::from_millis(100),
            acquire_startup_lock(key_b.clone()),
        )
        .await
        .expect("distinct startup key must not block");
        // Same key serializes until guard_a drops.
        let acquired_second = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = acquired_second.clone();
        let key_a_clone = key_a.clone();
        let waiter = tokio::spawn(async move {
            let _g = acquire_startup_lock(key_a_clone).await;
            flag.store(true, Ordering::SeqCst);
        });
        tokio::task::yield_now().await;
        assert!(!acquired_second.load(Ordering::SeqCst));
        drop(guard_a);
        waiter.await.unwrap();
        assert!(acquired_second.load(Ordering::SeqCst));
        drop(guard_b);
        let locks = STARTUP_LOCKS.lock();
        assert!(!locks.contains_key(&key_a));
        assert!(!locks.contains_key(&key_b));
    }

    struct TempFile(std::path::PathBuf);
    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn create_temp(content: &str) -> TempFile {
        let path = std::env::temp_dir().join(format!("rpc_test_{}.jsonl", uuid::Uuid::new_v4()));
        std::fs::write(&path, content).unwrap();
        TempFile(path)
    }

    #[test]
    fn session_header_cwd_extracts_cwd_within_8_lines() {
        let content = "{\"type\":\"header\",\"version\":1}\n{\"type\":\"session\",\"cwd\":\"/test/dir\"}\n{\"type\":\"message\",\"content\":\"hi\"}\n";
        let tmp = create_temp(content);
        let cwd = session_header_cwd(tmp.0.to_str().unwrap());
        assert_eq!(cwd, Some("/test/dir".to_string()));
    }

    #[test]
    fn session_header_cwd_ignores_beyond_8_lines() {
        let mut content = String::new();
        for i in 0..10 {
            content.push_str(&format!("{{\"type\":\"line_{i}\"}}\n"));
        }
        content.push_str("{\"type\":\"session\",\"cwd\":\"/too/late\"}\n");
        let tmp = create_temp(&content);
        let cwd = session_header_cwd(tmp.0.to_str().unwrap());
        assert_eq!(cwd, None);
    }

    #[test]
    fn session_held_err_only_for_external_holders() {
        use catalog::external::{Holder, StatusFile};
        let file = "/h/.omp/agent/sessions/x/a.jsonl";
        let own = 999;
        let holder = |pid, ppid| HashMap::from([(file.to_string(), Holder { pid, ppid })]);
        // Another app instance's child holds the file → refuse with its pid.
        assert_eq!(
            session_held_err(holder(100, Some(555)), &[], |_| true, own, file),
            Some(format!("{SESSION_HELD_PREFIX}100"))
        );
        // Our own child holds it → allowed.
        assert_eq!(
            session_held_err(holder(101, Some(own)), &[], |_| true, own, file),
            None
        );
        // Nobody holds it → allowed.
        assert_eq!(
            session_held_err(HashMap::new(), &[], |_| true, own, file),
            None
        );
        // Live status file only (lsof missed it) → refuse; dead pid → allowed.
        let status = [StatusFile {
            session_id: "s".into(),
            session_file: file.into(),
            pid: 42,
            state: "idle".into(),
            process_started_at: None,
        }];
        assert_eq!(
            session_held_err(HashMap::new(), &status, |_| true, own, file),
            Some(format!("{SESSION_HELD_PREFIX}42"))
        );
        assert_eq!(
            session_held_err(HashMap::new(), &status, |_| false, own, file),
            None
        );
    }

    #[test]
    fn idle_suspend_skips_sessions_with_pending_commands() {
        let h = SessionHandle::for_test();
        let long_ago = Duration::from_secs(60);
        // Pretend the session has been quiet for a while.
        *h.last_activity.lock() = std::time::Instant::now() - Duration::from_secs(3600);
        // Quiet session with nothing outstanding is suspendable.
        assert!(idle_suspendable(&h, long_ago));
        // A command awaiting its response (e.g. a 15-minute `compact`) blocks it.
        let _rx = h.pending.insert("req_long".into());
        assert!(!idle_suspendable(&h, long_ago));
        h.pending.resolve(
            "req_long",
            json!({"id":"req_long","type":"response","success":true}),
        );
        assert!(idle_suspendable(&h, long_ago));
        // Open dialog blocks it.
        h.pending_ui
            .lock()
            .push(crate::contracts::PendingUiRequest {
                session_id: "s1".into(),
                request: json!({"id":"ui","method":"confirm"}),
                received_at: String::new(),
            });
        assert!(!idle_suspendable(&h, long_ago));
        h.pending_ui.lock().clear();
        // Recent activity blocks it.
        h.touch();
        assert!(!idle_suspendable(&h, long_ago));
        // Streaming blocks it.
        *h.last_activity.lock() = std::time::Instant::now() - Duration::from_secs(3600);
        h.streaming.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(!idle_suspendable(&h, long_ago));
    }

    #[test]
    fn idle_suspend_rejects_async_work_subagents_and_editing() {
        let h = SessionHandle::for_test();
        *h.last_activity.lock() = std::time::Instant::now() - Duration::from_secs(3600);
        h.awaiting_async_work.store(true, Ordering::SeqCst);
        h.settled.store(false, Ordering::SeqCst);
        assert!(!idle_suspendable(&h, Duration::from_secs(60)));
        h.awaiting_async_work.store(false, Ordering::SeqCst);
        h.settled.store(true, Ordering::SeqCst);
        h.active_subagents.lock().insert("agent-1".into());
        assert!(!idle_suspendable(&h, Duration::from_secs(60)));
        h.active_subagents.lock().clear();
        let _guard = retain_session_activity("s1", "mobile:test");
        assert!(!idle_suspendable(&h, Duration::from_secs(60)));
        // A second source remains protected after the first source leaves.
        retain_session("s1");
        drop(_guard);
        assert!(!idle_suspendable(&h, Duration::from_secs(60)));
        release_session("s1");
        assert!(idle_suspendable(&h, Duration::from_secs(60)));
    }

    #[test]
    fn cwd_missing_err_only_for_missing_dirs() {
        // A real directory passes.
        assert_eq!(cwd_missing_err("/tmp"), None);
        // Missing directories produce the sentinel the frontend parses.
        let err = cwd_missing_err("/definitely/not/here/ompws").unwrap();
        assert!(err.starts_with(CWD_MISSING_PREFIX));
        assert_eq!(
            err.strip_prefix(CWD_MISSING_PREFIX).unwrap(),
            "/definitely/not/here/ompws"
        );
    }
    #[test]
    fn registry_stale_monitor_does_not_remove_replacement_handle() {
        let session_id = format!("sess_{}", uuid::Uuid::new_v4());
        let handle1 = Arc::new(SessionHandle::for_test());
        let handle2 = Arc::new(SessionHandle::for_test());

        // Register handle1
        registry()
            .write()
            .insert(session_id.clone(), handle1.clone());

        // Now replacement handle2 arrives
        registry()
            .write()
            .insert(session_id.clone(), handle2.clone());

        // Stale monitor for handle1 runs cleanup
        {
            let mut reg = registry().write();
            if let Some(existing) = reg.get(&session_id) {
                if Arc::ptr_eq(existing, &handle1) {
                    reg.remove(&session_id);
                }
            }
        }

        // handle2 is still in the registry!
        assert!(registry().read().get(&session_id).is_some());
        assert!(Arc::ptr_eq(
            registry().read().get(&session_id).unwrap(),
            &handle2
        ));

        // When monitor for handle2 runs cleanup
        {
            let mut reg = registry().write();
            if let Some(existing) = reg.get(&session_id) {
                if Arc::ptr_eq(existing, &handle2) {
                    reg.remove(&session_id);
                }
            }
        }
        assert!(registry().read().get(&session_id).is_none());
    }

    #[test]
    fn select_idle_evictions_caps_and_orders_oldest_first() {
        assert_eq!(MAX_IDLE_LIVE_SESSIONS, 1);
        assert!(select_idle_evictions(vec![], MAX_IDLE_LIVE_SESSIONS).is_empty());
        assert!(select_idle_evictions(
            vec![("s1".into(), Duration::from_secs(10))],
            MAX_IDLE_LIVE_SESSIONS,
        )
        .is_empty());
        // 2 idle -> returns oldest 1.
        assert_eq!(
            select_idle_evictions(
                vec![
                    ("s1".into(), Duration::from_secs(10)),
                    ("s2".into(), Duration::from_secs(20)),
                ],
                MAX_IDLE_LIVE_SESSIONS,
            ),
            vec!["s2"]
        );

        // 3 idle -> returns oldest 2.
        assert_eq!(
            select_idle_evictions(
                vec![
                    ("s1".into(), Duration::from_secs(30)),
                    ("s2".into(), Duration::from_secs(120)),
                    ("s3".into(), Duration::from_secs(60)),
                ],
                MAX_IDLE_LIVE_SESSIONS,
            ),
            vec!["s2", "s3"]
        );

        // 5 idle -> returns oldest 4 in oldest-first order.
        assert_eq!(
            select_idle_evictions(
                vec![
                    ("s1".into(), Duration::from_secs(10)),
                    ("s2".into(), Duration::from_secs(50)),
                    ("s3".into(), Duration::from_secs(30)),
                    ("s4".into(), Duration::from_secs(40)),
                    ("s5".into(), Duration::from_secs(20)),
                ],
                MAX_IDLE_LIVE_SESSIONS,
            ),
            vec!["s2", "s4", "s3", "s5"]
        );

        // Equal elapsed times tie-break deterministically by session_id.
        assert_eq!(
            select_idle_evictions(
                vec![
                    ("s-c".into(), Duration::from_secs(60)),
                    ("s-a".into(), Duration::from_secs(60)),
                    ("s-b".into(), Duration::from_secs(60)),
                    ("s-d".into(), Duration::from_secs(10)),
                ],
                MAX_IDLE_LIVE_SESSIONS,
            ),
            vec!["s-a", "s-b", "s-c"]
        );
    }
    #[test]
    fn ensure_live_rejects_a_different_resumed_session_id() {
        let info = LiveSessionInfo {
            session_id: "physical-session".into(),
            ..Default::default()
        };
        assert!(validate_live_session_id("requested-session", &info).is_err());
        assert!(validate_live_session_id("physical-session", &info).is_ok());
    }
}

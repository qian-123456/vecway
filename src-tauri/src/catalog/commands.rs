//! [A] Tauri commands (docs/ARCHITECTURE.md §7).

use super::{session_index, store, transcript, usage};
use crate::contracts::{
    Model, SessionBootstrapPage, SessionCatalogSummary, SessionGroup, SessionHeatmapEntry,
    SessionMeta, SessionMetaPatch, SessionPage, SessionPageQuery, SessionSnapshot, SessionStatus,
    SpaceMode, ThreadFindMatch, ToolDetail, TranscriptPage, TranscriptWindowAfterCursor,
    TranscriptWindowCursor, TranscriptWindowDelta, TranscriptWindowPage, TranscriptWindowSnapshot,
    UsageSummary, Workspace,
};
use crate::state::AppState;
use tauri::Emitter as _;

#[tauri::command]
pub async fn list_sessions(state: tauri::State<'_, AppState>) -> Result<Vec<SessionMeta>, String> {
    Ok(crate::catalog::list(&state).await)
}

#[tauri::command]
pub async fn list_sessions_bootstrap(
    state: tauri::State<'_, AppState>,
    per_workspace_limit: Option<usize>,
    window_hours: Option<u32>,
) -> Result<SessionBootstrapPage, String> {
    Ok(crate::catalog::list_bootstrap(&state, per_workspace_limit, window_hours).await)
}

#[tauri::command]
pub async fn list_sessions_page(
    state: tauri::State<'_, AppState>,
    query: SessionPageQuery,
) -> Result<SessionPage, String> {
    Ok(crate::catalog::list_page(&state, &query).await)
}

#[tauri::command]
pub async fn get_session_summary(
    state: tauri::State<'_, AppState>,
    window_hours: Option<u32>,
) -> Result<SessionCatalogSummary, String> {
    Ok(crate::catalog::summary(&state, window_hours).await)
}

#[tauri::command]
pub async fn get_session_meta(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<Option<SessionMeta>, String> {
    Ok(crate::catalog::get(&state, &session_id).await)
}

fn transcript_read_error(operation: &str, session_id: &str, error: std::io::Error) -> String {
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => "IO_NOT_FOUND",
        std::io::ErrorKind::PermissionDenied => "IO_PERMISSION_DENIED",
        _ => "IO_OTHER",
    };
    format!("{code}: {operation} {session_id}: {error}")
}

#[tauri::command]
pub async fn get_transcript(
    _state: tauri::State<'_, AppState>,
    session_id: String,
    from_offset: Option<u64>,
    tail_id: Option<String>,
    full: Option<bool>,
) -> Result<TranscriptPage, String> {
    let file = crate::catalog::file_of(&session_id)
        .ok_or_else(|| format!("session not found: {session_id}"))?;
    let sid = session_id.clone();
    let want_full = full == Some(true);
    tokio::task::spawn_blocking(move || {
        let offset = from_offset.unwrap_or(0);
        let read = if want_full {
            transcript::read_page_full(&file, &sid, offset, tail_id.as_deref())
        } else {
            transcript::read_page(&file, &sid, offset, tail_id.as_deref())
        };
        read.map_err(|e| transcript_read_error("read transcript", &sid, e))
    })
    .await
    .map_err(|e| format!("read transcript {session_id}: {e}"))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn get_transcript_window(
    _state: tauri::State<'_, AppState>,
    session_id: String,
    before: Option<TranscriptWindowCursor>,
    after: Option<TranscriptWindowAfterCursor>,
    known_snapshot: Option<TranscriptWindowSnapshot>,
    delta_from: Option<TranscriptWindowDelta>,
    max_rows: Option<usize>,
    fast_tail: Option<bool>,
    reuse_if_unchanged: Option<bool>,
) -> Result<TranscriptWindowPage, String> {
    let file = crate::catalog::file_of(&session_id)
        .ok_or_else(|| format!("session not found: {session_id}"))?;
    let error_session = session_id.clone();
    let warm_file = file.clone();
    let warm_session = session_id.clone();
    let mode = if reuse_if_unchanged == Some(true) && known_snapshot.is_some() {
        transcript::WindowOpenMode::ReuseIfUnchanged
    } else if fast_tail == Some(true) {
        transcript::WindowOpenMode::FastTail
    } else {
        transcript::WindowOpenMode::Regular
    };
    let page = tokio::task::spawn_blocking(move || {
        let read = if let Some(delta) = delta_from
            .as_ref()
            .filter(|_| before.is_none() && after.is_none())
        {
            transcript::read_window_delta(&file, &session_id, delta)
        } else {
            transcript::read_window_with_options(
                &file,
                &session_id,
                before.as_ref(),
                after.as_ref(),
                known_snapshot.as_ref(),
                max_rows,
                mode,
            )
        };
        read.map_err(|e| transcript_read_error("read transcript window", &session_id, e))
    })
    .await
    .map_err(|e| format!("read transcript window {error_session}: {e}"))??;
    if page.stats_pending {
        // Warm the full line-offset index in the background immediately after the
        // fast tail response renders, so whole-session stats and paging hit cache.
        tokio::task::spawn_blocking(move || {
            let _ = transcript::warm_window_index(&warm_file, &warm_session);
        });
    }
    Ok(page)
}

/// Fetch full un-filtered args, output text, diff details, and images for one
/// tool call. Checks the active-run live cache first, merges any evicted/missing
/// fields from disk, and falls back to streaming the JSONL on disk.
#[tauri::command]
pub async fn get_tool_detail(
    _state: tauri::State<'_, AppState>,
    session_id: String,
    tool_call_id: String,
) -> Result<ToolDetail, String> {
    let live = crate::rpc::frame_batch::get_live_tool_detail(&session_id, &tool_call_id);
    let needs_disk = match &live {
        None => true,
        Some(d) => {
            d.args.is_none() || (d.text.is_empty() && d.details.is_none() && d.images.is_empty())
        }
    };
    if !needs_disk {
        return Ok(live.unwrap());
    }

    let file = crate::catalog::file_of(&session_id);
    let disk = if let Some(file) = file.clone() {
        let sid = session_id.clone();
        let call_id = tool_call_id.clone();
        tokio::task::spawn_blocking(move || {
            if !file.exists() {
                return Ok(None);
            }
            transcript::read_tool_detail(&file, &call_id)
                .map_err(|e| format!("read tool detail {sid}/{call_id}: {e}"))
        })
        .await
        .map_err(|e| format!("read tool detail {session_id}/{tool_call_id}: {e}"))??
    } else {
        None
    };

    match (live, disk) {
        (Some(mut live_detail), Some(disk_detail)) => {
            if live_detail.tool_name.is_empty() {
                live_detail.tool_name = disk_detail.tool_name;
            }
            if live_detail.args.is_none() {
                live_detail.args = disk_detail.args;
            }
            if live_detail.text.is_empty() && !disk_detail.text.is_empty() {
                live_detail.text = disk_detail.text;
            }
            if live_detail.details.is_none() {
                live_detail.details = disk_detail.details;
            }
            if live_detail.images.is_empty() && !disk_detail.images.is_empty() {
                live_detail.images = disk_detail.images;
            }
            Ok(live_detail)
        }
        (Some(live_detail), None) => Ok(live_detail),
        (None, Some(disk_detail)) => Ok(disk_detail),
        (None, None) => {
            if file.is_none() {
                Err(format!("session not found: {session_id}"))
            } else {
                Err(format!("tool detail not found: {tool_call_id}"))
            }
        }
    }
}

/// Case-insensitive in-thread prose search executed in Rust directly against the session file.
#[tauri::command]
pub async fn session_find(
    _state: tauri::State<'_, AppState>,
    session_id: String,
    query: String,
    side_chat_after_id: Option<String>,
) -> Result<Vec<ThreadFindMatch>, String> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let Some(file) = crate::catalog::file_of(&session_id) else {
        return Ok(Vec::new());
    };
    let sid = session_id.clone();
    tokio::task::spawn_blocking(move || {
        if !file.exists() {
            return Ok(Vec::new());
        }
        session_index::find_in_session(&file, &query, side_chat_after_id.as_deref())
            .map_err(|e| format!("find in session {sid}: {e}"))
    })
    .await
    .map_err(|e| format!("find in session {session_id}: {e}"))?
}

/// Compact per-item token and tool stats computed directly from the session file.
#[tauri::command]
pub async fn session_heatmap_index(
    _state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<Vec<SessionHeatmapEntry>, String> {
    let Some(file) = crate::catalog::file_of(&session_id) else {
        return Ok(Vec::new());
    };
    let sid = session_id.clone();
    tokio::task::spawn_blocking(move || {
        if !file.exists() {
            return Ok(Vec::new());
        }
        session_index::build_heatmap_index(&file).map_err(|e| format!("heatmap index {sid}: {e}"))
    })
    .await
    .map_err(|e| format!("heatmap index {session_id}: {e}"))?
}

#[tauri::command]
pub async fn update_session_meta(
    state: tauri::State<'_, AppState>,
    session_id: String,
    patch: SessionMetaPatch,
) -> Result<SessionMeta, String> {
    {
        let _mutation = crate::catalog::session_mutation_lock().lock().await;
        let st = state.inner().clone();
        let sid = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let db = st.db.lock();
            store::apply_patch(&db, &sid, &patch).map_err(|e| format!("apply_patch {sid}: {e}"))
        })
        .await
        .map_err(|e| format!("apply_patch {session_id}: {e}"))??;
    }
    crate::catalog::recompute_async(&state, Some(vec![session_id.clone()])).await;
    crate::catalog::get(&state, &session_id)
        .await
        .ok_or_else(|| format!("session not found after update: {session_id}"))
}

#[tauri::command]
pub async fn mark_seen(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let review_status = crate::catalog::get(&state, &session_id)
        .await
        .is_some_and(|m| m.status == SessionStatus::Review);
    let accepted = {
        let st = state.inner().clone();
        let sid = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let db = st.db.lock();
            store::mark_seen(&db, &sid, review_status).map_err(|e| format!("mark_seen {sid}: {e}"))
        })
        .await
        .map_err(|e| format!("mark_seen {session_id}: {e}"))??
    };
    if accepted {
        state.emit(crate::state::AppEvent::SessionAccepted {
            session_id: session_id.clone(),
        });
    }
    crate::catalog::recompute_async(&state, Some(vec![session_id])).await;
    Ok(())
}

#[tauri::command]
pub async fn mark_unread(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<SessionMeta, String> {
    {
        let _mutation = crate::catalog::session_mutation_lock().lock().await;
        let st = state.inner().clone();
        let sid = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let db = st.db.lock();
            store::set_unread(&db, &sid, true).map_err(|e| format!("mark_unread {sid}: {e}"))
        })
        .await
        .map_err(|e| format!("mark_unread {session_id}: {e}"))??;
    }
    crate::catalog::recompute_async(&state, Some(vec![session_id.clone()])).await;
    crate::catalog::get(&state, &session_id)
        .await
        .ok_or_else(|| format!("session not found after marking unread: {session_id}"))
}

/// Arm/disarm the quiet-turn flag: the session's next settle (e.g. a side
/// chat's hand-back summary) must not raise the unread dot or review mark.
#[tauri::command]
pub fn set_quiet_turn(session_id: String, quiet: bool) {
    crate::catalog::set_quiet_turn(&session_id, quiet);
}

/// Workspace file list for the composer's `@` completion. Walks `cwd`
/// recursively, skipping heavy/irrelevant dirs and respecting nothing beyond
/// a fixed skip-list (no .gitignore parsing — dependency-free). Returns
/// relative paths, capped, sorted.
#[tauri::command]
pub async fn list_workspace_files(
    _state: tauri::State<'_, AppState>,
    cwd: String,
) -> Result<Vec<String>, String> {
    const MAX_FILES: usize = 4000;
    const MAX_DEPTH: usize = 12;
    const SKIP: &[&str] = &[
        "node_modules",
        ".git",
        "target",
        "dist",
        "build",
        "out",
        ".next",
        ".cache",
        ".turbo",
        ".vercel",
        ".idea",
        ".vscode",
        "coverage",
        "__pycache__",
        ".venv",
        "venv",
        "vendor",
        "Pods",
        ".derived",
        ".vecway",
        ".omp-workspace",
        ".superset",
        ".worktrees",
    ];

    tokio::task::spawn_blocking(move || {
        let root = std::path::PathBuf::from(&cwd);
        if !root.is_dir() {
            return Err(format!("not a directory: {cwd}"));
        }

        let mut out: Vec<String> = Vec::new();
        let mut stack: Vec<(std::path::PathBuf, usize)> = vec![(root.clone(), 0)];

        while let Some((dir, depth)) = stack.pop() {
            if out.len() >= MAX_FILES || depth > MAX_DEPTH {
                break;
            }
            let entries = match std::fs::read_dir(&dir) {
                Ok(e) => e,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                if out.len() >= MAX_FILES {
                    break;
                }
                let name = entry.file_name();
                let name = match name.to_str() {
                    Some(n) => n,
                    None => continue,
                };
                // Hidden files/dirs at root are skipped below (depth == 0 check);
                // deeper dot-paths like .github/workflows are kept.
                let path = entry.path();
                let is_dir = path.is_dir();
                if is_dir {
                    if SKIP.contains(&name) {
                        continue;
                    }
                    stack.push((path, depth + 1));
                } else {
                    if name.starts_with('.') && depth == 0 {
                        continue;
                    }
                    if let Ok(rel) = path.strip_prefix(&root) {
                        if let Some(rel_str) = rel.to_str() {
                            out.push(rel_str.to_string());
                        }
                    }
                }
            }
        }

        out.sort();
        out.truncate(MAX_FILES);
        Ok(out)
    })
    .await
    .map_err(|e| format!("list_workspace_files: {e}"))?
}

#[tauri::command]
pub async fn accept_session(
    state: tauri::State<'_, AppState>,
    session_id: String,
    archive: bool,
) -> Result<(), String> {
    {
        let st = state.inner().clone();
        let sid = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let db = st.db.lock();
            store::accept(&db, &sid, archive).map_err(|e| format!("accept_session {sid}: {e}"))
        })
        .await
        .map_err(|e| format!("accept_session {session_id}: {e}"))??;
    }
    state.emit(crate::state::AppEvent::SessionAccepted {
        session_id: session_id.clone(),
    });
    crate::catalog::recompute_async(&state, Some(vec![session_id])).await;
    Ok(())
}

#[tauri::command]
pub async fn list_workspaces(state: tauri::State<'_, AppState>) -> Result<Vec<Workspace>, String> {
    let (list, relocations) = tokio::task::spawn_blocking({
        let st = state.inner().clone();
        move || {
            let relocations = store::reconcile_workspaces_unlocked(&st.db);
            let list = store::list_workspaces_unlocked(&st.db);
            (list, relocations)
        }
    })
    .await
    .map_err(|e| format!("list_workspaces: {e}"))?;
    let list = list.map_err(|e| format!("list_workspaces: {e}"))?;
    if !relocations.is_empty() {
        let st = state.inner().clone();
        tauri::async_runtime::spawn(async move {
            let _ = tokio::task::spawn_blocking({
                let st2 = st.clone();
                move || crate::catalog::apply_relocation_side_effects(&st2, &relocations)
            })
            .await;
            crate::catalog::recompute_async(&st, None).await;
        });
    }
    Ok(list)
}

#[tauri::command]
pub async fn remove_workspace(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    {
        let st = state.inner().clone();
        tokio::task::spawn_blocking(move || {
            let db = st.db.lock();
            store::remove_workspace(&db, &id).map_err(|e| format!("remove_workspace: {e}"))
        })
        .await
        .map_err(|e| format!("remove_workspace: {e}"))??;
    }
    crate::catalog::recompute_async(&state, None).await;
    Ok(())
}

#[tauri::command]
pub async fn reorder_workspaces(
    state: tauri::State<'_, AppState>,
    ids: Vec<String>,
) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let db = st.db.lock();
        store::reorder_workspaces(&db, &ids).map_err(|e| format!("reorder_workspaces: {e}"))
    })
    .await
    .map_err(|e| format!("reorder_workspaces: {e}"))?
}
/// Add `path` as a project workspace of `mode` (default code). The 通用对话
/// (`chat`) space has no project directories. If an existing workspace's
/// directory is missing and shares the same filesystem directory identity
/// (Layer 2), relocates that workspace in place instead of creating a split.
#[tauri::command]
pub async fn add_workspace(
    state: tauri::State<'_, AppState>,
    path: String,
    mode: Option<SpaceMode>,
) -> Result<Workspace, String> {
    let mode = mode.unwrap_or_default();
    let allows_projects = {
        let settings = state.settings.read();
        crate::spaces::space_has_projects(&settings, &mode)
    };
    if !allows_projects {
        return Err("当前空间不包含项目目录".to_string());
    }
    let (ws, relocated) = tokio::task::spawn_blocking({
        let st = state.inner().clone();
        move || store::add_workspace_with_reconcile_unlocked(&st.db, &path, mode)
    })
    .await
    .map_err(|e| format!("add_workspace: {e}"))?
    .map_err(|e| format!("add_workspace: {e}"))?;
    if let Some(outcome) = relocated {
        let st = state.inner().clone();
        let _ = tokio::task::spawn_blocking(move || {
            crate::catalog::apply_relocation_side_effects(&st, &[outcome]);
        })
        .await;
    }
    crate::catalog::recompute_async(&state, None).await;
    Ok(ws)
}

/// Manually relocate an existing project workspace to `new_path` (Layer 3),
/// preserving workspace ID, sort order, historical sessions (via path alias),
/// and updating app-owned path references (backlog, schedules, memory, git).
#[tauri::command]
pub async fn relocate_workspace(
    state: tauri::State<'_, AppState>,
    id: String,
    new_path: String,
) -> Result<Workspace, String> {
    let _mutation = crate::catalog::session_mutation_lock().lock().await;
    let st = state.inner().clone();
    let outcome = tokio::task::spawn_blocking(move || {
        let clean = store::normalize_path(&new_path);
        let dir_path = std::path::Path::new(&clean);
        if !dir_path.is_dir() {
            return Err(format!("所选目录不存在: {clean}"));
        }
        let dir_id = super::fs_id::read_dir_identity(dir_path);
        let db = st.db.lock();
        store::relocate_workspace_tx_preprobed(&db, &id, &clean, dir_id, false)
            .map_err(|e| format!("relocate_workspace: {e}"))
    })
    .await
    .map_err(|e| format!("relocate_workspace: {e}"))??;
    let ws = outcome.workspace.clone();
    let st = state.inner().clone();
    let _ = tokio::task::spawn_blocking(move || {
        crate::catalog::apply_relocation_side_effects(&st, &[outcome]);
    })
    .await;
    crate::catalog::recompute_async(&state, None).await;
    Ok(ws)
}

#[tauri::command]
pub async fn list_session_groups(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<SessionGroup>, String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let db = st.db.lock();
        store::list_session_groups(&db).map_err(|e| format!("list_session_groups: {e}"))
    })
    .await
    .map_err(|e| format!("list_session_groups: {e}"))?
}

#[tauri::command]
pub async fn create_session_group(
    state: tauri::State<'_, AppState>,
    mode: SpaceMode,
    name: String,
) -> Result<SessionGroup, String> {
    if mode != SpaceMode::Chat {
        return Err("分组只能创建在通用对话中".to_string());
    }
    let st = state.inner().clone();
    let group = tokio::task::spawn_blocking(move || {
        let db = st.db.lock();
        store::create_session_group(&db, mode, &name)
    })
    .await
    .map_err(|e| format!("create_session_group: {e}"))??;
    emit_groups_changed(&state);
    Ok(group)
}

#[tauri::command]
pub async fn rename_session_group(
    state: tauri::State<'_, AppState>,
    id: String,
    name: String,
) -> Result<SessionGroup, String> {
    let st = state.inner().clone();
    let group = tokio::task::spawn_blocking(move || {
        let db = st.db.lock();
        store::rename_session_group(&db, &id, &name)
    })
    .await
    .map_err(|e| format!("rename_session_group: {e}"))??;
    emit_groups_changed(&state);
    Ok(group)
}

/// Delete a group; its sessions become ungrouped (never deleted).
#[tauri::command]
pub async fn delete_session_group(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let db = st.db.lock();
        store::delete_session_group(&db, &id)
    })
    .await
    .map_err(|e| format!("delete_session_group: {e}"))??;
    emit_groups_changed(&state);
    crate::catalog::recompute_async(&state, None).await;
    Ok(())
}

#[tauri::command]
pub async fn reorder_session_groups(
    state: tauri::State<'_, AppState>,
    ids: Vec<String>,
) -> Result<(), String> {
    let st = state.inner().clone();
    tokio::task::spawn_blocking(move || {
        let db = st.db.lock();
        store::reorder_session_groups(&db, &ids).map_err(|e| format!("reorder_session_groups: {e}"))
    })
    .await
    .map_err(|e| format!("reorder_session_groups: {e}"))??;
    emit_groups_changed(&state);
    Ok(())
}

/// File a 无项目 session under a group (`group_id`) or ungroup it (null).
/// Validates: group exists, group.mode == session mode, and the session's
/// resolved workspace is that mode's global workspace.
#[tauri::command]
pub async fn set_session_group(
    state: tauri::State<'_, AppState>,
    session_id: String,
    group_id: Option<String>,
) -> Result<(), String> {
    if let Some(gid) = group_id.clone() {
        let st = state.inner().clone();
        let group = tokio::task::spawn_blocking(move || {
            let db = st.db.lock();
            store::get_session_group(&db, &gid)
                .map_err(|e| e.to_string())?
                .ok_or_else(|| "分组不存在".to_string())
        })
        .await
        .map_err(|e| format!("set_session_group: {e}"))??;
        // Session mode: stored row wins; for sessions not yet written to disk
        // (e.g. freshly started draft), check the live RPC process cwd or the
        // stored mode. Chat mode sessions always belong to the global workspace.
        let (session_mode, workspace_id) = match crate::catalog::get(&state, &session_id).await {
            Some(m) => (m.mode, m.workspace_id),
            None => {
                let st = state.inner().clone();
                let sid = session_id.clone();
                tokio::task::spawn_blocking(move || {
                    let db = st.db.lock();
                    let row = store::load_meta_row(&db, &sid);
                    drop(db);
                    let live_handle = crate::rpc::get_handle(&sid);
                    let live_cwd = live_handle.as_ref().map(|h| h.cwd.clone());
                    let cwd = live_cwd.as_deref().or(row.cwd_override.as_deref());
                    let global_dir = crate::paths::global_dir().to_string_lossy().to_string();
                    let mode = match cwd {
                        Some(c) if super::scan::path_within(c, &global_dir) => SpaceMode::Chat,
                        _ => row.mode,
                    };
                    let workspace_id = if mode == SpaceMode::Chat {
                        Some(crate::contracts::GLOBAL_WORKSPACE_ID.to_string())
                    } else {
                        row.workspace_id
                    };
                    (mode, workspace_id)
                })
                .await
                .map_err(|e| format!("set_session_group: {e}"))?
            }
        };
        validate_group_assignment(&group, session_mode, workspace_id.as_deref())?;
    }
    {
        let st = state.inner().clone();
        let sid = session_id.clone();
        tokio::task::spawn_blocking(move || {
            let db = st.db.lock();
            store::set_session_group(&db, &sid, group_id.as_deref())
                .map_err(|e| format!("set_session_group: {e}"))
        })
        .await
        .map_err(|e| format!("set_session_group: {e}"))??;
    }
    emit_groups_changed(&state);
    crate::catalog::recompute_async(&state, Some(vec![session_id])).await;
    Ok(())
}

/// Group-assignment rules (§6): the session must be in the 通用对话 space,
/// the group must belong to it, and the session must be a global-workspace
/// (project-less) session.
fn validate_group_assignment(
    group: &SessionGroup,
    session_mode: SpaceMode,
    resolved_workspace_id: Option<&str>,
) -> Result<(), String> {
    if session_mode != group.mode || group.mode != SpaceMode::Chat {
        return Err("会话与分组不属于同一空间".to_string());
    }
    if resolved_workspace_id != Some(crate::contracts::GLOBAL_WORKSPACE_ID) {
        return Err("仅通用对话会话可以加入分组".to_string());
    }
    Ok(())
}

fn emit_groups_changed(state: &AppState) {
    let _ = state.app.emit("session_groups:changed", ());
}

#[tauri::command]
pub async fn session_usage(
    _state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<UsageSummary, String> {
    let file = crate::catalog::file_of(&session_id);
    Ok(usage::summary(&session_id, file.as_deref()).await)
}

/// Historical request usage, independent of live RPC handles or Token Tracker.
/// Coalesces concurrent IPC calls on an async gate so background refreshes never
/// pile up on Tokio's blocking pool during active streaming.
#[tauri::command]
pub async fn activity_usage() -> Result<crate::contracts::ActivityUsage, String> {
    use std::sync::LazyLock;
    use std::time::{Duration, Instant};

    static GATE: LazyLock<tokio::sync::Mutex<Option<(Instant, crate::contracts::ActivityUsage)>>> =
        LazyLock::new(|| tokio::sync::Mutex::new(None));
    const MIN_RESCAN_INTERVAL: Duration = Duration::from_secs(3);

    let requested = Instant::now();
    let mut guard = GATE.lock().await;
    crate::diagnostics::record_slow_phase("activity_usage", "queue", requested.elapsed());
    if let Some((at, cached)) = guard.as_ref() {
        if at.elapsed() < MIN_RESCAN_INTERVAL {
            return Ok(cached.clone());
        }
    }
    let queued = Instant::now();
    let usage = tokio::task::spawn_blocking(move || {
        crate::diagnostics::record_slow_phase("activity_usage", "wait", queued.elapsed());
        super::activity::load()
    })
    .await
    .map_err(|e| format!("activity scan: {e}"))??;
    *guard = Some((Instant::now(), usage.clone()));
    Ok(usage)
}

/// Transcript-derived thinking level / context size for a session with no live
/// process. Missing file (nothing flushed yet) yields an empty snapshot.
#[tauri::command]
pub async fn session_snapshot(
    _state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<SessionSnapshot, String> {
    let Some(file) = crate::catalog::file_of(&session_id) else {
        return Ok(SessionSnapshot::default());
    };
    let sid = session_id.clone();
    tokio::task::spawn_blocking(move || {
        if !file.exists() {
            return Ok(SessionSnapshot::default());
        }
        transcript::session_snapshot(&file).map_err(|e| format!("read snapshot {sid}: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rescan_sessions(state: tauri::State<'_, AppState>) -> Result<(), String> {
    crate::catalog::rebuild(&state).await;
    Ok(())
}

/// Permanently delete a session: transcript files + meta row.
/// Stops a live-but-idle RPC process first; refuses only while the session is
/// mid-turn or has an open dialog.
#[tauri::command]
pub async fn delete_session(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    crate::catalog::delete(&state, &session_id).await
}

// Project the CLI's {models: [...]} directly: prices, selectors and other unused
// fields can be larger than the catalog we actually send to the webview. Keep
// individual fields lenient so a malformed capability never drops a good ID.
#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct CatalogRow {
    id: serde_json::Value,
    model_id: serde_json::Value,
    model: serde_json::Value,
    provider: serde_json::Value,
    provider_id: serde_json::Value,
    name: serde_json::Value,
    thinking: serde_json::Value,
    context_window: serde_json::Value,
    reasoning: serde_json::Value,
    input: serde_json::Value,
    compat: serde_json::Value,
    request_model_id: serde_json::Value,
}

fn catalog_rows(stdout: &[u8]) -> Result<Vec<CatalogRow>, String> {
    // Serde also accepts positional arrays for derived structs. Require maps
    // here so a malformed row cannot become a selector by position alone.
    struct Row(CatalogRow);
    impl<'de> serde::Deserialize<'de> for Row {
        fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
            struct RowVisitor;
            impl<'de> serde::de::Visitor<'de> for RowVisitor {
                type Value = Row;

                fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    f.write_str("a model object")
                }

                fn visit_map<A: serde::de::MapAccess<'de>>(self, map: A) -> Result<Row, A::Error> {
                    let fields = serde::de::value::MapAccessDeserializer::new(map);
                    serde::Deserialize::deserialize(fields).map(Row)
                }
            }
            d.deserialize_map(RowVisitor)
        }
    }
    #[derive(serde::Deserialize)]
    struct Catalog {
        models: Vec<Row>,
    }
    if stdout.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{') {
        if let Ok(Catalog { models }) = serde_json::from_slice(stdout) {
            return Ok(models.into_iter().map(|row| row.0).collect());
        }
    }
    // Also accept legacy envelopes and lists containing non-object rows.
    let mut val: serde_json::Value =
        serde_json::from_slice(stdout).map_err(|_| "MODEL_CATALOG_INVALID_JSON".to_string())?;
    let list = if val.is_array() {
        val.as_array_mut()
    } else if val.get("models").is_some_and(serde_json::Value::is_array) {
        val["models"].as_array_mut()
    } else {
        val.get_mut("data").and_then(|data| {
            if data.is_array() {
                data.as_array_mut()
            } else {
                data.get_mut("models")?.as_array_mut()
            }
        })
    }
    .ok_or_else(|| "MODEL_CATALOG_INVALID_SHAPE".to_string())?;
    Ok(list
        .drain(..)
        .map(|row| {
            serde_json::from_value::<Row>(row)
                .map(|r| r.0)
                .unwrap_or_default()
        })
        .collect())
}

fn catalog_field(value: &serde_json::Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn decode_model_catalog(stdout: &[u8]) -> Result<crate::contracts::ModelCatalogSnapshot, String> {
    let mut list = catalog_rows(stdout)?;

    let mut seen = std::collections::HashSet::with_capacity(list.len());
    let mut models = Vec::with_capacity(list.len());
    for (index, item) in list.iter_mut().enumerate() {
        let id = catalog_field(&item.id)
            .or_else(|| catalog_field(&item.model_id))
            .or_else(|| catalog_field(&item.model));
        let provider = catalog_field(&item.provider).or_else(|| catalog_field(&item.provider_id));
        let (Some(id), Some(provider)) = (id, provider) else {
            eprintln!(
                "Warning: skipping OMP model catalog row {index}: missing or invalid id/provider"
            );
            continue;
        };
        if !seen.insert((provider, id)) {
            continue;
        }
        // `thinking` is a flat array in `omp models --json`, but an object
        // {mode, efforts:[…], defaultLevel, …} in models.db model_cache and
        // get_state snapshots. Accept both.
        let routed = item
            .thinking
            .get("effortRouting")
            .is_some_and(serde_json::Value::is_object);
        let efforts = match item.thinking.take() {
            serde_json::Value::Object(mut thinking) => thinking.remove("efforts"),
            value => Some(value),
        };
        let thinking = match efforts {
            Some(serde_json::Value::Array(levels)) => levels
                .into_iter()
                .filter_map(|level| match level {
                    serde_json::Value::String(level) => Some(level),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };
        let context_window = item.context_window.as_u64().filter(|w| *w > 0);
        let reasoning = item.reasoning.as_bool();
        // OMP JSON lists declared modalities, but a compatibility override can strip images.
        let strips_images =
            item.compat.get("stripImageInput").and_then(|v| v.as_bool()) == Some(true);
        let image_input = if strips_images {
            Some(false)
        } else {
            item.input.as_array().and_then(|input| {
                input.iter().try_fold(false, |image, kind| {
                    kind.as_str().map(|kind| image || kind == "image")
                })
            })
        };
        models.push(Model {
            provider: provider.to_string(),
            id: id.to_string(),
            name: match item.name.take() {
                serde_json::Value::String(name) if !name.trim().is_empty() => {
                    if name.trim() == name {
                        name
                    } else {
                        name.trim().to_owned()
                    }
                }
                _ => format!("{provider}/{id}"),
            },
            thinking,
            context_window,
            reasoning,
            image_input,
            image_review_blocked: strips_images
                || routed
                || item.request_model_id.as_str().is_some_and(|v| v != id),
        });
    }
    Ok(crate::contracts::ModelCatalogSnapshot {
        models,
        source: "cli",
        completeness: "unverified",
        warnings: Vec::new(),
    })
}

// OMP emits these warnings on stderr even when stdout contains valid JSON.
// Keep only known categories and provider IDs; raw diagnostics may include secrets.
fn model_catalog_warnings(stderr: &[u8]) -> Vec<crate::contracts::ModelCatalogWarning> {
    use crate::contracts::ModelCatalogWarning;
    static ANSI_COLOR: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\x1b\[[0-9;]*m").expect("ANSI color pattern")
    });
    let mut warnings = Vec::new();
    for line in String::from_utf8_lossy(stderr).lines() {
        let line = ANSI_COLOR.replace_all(line, "");
        let Some(message) = line.trim().strip_prefix("Warning: ") else {
            continue;
        };
        let warning = if message == "models.yml validation failed — custom providers disabled" {
            ModelCatalogWarning::InvalidConfig
        } else {
            let Some((provider, detail)) = message.split_once(" model discovery failed (") else {
                continue;
            };
            let Some((_, detail)) = detail.split_once("): ") else {
                continue;
            };
            if provider.is_empty()
                || provider.trim() != provider
                || provider.chars().count() > 96
                || !provider
                    .chars()
                    .all(|c| c.is_alphanumeric() || "-_.+@ ".contains(c))
            {
                continue;
            }
            let detail = detail.to_ascii_lowercase();
            let provider = provider.to_owned();
            if detail.contains("401 unauthorized")
                || detail.contains("http 401")
                || detail.contains("403 forbidden")
                || detail.contains("http 403")
            {
                ModelCatalogWarning::AuthenticationRequired { provider }
            } else if detail.contains("timed out")
                || detail.contains("request timeout")
                || detail.contains("etimedout")
            {
                ModelCatalogWarning::DiscoveryTimedOut { provider }
            } else {
                ModelCatalogWarning::DiscoveryFailed { provider }
            }
        };
        if !warnings.contains(&warning) {
            warnings.push(warning);
        }
    }
    warnings
}

async fn read_model_catalog(
    mut cmd: tokio::process::Command,
    online: bool,
) -> Result<crate::contracts::ModelCatalogSnapshot, String> {
    cmd.arg("models");
    if online {
        cmd.arg("refresh");
    }
    cmd.arg("--json");
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    cmd.kill_on_drop(true);
    let started = std::time::Instant::now();
    let child = cmd
        .spawn()
        .map_err(|_| "MODEL_CATALOG_SPAWN_FAILED".to_string())?;
    let timeout = std::time::Duration::from_secs(if online { 60 } else { 8 });
    let output = tokio::time::timeout(timeout, child.wait_with_output()).await;
    crate::diagnostics::record_slow_phase(
        "list_models",
        if online { "refresh" } else { "cli" },
        started.elapsed(),
    );
    let output = output
        .map_err(|_| "MODEL_CATALOG_TIMEOUT".to_string())?
        .map_err(|_| "MODEL_CATALOG_READ_FAILED".to_string())?;
    if !output.status.success() {
        return Err("MODEL_CATALOG_EXIT_FAILED".to_string());
    }
    let started = std::time::Instant::now();
    let result = decode_model_catalog(&output.stdout).map(|mut snapshot| {
        snapshot.warnings = model_catalog_warnings(&output.stderr);
        snapshot
    });
    crate::diagnostics::record_slow_phase("list_models", "parse", started.elapsed());
    result
}

#[tauri::command]
pub async fn list_models(
    state: tauri::State<'_, AppState>,
    online: Option<bool>,
) -> Result<crate::contracts::ModelCatalogSnapshot, String> {
    list_model_catalog(state.inner(), online.unwrap_or(false)).await
}

pub(crate) async fn list_model_catalog(
    state: &AppState,
    online: bool,
) -> Result<crate::contracts::ModelCatalogSnapshot, String> {
    let started = std::time::Instant::now();
    let bin = state.settings.read().omp_binary.clone();
    // PATH discovery and credential storage can both block on the OS.
    let cmd = tokio::task::spawn_blocking(move || {
        let path_env = crate::todos::omp::augmented_path();
        let exe = crate::todos::omp::resolve_binary(&bin, &path_env);
        let mut cmd = tokio::process::Command::new(exe);
        cmd.env("PATH", path_env);
        cmd.envs(crate::providers::vault::list_env_vars());
        cmd
    })
    .await;
    crate::diagnostics::record_slow_phase("list_models", "read", started.elapsed());
    let cmd = cmd.map_err(|_| "MODEL_CATALOG_READ_FAILED".to_string())?;
    // models.db omits static/keyless providers and cannot substitute for this read.
    read_model_catalog(cmd, online).await
}

fn parse_export_output(stdout: &str, working_dir: &std::path::Path) -> Option<std::path::PathBuf> {
    for line in stdout.lines() {
        let line = line.trim();
        if let Some(stripped) = line.strip_prefix("Exported to:") {
            let target = std::path::Path::new(stripped.trim());
            return Some(if target.is_absolute() {
                target.to_path_buf()
            } else {
                working_dir.join(target)
            });
        }
    }
    None
}

/// Runs `omp <args…> <session file>` for a saved session and returns
/// (stdout, working dir). `action` labels error messages (e.g. "导出").
async fn run_omp_on_session(
    state: &AppState,
    session_id: &str,
    args: &[&str],
    timeout_secs: u64,
    action: &str,
) -> Result<(String, std::path::PathBuf), String> {
    let (file, cwd) = crate::rpc::find_session_file(state, session_id)
        .await
        .ok_or_else(|| format!("找不到会话文件: {session_id}"))?;

    if !std::path::Path::new(&file).exists() {
        return Err(format!("会话文件不存在: {file}"));
    }

    crate::todos::omp::init_login_path().await;
    let bin = state.settings.read().omp_binary.clone();
    let path_env = crate::todos::omp::augmented_path();
    let exe = crate::todos::omp::resolve_binary(&bin, &path_env);

    let working_dir = if std::path::Path::new(&cwd).is_dir() {
        std::path::PathBuf::from(&cwd)
    } else if let Some(parent) = std::path::Path::new(&file).parent() {
        parent.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."))
    };

    let mut cmd = tokio::process::Command::new(&exe);
    cmd.args(args)
        .arg(&file)
        .current_dir(&working_dir)
        .env("PATH", &path_env)
        .envs(crate::providers::vault::list_env_vars())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);

    let child = cmd
        .spawn()
        .map_err(|e| format!("执行 omp 失败 ({}): {e}", exe.display()))?;

    let out = tokio::time::timeout(
        std::time::Duration::from_secs(timeout_secs),
        child.wait_with_output(),
    )
    .await
    .map_err(|_| format!("omp {action}超时 ({timeout_secs}s)"))?
    .map_err(|e| format!("omp 执行错误: {e}"))?;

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
        return Err(format!("{action}失败 ({}): {}", out.status, tail.trim()));
    }
    Ok((stdout, working_dir))
}

#[tauri::command]
pub async fn session_export_html(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    let (stdout, working_dir) =
        run_omp_on_session(&state, &session_id, &["--export"], 60, "导出").await?;

    if let Some(path) = parse_export_output(&stdout, &working_dir) {
        if path.exists() {
            return Ok(path.to_string_lossy().to_string());
        }
    }

    if stdout.is_empty() {
        Ok(working_dir.to_string_lossy().to_string())
    } else {
        Ok(stdout)
    }
}

/// First http(s) URL in `omp share` output (the link carries its key in `#…`).
fn parse_share_url(stdout: &str) -> Option<String> {
    stdout
        .split_whitespace()
        .find(|w| w.starts_with("https://") || w.starts_with("http://"))
        .map(|w| w.trim_end_matches(['.', ',', ')', '"', '\'']).to_string())
}

/// Runs `omp share <file>` (same as the `/share` slash command): uploads an
/// end-to-end encrypted snapshot and returns the share link.
#[tauri::command]
pub async fn session_share(
    state: tauri::State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    let (stdout, _) = run_omp_on_session(&state, &session_id, &["share"], 120, "分享").await?;
    parse_share_url(&stdout).ok_or_else(|| format!("未能从 omp 输出中解析分享链接: {stdout}"))
}

/// AI doctor diagnosis for the heatmap panel. `prompt` is built from the
/// distilled session skeleton (never raw transcripts). Model: explicit `model`,
/// else `doctor_model`, else "smol".
#[tauri::command]
pub async fn heatmap_diagnose(
    state: tauri::State<'_, AppState>,
    prompt: String,
    model: Option<String>,
) -> Result<String, String> {
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err("诊断内容不能为空".to_string());
    }
    let model = {
        let s = state.settings.read();
        let picked = [model.as_deref().unwrap_or(""), s.doctor_model.as_str()]
            .into_iter()
            .map(str::trim)
            .find(|m| !m.is_empty())
            .unwrap_or("smol")
            .to_string();
        picked
    };
    crate::todos::omp::run_print(&state, &model, prompt, std::time::Duration::from_secs(120)).await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use tokio::process::Command;

    #[test]
    fn transcript_errors_distinguish_missing_and_denied_files_without_losing_context() {
        use std::io::{Error, ErrorKind};
        for (kind, code) in [
            (ErrorKind::NotFound, "IO_NOT_FOUND"),
            (ErrorKind::PermissionDenied, "IO_PERMISSION_DENIED"),
            (ErrorKind::InvalidData, "IO_OTHER"),
        ] {
            let error = transcript_read_error("read transcript", "s1", Error::new(kind, "detail"));
            assert_eq!(error, format!("{code}: read transcript s1: detail"));
        }
    }

    /// Group-assignment validation: chat space + global-workspace sessions only.
    #[test]
    fn group_assignment_rejects_mode_mismatch_and_non_global() {
        let group = SessionGroup {
            id: "g1".into(),
            mode: SpaceMode::Chat,
            name: "清理".into(),
            sort: 1,
        };
        validate_group_assignment(&group, SpaceMode::Chat, Some("global")).unwrap();
        // Session from another space is rejected.
        assert_eq!(
            validate_group_assignment(&group, SpaceMode::Code, Some("global")).unwrap_err(),
            "会话与分组不属于同一空间"
        );
        // A project session (or 未归档) is rejected.
        for ws in [Some("repo-w"), None] {
            assert_eq!(
                validate_group_assignment(&group, SpaceMode::Chat, ws).unwrap_err(),
                "仅通用对话会话可以加入分组"
            );
        }
        // Legacy groups that still carry a project mode are never assignable.
        let legacy = SessionGroup {
            mode: SpaceMode::Work,
            ..group.clone()
        };
        assert_eq!(
            validate_group_assignment(&legacy, SpaceMode::Work, Some("global")).unwrap_err(),
            "会话与分组不属于同一空间"
        );
    }

    #[test]
    fn parse_share_url_keeps_key_fragment_and_skips_prose() {
        let out = "Uploading snapshot…\nShare link: https://my.omp.sh/s/abc123#k3y-_Z.\n";
        assert_eq!(
            parse_share_url(out).as_deref(),
            Some("https://my.omp.sh/s/abc123#k3y-_Z")
        );
        assert_eq!(parse_share_url("no link here"), None);
    }

    #[test]
    fn test_parse_models_value_models_key() {
        let val = serde_json::json!({
            "models": [
                { "provider": "anthropic", "id": "claude-3-7-sonnet", "name": "Claude 3.7 Sonnet" },
                { "provider": "openai", "id": "gpt-4o" }
            ]
        });
        let out = decode_model_catalog(val.to_string().as_bytes())
            .unwrap()
            .models;

        assert_eq!(out.len(), 2);
        assert_eq!(out[0].provider, "anthropic");
        assert_eq!(out[0].id, "claude-3-7-sonnet");
        assert_eq!(out[0].name, "Claude 3.7 Sonnet");
        assert_eq!(out[1].provider, "openai");
        assert_eq!(out[1].id, "gpt-4o");
        assert_eq!(out[1].name, "openai/gpt-4o");
    }

    #[test]
    fn test_parse_models_value_array_and_dedup() {
        let val = serde_json::json!([
            { "provider": "anthropic", "id": "claude-3-7-sonnet", "name": "Claude 3.7 Sonnet" },
            { "provider": "anthropic", "id": "claude-3-7-sonnet", "name": "Duplicate" }
        ]);
        let out = decode_model_catalog(val.to_string().as_bytes())
            .unwrap()
            .models;

        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "Claude 3.7 Sonnet");
    }

    #[test]
    fn test_parse_models_value_thinking_object_shape() {
        // models.db model_cache stores thinking as {mode, efforts, …}, not an array.
        let val = serde_json::json!([
            {
                "provider": "devin",
                "id": "swe-2",
                "thinking": {
                    "mode": "effort",
                    "efforts": ["medium", "high", "max"],
                    "defaultLevel": "high"
                }
            },
            { "provider": "anthropic", "id": "claude", "thinking": ["low", "high"] },
            { "provider": "x", "id": "no-thinking" }
        ]);
        let out = decode_model_catalog(val.to_string().as_bytes())
            .unwrap()
            .models;

        assert_eq!(out[0].thinking, vec!["medium", "high", "max"]);
        assert_eq!(out[1].thinking, vec!["low", "high"]);
        assert!(out[2].thinking.is_empty());
    }

    #[test]
    fn model_catalog_rejects_invalid_payloads_but_skips_invalid_rows() {
        for invalid in [b"oops".as_slice(), b"{}".as_slice(), br#"{"models":null}"#] {
            assert!(decode_model_catalog(invalid).is_err());
        }
        let empty = decode_model_catalog(b"[]").unwrap();
        assert!(empty.models.is_empty());
        assert_eq!(empty.completeness, "unverified");
        let partial = decode_model_catalog(
            br#"{"models":[
                {"provider":"p","id":"first"},
                {"id":"missing-provider"},
                {"provider":"p"},
                null,
                {"provider":" ","id":"blank-provider"},
                {"providerId":"q","modelId":"last"}
            ]}"#,
        )
        .unwrap();
        let models: Vec<_> = partial
            .models
            .iter()
            .map(|m| (m.provider.as_str(), m.id.as_str()))
            .collect();
        assert_eq!(models, [("p", "first"), ("q", "last")]);
        assert_eq!(partial.completeness, "unverified");
    }

    #[test]
    fn model_catalog_preserves_aliases_and_capabilities_across_envelopes() {
        let rows = r#"[{"providerId":" q ","id":" ","model":" m ","name":" M ",
            "thinking":{"efforts":[null,"high"],"effortRouting":{}},"cost":{"ignored":42},
            "reasoning":true,"contextWindow":1024},{"provider":"q","id":"m"}]"#;
        for payload in [
            format!(r#"{{"models":{rows}}}"#),
            format!(r#"{{"data":{rows}}}"#),
            format!(r#"{{"data":{{"models":{rows}}}}}"#),
        ] {
            let models = decode_model_catalog(payload.as_bytes()).unwrap().models;
            assert_eq!(models.len(), 1);
            assert_eq!(models[0].name, "M");
            assert_eq!(models[0].thinking, ["high"]);
            assert_eq!(models[0].reasoning, Some(true));
            assert_eq!(models[0].context_window, Some(1024));
            assert!(models[0].image_review_blocked);
        }
    }

    #[test]
    fn model_catalog_does_not_accept_positional_arrays_as_objects() {
        for payload in [
            r#"{"models":[["id",null,null,"provider"]]}"#,
            r#"[[{"id":"id","provider":"provider"}]]"#,
        ] {
            assert!(decode_model_catalog(payload.as_bytes())
                .unwrap()
                .models
                .is_empty());
        }
    }

    #[test]
    fn model_catalog_preserves_image_input_without_guessing_missing_metadata() {
        let snapshot = decode_model_catalog(
            br#"{"models":[
                {"provider":"upstream","id":"multi","input":["text","image","audio"],"compat":null},
                {"provider":"relay","id":"multi","input":["text","image"],"compat":{"stripImageInput":true}},
                {"provider":"relay","id":"text","input":["text"],"compat":{"stripImageInput":false}},
                {"provider":"relay","id":"unknown","compat":{"stripImageInput":false}},
                {"provider":"relay","id":"malformed","input":["text",null]}
            ]}"#,
        )
        .unwrap();
        let wire = serde_json::to_value(snapshot).unwrap();
        let flags: Vec<_> = wire["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row.get("imageInput").map(|value| value.as_bool().unwrap()))
            .collect();
        assert_eq!(wire["models"][1]["imageReviewBlocked"], true);
        assert_eq!(flags, [Some(true), Some(false), Some(false), None, None]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn model_catalog_process_failures_are_errors_not_database_fallbacks() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ompws-catalog-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("fixture");
        for (body, expected) in [
            ("exit 1", "MODEL_CATALOG_EXIT_FAILED"),
            ("printf 'not-json'", "MODEL_CATALOG_INVALID_JSON"),
            ("exec /bin/sleep 20", "MODEL_CATALOG_TIMEOUT"),
            ("printf '{}'", "MODEL_CATALOG_INVALID_SHAPE"),
        ] {
            std::fs::write(&exe, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert_eq!(
                read_model_catalog(Command::new(&exe), false)
                    .await
                    .unwrap_err(),
                expected
            );
        }
        assert_eq!(
            read_model_catalog(Command::new(dir.join("missing")), false)
                .await
                .unwrap_err(),
            "MODEL_CATALOG_SPAWN_FAILED"
        );
        std::fs::write(
            &exe,
            "#!/bin/sh\n[ \"$*\" = 'models --json' ] || exit 1\nprintf '[]'\n",
        )
        .unwrap();
        assert!(read_model_catalog(Command::new(&exe), false)
            .await
            .unwrap()
            .models
            .is_empty());
        std::fs::remove_file(&exe).unwrap();
        std::fs::remove_dir(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn model_catalog_online_refresh_requests_fresh_json() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ompws-catalog-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("fixture");
        std::fs::write(
            &exe,
            r#"#!/bin/sh
[ "$*" = 'models refresh --json' ] || exit 1
printf '[{"provider":"p","id":"new"},{"provider":"expired","id":"available-through-other-account"},{"provider":"forbidden","id":"still-listed"},{"provider":"quota","id":"still-supported"}]'
printf '\033[33mWarning: expired model discovery failed (unavailable): HTTP 401 Authorization: placeholder-key\033[0m\n' >&2
printf 'Warning: forbidden model discovery failed (unavailable): HTTP 403 Forbidden\n' >&2
printf 'Warning: quota model discovery failed (unavailable): HTTP 429 Too Many Requests\n' >&2
printf 'Warning: slow model discovery failed (unavailable): request timed out\n' >&2
printf 'Warning: other model discovery failed (unavailable): connection reset\n' >&2
printf 'Warning: 聪明 AI-散户 model discovery failed (unavailable): HTTP 401 Unauthorized\n' >&2
printf 'Warning: invalid\tprovider model discovery failed (unavailable): connection reset\n' >&2
printf 'Warning: models.yml validation failed — custom providers disabled\nraw configuration detail\n' >&2
"#,
        )
        .unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        let snapshot = read_model_catalog(Command::new(&exe), true).await.unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(
            snapshot
                .models
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            [
                "new",
                "available-through-other-account",
                "still-listed",
                "still-supported"
            ],
        );
        use crate::contracts::ModelCatalogWarning;
        assert_eq!(
            snapshot.warnings,
            vec![
                ModelCatalogWarning::AuthenticationRequired {
                    provider: "expired".into()
                },
                ModelCatalogWarning::AuthenticationRequired {
                    provider: "forbidden".into()
                },
                ModelCatalogWarning::DiscoveryFailed {
                    provider: "quota".into()
                },
                ModelCatalogWarning::DiscoveryTimedOut {
                    provider: "slow".into()
                },
                ModelCatalogWarning::DiscoveryFailed {
                    provider: "other".into()
                },
                ModelCatalogWarning::AuthenticationRequired {
                    provider: "聪明 AI-散户".into()
                },
                ModelCatalogWarning::InvalidConfig,
            ]
        );
        let serialized = serde_json::to_string(&snapshot).unwrap();
        assert!(!serialized.contains("placeholder-key"));
        assert!(!serialized.contains("raw configuration detail"));
    }

    #[test]
    fn test_parse_export_output() {
        let working = std::path::Path::new("/tmp/test_dir");
        let out1 = "Exported to: omp-session-abc.html";
        assert_eq!(
            parse_export_output(out1, working),
            Some(working.join("omp-session-abc.html"))
        );

        let out2 = "Exporting...\nExported to: /absolute/path/omp-session-abc.html\nDone.";
        assert_eq!(
            parse_export_output(out2, working),
            Some(std::path::PathBuf::from(
                "/absolute/path/omp-session-abc.html"
            ))
        );

        let out3 = "No export line here";
        assert_eq!(parse_export_output(out3, working), None);
    }
}

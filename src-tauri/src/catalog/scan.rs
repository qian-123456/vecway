//! Directory listing + cached, parallel per-file parsing, and the pure
//! `SessionMeta` builder (title / label / workspace membership).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::SystemTime;

use regex::Regex;

use super::parse::{self, HeadInfo, LastRole, TailInfo};
use super::store::MetaRow;
use crate::contracts::{
    Attention, GitBadge, PendingKind, SessionMeta, SessionStatus, SpaceMode, Workspace,
    WorkspaceKind,
};

/// Cached parse result for one session file, keyed by (path, size, mtime).
#[derive(Debug, Clone)]
pub struct Scanned {
    pub path: PathBuf,
    pub size: u64,
    pub mtime: SystemTime,
    pub head: HeadInfo,
    /// Fingerprint of the head window the cached `head` was parsed from
    /// ([`parse::head_fingerprint`]); 0 = unknown (legacy cache entry).
    pub head_hash: u64,
    pub tail: TailInfo,
    pub first_user: Option<String>,
}

impl Scanned {
    /// Timestamp of the last completed assistant turn in the tail, if any.
    pub fn last_turn_ts(&self) -> Option<&str> {
        let last = self.tail.last_msg.as_ref()?;
        (last.role == LastRole::Assistant && !last.has_tool_calls).then_some(last.ts.as_str())
    }

    /// Best title derived strictly from scanned transcript content (excluding DB `custom_name`).
    pub fn default_title(&self) -> &str {
        self.head
            .slot_title
            .as_deref()
            .or(self.head.header_title.as_deref())
            .or(self.tail.title_change.as_deref())
            .or(self.first_user.as_deref())
            .unwrap_or("未命名")
    }
}

/// Compact catalog entry that borrows static transcript strings from `Arc<Scanned>`
/// and shares repeated workspace/git strings via `Arc` instead of duplicating them
/// in a resident `SessionMeta`.
#[derive(Debug, Clone)]
pub(super) struct CachedMeta {
    pub(super) scanned: Arc<Scanned>,
    /// Populated only when effective cwd differs from `scanned.head.cwd`.
    pub(super) cwd_override: Option<Arc<str>>,
    /// Populated only when DB `custom_name` overrides `scanned.default_title()`.
    pub(super) custom_title: Option<Box<str>>,
    pub(super) label: Box<str>,
    pub(super) updated_at: Box<str>,
    pub(super) parent_id: Option<Box<str>>,
    pub(super) fork_depth: u8,
    pub(super) kind: Option<Box<str>>,
    pub(super) status: SessionStatus,
    pub(super) unread: bool,
    pub(super) pending: Option<PendingKind>,
    pub(super) live: bool,
    pub(super) external_pid: Option<u32>,
    pub(super) pinned: bool,
    pub(super) archived: bool,
    pub(super) workspace_id: Option<Arc<str>>,
    pub(super) repo_root: Option<Arc<str>>,
    pub(super) git: Option<Arc<GitBadge>>,
    pub(super) attention: Option<Attention>,
    pub(super) mode: SpaceMode,
    pub(super) group_id: Option<Arc<str>>,
    pub(super) created_by_app: bool,
    pub(super) created_externally: Option<bool>,
}

impl CachedMeta {
    #[inline]
    pub(super) fn id(&self) -> &str {
        &self.scanned.head.id
    }

    #[inline]
    pub(super) fn cwd(&self) -> &str {
        self.cwd_override
            .as_deref()
            .unwrap_or(&self.scanned.head.cwd)
    }

    #[inline]
    pub(super) fn title(&self) -> &str {
        self.custom_title
            .as_deref()
            .unwrap_or_else(|| self.scanned.default_title())
    }

    #[inline]
    pub(super) fn file_path(&self) -> &Path {
        &self.scanned.path
    }

    /// Materialize the IPC contract `SessionMeta` on demand.
    pub(super) fn to_session_meta(&self) -> SessionMeta {
        SessionMeta {
            id: self.scanned.head.id.clone(),
            tool: "omp".to_string(),
            file: self.scanned.path.to_string_lossy().into_owned(),
            history_pending: false,
            cwd: self.cwd().to_string(),
            title: self.title().to_string(),
            label: self.label.to_string(),
            created_at: self.scanned.head.created_at.clone(),
            updated_at: self.updated_at.to_string(),
            parent_id: self.parent_id.as_deref().map(str::to_string),
            fork_depth: self.fork_depth,
            kind: self.kind.as_deref().map(str::to_string),
            status: self.status,
            unread: self.unread,
            pending: self.pending,
            live: self.live,
            external_pid: self.external_pid,
            pinned: self.pinned,
            archived: self.archived,
            workspace_id: self.workspace_id.as_deref().map(str::to_string),
            repo_root: self.repo_root.as_deref().map(str::to_string),
            git: self.git.as_deref().cloned(),
            result: self.scanned.tail.result.clone(),
            last_assistant: self.scanned.tail.last_assistant.clone(),
            model: self.scanned.tail.model.clone(),
            attention: self.attention,
            mode: self.mode.clone(),
            group_id: self.group_id.as_deref().map(str::to_string),
            created_by_app: self.created_by_app,
            created_externally: self.created_externally,
        }
    }

    /// Value-equivalent comparison matching `a.to_session_meta() == b.to_session_meta()`
    /// without allocating transient `SessionMeta` strings.
    pub(super) fn same_meta(&self, other: &Self) -> bool {
        let same_derived = self.status == other.status
            && self.unread == other.unread
            && self.pending == other.pending
            && self.live == other.live
            && self.external_pid == other.external_pid
            && self.pinned == other.pinned
            && self.archived == other.archived
            && self.fork_depth == other.fork_depth
            && self.attention == other.attention
            && self.created_by_app == other.created_by_app
            && self.created_externally == other.created_externally
            && self.mode == other.mode
            && self.updated_at == other.updated_at
            && self.label == other.label
            && self.parent_id == other.parent_id
            && self.kind == other.kind
            && self.workspace_id == other.workspace_id
            && self.repo_root == other.repo_root
            && self.git == other.git
            && self.group_id == other.group_id
            && self.cwd() == other.cwd()
            && self.title() == other.title();
        if !same_derived {
            return false;
        }
        if Arc::ptr_eq(&self.scanned, &other.scanned) {
            return true;
        }
        self.scanned.head.id == other.scanned.head.id
            && self.scanned.path == other.scanned.path
            && self.scanned.head.created_at == other.scanned.head.created_at
            && self.scanned.tail.result == other.scanned.tail.result
            && self.scanned.tail.last_assistant == other.scanned.tail.last_assistant
            && self.scanned.tail.model == other.scanned.tail.model
    }
}

pub(super) fn intern_arc(pool: &mut HashSet<Arc<str>>, value: &str) -> Arc<str> {
    if let Some(existing) = pool.get(value) {
        existing.clone()
    } else {
        let arc: Arc<str> = Arc::from(value);
        pool.insert(arc.clone());
        arc
    }
}

pub type FileMap = HashMap<PathBuf, Arc<Scanned>>;

/// `<sessions>/<bucket>/*.jsonl` (depth 2 only; subagent dirs are skipped).
pub fn list_files(dir: &Path) -> Vec<(PathBuf, u64, SystemTime)> {
    let mut out = Vec::with_capacity(256);
    let Ok(buckets) = std::fs::read_dir(dir) else {
        return out;
    };
    for bucket in buckets.flatten() {
        if !bucket.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(bucket.path()) else {
            continue;
        };
        for e in entries.flatten() {
            let path = e.path();
            if !is_session_file(dir, &path) {
                continue;
            }
            let Ok(md) = e.metadata() else { continue };
            if md.is_file() {
                out.push((
                    path,
                    md.len(),
                    md.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                ));
            }
        }
    }
    out
}

/// True if `path` is a listable session file (`<dir>/<bucket>/<name>.jsonl`).
pub fn is_session_file(dir: &Path, path: &Path) -> bool {
    path.extension().and_then(|x| x.to_str()) == Some("jsonl")
        && path
            .parent()
            .is_some_and(|bucket| bucket.parent() == Some(dir) && bucket.file_name().is_some())
}

/// Parse new/changed files (in parallel), reusing cached entries otherwise.
/// Returns the new map and the paths that were (re)parsed.
pub fn scan_files(
    files: Vec<(PathBuf, u64, SystemTime)>,
    prev: &FileMap,
) -> (FileMap, Vec<PathBuf>) {
    let mut map = FileMap::with_capacity(files.len());
    let mut todo = Vec::with_capacity(if prev.is_empty() { files.len() } else { 0 });
    for (path, size, mtime) in files {
        match prev.get(&path) {
            Some(s) if s.size == size && s.mtime == mtime => {
                map.insert(path, s.clone());
            }
            p => todo.push((path, size, mtime, p.cloned())),
        }
    }
    if todo.is_empty() {
        return (map, Vec::new());
    }
    let threads = std::thread::available_parallelism()
        .map_or(4, |n| n.get())
        .clamp(1, 8);
    let chunk = todo.len().div_ceil(threads).max(1);
    let parsed: Vec<Scanned> = std::thread::scope(|scope| {
        let handles: Vec<_> = todo
            .chunks(chunk)
            .map(|part| {
                scope.spawn(move || {
                    let mut local = Vec::with_capacity(part.len());
                    for (path, size, mtime, prev) in part {
                        if let Some(s) = parse_file(path, *size, *mtime, prev.as_deref()) {
                            local.push(s);
                        }
                    }
                    local
                })
            })
            .collect();
        let mut all = Vec::with_capacity(todo.len());
        for h in handles {
            if let Ok(part) = h.join() {
                all.extend(part);
            }
        }
        all
    });
    let mut changed = Vec::with_capacity(parsed.len());
    for s in parsed {
        let path = s.path.clone();
        changed.push(path.clone());
        map.insert(path, Arc::new(s));
    }
    (map, changed)
}

/// Parse one file. Changed files read the head once to validate cached metadata.
pub fn parse_file(
    path: &Path,
    size: u64,
    mtime: SystemTime,
    prev: Option<&Scanned>,
) -> Option<Scanned> {
    // A longer file is assumed appended-to, but that is only safe while the
    // head bytes are unchanged: an in-place rewrite of the first lines (a new
    // title slot) can keep or grow the size, and reusing the cached head would
    // pin the old title/session id forever. Compare the head window instead of
    // trusting the length.
    let bytes = parse::read_head_bytes(path).ok()?;
    let head_hash = parse::head_fingerprint(&bytes);
    let reuse = prev.filter(|p| {
        size >= p.size && !p.head.id.is_empty() && p.head_hash != 0 && p.head_hash == head_hash
    });
    let head = match reuse {
        Some(p) => p.head.clone(),
        None => parse::parse_head(&bytes)?,
    };
    let tail = parse::read_tail(path, size).ok()?;
    let needs_first_user =
        head.slot_title.is_none() && head.header_title.is_none() && tail.title_change.is_none();
    let first_user = if needs_first_user {
        reuse
            .and_then(|p| p.first_user.clone())
            .or_else(|| parse::read_first_user(path))
    } else {
        None
    };
    Some(Scanned {
        path: path.to_path_buf(),
        size,
        mtime,
        head,
        head_hash,
        tail,
        first_user,
    })
}

/// Title priority: custom_name > title slot > header title > latest
/// title_change > first user text > "未命名".
#[cfg(test)]
pub fn resolve_title(s: &Scanned, row: &MetaRow) -> String {
    row.custom_name
        .as_deref()
        .unwrap_or_else(|| s.default_title())
        .to_string()
}

/// `#<n>` from the first title candidate starting with `#<digits>`.
pub fn title_number(s: &Scanned, row: &MetaRow) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^#(\d+)").unwrap());
    [
        row.custom_name.as_deref(),
        s.head.slot_title.as_deref(),
        s.head.header_title.as_deref(),
        s.tail.title_change.as_deref(),
    ]
    .into_iter()
    .flatten()
    .find_map(|t| re.captures(t.trim()).map(|c| format!("#{}", &c[1])))
}

/// Label: stored side-chat label > `#<n>` from title > `#L<seq>`.
pub fn resolve_label(s: &Scanned, row: &MetaRow) -> String {
    if let Some(l) = row.label.as_deref().filter(|l| !l.is_empty()) {
        return l.to_string();
    }
    if let Some(n) = title_number(s, row) {
        return n;
    }
    row.seq.map(|n| format!("#L{n}")).unwrap_or_default()
}

pub(crate) fn path_within(path: &str, root: &str) -> bool {
    let root = root.trim_end_matches(['/', '\\']);
    #[cfg(windows)]
    {
        let p = path.replace('/', "\\").to_ascii_lowercase();
        let r = root.replace('/', "\\").to_ascii_lowercase();
        return p == r
            || p.strip_prefix(&r)
                .is_some_and(|rest| rest.starts_with('\\'));
    }
    #[cfg(not(windows))]
    {
        path == root
            || path
                .strip_prefix(root)
                .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
    }
}

fn canon_cache() -> &'static parking_lot::Mutex<HashMap<String, String>> {
    static CANON_CACHE: std::sync::OnceLock<parking_lot::Mutex<HashMap<String, String>>> =
        std::sync::OnceLock::new();
    CANON_CACHE.get_or_init(Default::default)
}

/// Forget memoized canonical paths and release table capacity; called around
/// each catalog build so symlink/dir changes are picked up and temporary paths
/// do not stay resident between scans.
pub fn reset_canon_cache() {
    let mut cache = canon_cache().lock();
    cache.clear();
    cache.shrink_to_fit();
}

/// `canonicalize` (falling back to canonicalizing the deepest existing ancestor
/// plus the missing tail, or the input string), memoized for the current build.
fn canon_str(path: &str) -> String {
    if let Some(v) = canon_cache().lock().get(path) {
        return v.clone();
    }
    let v = match std::fs::canonicalize(path) {
        Ok(p) => p.to_string_lossy().into_owned(),
        Err(_) => {
            let p = Path::new(path);
            let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
            let mut cur = p;
            let mut resolved = None;
            while let Some(parent) = cur.parent() {
                if let Some(name) = cur.file_name() {
                    tail.push(name);
                }
                if let Ok(canon_parent) = std::fs::canonicalize(parent) {
                    let mut full = canon_parent;
                    for seg in tail.iter().rev() {
                        full.push(seg);
                    }
                    resolved = Some(full.to_string_lossy().into_owned());
                    break;
                }
                cur = parent;
            }
            resolved.unwrap_or_else(|| path.to_string())
        }
    };
    canon_cache().lock().insert(path.to_string(), v.clone());
    v
}

/// Membership within the session's mode: explicit override > registered
/// project workspace containing `repo_root ?? cwd` (longest path wins) >
/// the global workspace (chat space only) if cwd under `global_dir` > None.
/// Workspaces of other modes are never considered — spaces share nothing.
/// `global_dir` is `paths::global_dir()`.
pub fn resolve_workspace(
    explicit: Option<&str>,
    mode: SpaceMode,
    workspaces: &[Workspace],
    repo_root: Option<&str>,
    cwd: &str,
    global_dir: &str,
) -> Option<String> {
    resolve_workspace_with_aliases(explicit, mode, workspaces, &[], repo_root, cwd, global_dir)
}

pub fn resolve_workspace_with_aliases(
    explicit: Option<&str>,
    mode: SpaceMode,
    workspaces: &[Workspace],
    aliases: &[super::store::WorkspaceAlias],
    repo_root: Option<&str>,
    cwd: &str,
    global_dir: &str,
) -> Option<String> {
    if let Some(id) = explicit {
        if workspaces.iter().any(|w| w.id == id && w.mode == mode) {
            return Some(id.to_string());
        }
    }
    for target in [repo_root, Some(cwd)].into_iter().flatten() {
        // macOS: /tmp → /private/tmp, /var → /private/var. Session cwds keep
        // the short form while workspace paths are usually canonicalized —
        // compare canonical forms so symlinked dirs still group correctly.
        let canon = canon_str(target);
        let best = workspaces
            .iter()
            .filter(|w| w.kind == WorkspaceKind::Project && w.mode == mode)
            .filter(|w| path_within(&canon, &canon_str(&w.path)))
            .max_by_key(|w| w.path.len());
        if let Some(w) = best {
            return Some(w.id.clone());
        }
    }
    for target in [repo_root, Some(cwd)].into_iter().flatten() {
        let canon = canon_str(target);
        let best_alias = aliases
            .iter()
            .filter(|a| {
                a.mode == mode
                    && workspaces.iter().any(|w| {
                        w.id == a.workspace_id && w.kind == WorkspaceKind::Project && w.mode == mode
                    })
            })
            .filter(|a| path_within(&canon, &canon_str(&a.old_path)))
            .max_by_key(|a| a.old_path.len());
        if let Some(a) = best_alias {
            return Some(a.workspace_id.clone());
        }
    }
    if path_within(cwd, global_dir) {
        return workspaces
            .iter()
            .find(|w| w.kind == WorkspaceKind::Global && w.mode == mode)
            .map(|w| w.id.clone());
    }
    None
}

/// Find an unambiguous project owner for a Code session that has no Code
/// workspace. Existing assignments and global conversations stay untouched.
pub(super) fn unassigned_code_owner(
    row: &MetaRow,
    workspaces: &[Workspace],
    repo_root: Option<&str>,
    cwd: &str,
    global_dir: &str,
) -> Option<SpaceMode> {
    if row.mode != SpaceMode::Code
        || path_within(cwd, global_dir)
        || resolve_workspace(
            row.workspace_id.as_deref(),
            SpaceMode::Code,
            workspaces,
            repo_root,
            cwd,
            global_dir,
        )
        .is_some()
    {
        return None;
    }
    let mut owners = [SpaceMode::Work, SpaceMode::Study, SpaceMode::Research]
        .into_iter()
        .filter(|mode| {
            resolve_workspace(None, mode.clone(), workspaces, repo_root, cwd, global_dir).is_some()
        });
    let owner = owners.next()?;
    owners.next().is_none().then_some(owner)
}

/// Apply the move only while the persisted assignment still matches the scan.
pub(super) fn persist_code_owner(
    db: &rusqlite::Connection,
    id: &str,
    row: &mut MetaRow,
    mode: SpaceMode,
) -> rusqlite::Result<bool> {
    let changed = db.execute(
        "UPDATE session_meta SET mode = ?2, workspace_id = NULL
         WHERE session_id = ?1 AND mode = 'code' AND workspace_id IS ?3",
        rusqlite::params![id, mode.as_str(), row.workspace_id],
    )?;
    if changed == 1 {
        row.mode = mode;
        row.workspace_id = None;
    }
    Ok(changed == 1)
}

/// Build the static part of a SessionMeta (status fields are filled by the caller).
/// The session's space is derived: a cwd under the global dir is always
/// `chat` (covers legacy rows and sessions without a row); otherwise the
/// stored `row.mode` applies, except a stale `chat` row outside the global
/// dir, which falls back to `code`.
#[cfg(test)]
pub fn build_meta(
    s: &Scanned,
    row: &MetaRow,
    git: &GitInfo,
    workspaces: &[Workspace],
    parent_id: Option<String>,
) -> SessionMeta {
    build_meta_with_aliases(s, row, git, workspaces, &[], parent_id)
}

#[cfg(test)]
pub fn build_meta_with_aliases(
    s: &Scanned,
    row: &MetaRow,
    git: &GitInfo,
    workspaces: &[Workspace],
    aliases: &[super::store::WorkspaceAlias],
    parent_id: Option<String>,
) -> SessionMeta {
    let global_dir = crate::paths::global_dir().to_string_lossy().to_string();
    let mut intern = HashSet::new();
    let cached = build_cached_meta_with_aliases(
        Arc::new(s.clone()),
        row,
        git,
        workspaces,
        aliases,
        parent_id,
        &global_dir,
        &mut intern,
    );
    cached.to_session_meta()
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_cached_meta_with_aliases(
    scanned: Arc<Scanned>,
    row: &MetaRow,
    git: &GitInfo,
    workspaces: &[Workspace],
    aliases: &[super::store::WorkspaceAlias],
    parent_id: Option<String>,
    global_dir: &str,
    intern: &mut HashSet<Arc<str>>,
) -> CachedMeta {
    // Recency = last real conversation message, not file mtime: a terminal
    // `/exit` (or any housekeeping append) touches the file without activity.
    let updated_at = scanned
        .tail
        .last_msg
        .as_ref()
        .and_then(|m| chrono::DateTime::parse_from_rfc3339(&m.ts).ok())
        .map(|t| t.with_timezone(&chrono::Utc))
        .unwrap_or_else(|| chrono::DateTime::<chrono::Utc>::from(scanned.mtime))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let raw_cwd = effective_cwd(&scanned.head, row);
    let mode = derived_mode(raw_cwd, row, global_dir);
    let cwd = remap_cwd_with_aliases(raw_cwd, mode.clone(), workspaces, aliases);
    let workspace_id = resolve_workspace_with_aliases(
        row.workspace_id.as_deref(),
        mode.clone(),
        workspaces,
        aliases,
        git.repo_root.as_deref(),
        &cwd,
        global_dir,
    )
    .map(|id| intern_arc(intern, &id));
    // Groups only apply to global-workspace (通用对话) sessions.
    let group_id = row
        .group_id
        .as_deref()
        .filter(|_| workspace_id.as_deref() == Some(crate::contracts::GLOBAL_WORKSPACE_ID))
        .map(|g| intern_arc(intern, g));
    let cwd_override = (cwd != scanned.head.cwd).then(|| intern_arc(intern, &cwd));
    let label = resolve_label(&scanned, row).into_boxed_str();
    CachedMeta {
        scanned,
        cwd_override,
        custom_title: row.custom_name.as_deref().map(Box::from),
        label,
        updated_at: updated_at.into_boxed_str(),
        parent_id: parent_id.map(String::into_boxed_str),
        fork_depth: row.fork_depth,
        kind: row.kind.as_deref().map(Box::from),
        status: SessionStatus::default(),
        unread: row.unread,
        pending: None,
        live: false,
        external_pid: None,
        pinned: row.pinned,
        archived: row.archived,
        workspace_id,
        repo_root: git.repo_root.clone(),
        git: git.badge.clone(),
        attention: None,
        mode,
        group_id,
        created_by_app: row.created_by_app,
        created_externally: row.external_origin(),
    }
}

fn derived_mode(cwd: &str, row: &MetaRow, global_dir: &str) -> SpaceMode {
    if path_within(cwd, global_dir) {
        if row.mode.is_builtin() {
            SpaceMode::Chat
        } else {
            row.mode.clone()
        }
    } else if row.mode == SpaceMode::Chat {
        SpaceMode::Code
    } else {
        row.mode.clone()
    }
}

/// Remap a historical cwd under an old/renamed workspace alias to its current
/// live directory while the old directory no longer exists on disk.
pub fn remap_cwd_with_aliases(
    raw_cwd: &str,
    mode: SpaceMode,
    workspaces: &[Workspace],
    aliases: &[super::store::WorkspaceAlias],
) -> String {
    if aliases.is_empty() || raw_cwd.trim().is_empty() {
        return raw_cwd.to_string();
    }
    let best = aliases
        .iter()
        .filter(|a| a.mode == mode)
        .filter_map(|a| {
            let target = workspaces.iter().find(|w| {
                w.id == a.workspace_id && w.kind == WorkspaceKind::Project && w.mode == mode
            })?;
            if Path::new(&a.old_path).is_dir() || !Path::new(&target.path).is_dir() {
                return None;
            }
            let remapped = super::fs_id::remap_path_prefix(raw_cwd, &a.old_path, &target.path)?;
            Some((a.old_path.len(), remapped))
        })
        .max_by_key(|(len, _)| *len);
    best.map(|(_, path)| path)
        .unwrap_or_else(|| raw_cwd.to_string())
}

pub fn effective_cwd_with_aliases(
    head: &HeadInfo,
    row: &MetaRow,
    workspaces: &[Workspace],
    aliases: &[super::store::WorkspaceAlias],
) -> String {
    let raw = effective_cwd(head, row);
    if aliases.is_empty() {
        return raw.to_string();
    }
    let global_dir = crate::paths::global_dir().to_string_lossy().to_string();
    effective_cwd_with_aliases_in(head, row, workspaces, aliases, &global_dir)
}

pub(super) fn effective_cwd_with_aliases_in(
    head: &HeadInfo,
    row: &MetaRow,
    workspaces: &[Workspace],
    aliases: &[super::store::WorkspaceAlias],
    global_dir: &str,
) -> String {
    let raw = effective_cwd(head, row);
    if aliases.is_empty() {
        return raw.to_string();
    }
    let mode = derived_mode(raw, row, global_dir);
    remap_cwd_with_aliases(raw, mode, workspaces, aliases)
}

/// Git facts per cwd (from `git::badge` / `git::repo_root`; may be None while stubbed).
/// Uses `Arc` so every session in the same workspace shares one allocation.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct GitInfo {
    pub badge: Option<Arc<GitBadge>>,
    pub repo_root: Option<Arc<str>>,
}

/// The cwd the session effectively runs in: the persisted resume override
/// (`session_meta.cwd_override`, chosen after the original worktree dir was
/// deleted) wins over the cwd recorded in the transcript header.
pub fn effective_cwd<'a>(head: &'a HeadInfo, row: &'a MetaRow) -> &'a str {
    row.cwd_override
        .as_deref()
        .filter(|c| !c.trim().is_empty())
        .unwrap_or(&head.cwd)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scanned(
        slot: Option<&str>,
        header: Option<&str>,
        change: Option<&str>,
        first: Option<&str>,
    ) -> Scanned {
        Scanned {
            path: PathBuf::from("/s/b/x.jsonl"),
            size: 1,
            mtime: SystemTime::UNIX_EPOCH,
            head: HeadInfo {
                id: "id".into(),
                cwd: "/repo/app".into(),
                slot_title: slot.map(Into::into),
                header_title: header.map(Into::into),
                ..Default::default()
            },
            head_hash: 0,
            tail: TailInfo {
                title_change: change.map(Into::into),
                ..Default::default()
            },
            first_user: first.map(Into::into),
        }
    }

    #[test]
    fn updated_at_follows_last_message_not_mtime() {
        let mut s = scanned(None, None, None, None);
        // File touched long after the last conversation message (terminal /exit).
        s.mtime = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(2_000_000_000);
        let row = MetaRow::default();
        let meta = build_meta(&s, &row, &GitInfo::default(), &[], None);
        assert_eq!(meta.updated_at, "2033-05-18T03:33:20.000Z");

        s.tail.last_msg = Some(parse::LastMsg {
            role: LastRole::Assistant,
            stop_reason: Some("stop".into()),
            has_tool_calls: false,
            ts: "2026-10-07T12:49:54.926Z".into(),
        });
        let meta = build_meta(&s, &row, &GitInfo::default(), &[], None);
        assert_eq!(meta.updated_at, "2026-10-07T12:49:54.926Z");
    }

    #[test]
    fn workspace_membership() {
        let ws = |id: &str, path: &str, kind| Workspace {
            id: id.into(),
            path: path.into(),
            name: id.into(),
            kind,
            sort: 0,
            mode: if kind == WorkspaceKind::Global {
                SpaceMode::Chat
            } else {
                SpaceMode::Code
            },
            path_missing: false,
        };
        let list = vec![
            ws(
                "global",
                "/home/.omp-workspace/global",
                WorkspaceKind::Global,
            ),
            ws("repo", "/repo", WorkspaceKind::Project),
            ws("sub", "/repo/pkg", WorkspaceKind::Project),
        ];
        let g = "/home/.omp-workspace/global";
        let r =
            |explicit, root, cwd| resolve_workspace(explicit, SpaceMode::Code, &list, root, cwd, g);
        assert_eq!(r(None, None, "/repo/pkg/src"), Some("sub".into()));
        assert_eq!(r(None, None, "/repo/other"), Some("repo".into()));
        assert_eq!(r(None, None, "/repository"), None);
        // Worktree cwd resolves through repo_root.
        assert_eq!(
            r(None, Some("/repo"), "/repo/.worktrees/x"),
            Some("repo".into())
        );
        assert_eq!(r(Some("sub"), None, "/elsewhere"), Some("sub".into()));
        assert_eq!(r(Some("gone"), None, "/elsewhere"), None);
        // The global workspace belongs to chat only.
        assert_eq!(
            resolve_workspace(None, SpaceMode::Chat, &list, None, g, g),
            Some("global".into())
        );
        assert_eq!(r(None, None, g), None);
    }

    /// The same cwd can be a project workspace in two modes; each session
    /// resolves only inside its own space (spaces share nothing).
    #[test]
    fn workspace_resolution_is_per_mode() {
        let ws = |id: &str, path: &str, kind, mode: SpaceMode| Workspace {
            id: id.into(),
            path: path.into(),
            name: id.into(),
            kind,
            sort: 0,
            mode,
            path_missing: false,
        };
        let g = "/home/.omp-workspace/global";
        let list = vec![
            ws("global", g, WorkspaceKind::Global, SpaceMode::Chat),
            ws("repo-c", "/repo", WorkspaceKind::Project, SpaceMode::Code),
            ws("repo-w", "/repo", WorkspaceKind::Project, SpaceMode::Work),
        ];
        // Same cwd, different session modes → that mode's project row.
        assert_eq!(
            resolve_workspace(None, SpaceMode::Code, &list, None, "/repo/x", g),
            Some("repo-c".into())
        );
        assert_eq!(
            resolve_workspace(None, SpaceMode::Work, &list, None, "/repo/x", g),
            Some("repo-w".into())
        );
        // An explicit override from the wrong mode is ignored.
        assert_eq!(
            resolve_workspace(
                Some("repo-c"),
                SpaceMode::Work,
                &list,
                None,
                "/elsewhere",
                g
            ),
            None
        );
        // Chat never resolves into a project.
        assert_eq!(
            resolve_workspace(None, SpaceMode::Chat, &list, None, "/repo/x", g),
            None
        );
    }

    #[test]
    fn unassigned_code_session_moves_only_to_unique_project_owner() {
        let ws = |id: &str, path: &str, mode| Workspace {
            id: id.into(),
            path: path.into(),
            name: id.into(),
            kind: WorkspaceKind::Project,
            sort: 0,
            mode,
            path_missing: false,
        };
        let row = MetaRow::default();
        let g = "/home/.omp-workspace/global";
        let mut list = vec![ws("work", "/repo", SpaceMode::Work)];
        let owner = |row: &MetaRow, list: &[Workspace], root, cwd| {
            unassigned_code_owner(row, list, root, cwd, g)
        };
        assert_eq!(owner(&row, &list, None, "/repo/app"), Some(SpaceMode::Work));
        assert_eq!(
            owner(&row, &list, Some("/repo"), "/other/tree"),
            Some(SpaceMode::Work)
        );
        assert_eq!(owner(&row, &list, None, "/repository"), None);
        assert_eq!(owner(&row, &list, None, g), None);
        let work_row = MetaRow {
            mode: SpaceMode::Work,
            ..Default::default()
        };
        assert_eq!(owner(&work_row, &list, None, "/repo"), None);
        list.push(ws("code", "/repo", SpaceMode::Code));
        assert_eq!(owner(&row, &list, None, "/repo"), None);
        list.pop();
        list.push(ws("study", "/repo", SpaceMode::Study));
        assert_eq!(owner(&row, &list, None, "/repo"), None);
    }

    #[test]
    fn code_owner_migration_persists_without_overwriting_concurrent_changes() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE session_meta (session_id TEXT PRIMARY KEY, mode TEXT, workspace_id TEXT);
             INSERT INTO session_meta VALUES ('s', 'code', NULL);",
        )
        .unwrap();
        let s = scanned(None, None, None, None);
        let workspaces = vec![Workspace {
            id: "study-repo".into(),
            path: "/repo".into(),
            name: "repo".into(),
            kind: WorkspaceKind::Project,
            sort: 0,
            mode: SpaceMode::Study,
            path_missing: false,
        }];
        let mut row = MetaRow::default();
        let before = build_meta(&s, &row, &GitInfo::default(), &workspaces, None);
        assert_eq!(before.mode, SpaceMode::Code);
        assert_eq!(before.workspace_id, None);
        let owner = unassigned_code_owner(
            &row,
            &workspaces,
            None,
            &s.head.cwd,
            "/home/.omp-workspace/global",
        )
        .unwrap();
        assert!(persist_code_owner(&db, "s", &mut row, owner).unwrap());
        let after = build_meta(&s, &row, &GitInfo::default(), &workspaces, None);
        assert_eq!(after.mode, SpaceMode::Study);
        assert_eq!(after.workspace_id.as_deref(), Some("study-repo"));
        let stored: String = db
            .query_row(
                "SELECT mode FROM session_meta WHERE session_id = 's'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, "study");
        assert_eq!(row.mode, SpaceMode::Study);

        let mut stale = MetaRow::default();
        assert!(!persist_code_owner(&db, "s", &mut stale, SpaceMode::Work).unwrap());
        let stored: String = db
            .query_row(
                "SELECT mode FROM session_meta WHERE session_id = 's'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, "study");
    }

    /// Sessions whose session_meta row has mode='work' resolve inside the
    /// work space; rows without a mode (pre-migration, external) are code.
    #[test]
    fn build_meta_uses_row_mode() {
        let s = scanned(None, None, None, None);
        let list = vec![
            Workspace {
                id: "global".into(),
                path: "/home/.omp-workspace/global".into(),
                name: "g".into(),
                kind: WorkspaceKind::Global,
                sort: 0,
                mode: SpaceMode::Chat,
                path_missing: false,
            },
            Workspace {
                id: "repo".into(),
                path: "/repo".into(),
                name: "r".into(),
                kind: WorkspaceKind::Project,
                sort: 0,
                mode: SpaceMode::Code,
                path_missing: false,
            },
        ];
        // Code-mode row: /repo/app cwd joins the code project.
        let meta = build_meta(&s, &MetaRow::default(), &GitInfo::default(), &list, None);
        assert_eq!(meta.workspace_id.as_deref(), Some("repo"));
        assert_eq!(meta.mode, SpaceMode::Code);
        // Work-mode row: same cwd finds no work workspace → 未归档.
        let row = MetaRow {
            mode: SpaceMode::Work,
            ..Default::default()
        };
        let meta = build_meta(&s, &row, &GitInfo::default(), &list, None);
        assert_eq!(meta.workspace_id, None);
        assert_eq!(meta.mode, SpaceMode::Work);
    }

    /// build_meta drops group_id once the session no longer resolves to its
    /// mode's global workspace (moved into a project / mode mismatch).
    #[test]
    fn build_meta_group_requires_global_membership() {
        let gdir = crate::paths::global_dir();
        let s = {
            let mut s = scanned(None, None, None, None);
            s.head.cwd = gdir.join("x").to_string_lossy().to_string();
            s
        };
        let list = vec![Workspace {
            id: "global".into(),
            path: gdir.to_string_lossy().to_string(),
            name: "g".into(),
            kind: WorkspaceKind::Global,
            sort: 0,
            mode: SpaceMode::Chat,
            path_missing: false,
        }];
        let row = MetaRow {
            group_id: Some("g1".into()),
            ..Default::default()
        };
        let meta = build_meta(&s, &row, &GitInfo::default(), &list, None);
        assert_eq!(meta.group_id.as_deref(), Some("g1"));
        // A default (code) row under the global dir is derived as chat.
        assert_eq!(meta.mode, SpaceMode::Chat);
        assert_eq!(meta.workspace_id.as_deref(), Some("global"));
        // cwd in a real project: grouped flag suppressed.
        let proj = Workspace {
            id: "repo".into(),
            path: "/repo".into(),
            name: "r".into(),
            kind: WorkspaceKind::Project,
            sort: 0,
            mode: SpaceMode::Code,
            path_missing: false,
        };
        let mut list2 = list.clone();
        list2.push(proj);
        let s2 = scanned(None, None, None, None); // cwd /repo/app
        let meta = build_meta(&s2, &row, &GitInfo::default(), &list2, None);
        assert_eq!(meta.workspace_id.as_deref(), Some("repo"));
        assert_eq!(meta.group_id, None);
    }

    #[test]
    fn build_meta_with_aliases_remaps_missing_old_dir() {
        let base = std::env::temp_dir().join(format!("vecway-scan-alias-{}", uuid::Uuid::new_v4()));
        let old_dir = base.join("omp-workspace");
        let new_dir = base.join("Vecway");
        std::fs::create_dir_all(&new_dir).unwrap();

        let mut s = scanned(None, None, None, None);
        s.head.cwd = format!("{}/.worktrees/fix", old_dir.to_string_lossy());
        let list = vec![Workspace {
            id: "w1".into(),
            path: new_dir.to_string_lossy().into_owned(),
            name: "Vecway".into(),
            kind: WorkspaceKind::Project,
            sort: 0,
            mode: SpaceMode::Code,
            path_missing: false,
        }];
        let aliases = vec![super::super::store::WorkspaceAlias {
            old_path: old_dir.to_string_lossy().into_owned(),
            mode: SpaceMode::Code,
            workspace_id: "w1".into(),
        }];
        let meta = build_meta_with_aliases(
            &s,
            &MetaRow::default(),
            &GitInfo::default(),
            &list,
            &aliases,
            None,
        );
        assert_eq!(meta.workspace_id.as_deref(), Some("w1"));
        assert_eq!(
            meta.cwd,
            format!("{}/.worktrees/fix", new_dir.to_string_lossy())
        );

        // If an unrelated dir is recreated at old_path, do not hijack its cwd.
        std::fs::create_dir_all(&old_dir).unwrap();
        let meta2 = build_meta_with_aliases(
            &s,
            &MetaRow::default(),
            &GitInfo::default(),
            &list,
            &aliases,
            None,
        );
        assert_eq!(meta2.cwd, s.head.cwd);

        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn title_priority() {
        let row = MetaRow::default();
        assert_eq!(
            resolve_title(&scanned(Some("slot"), Some("h"), Some("c"), None), &row),
            "slot"
        );
        assert_eq!(
            resolve_title(&scanned(None, None, Some("c"), Some("f")), &row),
            "c"
        );
        assert_eq!(
            resolve_title(&scanned(None, None, None, Some("f")), &row),
            "f"
        );
        assert_eq!(
            resolve_title(&scanned(None, None, None, None), &row),
            "未命名"
        );
        let named = MetaRow {
            custom_name: Some("mine".into()),
            ..Default::default()
        };
        assert_eq!(
            resolve_title(&scanned(Some("slot"), None, None, None), &named),
            "mine"
        );
    }

    #[test]
    fn label_rules() {
        let row = MetaRow {
            seq: Some(7),
            ..Default::default()
        };
        assert_eq!(
            resolve_label(&scanned(Some("#115-demo x"), None, None, None), &row),
            "#115"
        );
        assert_eq!(
            resolve_label(&scanned(Some("demo"), None, None, None), &row),
            "#L7"
        );
        let side = MetaRow {
            label: Some("#115.2".into()),
            ..row.clone()
        };
        assert_eq!(
            resolve_label(&scanned(Some("#115"), None, None, None), &side),
            "#115.2"
        );
        assert_eq!(
            resolve_label(&scanned(None, None, None, None), &MetaRow::default()),
            ""
        );
    }

    #[test]
    fn session_file_filter() {
        let dir = Path::new("/s");
        assert!(is_session_file(dir, Path::new("/s/b/x.jsonl")));
        assert!(!is_session_file(dir, Path::new("/s/b/x/sub.jsonl")));
        assert!(!is_session_file(dir, Path::new("/s/b/x.txt")));
        assert!(!is_session_file(dir, Path::new("/s/../x.jsonl")));
    }

    #[test]
    fn scan_fixture_dir_and_cache() {
        let dir = std::env::temp_dir().join(format!("ompws-scan-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("bucket/sub")).unwrap();
        let f = dir.join("bucket/a.jsonl");
        std::fs::write(
            &f,
            concat!(
                r#"{"type":"session","id":"A","timestamp":"T","cwd":"/w"}"#, "\n",
                r#"{"type":"message","timestamp":"T1","message":{"role":"user","content":"hello world"}}"#, "\n",
            ),
        )
        .unwrap();
        std::fs::write(dir.join("bucket/sub/nested.jsonl"), "{}\n").unwrap();
        let (map, changed) = scan_files(list_files(&dir), &FileMap::new());
        assert_eq!(map.len(), 1);
        assert_eq!(changed.len(), 1);
        let s = map.values().next().unwrap();
        assert_eq!(s.first_user.as_deref(), Some("hello world"));
        // Unchanged files are served from cache.
        let (_, changed) = scan_files(list_files(&dir), &map);
        assert!(changed.is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn deterministic_multibucket_scan_lifecycle() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("ompws-scan-fixture-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let padding = format!(
            "{{\"type\":\"custom\",\"data\":\"{}\"}}\n",
            "x".repeat(3 * 1024 * 1024)
        );
        for n in 0..36 {
            let bucket = dir.join(format!("bucket-{n}"));
            std::fs::create_dir(&bucket).unwrap();
            let mut file = std::fs::File::create(bucket.join("s.jsonl")).unwrap();
            writeln!(file, "{{\"type\":\"title\",\"title\":\"fixture-{n}\"}}").unwrap();
            writeln!(file, "{{\"type\":\"session\",\"id\":\"s-{n}\",\"cwd\":\"/fixture\",\"timestamp\":\"T0\"}}").unwrap();
            file.write_all(padding.as_bytes()).unwrap();
            writeln!(file, "{{\"type\":\"message\",\"timestamp\":\"T1\",\"message\":{{\"role\":\"assistant\",\"model\":\"fixture/model\",\"content\":[{{\"type\":\"text\",\"text\":\"done\"}}],\"stopReason\":\"stop\"}}}}").unwrap();
        }
        let files = list_files(&dir);
        let metadata_bytes: u64 = files.iter().map(|f| f.1).sum();
        let start = std::time::Instant::now();
        let (map, changed) = scan_files(files.clone(), &FileMap::new());
        eprintln!("deterministic scan: {} buckets/files, {metadata_bytes} aggregate metadata bytes, {:?} cold", files.len(), start.elapsed());
        assert_eq!(map.len(), 36);
        assert_eq!(changed.len(), 36);
        for entry in map.values() {
            assert_eq!(entry.tail.last_assistant.as_deref(), Some("done"));
            assert_eq!(entry.tail.model.as_deref(), Some("fixture/model"));
            assert_eq!(entry.tail.state(), parse::TailState::Clean);
        }
        // The cache must work even when opening the files would fail: no body
        // reads are permitted for an unchanged metadata snapshot.
        let held = dir.join("held");
        std::fs::rename(dir.join("bucket-0"), &held).unwrap();
        let (cached, changed) = scan_files(files, &map);
        assert!(changed.is_empty());
        for (path, entry) in &cached {
            assert!(Arc::ptr_eq(entry, &map[path]));
        }
        assert_eq!(cached.len(), 36);
        std::fs::rename(held, dir.join("bucket-0")).unwrap();

        let path = dir.join("bucket-0/s.jsonl");
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(file, "{{\"type\":\"title_change\",\"title\":\"appended\"}}").unwrap();
        writeln!(file, "{{\"type\":\"custom\",\"customType\":\"session_exit\",\"data\":{{\"kind\":\"normal\",\"pendingToolCalls\":[\"c\"]}}}}").unwrap();
        let (appended, changed) = scan_files(list_files(&dir), &cached);
        assert_eq!(changed, vec![path.clone()]);
        let entry = appended.get(&path).unwrap();
        assert_eq!(entry.tail.title_change.as_deref(), Some("appended"));
        assert_eq!(entry.tail.state(), parse::TailState::Interrupted);

        let original = std::fs::read(&path).unwrap();
        let rewritten = String::from_utf8(original)
            .unwrap()
            .replacen("fixture-0", "rewrote-0", 1);
        std::fs::write(&path, &rewritten).unwrap();
        let mut snapshot = list_files(&dir);
        // Deterministically model the changed mtime even on coarse filesystems.
        snapshot.iter_mut().find(|f| f.0 == path).unwrap().2 += std::time::Duration::from_secs(1);
        let (rewritten_map, changed) = scan_files(snapshot, &appended);
        assert_eq!(changed, vec![path.clone()]);
        assert_eq!(
            rewritten_map[&path].head.slot_title.as_deref(),
            Some("rewrote-0")
        );
        std::fs::write(
            &path,
            "{\"type\":\"session\",\"id\":\"replacement\",\"cwd\":\"/new\"}\n",
        )
        .unwrap();
        let (shrunk, changed) = scan_files(list_files(&dir), &rewritten_map);
        assert_eq!(changed, vec![path.clone()]);
        assert_eq!(shrunk[&path].head.id, "replacement");
        assert!(shrunk[&path].tail.last_msg.is_none());
        std::fs::remove_file(&path).unwrap();
        let (deleted, changed) = scan_files(list_files(&dir), &shrunk);
        assert!(changed.is_empty());
        assert_eq!(deleted.len(), 35);
        assert!(!deleted.contains_key(&path));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// An in-place rewrite of the first lines that keeps the size must invalidate
    /// the cached head: the old title slot would otherwise win over the new one.
    #[test]
    fn equal_length_head_rewrite_invalidates_cached_head() {
        let dir = std::env::temp_dir().join(format!("ompws-head-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.jsonl");
        let line1 = r#"{"type":"title","title":"AAAA"}"#;
        let line2 = r#"{"type":"session","id":"A","timestamp":"T","cwd":"/w"}"#;
        std::fs::write(&f, format!("{line1}\n{line2}\n")).unwrap();
        let size = std::fs::metadata(&f).unwrap().len();
        let mtime = std::fs::metadata(&f).unwrap().modified().unwrap();
        let first = parse_file(&f, size, mtime, None).unwrap();
        assert_eq!(first.head.slot_title.as_deref(), Some("AAAA"));
        assert_ne!(first.head_hash, 0);

        // Same length, different title (a user rename written in place).
        let rewritten = line1.replace("AAAA", "BBBB");
        assert_eq!(rewritten.len(), line1.len());
        std::fs::write(&f, format!("{rewritten}\n{line2}\n")).unwrap();
        let meta = std::fs::metadata(&f).unwrap();
        assert_eq!(meta.len(), size, "rewrite must keep the size");
        let second = parse_file(&f, meta.len(), meta.modified().unwrap(), Some(&first)).unwrap();
        assert_eq!(second.head.slot_title.as_deref(), Some("BBBB"));

        // An untouched file still reuses the cached head.
        let third = parse_file(&f, meta.len(), meta.modified().unwrap(), Some(&second)).unwrap();
        assert_eq!(third.head_hash, second.head_hash);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn effective_cwd_prefers_override() {
        let s = scanned(None, None, None, None);
        let row = MetaRow {
            cwd_override: Some("/repo".into()),
            ..Default::default()
        };
        assert_eq!(effective_cwd(&s.head, &row), "/repo");
        assert_eq!(effective_cwd(&s.head, &MetaRow::default()), "/repo/app");
        // Blank overrides are ignored.
        let blank = MetaRow {
            cwd_override: Some("  ".into()),
            ..Default::default()
        };
        assert_eq!(effective_cwd(&s.head, &blank), "/repo/app");
        // build_meta puts the override into meta.cwd.
        let meta = build_meta(&s, &row, &GitInfo::default(), &[], None);
        assert_eq!(meta.cwd, "/repo");
        let meta = build_meta(&s, &MetaRow::default(), &GitInfo::default(), &[], None);
        assert_eq!(meta.cwd, "/repo/app");
    }
    /// Timing check against the real session store (skipped when absent).
    #[test]
    fn real_sessions_scan_is_fast() {
        let dir = crate::paths::omp_sessions_dir();
        if !dir.is_dir() {
            eprintln!("no real sessions dir; skipping");
            return;
        }
        let t0 = std::time::Instant::now();
        let files = list_files(&dir);
        let n = files.len();
        let bytes: u64 = files.iter().map(|f| f.1).sum();
        let (map, _) = scan_files(files, &FileMap::new());
        let cold = t0.elapsed();
        let t1 = std::time::Instant::now();
        let (_, changed) = scan_files(list_files(&dir), &map);
        let warm = t1.elapsed();
        eprintln!(
            "real scan: {n} files ({} MB aggregate metadata size), parsed {} in {cold:?} cold; warm rescan {warm:?} ({} reparsed)",
            bytes / 1_000_000,
            map.len(),
            changed.len()
        );
        // Debug builds parse JSON several times slower than release.
        let budget = if cfg!(debug_assertions) { 3_000 } else { 1_000 };
        assert!(cold.as_millis() < budget, "cold scan took {cold:?}");
    }

    #[test]
    fn cached_meta_shares_strings_and_matches_session_meta_equality() {
        let mut s = scanned(Some("#42 Demo"), None, None, None);
        s.tail.last_assistant = Some("long assistant summary snippet".into());
        s.tail.model = Some("provider/model-x".into());
        let arc_s = Arc::new(s.clone());
        let git = GitInfo {
            badge: Some(Arc::new(GitBadge {
                branch: Some("main".into()),
                dirty: 2,
                worktree: None,
            })),
            repo_root: Some(Arc::from("/repo")),
        };
        let row = MetaRow {
            unread: true,
            pinned: true,
            ..Default::default()
        };
        let mut pool = HashSet::new();
        let a = build_cached_meta_with_aliases(
            arc_s.clone(),
            &row,
            &git,
            &[],
            &[],
            None,
            "/global",
            &mut pool,
        );
        let b = build_cached_meta_with_aliases(
            Arc::new(s),
            &row,
            &git,
            &[],
            &[],
            None,
            "/global",
            &mut pool,
        );
        assert!(a.cwd_override.is_none());
        assert!(a.custom_title.is_none());
        assert!(a.same_meta(&b));
        assert_eq!(a.to_session_meta(), b.to_session_meta());
        assert_eq!(a.to_session_meta().created_externally, Some(true));
        let mut app_created = b.clone();
        app_created.created_externally = Some(false);
        assert!(!a.same_meta(&app_created));
        assert_ne!(a.to_session_meta(), app_created.to_session_meta());

        // Changing a scanned-backed field on a fresh Arc must break equality.
        let mut s2 = (*arc_s).clone();
        s2.tail.last_assistant = Some("changed summary".into());
        let c = build_cached_meta_with_aliases(
            Arc::new(s2),
            &row,
            &git,
            &[],
            &[],
            None,
            "/global",
            &mut pool,
        );
        assert!(!a.same_meta(&c));
        assert_ne!(a.to_session_meta(), c.to_session_meta());
    }
}

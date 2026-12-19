//! Worktree create/list/remove and orphan detection.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::Instant;

use super::cmd::{git, git_ok};
use crate::contracts::WorktreeInfo;

/// Directory (under the main repo root) holding session / time-machine worktrees.
pub const WORKTREES_DIR: &str = ".worktrees";

/// Resolved repository locations for a directory.
#[derive(Debug, Clone)]
pub struct RepoInfo {
    /// Toplevel of the worktree containing `dir`.
    pub toplevel: PathBuf,
    /// Shared `.git` directory.
    pub common_dir: PathBuf,
    /// Per-worktree git dir (equals `common_dir` in the main worktree).
    pub git_dir: PathBuf,
}

impl RepoInfo {
    /// Main repository root (parent of the common `.git` dir).
    pub fn main_root(&self) -> PathBuf {
        if self.common_dir.file_name().is_some_and(|n| n == ".git") {
            self.common_dir
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| self.toplevel.clone())
        } else {
            self.toplevel.clone()
        }
    }
    pub fn is_linked_worktree(&self) -> bool {
        self.git_dir != self.common_dir
    }
}

/// Run a single `git rev-parse` to resolve repository locations.
/// Returns `Ok(None)` when `dir` is not a git repository, `Ok(Some(info))` on
/// success, and `Err(msg)` on unexpected git/OS errors.
pub(crate) fn probe_repo_info(dir: &Path) -> Result<Option<RepoInfo>, String> {
    if !dir.is_dir() {
        return Ok(None);
    }
    let out = git(
        dir,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--show-toplevel",
            "--git-common-dir",
            "--git-dir",
        ],
    )?;
    if !out.ok() {
        let error = out.err_msg();
        if error.contains("not a git repository") {
            return Ok(None);
        }
        return Err(error);
    }
    let text = out.text();
    let mut lines = text.lines();
    let (Some(top), Some(common), Some(git_dir)) = (lines.next(), lines.next(), lines.next())
    else {
        return Err(format!(
            "failed to resolve Git repository: {}",
            dir.display()
        ));
    };
    Ok(Some(RepoInfo {
        toplevel: canon(Path::new(top)),
        common_dir: canon(Path::new(common)),
        git_dir: canon(Path::new(git_dir)),
    }))
}

pub fn repo_info(dir: &Path) -> Option<RepoInfo> {
    probe_repo_info(dir).ok().flatten()
}

/// Canonicalize when possible (macOS `/tmp` → `/private/tmp`).
pub fn canon(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// Whether `child` equals or is inside `parent` (both canonical).
pub fn is_inside(child: &Path, parent: &Path) -> bool {
    child.starts_with(parent)
}

/// Turn a free-form name into a safe branch/dir slug.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if c == '.' {
            // git refs forbid "..".
            if !out.ends_with('.') {
                out.push(c);
            }
        } else if matches!(c, '-' | '_') {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_matches(|c| c == '-' || c == '.').to_string();
    let out: String = out.chars().take(48).collect();
    let out = out.trim_end_matches(['-', '.']);
    // git refs reject a trailing ".lock".
    out.strip_suffix(".lock").unwrap_or(out).to_string()
}

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct WtEntry {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    #[serde(skip)]
    pub bare: bool,
}

/// Parse `git worktree list --porcelain -z`.
pub fn parse_worktree_list(raw: &[u8]) -> Vec<WtEntry> {
    let text = String::from_utf8_lossy(raw);
    let mut out = Vec::new();
    let mut cur: Option<WtEntry> = None;
    for field in text.split('\0') {
        if field.is_empty() {
            // Blank field terminates a record.
            if let Some(e) = cur.take() {
                out.push(e);
            }
            continue;
        }
        if let Some(p) = field.strip_prefix("worktree ") {
            if let Some(e) = cur.take() {
                out.push(e);
            }
            cur = Some(WtEntry {
                path: p.to_string(),
                ..Default::default()
            });
        } else if let Some(e) = cur.as_mut() {
            if let Some(h) = field.strip_prefix("HEAD ") {
                e.head = h.to_string();
            } else if let Some(b) = field.strip_prefix("branch ") {
                e.branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
            } else if field == "bare" {
                e.bare = true;
            }
        }
    }
    if let Some(e) = cur {
        out.push(e);
    }
    out
}

pub fn list_entries(repo: &Path) -> Result<Vec<WtEntry>, String> {
    let out = git(repo, &["worktree", "list", "--porcelain", "-z"])?;
    if !out.ok() {
        return Err(out.err_msg());
    }
    Ok(parse_worktree_list(&out.stdout))
}

/// The lightweight list used for terminal scope and branch selection. Never
/// expose unknown dirty/progress fields as zero to a cleanup or merge caller.
pub(super) fn list_refs(repo: &Path) -> Result<Vec<WtEntry>, String> {
    let mut entries = list_entries(repo)?;
    entries.retain(|e| !e.bare);
    for entry in &mut entries {
        entry.path = canon(Path::new(&entry.path)).to_string_lossy().into_owned();
    }
    Ok(entries)
}

fn dirty_count(path: &Path) -> Result<u32, String> {
    let out = git(path, &["status", "--porcelain", "-z"])?;
    if !out.ok() {
        return Err(out.err_msg());
    }
    Ok(porcelain_z_entries(&out.stdout))
}

/// Share only overlapping status processes. A later refresh (including after
/// an edit that didn't move HEAD or touch the index) must inspect disk again.
fn listed_dirty_count(path: &Path) -> u32 {
    type Flights = HashMap<PathBuf, Arc<OnceLock<u32>>>;
    static RUNNING: LazyLock<parking_lot::Mutex<Flights>> = LazyLock::new(Default::default);
    let flight = RUNNING.lock().entry(path.to_owned()).or_default().clone();
    *flight.get_or_init(|| {
        let count = dirty_count(path).unwrap_or_default();
        RUNNING.lock().remove(path);
        count
    })
}

/// Count entries in `git status --porcelain -z` output. Renames/copies carry
/// an extra NUL-terminated source path that must not be counted twice.
fn porcelain_z_entries(out: &[u8]) -> u32 {
    let mut n = 0;
    let mut fields = out.split(|&b| b == 0).filter(|f| !f.is_empty());
    while let Some(entry) = fields.next() {
        n += 1;
        if entry.len() >= 2 && matches!(entry[..2], [b'R' | b'C', _] | [_, b'R' | b'C']) {
            fields.next();
        }
    }
    n
}

/// Assign each session to the deepest worktree path containing its cwd.
/// `sessions` contains pre-canonicalized paths `(session_id, canon_cwd)` to avoid
/// running `std::fs::canonicalize` repeatedly inside nested loops.
fn sessions_for_canon(
    path: &Path,
    all_paths: &[PathBuf],
    sessions: &[(&str, PathBuf)],
) -> Vec<String> {
    sessions
        .iter()
        .filter(|(_, cwd)| {
            if !is_inside(cwd, path) {
                return false;
            }
            // Not claimed by a deeper worktree nested inside `path`.
            !all_paths
                .iter()
                .any(|p| p != path && is_inside(p, path) && is_inside(cwd, p))
        })
        .map(|(id, _)| (*id).to_string())
        .collect()
}

/// Public helper for callers that need session assignment without running `dirty_count`.
pub fn sessions_for_path(
    path: &Path,
    all_paths: &[PathBuf],
    sessions: &[(String, String)],
) -> Vec<String> {
    let canon_sessions: Vec<(&str, PathBuf)> = sessions
        .iter()
        .map(|(id, cwd)| (id.as_str(), canon(Path::new(cwd))))
        .collect();
    sessions_for_canon(path, all_paths, &canon_sessions)
}

pub(super) fn record_list_phase(phase: &'static str, start: Instant) {
    let elapsed = start.elapsed();
    if elapsed.as_millis() >= 500 {
        crate::diagnostics::record_slow_phase("git_list_worktrees", phase, elapsed);
    }
}

fn row(entry: WtEntry) -> WorktreeInfo {
    WorktreeInfo {
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        ..Default::default()
    }
}

/// Resolve each distinct cwd once per snapshot, not once per worktree. Walking
/// ancestors preserves deepest ownership and the catalog's session order.
fn assign_sessions(rows: &mut [WorktreeInfo], sessions: &[(String, String)]) {
    if sessions.is_empty() {
        return;
    }
    let mut roots: HashMap<&Path, &mut Vec<String>> = rows
        .iter_mut()
        .map(|w| (Path::new(&w.path), &mut w.session_ids))
        .collect();
    let mut owners = HashMap::new();
    for (id, cwd) in sessions {
        let owner = owners.entry(cwd).or_insert_with(|| {
            canon(Path::new(cwd))
                .ancestors()
                .find_map(|p| roots.get_key_value(p).map(|(&root, _)| root))
        });
        if let Some(root) = *owner {
            roots.get_mut(root).unwrap().push(id.clone());
        }
    }
}

fn fill_progress(repo: &Path, rows: &mut [WorktreeInfo]) {
    if rows.is_empty() {
        return;
    }
    let Some((branch, base)) = super::history::local_base_commit(repo) else {
        return;
    };
    let mut counts = HashMap::new();
    for wt in rows {
        if wt.head == base || wt.head.is_empty() || wt.branch.as_ref() == Some(&branch) {
            continue;
        }
        if Path::new(&wt.path).is_dir() {
            (wt.ahead, wt.behind) = *counts
                .entry(wt.head.as_str())
                .or_insert_with(|| ahead_behind(repo, &base, &wt.head));
        }
    }
}

fn fill_dirty(rows: &mut [WorktreeInfo]) {
    // The sidebar already refreshes multiple repositories concurrently. Limit
    // additional Git processes across those requests, not just per repository.
    static EXTRA_WORKERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
    let workers = rows.len().min(4);
    let pending = parking_lot::Mutex::new(rows.iter_mut());
    let scan = || loop {
        let Some(wt) = pending.lock().next() else {
            break;
        };
        let path = Path::new(&wt.path);
        if path.is_dir() {
            wt.dirty = listed_dirty_count(path);
        }
    };
    std::thread::scope(|scope| {
        for _ in 1..workers {
            let Ok(permit) = EXTRA_WORKERS.try_acquire() else {
                break;
            };
            scope.spawn(move || {
                let _permit = permit;
                scan();
            });
        }
        scan();
    });
}

/// List worktrees of `repo` with dirty flags and session mapping.
pub fn list(repo: &Path, sessions: &[(String, String)]) -> Result<Vec<WorktreeInfo>, String> {
    let start = Instant::now();
    let entries = list_refs(repo);
    record_list_phase("scan", start);
    let mut rows: Vec<_> = entries?.into_iter().map(row).collect();
    let start = Instant::now();
    assign_sessions(&mut rows, sessions);
    record_list_phase("aggregate", start);
    let start = Instant::now();
    fill_progress(repo, &mut rows);
    record_list_phase("git", start);
    let start = Instant::now();
    fill_dirty(&mut rows);
    record_list_phase("status", start);
    Ok(rows)
}

/// Compare the exact commits from this listing, including detached worktrees.
fn ahead_behind(dir: &Path, base: &str, head: &str) -> (u32, u32) {
    let range = format!("{base}...{head}");
    git_ok(dir, &["rev-list", "--left-right", "--count", &range])
        .ok()
        .and_then(|t| {
            let mut it = t.split_whitespace().map(|n| n.parse::<u32>().ok());
            let behind = it.next()??;
            let ahead = it.next()??;
            Some((ahead, behind))
        })
        .unwrap_or((0, 0))
}

/// Make sure `<common-dir>/info/exclude` ignores `.worktrees/`.
pub fn ensure_excluded(common_dir: &Path) -> Result<(), String> {
    let file = common_dir.join("info").join("exclude");
    let current = std::fs::read_to_string(&file).unwrap_or_default();
    let line = format!("/{WORKTREES_DIR}/");
    if current.lines().any(|l| {
        matches!(
            l.trim(),
            "/.worktrees/" | ".worktrees/" | ".worktrees" | "/.worktrees"
        )
    }) {
        return Ok(());
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(&line);
    next.push('\n');
    std::fs::write(&file, next).map_err(|e| format!("write {}: {e}", file.display()))
}

fn info_for(path: &Path) -> Result<WorktreeInfo, String> {
    let canon_path = canon(path);
    let mut wt = list_refs(path)?
        .into_iter()
        .find(|entry| Path::new(&entry.path) == canon_path)
        .map(row)
        .ok_or_else(|| "worktree not found after creation".to_string())?;
    fill_progress(path, std::slice::from_mut(&mut wt));
    wt.dirty = dirty_count(path).unwrap_or_default();
    Ok(wt)
}

/// `git worktree add` into `<root>/.worktrees/<slug>` checking out `branch`
/// (default `omp/<slug>`). When the branch doesn't exist yet it is created
/// from `base` (default: current HEAD).
pub fn create(
    repo: &Path,
    name: &str,
    branch: Option<&str>,
    base: Option<&str>,
) -> Result<WorktreeInfo, String> {
    let info = repo_info(repo).ok_or("不是 git 仓库")?;
    let slug = slugify(name);
    if slug.is_empty() {
        return Err("worktree 名称无效".into());
    }
    if !super::status::has_head(&info.toplevel) {
        return Err("仓库还没有任何提交，无法创建 worktree".into());
    }
    let root = info.main_root();
    ensure_excluded(&info.common_dir)?;
    let target = root.join(WORKTREES_DIR).join(&slug);
    let _reservation = super::commands::try_reserve_worktree(&target.to_string_lossy())?;
    if target.exists() {
        return Err(format!("目录已存在：{}", target.display()));
    }
    // `branch` is a real ref name (slashes allowed), not a slug.
    let branch = match branch.map(str::trim).filter(|b| !b.is_empty()) {
        Some(b) => b.to_string(),
        None => format!("omp/{slug}"),
    };
    let valid = git(&root, &["check-ref-format", "--branch", &branch])
        .map(|o| o.ok())
        .unwrap_or(false);
    if !valid {
        return Err(format!("分支名无效：{branch}"));
    }
    // Friendlier message than git's "already checked out at ...".
    let worktrees = list_entries(&root)?;
    let main = worktrees.first().ok_or("找不到 Git 主工作树")?;
    if let Some(holder) = worktrees
        .iter()
        .find(|e| e.branch.as_deref() == Some(branch.as_str()))
    {
        return Err(format!(
            "分支 {branch} 已被另一个工作树使用：{}",
            holder.path
        ));
    }
    let target_s = target.to_string_lossy().into_owned();
    let branch_exists = git(
        &root,
        &[
            "rev-parse",
            "--verify",
            "-q",
            &format!("refs/heads/{branch}"),
        ],
    )
    .map(|o| o.ok())
    .unwrap_or(false);
    if branch_exists {
        git_ok(&root, &["worktree", "add", &target_s, &branch])?;
    } else {
        let base = base
            .map(str::trim)
            .filter(|b| !b.is_empty())
            .unwrap_or("HEAD");
        let base_exists = git(
            &root,
            &["rev-parse", "--verify", "-q", &format!("{base}^{{commit}}")],
        )
        .map(|o| o.ok())
        .unwrap_or(false);
        if !base_exists {
            return Err(format!("基准分支不存在：{base}"));
        }
        git_ok(&root, &["worktree", "add", "-b", &branch, &target_s, base])?;
    }
    inherit_main_roles(Path::new(&main.path), &target)?;
    inherit_mcp_config(&root, &target);
    super::invalidate_cache(&target);
    info_for(&target)
}

/// Copy the project's untracked `.omp/mcp.json` / `.omp/.mcp.json` into a new
/// worktree (omp reads MCP config from the session cwd only, no walk-up).
/// Best effort: never overwrites an existing file and never fails the create.
fn inherit_mcp_config(root: &Path, target: &Path) {
    for file in ["mcp.json", ".mcp.json"] {
        let src = root.join(".omp").join(file);
        let dst = target.join(".omp").join(file);
        if !src.is_file() || dst.exists() {
            continue;
        }
        let copied = dst
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::copy(&src, &dst).map(|_| ()));
        if let Err(e) = copied {
            tracing::warn!("复制 {} 到新 worktree 失败: {e}", src.display());
        }
    }
}

// Only the first two are native OMP project settings sources. Protect alternate
// spellings too: an existing target config belongs to its owner.
const ROLE_CONFIG_NAMES: [&str; 6] = [
    "settings.json",
    "config.yml",
    "config.yaml",
    "config.json",
    "settings.yml",
    "settings.yaml",
];

fn inherit_main_roles(main: &Path, target: &Path) -> Result<(), String> {
    inherit_role_config(main, target).map_err(|error| {
        format!(
            "工作树已创建于 {}，但角色配置继承失败：{error}",
            target.display()
        )
    })
}

fn role_config_exists(dir: &Path) -> Result<bool, String> {
    for name in ROLE_CONFIG_NAMES {
        match std::fs::symlink_metadata(dir.join(name)) {
            Ok(_) => return Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("{}: {error}", dir.join(name).display())),
        }
    }
    Ok(false)
}

/// Keep in sync with scripts/worktree-roles.mjs and their shared regression cases.
/// Seed only modelRoles/task.agentModelOverrides, never app data or other settings.
fn inherit_role_config(main: &Path, target: &Path) -> Result<(), String> {
    use serde_yaml_ng::{Mapping, Value};
    use std::io::Write;

    if canon(main) == canon(target) {
        return Ok(());
    }
    let dir = target.join(".omp");
    if role_config_exists(&dir)? {
        return Ok(());
    }
    let mut roles = Mapping::new();
    let mut overrides = Mapping::new();
    for name in &ROLE_CONFIG_NAMES[..2] {
        let file = main.join(".omp").join(name);
        let invalid = || format!("{}（无效配置）", file.display());
        let meta = match std::fs::symlink_metadata(&file) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("{}: {error}", file.display())),
        };
        let meta = if meta.file_type().is_symlink() {
            std::fs::metadata(&file).map_err(|error| format!("{}: {error}", file.display()))?
        } else {
            meta
        };
        if !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
            return Err(invalid());
        }
        let text = std::fs::read_to_string(&file).map_err(|_| invalid())?;
        let value: Value = if name.ends_with(".json") {
            let json: serde_json::Value = serde_json::from_str(&text).map_err(|_| invalid())?;
            serde_yaml_ng::to_value(json).map_err(|_| invalid())?
        } else {
            serde_yaml_ng::from_str(&text).map_err(|_| invalid())?
        };
        if value.is_null() {
            continue;
        }
        let Value::Mapping(mut root) = value else {
            return Err(invalid());
        };
        let mut task = root.remove("task");
        let agent_overrides = task
            .as_mut()
            .and_then(Value::as_mapping_mut)
            .and_then(|task| task.remove("agentModelOverrides"));
        for (table, into) in [
            (root.remove("modelRoles"), &mut roles),
            (agent_overrides, &mut overrides),
        ] {
            match table {
                None => {}
                Some(Value::Null) => into.clear(),
                Some(Value::Mapping(table)) => {
                    // YAML wins per entry, including nulls, not per whole table.
                    into.extend(table);
                }
                Some(_) => return Err(invalid()),
            }
        }
    }
    let mut value = Mapping::new();
    if !roles.is_empty() {
        value.insert(Value::String("modelRoles".into()), Value::Mapping(roles));
    }
    if !overrides.is_empty() {
        let mut task = Mapping::new();
        task.insert(
            Value::String("agentModelOverrides".into()),
            Value::Mapping(overrides),
        );
        value.insert(Value::String("task".into()), Value::Mapping(task));
    }
    if value.is_empty() {
        return Ok(());
    }
    let text = serde_yaml_ng::to_string(&value).map_err(|_| "无法序列化角色配置")?;
    if std::fs::symlink_metadata(&dir).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err(format!("{} 是符号链接", dir.display()));
    }
    std::fs::create_dir_all(&dir).map_err(|error| format!("{}: {error}", dir.display()))?;
    if role_config_exists(&dir)? {
        return Ok(());
    }
    let temporary = dir.join(format!(".role-inherit-{}.tmp", uuid::Uuid::new_v4()));
    let publish = || -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&temporary)?.write_all(text.as_bytes())?;
        std::fs::hard_link(&temporary, dir.join("config.yml"))
    };
    let result = publish();
    let _ = std::fs::remove_file(&temporary);
    match result {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(format!("{}: {error}", dir.join("config.yml").display())),
    }
}

/// `git worktree add --detach <root>/.worktrees/<dir> <sha>` (reuses an existing one).
pub fn create_detached(repo: &Path, dir_name: &str, sha: &str) -> Result<PathBuf, String> {
    let info = repo_info(repo).ok_or("不是 git 仓库")?;
    let root = info.main_root();
    ensure_excluded(&info.common_dir)?;
    let target = root.join(WORKTREES_DIR).join(dir_name);
    let _reservation = super::commands::try_reserve_worktree(&target.to_string_lossy())?;
    if target.is_dir() && repo_info(&target).is_some() {
        return Ok(canon(&target));
    }
    let worktrees = list_entries(&root)?;
    let main = worktrees.first().ok_or("找不到 Git 主工作树")?;
    let target_s = target.to_string_lossy().into_owned();
    git_ok(&root, &["worktree", "add", "--detach", &target_s, sha])?;
    inherit_main_roles(Path::new(&main.path), &target)?;
    super::invalidate_cache(&target);
    Ok(canon(&target))
}

/// Refuse removal even with `force` when a session or a running time-machine
/// process owns the directory. Canonical paths also cover symlink aliases.
pub(super) fn ensure_unused(
    path: &Path,
    sessions: &[(String, String)],
    runs: &[crate::contracts::TmRun],
) -> Result<(), String> {
    let target = canon(path);
    if sessions
        .iter()
        .any(|(_, cwd)| canon(Path::new(cwd)).starts_with(&target))
    {
        return Err("工作树仍被会话使用，已拒绝删除".into());
    }
    if runs
        .iter()
        .any(|run| run.pid.is_some() && canon(Path::new(&run.worktree)) == target)
    {
        return Err("时光机仍在此工作树运行，请先停止".into());
    }
    Ok(())
}

/// Caller supplies ownership freshly while holding the session mutation gate.
pub(super) fn remove_checked(
    repo: &Path,
    path: &Path,
    delete_branch: bool,
    force: bool,
    sessions: &[(String, String)],
) -> Result<(), String> {
    ensure_unused(path, sessions, &super::tm::list())?;
    remove(repo, path, delete_branch, force)
}

/// Remove a linked worktree; refuses when dirty unless `force`.
pub fn remove(repo: &Path, path: &Path, delete_branch: bool, force: bool) -> Result<(), String> {
    let info = repo_info(repo).ok_or("不是 git 仓库")?;
    let root = info.main_root();
    let target = canon(path);
    ensure_unused(&target, &[], &super::tm::list())?;
    let entries = list_entries(&root)?;
    let main_path = entries.first().map(|e| canon(Path::new(&e.path)));
    if main_path.as_deref() == Some(target.as_path()) {
        return Err("不能删除主工作区".into());
    }
    let entry = entries
        .iter()
        .find(|e| canon(Path::new(&e.path)) == target)
        .ok_or("不是该仓库的 worktree")?;
    if target.is_dir() && !force && dirty_count(&target)? > 0 {
        return Err("worktree 有未提交的改动，已拒绝删除（可选择强制删除）".into());
    }
    let target_s = target.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&target_s);
    if target.is_dir() {
        git_ok(&root, &args)?;
    } else {
        git_ok(&root, &["worktree", "prune"])?;
    }
    super::invalidate_cache(&target);
    if delete_branch {
        if let Some(branch) = &entry.branch {
            let flag = if force { "-D" } else { "-d" };
            git_ok(&root, &["branch", flag, "--", branch])
                .map_err(|e| format!("worktree 已删除，但分支 {branch} 未删除：{e}"))?;
        }
    }
    Ok(())
}

/// Worktrees under `<root>/.worktrees/` of each repo with no session inside.
pub fn orphans(workspace_paths: &[String], sessions: &[(String, String)]) -> Vec<WorktreeInfo> {
    let mut roots: Vec<PathBuf> = workspace_paths
        .iter()
        .filter_map(|p| super::repo_info_cached(Path::new(p)).map(|i| i.main_root()))
        .collect();
    roots.sort();
    roots.dedup();
    let active = super::tm::list();
    let mut occupied = HashMap::new();
    for (_, cwd) in sessions {
        occupied.entry(cwd).or_insert_with(|| canon(Path::new(cwd)));
    }
    let mut out = Vec::new();
    for root in roots {
        let dir = root.join(WORKTREES_DIR);
        let Ok(entries) = list_refs(&root) else {
            continue;
        };
        let first = out.len();
        out.extend(entries.into_iter().filter_map(|entry| {
            let path = Path::new(&entry.path);
            if !path.starts_with(&dir)
                || occupied.values().any(|cwd| cwd.starts_with(path))
                || ensure_unused(path, &[], &active).is_err()
            {
                return None;
            }
            let dirty = if path.is_dir() {
                dirty_count(path).ok()?
            } else {
                0
            };
            let mut wt = row(entry);
            wt.dirty = dirty;
            Some(wt)
        }));
        fill_progress(&root, &mut out[first..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert_eq!(slugify("Fix Login Bug!"), "fix-login-bug");
        assert_eq!(slugify("  中文 name "), "name");
        assert_eq!(slugify("---"), "");
        assert_eq!(slugify("a/b..c"), "a-b.c");
    }

    #[test]
    fn parses_worktree_porcelain() {
        let raw = b"worktree /r\0HEAD aaa\0branch refs/heads/main\0\0worktree /r/.worktrees/x\0HEAD bbb\0detached\0\0";
        let list = parse_worktree_list(raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].branch, None);
        assert_eq!(list[1].head, "bbb");
    }

    #[test]
    fn nested_worktree_claims_sessions() {
        let main = PathBuf::from("/r");
        let wt = PathBuf::from("/r/.worktrees/x");
        let all = vec![main.clone(), wt.clone()];
        let sessions = vec![
            ("s1".to_string(), "/r/src".to_string()),
            ("s2".to_string(), "/r/.worktrees/x/pkg".to_string()),
        ];
        assert_eq!(sessions_for_path(&main, &all, &sessions), vec!["s1"]);
        assert_eq!(sessions_for_path(&wt, &all, &sessions), vec!["s2"]);
    }
}

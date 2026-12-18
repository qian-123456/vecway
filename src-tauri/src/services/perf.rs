//! System-wide memory breakdown for the bottom-bar performance popover.
//!
//! Buckets: this app's process tree (same footprint semantics as
//! `app_memory_usage`), `omp` agent processes split into spawned-by-us vs
//! external, other processes/system, and free. Plus running omp-workspace
//! instances labelled by worktree/branch. Collection shells out to
//! `ps`/`lsof`/`git`, runs via `spawn_blocking`, and is cached ~3 s so the
//! popover can poll cheaply. No process arguments are ever captured — `ps comm`
//! yields only the executable name.

use std::collections::{HashMap, HashSet};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::contracts::{AppInstance, PerfBreakdown, PerfBucket};

const COLLECT_TIMEOUT: Duration = Duration::from_secs(5);
const CACHE_TTL: Duration = Duration::from_secs(3);

// ---------------------------------------------------------------------------
// ps parsing (pure)

/// One row of `ps -axo pid=,ppid=,rss=,comm=`.
/// `rss_kb` is None when the kernel hides it; `comm` is the executable name
/// (macOS may print a path or a bare name), never argv.
#[derive(Debug, Clone, PartialEq)]
pub struct PsRow<'a> {
    pub pid: u32,
    pub ppid: u32,
    pub rss_kb: Option<u64>,
    pub comm: &'a str,
}

/// Pids owned by this instance. `current` = everything it owns (including
/// `omp` agents); `app` = `current` minus `omp` agents.
#[derive(Debug)]
struct InstanceTrees {
    app: HashSet<u32>,
    current: HashSet<u32>,
    external_omp: Vec<u32>,
    other_instances: Vec<u32>,
}

/// macOS launches framework XPC services (Metal, AppKit, audio, etc.) for
/// this window. Keep them even when the helper name varies by OS version.
/// A detached project worker or third-party XPC bundle isn't such a helper.
fn is_ui_helper(comm: &str, exe: &str) -> bool {
    if (comm.starts_with("/System/Library/Frameworks/")
        || comm.starts_with("/System/Library/PrivateFrameworks/"))
        && comm.contains("/XPCServices/")
        && comm.contains(".xpc/Contents/MacOS/")
    {
        return true;
    }
    // Some ps rows carry only the executable name.
    matches!(
        exe,
        "com.apple.WebKit.GPU"
            | "com.apple.WebKit.WebContent"
            | "com.apple.WebKit.Networking"
            | "com.apple.appkit.xpc.openAndSavePanelService"
            | "com.apple.SafariPlatformSupport.Helper"
            | "RoutePickerViewService"
    )
}

/// Isolate this instance from every other omp-workspace instance.
///
/// Ownership = self + its ppid descendants, never crossing another instance's
/// root (same executable, different pid) — so a dev instance launched from the
/// formal app is excluded from the formal app, and vice versa. macOS
/// responsibility only adds launchd-parented UI helpers and `omp` agents.
/// Children of detached project services must not become independent seeds
/// even when they inherit responsibility. Use this evidence only
/// when this process is its own responsible pid and no other instance is
/// charged to it; otherwise the reparented helpers are ambiguous and left out
/// (an honest undercount beats charging another instance's memory to us).
fn prune_instance_trees(
    rows: &[PsRow],
    responsible: &HashMap<u32, u32>,
    self_pid: u32,
    own_exe: &str,
    omp_exe: &str,
) -> InstanceTrees {
    let mut children: HashMap<u32, Vec<&PsRow>> = HashMap::new();
    let mut other_instances = Vec::new();
    let mut external_omp = Vec::new();
    let mut stack = vec![(self_pid, false)];
    for row in rows {
        if row.pid == self_pid {
            continue;
        }
        let exe = exe_base(row.comm);
        if exe == own_exe {
            // Omitting this edge cuts off the whole nested instance.
            other_instances.push(row.pid);
            continue;
        }
        if exe == omp_exe {
            external_omp.push(row.pid);
        }
        if row.ppid > 1 {
            children.entry(row.ppid).or_default().push(row);
        } else if row.ppid == 1
            && responsible.get(&row.pid) == Some(&self_pid)
            && (exe == omp_exe || is_ui_helper(row.comm, exe))
        {
            stack.push((row.pid, exe == omp_exe));
        }
    }
    if responsible
        .get(&self_pid)
        .is_some_and(|&pid| pid != self_pid)
        || other_instances
            .iter()
            .any(|pid| responsible.get(pid) == Some(&self_pid))
    {
        stack.truncate(1); // Only the real parent chain is unambiguous.
    }

    // Carry agent ownership down the same walk, including every tool child.
    let mut current = HashSet::new();
    let mut app = HashSet::new();
    while let Some((pid, in_omp)) = stack.pop() {
        if !current.insert(pid) {
            continue;
        }
        if !in_omp {
            app.insert(pid);
        }
        if let Some(kids) = children.get(&pid) {
            for child in kids {
                stack.push((child.pid, in_omp || exe_base(child.comm) == omp_exe));
            }
        }
    }
    external_omp.retain(|pid| !current.contains(pid));
    InstanceTrees {
        app,
        current,
        external_omp,
        other_instances,
    }
}

/// Probe disjoint sets directly: an owned `omp` must not be read again when
/// enumerating external agents.
fn aggregate_omp(
    trees: &InstanceTrees,
    mut footprint: impl FnMut(u32) -> Option<u64>,
) -> (PerfBucket, PerfBucket) {
    let spawned = aggregate_bucket(
        trees.current.difference(&trees.app).copied(),
        &mut footprint,
    );
    let external = aggregate_bucket(trees.external_omp.iter().copied(), footprint);
    (spawned, external)
}

/// Sum physical footprints. Members whose probe failed (typically exited
/// between the `ps` scan and the probe) are skipped and not counted; a
/// non-empty set with no readable member is unknown (`None`), never zero.
fn aggregate_bucket(
    pids: impl IntoIterator<Item = u32>,
    mut footprint: impl FnMut(u32) -> Option<u64>,
) -> PerfBucket {
    let (mut total, mut known, mut any) = (0u64, 0u32, false);
    for pid in pids {
        any = true;
        if let Some(bytes) = footprint(pid) {
            total = total.saturating_add(bytes);
            known += 1;
        }
    }
    PerfBucket {
        bytes: if any && known == 0 { None } else { Some(total) },
        processes: known,
    }
}

/// Parse `ps -axo pid=,ppid=,rss=,comm=` output. `comm` may contain spaces
/// (macOS prints the full path, e.g. `.../Google Chrome Helper (Renderer)`), so
/// an empty `rss` column folds into `comm` and a non-numeric third token is
/// re-attached to `comm`.
pub fn parse_ps_rows(text: &str) -> Vec<PsRow<'_>> {
    text.lines()
        .filter_map(|line| {
            let (pid, rest) = line.trim_start().split_once(char::is_whitespace)?;
            let (ppid, rest) = rest.trim_start().split_once(char::is_whitespace)?;
            let pid = pid.parse().ok()?;
            let ppid = ppid.parse().ok()?;
            let rest = rest.trim();
            let third = rest.split_whitespace().next()?;
            let rss_kb = third.parse().ok();
            let comm = if rss_kb.is_some() {
                rest[third.len()..].trim_start()
            } else {
                rest
            };
            Some(PsRow {
                pid,
                ppid,
                rss_kb,
                comm,
            })
        })
        .collect()
}

/// Executable basename for classification: `/a/b/omp` → `omp`, `omp` → `omp`.
/// Windows-style `X.exe` suffixes are tolerated.
pub fn exe_base(comm: &str) -> &str {
    let base = comm.rsplit(['/', '\\']).next().unwrap_or(comm).trim();
    base.strip_suffix(".exe").unwrap_or(base)
}

// ---------------------------------------------------------------------------
// collectors (platform)

/// Borrow executable names from the `ps` buffer for the duration of the scan.
fn collect_instance_trees(self_pid: u32) -> Option<InstanceTrees> {
    let mut cmd = Command::new("/bin/ps");
    cmd.args(["-axo", "pid=,ppid=,rss=,comm="]);
    let out = crate::git::cmd::run(cmd, COLLECT_TIMEOUT).ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let rows = parse_ps_rows(&text);
    if rows.is_empty() {
        return None;
    }
    Some(prune_instance_trees(
        &rows,
        &super::commands::responsible_map(),
        self_pid,
        &own_exe_name(),
        "omp",
    ))
}

/// pid → cwd via `lsof -d cwd` for the given pids (batched; silent failures
/// just leave cwd unknown).
fn collect_cwds(pids: &[u32]) -> HashMap<u32, String> {
    if pids.is_empty() {
        return HashMap::new();
    }
    let list = pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let mut cmd = Command::new(crate::services::scan::lsof_bin());
    cmd.args(["-a", "-p", &list, "-d", "cwd", "-F", "n"]);
    crate::git::cmd::run(cmd, COLLECT_TIMEOUT)
        .map(|o| crate::services::scan::parse_lsof_cwd(&o.text()))
        .unwrap_or_default()
}

/// "<worktree> (<branch>)" for a git cwd, else the directory basename,
/// else "pid N". Never errors out the caller; never returns argv.
fn instance_label(cwd: &str, pid: u32) -> String {
    let dir = std::path::Path::new(cwd);
    if let Ok(branch) = crate::git::cmd::git_ok(dir, &["rev-parse", "--abbrev-ref", "HEAD"]) {
        let branch = branch.trim();
        if !branch.is_empty() {
            if let Ok(top) = crate::git::cmd::git_ok(dir, &["rev-parse", "--show-toplevel"]) {
                if let Some(name) = std::path::Path::new(top.trim())
                    .file_name()
                    .and_then(|s| s.to_str())
                {
                    if branch == "HEAD" || name == branch {
                        return name.to_string();
                    }
                    return format!("{name} ({branch})");
                }
            }
            if branch != "HEAD" {
                return branch.to_string();
            }
        }
    }
    dir.file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("pid {pid}"))
}

/// How long a computed instance label is reused. The label spawns two `git`
/// processes; the branch rarely changes, so re-resolve at most once a minute.
const LABEL_TTL: Duration = Duration::from_secs(60);

/// (pid, cwd) → (computed at, label).
type LabelCache = HashMap<(u32, String), (Instant, String)>;

static LABELS: OnceLock<Mutex<LabelCache>> = OnceLock::new();

/// Build the instance list; `git` labels are cached per (pid, cwd) so the
/// 4 s popover poll does not respawn `git` ×2 per instance every tick.
fn instance_labels(
    instance_pids: &[u32],
    cwds: &HashMap<u32, String>,
    self_pid: u32,
) -> Vec<AppInstance> {
    let mut cache = LABELS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    // Drop entries for instances that are gone (or whose cwd changed).
    cache.retain(|(pid, cwd), (at, _)| {
        now.duration_since(*at) < LABEL_TTL && cwds.get(pid).is_some_and(|c| c == cwd)
    });
    instance_pids
        .iter()
        .map(|&pid| {
            let cwd = cwds.get(&pid).cloned();
            let label = match &cwd {
                Some(c) => {
                    let key = (pid, c.clone());
                    match cache.get(&key) {
                        Some((_, label)) => label.clone(),
                        None => {
                            let label = instance_label(c, pid);
                            cache.insert(key, (now, label.clone()));
                            label
                        }
                    }
                }
                None if pid == self_pid => "本窗口".to_string(),
                None => format!("pid {pid}"),
            };
            AppInstance {
                pid,
                label,
                cwd,
                is_this: pid == self_pid,
            }
        })
        .collect()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn own_exe_name() -> String {
    std::env::current_exe()
        .ok()
        .and_then(|p| {
            p.file_name()
                .map(|s| exe_base(&s.to_string_lossy()).to_string())
        })
        .unwrap_or_else(|| "omp-workspace".to_string())
}

fn self_footprint(self_pid: u32) -> Option<u64> {
    super::commands::app_memory_snapshot()
        .members
        .iter()
        .find(|m| m.pid == self_pid)
        .map(|m| m.footprint_bytes)
}

/// App bucket over this instance's own pids. Unknown when this process's own
/// footprint cannot be read, since the total would silently omit the main
/// process.
fn app_bucket_from(app: &HashSet<u32>, self_pid: u32, self_footprint: Option<u64>) -> PerfBucket {
    let mut bucket = aggregate_bucket(app.iter().copied(), |pid| {
        if pid == self_pid {
            self_footprint
        } else {
            super::commands::process_footprint(pid)
        }
    });
    if self_footprint.is_none() {
        bucket.bytes = None;
    }
    bucket
}

fn compute_app_bucket() -> PerfBucket {
    let self_pid = std::process::id();
    let self_footprint = self_footprint(self_pid);
    let Some(trees) = collect_instance_trees(self_pid) else {
        return PerfBucket {
            bytes: self_footprint,
            processes: u32::from(self_footprint.is_some()),
        };
    };
    app_bucket_from(&trees.app, self_pid, self_footprint)
}

/// This instance's app bucket (physical footprint, other instances excluded).
/// Backs the bottom-bar number so it always matches `perf_breakdown().app`.
pub async fn app_bucket() -> PerfBucket {
    if let Some(app) = cached(|snap| snap.app.clone()) {
        return app;
    }
    tokio::task::spawn_blocking(compute_app_bucket)
        .await
        .unwrap_or_default()
}

fn collect() -> PerfBreakdown {
    let self_pid = std::process::id();
    let self_footprint = self_footprint(self_pid);
    let (total_bytes, used_bytes) = super::commands::system_memory();

    let mut bd = PerfBreakdown {
        generated_at: now_ms(),
        ..PerfBreakdown::default()
    };
    bd.total_bytes = total_bytes;
    bd.used_bytes = used_bytes;
    bd.free_bytes = match (total_bytes, used_bytes) {
        (Some(t), Some(u)) => Some(t.saturating_sub(u)),
        _ => None,
    };

    let Some(trees) = collect_instance_trees(self_pid) else {
        // ps failed: only this process is known; omp buckets stay unknown.
        bd.app = PerfBucket {
            bytes: self_footprint,
            processes: u32::from(self_footprint.is_some()),
        };
        bd.instances = vec![AppInstance {
            pid: self_pid,
            label: "本窗口".to_string(),
            cwd: std::env::current_dir()
                .ok()
                .map(|p| p.to_string_lossy().into_owned()),
            is_this: true,
        }];
        return bd;
    };

    bd.app = app_bucket_from(&trees.app, self_pid, self_footprint);
    let (spawned, external) = aggregate_omp(&trees, super::commands::process_footprint);
    bd.omp_spawned = spawned;
    bd.omp_external = external;

    // The OMP legend segment is exactly spawned + external (disjoint PIDs,
    // same footprint metric); either unknown makes it unknown.
    bd.bar_omp_bytes = match (bd.omp_spawned.bytes, bd.omp_external.bytes) {
        (Some(spawned), Some(external)) => Some(spawned.saturating_add(external)),
        _ => None,
    };
    bd.other_bytes = match (used_bytes, bd.app.bytes, bd.bar_omp_bytes) {
        (Some(used), Some(app), Some(omp)) => Some(used.saturating_sub(app).saturating_sub(omp)),
        _ => None,
    };

    // Running app instances (self + others), labelled by worktree/branch.
    let mut instance_pids = trees.other_instances;
    instance_pids.push(self_pid);
    instance_pids.sort_unstable();
    instance_pids.dedup();
    let cwds = collect_cwds(&instance_pids);
    bd.instances = instance_labels(&instance_pids, &cwds, self_pid);

    bd
}

// OnceLock (not LazyLock): crate MSRV is 1.77.
static CACHE: OnceLock<Mutex<Option<(Instant, PerfBreakdown)>>> = OnceLock::new();

fn cache() -> &'static Mutex<Option<(Instant, PerfBreakdown)>> {
    CACHE.get_or_init(Default::default)
}

fn cached<T>(read: impl FnOnce(&PerfBreakdown) -> T) -> Option<T> {
    let guard = cache().lock().ok()?;
    let (at, snap) = guard.as_ref()?;
    (at.elapsed() < CACHE_TTL).then(|| read(snap))
}

/// Cached memory breakdown; the expensive scan runs on a blocking thread.
pub async fn breakdown() -> PerfBreakdown {
    if let Some(snap) = cached(Clone::clone) {
        return snap;
    }
    let snap = tokio::task::spawn_blocking(collect)
        .await
        .unwrap_or_default();
    if let Ok(mut guard) = cache().lock() {
        *guard = Some((Instant::now(), snap.clone()));
    }
    snap
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row<'a>(pid: u32, ppid: u32, rss: &str, comm: &'a str) -> PsRow<'a> {
        PsRow {
            pid,
            ppid,
            rss_kb: rss.parse().ok(),
            comm,
        }
    }

    fn rown(pid: u32, ppid: u32, comm: &str) -> PsRow<'_> {
        PsRow {
            pid,
            ppid,
            rss_kb: None,
            comm,
        }
    }

    #[test]
    fn parse_ps_rows_basic() {
        let text = "    1     0   6272 /sbin/launchd\n  528 30631 169504 omp\n 30631 50991  92064 target/debug/omp-workspace\n";
        let rows = parse_ps_rows(text);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].pid, 1);
        assert_eq!(rows[0].ppid, 0);
        assert_eq!(rows[0].rss_kb, Some(6272));
        assert_eq!(rows[0].comm, "/sbin/launchd");
        assert_eq!(rows[1].comm, "omp");
        assert_eq!(rows[2].comm, "target/debug/omp-workspace");
    }

    #[test]
    fn parse_ps_rows_missing_rss_and_spaced_comm() {
        // rss column empty → comm absorbs the token; spaced path kept whole.
        let text = "  13757 49152  Google  Chrome for Testing Helper (Renderer)\n  9   1   - Helper Agent (GPU)\n bad line\n";
        let rows = parse_ps_rows(text);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].rss_kb, None);
        assert_eq!(rows[0].comm, "Google  Chrome for Testing Helper (Renderer)");
        assert_eq!(rows[1].rss_kb, None);
        assert_eq!(rows[1].comm, "- Helper Agent (GPU)");
    }

    #[test]
    fn exe_base_paths() {
        assert_eq!(exe_base("/Users/x/.local/bin/omp"), "omp");
        assert_eq!(exe_base("target/debug/omp-workspace"), "omp-workspace");
        assert_eq!(exe_base("omp"), "omp");
        assert_eq!(exe_base("C:\\bin\\omp.exe"), "omp");
        assert_eq!(
            exe_base("/a/b/Google Chrome Helper (Renderer)"),
            "Google Chrome Helper (Renderer)"
        );
    }

    #[test]
    fn classify_tree_attribution() {
        // self=100 (app); helper 101 responsible child (in app_pids);
        // helper 102 plain descendant; stray 201 other app.
        let rows = [
            row(100, 1, "90000", "target/debug/omp-workspace"),
            rown(101, 1, "com.apple.WebKit.WebContent"),
            rown(102, 100, "git"),
            row(201, 1, "5000", "zsh"),
        ];
        let responsible = HashMap::from([(101, 100)]);
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        assert_eq!(trees.app, HashSet::from([100, 101, 102]));
        assert_eq!(trees.current, trees.app);
    }

    #[test]
    fn classify_omp_spawned_vs_external() {
        // 300: direct omp child of app; 301: omp grandchild via zsh;
        // 302: omp in a different app's tree (rooted at pid 900 not ours).
        let rows = [
            row(100, 1, "90000", "target/debug/omp-workspace"),
            row(300, 100, "20000", "/Users/x/.local/bin/omp"),
            row(301, 400, "30000", "omp"),
            rown(400, 100, "zsh"),
            row(302, 900, "40000", "omp"),
            rown(900, 1, "SomeOtherApp"),
        ];
        let trees = prune_instance_trees(&rows, &HashMap::new(), 100, "omp-workspace", "omp");
        assert_eq!(trees.current, HashSet::from([100, 300, 301, 400]));
        assert_eq!(trees.app, HashSet::from([100, 400]));
        assert_eq!(trees.external_omp, [302]);
    }

    #[test]
    fn classify_omp_spawned_via_responsibility() {
        // The reparented agent and its tools belong to the agent bucket only.
        let rows = [
            row(100, 1, "90000", "omp-workspace"),
            row(300, 1, "20000", "omp"), // ppid=1 but responsible→us
            rown(301, 300, "node"),
        ];
        let mut responsible = HashMap::from([(100, 100), (300, 100)]);
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        assert_eq!(trees.current, HashSet::from([100, 300, 301]));
        assert_eq!(trees.app, HashSet::from([100]));
        assert!(trees.external_omp.is_empty());

        responsible.insert(100, 900);
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        assert_eq!(trees.current, HashSet::from([100]));
        assert_eq!(trees.external_omp, [300]);
    }

    #[test]
    fn classify_other_instances() {
        // Another worktree's app process (same exe basename, different pid).
        let rows = [
            row(100, 1, "90000", "target/debug/omp-workspace"),
            row(555, 1, "80000", "/opt/omp-workspace"),
            row(556, 1, "60000", "omp-workspace.exe"),
            row(557, 555, "10000", "omp"),
        ];
        let trees = prune_instance_trees(&rows, &HashMap::new(), 100, "omp-workspace", "omp");
        assert_eq!(trees.other_instances, [555, 556]);
        assert_eq!(trees.current, HashSet::from([100]));
        assert_eq!(trees.external_omp, [557]);
    }

    #[test]
    fn inherited_responsibility_does_not_adopt_detached_project_stacks() {
        let rows = [
            rown(100, 1, "omp-workspace"),
            rown(101, 100, "node"),
            rown(102, 101, "postgres"),
            rown(200, 1, "/opt/bin/postgres"),
            rown(201, 200, "postgres"),
            rown(202, 200, "node"),
            rown(203, 202, "omp"),
            rown(204, 202, "com.apple.WebKit.WebContent"),
            rown(300, 1, "node"),
            rown(301, 300, "api"),
            rown(400, 1, "kache-engine"),
            rown(401, 400, "rustc"),
            rown(500, 1, "com.apple.WebKit.WebContent-worker"),
            rown(501, 1, "/opt/XPCServices/server.xpc/Contents/MacOS/server"),
            rown(502, 1, "/System/Library/Frameworks/test.framework/bin/tool"),
        ];
        let responsible = rows.iter().map(|r| (r.pid, 100)).collect();
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        assert_eq!(trees.current, HashSet::from([100, 101, 102]));
        assert_eq!(trees.app, trees.current);
        assert_eq!(trees.external_omp, [203]);
    }

    #[test]
    fn system_framework_services_are_counted_for_their_own_window_only() {
        let metal = "/System/Library/Frameworks/Metal.framework/Versions/A/XPCServices/MTLCompilerService.xpc/Contents/MacOS/MTLCompilerService";
        let theme = "/System/Library/Frameworks/AppKit.framework/Versions/C/XPCServices/ThemeWidgetControlViewService.xpc/Contents/MacOS/ThemeWidgetControlViewService";
        let audio = "/System/Library/Frameworks/AudioToolbox.framework/XPCServices/com.apple.audio.SandboxHelper.xpc/Contents/MacOS/com.apple.audio.SandboxHelper";
        let sets = "/System/Library/PrivateFrameworks/CascadeSets.framework/Versions/A/XPCServices/SetStoreUpdateService.xpc/Contents/MacOS/SetStoreUpdateService";
        let rows = [
            rown(100, 1, "vecway"),
            rown(101, 1, metal),
            rown(102, 1, theme),
            rown(103, 1, audio),
            rown(104, 1, sets),
            rown(200, 1, "vecway"),
            rown(201, 1, metal),
        ];
        let mut responsible: HashMap<_, _> = (100..=104).map(|pid| (pid, 100)).collect();
        responsible.extend([(200, 200), (201, 200)]);
        let trees = prune_instance_trees(&rows, &responsible, 100, "vecway", "omp");
        assert_eq!(trees.app, (100..=104).collect());
    }

    #[test]
    fn launchd_helpers_require_our_unshared_responsibility() {
        let rows = [
            rown(100, 1, "omp-workspace"),
            rown(101, 1, "/System/Library/Frameworks/com.apple.WebKit.GPU"),
            rown(102, 1, "com.apple.WebKit.WebContent"),
            rown(103, 1, "com.apple.WebKit.Networking"),
            rown(104, 1, "com.apple.appkit.xpc.openAndSavePanelService"),
            rown(105, 1, "com.apple.SafariPlatformSupport.Helper"),
            rown(106, 1, "RoutePickerViewService"),
            rown(107, 102, "tool"),
            rown(108, 1, "com.apple.WebKit.WebContent"),
            rown(200, 1, "omp-workspace"),
            rown(201, 1, "omp"),
        ];
        let mut responsible: HashMap<_, _> = (100..=106).map(|pid| (pid, 100)).collect();
        responsible.extend([(108, 200), (200, 200), (201, 100)]);
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        assert_eq!(trees.app, (100..=107).collect());
        assert!(trees.external_omp.is_empty());

        responsible.insert(200, 100);
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        assert_eq!(trees.current, HashSet::from([100]));
        assert_eq!(trees.external_omp, [201]);
    }

    /// Formal app 100 with a dev instance 300 launched from it. Both inherit
    /// responsibility 100; WebContent helpers are reparented to launchd.
    fn nested_fixture() -> (Vec<PsRow<'static>>, HashMap<u32, u32>) {
        let rows = vec![
            row(100, 1, "1", "/Applications/omp-workspace"),
            rown(101, 1, "com.apple.WebKit.WebContent"),
            row(200, 100, "2", "omp"),
            rown(201, 200, "node"),
            row(300, 100, "3", "target/debug/omp-workspace"),
            rown(301, 1, "com.apple.WebKit.WebContent"),
            row(302, 300, "4", "omp"),
            rown(303, 302, "node"),
            rown(900, 1, "zsh"),
        ];
        let responsible = [
            (100, 100),
            (101, 100),
            (200, 100),
            (201, 100),
            (300, 100),
            (301, 100),
            (302, 100),
            (303, 100),
            (900, 900),
        ]
        .into_iter()
        .collect();
        (rows, responsible)
    }

    #[test]
    fn formal_instance_excludes_nested_dev_instance() {
        let (rows, responsible) = nested_fixture();
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        // Dev instance 300, its omp/node and its reparented helper 301 are not
        // ours. Our own reparented helper 101 is ambiguous (the dev instance
        // shares our responsibility) and stays out rather than risk 301.
        assert_eq!(trees.current, [100, 200, 201].into_iter().collect());
        // `omp` and its tool children (200, 201) belong to the omp bucket, not app UI.
        assert_eq!(trees.app, [100].into_iter().collect());
    }

    #[test]
    fn dev_instance_excludes_parent_and_uses_own_tree() {
        let (rows, responsible) = nested_fixture();
        let trees = prune_instance_trees(&rows, &responsible, 300, "omp-workspace", "omp");
        // Responsibility points at the formal app, so it is not evidence.
        assert_eq!(trees.current, [300, 302, 303].into_iter().collect());
        assert_eq!(trees.app, [300].into_iter().collect());
    }

    #[test]
    fn own_helpers_included_when_responsibility_is_unshared() {
        let (rows, mut responsible) = nested_fixture();
        // Dev instance launched independently: it is its own responsible pid.
        for pid in [300, 301, 302] {
            responsible.insert(pid, 300);
        }
        // 303 stays charged to 100 but lives in the foreign tree.
        let trees = prune_instance_trees(&rows, &responsible, 100, "omp-workspace", "omp");
        assert_eq!(trees.current, [100, 101, 200, 201].into_iter().collect());
        assert_eq!(trees.app, [100, 101].into_iter().collect());

        let app = aggregate_bucket(trees.app.iter().copied(), |pid| Some(pid as u64 * 10));
        assert_eq!(app.bytes, Some(2010));
        assert_eq!(app.processes, 2);
    }

    #[test]
    fn aggregation_uses_footprints_and_skips_unreadable_members() {
        let rows = [
            row(100, 1, "999999", "omp-workspace"),
            row(200, 100, "999999", "omp"),
            row(300, 1, "999999", "omp"),
            rown(201, 200, "node"),
        ];
        let trees = prune_instance_trees(&rows, &HashMap::new(), 100, "omp-workspace", "omp");
        let mut probed = HashSet::new();
        let (spawned, external) = aggregate_omp(&trees, |pid| {
            assert!(probed.insert(pid), "duplicate footprint probe: {pid}");
            match pid {
                200 => Some(20),
                201 => None,
                300 => Some(30),
                _ => panic!("unexpected footprint probe: {pid}"),
            }
        });
        assert_eq!(probed, HashSet::from([200, 201, 300]));
        assert_eq!(spawned.bytes, Some(20));
        assert_eq!(external.bytes, Some(30));
        assert_eq!((spawned.processes, external.processes), (1, 1));

        // Unreadable member: bucket with no readable member is unknown.
        let (spawned, external) = aggregate_omp(&trees, |pid| (pid == 300).then_some(30));
        assert_eq!(spawned.bytes, None);
        assert_eq!(spawned.processes, 0);
        assert_eq!(external.bytes, Some(30));

        // Partially readable: exited members are skipped, not counted as zero.
        let bucket = aggregate_bucket([1, 2], |pid| (pid == 1).then_some(5));
        assert_eq!((bucket.bytes, bucket.processes), (Some(5), 1));
        let empty = aggregate_bucket([], |_| None);
        assert_eq!((empty.bytes, empty.processes), (Some(0), 0));
    }

    #[test]
    fn collect_real_snapshot() {
        // Runs the real collectors on this machine (macOS): prints actual
        // numbers so a human can sanity-check the bar against Activity Monitor.
        let bd = collect();
        eprintln!("=== perf_breakdown live numbers ===");
        eprintln!("app: {:?} bytes, {} procs", bd.app.bytes, bd.app.processes);
        eprintln!(
            "omp spawned: {:?} bytes ({}), external: {:?} bytes ({})",
            bd.omp_spawned.bytes,
            bd.omp_spawned.processes,
            bd.omp_external.bytes,
            bd.omp_external.processes
        );
        eprintln!(
            "total {:?} used {:?} other {:?} free {:?} bar_omp {:?}",
            bd.total_bytes, bd.used_bytes, bd.other_bytes, bd.free_bytes, bd.bar_omp_bytes
        );
        for i in &bd.instances {
            eprintln!(
                "instance pid {} label {:?} cwd {:?} this={}",
                i.pid, i.label, i.cwd, i.is_this
            );
        }
        assert!(bd.app.bytes.is_some());
        #[cfg(target_os = "macos")]
        {
            assert!(bd.total_bytes.is_some());
            assert!(bd.used_bytes.is_some());
            assert!(!bd.instances.is_empty());
            assert!(bd.instances.iter().any(|i| i.is_this));
        }
    }
}

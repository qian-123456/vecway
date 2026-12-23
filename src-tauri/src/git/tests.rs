//! Integration tests against throwaway repos under /tmp/ompws-test-c.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::cmd::git_ok;
use super::*;

fn temp_repo(tag: &str) -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let dir = PathBuf::from(format!(
        "/tmp/ompws-test-c/repo-{tag}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    git_ok(&dir, &["init", "-q", "-b", "main"]).unwrap();
    git_ok(&dir, &["config", "user.name", "Test"]).unwrap();
    git_ok(&dir, &["config", "user.email", "t@example.com"]).unwrap();
    git_ok(&dir, &["config", "commit.gpgsign", "false"]).unwrap();
    dir
}

fn commit(dir: &Path, file: &str, content: &str, msg: &str) -> String {
    std::fs::write(dir.join(file), content).unwrap();
    git_ok(dir, &["add", "-A"]).unwrap();
    git_ok(dir, &["commit", "-q", "-m", msg]).unwrap();
    git_ok(dir, &["rev-parse", "HEAD"])
        .unwrap()
        .trim()
        .to_string()
}

#[tokio::test]
async fn archive_does_not_stage_a_subset_when_git_add_fails() {
    let repo = temp_repo("archive");
    let head = commit(&repo, "tracked.txt", "old\n", "initial");
    std::fs::write(repo.join("tracked.txt"), "staged\n").unwrap();
    git_ok(&repo, &["add", "tracked.txt"]).unwrap();
    let cached = git_ok(&repo, &["diff", "--cached"]).unwrap();
    std::fs::write(repo.join("a-ok.txt"), "new\n").unwrap();
    git_ok(&repo, &["config", "add.ignoreErrors", "true"]).unwrap();

    // An embedded repository with no HEAD makes Git reject that particular path
    // after processing a normal untracked file.
    let blocked = repo.join("z-broken");
    std::fs::create_dir(&blocked).unwrap();
    git_ok(&blocked, &["init", "-q", "-b", "main"]).unwrap();
    let err = commands::commit_all_for_cwd(repo.to_string_lossy().into_owned(), "archive".into())
        .await
        .unwrap_err();
    assert!(err.starts_with("git add 失败: "));
    assert!(err.contains("z-broken") && err.contains("fatal: adding files failed"));
    assert_eq!(git_ok(&repo, &["rev-parse", "HEAD"]).unwrap().trim(), head);
    assert_eq!(git_ok(&repo, &["diff", "--cached"]).unwrap(), cached);
    assert_eq!(
        std::fs::read_to_string(repo.join("a-ok.txt")).unwrap(),
        "new\n"
    );

    std::fs::remove_dir_all(blocked.join(".git")).unwrap();
    std::fs::write(blocked.join("recovered.txt"), "recovered\n").unwrap();
    commands::commit_all_for_cwd(repo.to_string_lossy().into_owned(), "archive".into())
        .await
        .unwrap();
    assert_eq!(
        git_ok(&repo, &["diff", "--name-only", &head, "HEAD"]).unwrap(),
        "a-ok.txt\ntracked.txt\nz-broken/recovered.txt\n"
    );
    assert!(git_ok(&repo, &["status", "--porcelain"])
        .unwrap()
        .is_empty());
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn archive_reports_commit_failure_from_both_output_streams() {
    let mut output = cmd::Output {
        code: Some(1),
        stdout: b"nothing to commit, working tree clean\n".to_vec(),
        stderr: String::new(),
    };
    assert_eq!(
        commands::commit_failure(&output),
        "nothing to commit, working tree clean"
    );
    output.stderr = "hint: commit rejected\n".into();
    assert_eq!(
        commands::commit_failure(&output),
        "hint: commit rejected\nnothing to commit, working tree clean"
    );
}

#[test]
fn summary_log_diff_reset() {
    let repo = temp_repo("summary");
    // Unborn branch: summary works, log empty.
    std::fs::write(repo.join("a.txt"), "1\n2\n").unwrap();
    let s = status::summary(&repo);
    assert!(s.is_repo);
    assert_eq!(s.branch.as_deref(), Some("main"));
    assert_eq!(s.files[0].status, "??");
    assert_eq!(s.files[0].added, 2);
    assert!(history::log(&repo, 10).is_empty());
    assert!(history::diff(&repo, None, None).unwrap().contains("+2"));

    let first = commit(&repo, "a.txt", "1\n2\n", "first");
    let second = commit(&repo, "a.txt", "1\n2\n3\n", "second");
    std::fs::write(repo.join("a.txt"), "1\nX\n3\n").unwrap();
    std::fs::create_dir_all(repo.join("sub/dir")).unwrap();
    std::fs::write(repo.join("sub/dir/n.md"), "# hi\n").unwrap();

    let s = status::summary(&repo);
    assert!(s.has_uncommitted);
    let a = s.files.iter().find(|f| f.path == "a.txt").unwrap();
    assert_eq!((a.status.as_str(), a.added, a.deleted), ("M", 1, 1));
    assert!(s
        .files
        .iter()
        .any(|f| f.path == "sub/dir/n.md" && f.status == "??"));

    // Diff from a subdirectory still resolves root-relative paths.
    let d = history::diff(&repo.join("sub"), Some("a.txt"), None).unwrap();
    assert!(d.contains("-2") && d.contains("+X"));
    let d = history::diff(&repo, Some("sub/dir/n.md"), None).unwrap();
    assert!(d.contains("+# hi"));
    let d = history::diff(&repo, None, Some(&second[..8])).unwrap();
    assert!(d.contains("second") && d.contains("+3"));

    let log = history::log(&repo, 10);
    assert_eq!(log.len(), 2);
    assert_eq!(log[0].subject, "second");
    assert_eq!(log[1].sha, first);

    let b = badge(&repo).unwrap();
    assert_eq!(b.branch.as_deref(), Some("main"));
    assert_eq!(b.dirty, 2);
    assert_eq!(b.worktree, None);

    history::reset_to(&repo, &first, "soft").unwrap();
    assert_eq!(history::log(&repo, 10).len(), 1);
    history::reset_to(&repo, &first, "hard").unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.join("a.txt")).unwrap(),
        "1\n2\n"
    );
    assert!(history::reset_to(&repo, "--hard", "hard").is_err());
    assert!(history::reset_to(&repo, &first, "mixed").is_err());

    assert!(!status::summary(Path::new("/tmp/ompws-test-c/does-not-exist")).is_repo);
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn history_fork_point() {
    let repo = temp_repo("fork");
    let init = commit(&repo, "a.txt", "a\n", "init");
    // Base worktree (main itself): no fork line.
    let h = history::history(&repo, 10);
    assert_eq!(h.commits.len(), 1);
    assert_eq!(h.base, None);
    assert_eq!(h.fork_point, None);

    // A branch off `init` forks there; commits after it are its own.
    git_ok(&repo, &["checkout", "-q", "-b", "feat"]).unwrap();
    let own = commit(&repo, "a.txt", "b\n", "own");
    let h = history::history(&repo, 10);
    assert_eq!(h.base.as_deref(), Some("main"));
    assert_eq!(h.fork_point.as_deref(), Some(init.as_str()));
    assert_eq!(h.commits[0].sha, own);
    assert_eq!(h.commits[1].sha, init);

    // Detached HEAD still resolves a fork point.
    git_ok(&repo, &["checkout", "-q", "--detach"]).unwrap();
    let h = history::history(&repo, 10);
    assert_eq!(h.fork_point.as_deref(), Some(init.as_str()));

    // Fork point is not in the loaded page.
    for i in 0..3 {
        commit(&repo, "a.txt", &format!("{i}\n"), &format!("own{i}"));
    }
    let h = history::history(&repo, 2);
    assert_eq!(h.commits.len(), 2);
    assert_eq!(h.fork_point.as_deref(), Some(init.as_str()));
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn worktree_lifecycle_and_orphans() {
    let repo = temp_repo("wt");
    assert!(
        worktree::create(&repo, "x", None, None).is_err(),
        "no commits yet"
    );
    commit(&repo, "a.txt", "a\n", "init");

    let wt = worktree::create(&repo, "Feature One", None, None).unwrap();
    assert!(wt.path.ends_with(".worktrees/feature-one"));
    assert_eq!(wt.branch.as_deref(), Some("omp/feature-one"));
    let exclude = std::fs::read_to_string(repo.join(".git/info/exclude")).unwrap();
    assert!(exclude.contains("/.worktrees/"));
    // Main repo stays clean (worktrees dir is excluded).
    assert!(status::summary(&repo).files.is_empty());

    // repo_root and badge resolve through the linked worktree.
    let wt_path = PathBuf::from(&wt.path);
    let root = worktree::canon(&repo).to_string_lossy().into_owned();
    assert_eq!(repo_root(&wt_path).as_deref(), Some(root.as_str()));
    assert_eq!(
        badge(&wt_path).unwrap().worktree.as_deref(),
        Some("feature-one")
    );

    // Creating from inside the worktree targets the main repo's .worktrees.
    let wt2 = worktree::create(&wt_path, "two", None, None).unwrap();
    assert!(wt2.path.starts_with(&root));

    let sessions = vec![("s1".to_string(), format!("{}/sub", wt2.path))];
    let list = worktree::list(&repo, &sessions).unwrap();
    assert_eq!(list.len(), 3);
    assert_eq!(
        list.iter()
            .find(|w| w.path == wt2.path)
            .unwrap()
            .session_ids,
        vec!["s1"]
    );
    let orphans = worktree::orphans(&[repo.to_string_lossy().into_owned()], &sessions);
    assert_eq!(orphans.len(), 1);
    assert_eq!(orphans[0].path, wt.path);

    // Dirty worktree reports its change count and refuses removal without force.
    std::fs::write(wt_path.join("dirty.txt"), "x").unwrap();
    std::fs::write(wt_path.join("a.txt"), "changed\n").unwrap();
    assert_eq!(
        worktree::list(&repo, &[])
            .unwrap()
            .iter()
            .find(|w| w.path == wt.path)
            .unwrap()
            .dirty,
        2
    );
    assert!(worktree::remove(&repo, &wt_path, true, false).is_err());
    assert!(
        worktree::remove(&repo, &repo, false, true).is_err(),
        "main worktree"
    );
    worktree::remove(&repo, &wt_path, true, true).unwrap();
    assert!(!wt_path.exists());
    assert!(git_ok(
        &repo,
        &["rev-parse", "--verify", "-q", "refs/heads/omp/feature-one"]
    )
    .is_err());

    // Clean removal keeps the branch unless asked.
    worktree::remove(&repo, Path::new(&wt2.path), false, false).unwrap();
    assert!(git_ok(
        &repo,
        &["rev-parse", "--verify", "-q", "refs/heads/omp/two"]
    )
    .is_ok());
    // Re-creating reuses the existing branch.
    let again = worktree::create(&repo, "two", None, None).unwrap();
    assert_eq!(again.branch.as_deref(), Some("omp/two"));
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn worktree_create_inherits_untracked_mcp_config_without_overwriting() {
    let repo = temp_repo("wt-mcp");
    commit(&repo, "a.txt", "a\n", "init");
    std::fs::create_dir_all(repo.join(".omp")).unwrap();
    // `.omp/mcp.json` is tracked (checked out by git itself); `.omp/.mcp.json` is untracked.
    commit(&repo, ".omp/mcp.json", "{\"tracked\":true}\n", "track mcp");
    std::fs::write(repo.join(".omp/mcp.json"), "{\"local\":true}\n").unwrap();
    std::fs::write(repo.join(".omp/.mcp.json"), "{\"hidden\":true}\n").unwrap();

    let wt = worktree::create(&repo, "mcp", None, None).unwrap();
    let wt_omp = Path::new(&wt.path).join(".omp");
    assert_eq!(
        std::fs::read_to_string(wt_omp.join("mcp.json")).unwrap(),
        "{\"tracked\":true}\n",
        "existing file must not be overwritten"
    );
    assert_eq!(
        std::fs::read_to_string(wt_omp.join(".mcp.json")).unwrap(),
        "{\"hidden\":true}\n"
    );
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn worktree_role_inheritance_matches_shared_cases() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../../scripts/worktree-role-cases.json")).unwrap();
    for case in cases.as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let repo = temp_repo(&format!("roles-{name}"));
        commit(&repo, "a.txt", "a\n", "init");
        if let Some(files) = case["target"].as_object() {
            std::fs::create_dir_all(repo.join(".omp")).unwrap();
            for (file, text) in files {
                std::fs::write(repo.join(".omp").join(file), text.as_str().unwrap()).unwrap();
            }
            git_ok(&repo, &["add", ".omp"]).unwrap();
            git_ok(&repo, &["commit", "-q", "-m", "target config"]).unwrap();
        }
        std::fs::create_dir_all(repo.join(".omp")).unwrap();
        for (file, text) in case["source"].as_object().unwrap() {
            std::fs::write(repo.join(".omp").join(file), text.as_str().unwrap()).unwrap();
        }
        let result = worktree::create(&repo, "role-case", None, None);
        let target = repo.join(".worktrees/role-case/.omp");
        if case["error"] == true {
            let error = result.expect_err(name);
            assert!(error.contains("工作树已创建于"), "{name}: {error}");
            assert!(!target.exists(), "{name}: must not leave a partial config");
        } else {
            result.unwrap_or_else(|error| panic!("{name}: {error}"));
            if !case["expected"].is_null() {
                let text = std::fs::read_to_string(target.join("config.yml")).unwrap();
                let value: serde_json::Value = serde_yaml_ng::from_str(&text).unwrap();
                assert_eq!(value, case["expected"], "{name}");
                // The exact path consumed by the role UI and RPC session cwd.
                assert_eq!(
                    crate::settings_model_roles::project_config_file(
                        &repo.join(".worktrees/role-case")
                    ),
                    target.join("config.yml")
                );
            } else if case["target"].get("config.yml").is_none() {
                assert!(!target.join("config.yml").exists(), "{name}");
            }
            if let Some(files) = case["target"].as_object() {
                for (file, text) in files {
                    assert_eq!(
                        std::fs::read_to_string(target.join(file)).unwrap(),
                        text.as_str().unwrap(),
                        "{name}: target must stay byte-identical"
                    );
                }
            }
        }
        for (file, text) in case["source"].as_object().unwrap() {
            assert_eq!(
                std::fs::read_to_string(repo.join(".omp").join(file)).unwrap(),
                text.as_str().unwrap(),
                "{name}: source must stay byte-identical"
            );
        }
        std::fs::remove_dir_all(&repo).unwrap();
    }
}

#[test]
fn worktree_role_inheritance_uses_primary_checkout_from_linked_and_detached_entries() {
    let repo = temp_repo("roles-primary");
    let sha = commit(&repo, "a.txt", "a\n", "init");
    std::fs::create_dir_all(repo.join(".omp")).unwrap();
    let config = repo.join(".omp/config.yml");
    let original = "modelRoles:\n  default: provider/main\n";
    std::fs::write(&config, original).unwrap();
    let linked = worktree::create(&repo, "first", None, None).unwrap();
    std::fs::write(
        Path::new(&linked.path).join(".omp/config.yml"),
        "modelRoles:\n  default: provider/linked\n",
    )
    .unwrap();
    let second = worktree::create(Path::new(&linked.path), "second", None, None).unwrap();
    let read = |path: &Path| -> serde_json::Value {
        serde_yaml_ng::from_str(&std::fs::read_to_string(path.join(".omp/config.yml")).unwrap())
            .unwrap()
    };
    assert_eq!(
        read(Path::new(&second.path))["modelRoles"]["default"],
        "provider/main"
    );
    let detached = worktree::create_detached(Path::new(&linked.path), "tm-roles", &sha).unwrap();
    assert_eq!(read(&detached)["modelRoles"]["default"], "provider/main");
    let own = "modelRoles:\n  default: provider/detached\n";
    std::fs::write(detached.join(".omp/config.yml"), own).unwrap();
    assert_eq!(
        worktree::create_detached(&repo, "tm-roles", &sha).unwrap(),
        detached
    );
    assert_eq!(
        std::fs::read_to_string(detached.join(".omp/config.yml")).unwrap(),
        own
    );
    assert_eq!(std::fs::read_to_string(&config).unwrap(), original);
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn worktree_role_inheritance_rejects_oversized_and_non_utf8_sources_without_partial_files() {
    for (name, bytes) in [
        ("oversized", vec![b'x'; 4 * 1024 * 1024 + 1]),
        ("non-utf8", vec![0xff]),
    ] {
        let repo = temp_repo(&format!("roles-{name}"));
        commit(&repo, "a.txt", "a\n", "init");
        std::fs::create_dir_all(repo.join(".omp")).unwrap();
        let file = repo.join(".omp/config.yml");
        std::fs::write(&file, &bytes).unwrap();
        let error = worktree::create(&repo, "invalid-roles", None, None).unwrap_err();
        assert!(error.contains("工作树已创建于"), "{error}");
        assert!(!repo.join(".worktrees/invalid-roles/.omp").exists());
        assert_eq!(std::fs::read(file).unwrap(), bytes);
        std::fs::remove_dir_all(&repo).unwrap();
    }
}

#[test]
fn worktree_create_honors_branch_and_base() {
    let repo = temp_repo("wt-branch");
    let first = commit(&repo, "a.txt", "a\n", "init");
    git_ok(&repo, &["branch", "release-2"]).unwrap();
    commit(&repo, "b.txt", "b\n", "second");

    // An existing idle branch is checked out as-is (not forked from HEAD).
    let rel = worktree::create(&repo, "rel", Some("release-2"), None).unwrap();
    assert_eq!(rel.branch.as_deref(), Some("release-2"));
    assert_eq!(rel.head, first);
    assert!(!Path::new(&rel.path).join("b.txt").exists());

    // A new branch keeps its slash and forks from the chosen base.
    let feat = worktree::create(&repo, "feat", Some("feature/auth"), Some("release-2")).unwrap();
    assert_eq!(feat.branch.as_deref(), Some("feature/auth"));
    assert!(feat.path.ends_with(".worktrees/feat"));
    assert_eq!(feat.head, first);

    // Branches already checked out elsewhere (incl. the main checkout) are refused.
    assert!(worktree::create(&repo, "dup", Some("release-2"), None).is_err());
    assert!(worktree::create(&repo, "main-again", Some("main"), None).is_err());
    // Unknown base and invalid branch names are refused.
    assert!(worktree::create(&repo, "nobase", Some("x/y"), Some("no-such-ref")).is_err());
    assert!(worktree::create(&repo, "bad", Some("bad..name"), None).is_err());
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn time_machine_runs_and_stops() {
    let repo = temp_repo("tm");
    let first = commit(&repo, "a.txt", "old\n", "old");
    commit(&repo, "a.txt", "new\n", "new");

    let lines = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let sink_lines = lines.clone();
    let sink: tm::LogSink = Arc::new(move |_id: &str, line: &str| {
        sink_lines.lock().push(line.to_string());
    });
    let cmd = "cat a.txt; echo 'Local: http://localhost:4321/'; sleep 30";
    let run = tm::run(&repo, &first[..10], Some(cmd), sink.clone()).unwrap();
    assert!(run.worktree.contains(".worktrees/tm-"));
    assert!(run.pid.is_some());
    // Same commit while running returns the same run.
    assert_eq!(
        tm::run(&repo, &first, Some(cmd), sink.clone()).unwrap().id,
        run.id
    );

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if tm::list().iter().any(|r| r.id == run.id && r.url.is_some()) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let listed = tm::list().into_iter().find(|r| r.id == run.id).unwrap();
    assert_eq!(listed.url.as_deref(), Some("http://localhost:4321/"));
    assert!(
        listed.log_tail.contains("old"),
        "runs the old commit: {}",
        listed.log_tail
    );
    assert!(lines.lock().iter().any(|l| l == "old"));
    let pgid = listed.pid.unwrap() as i32;
    assert!(tm::app_pgids().contains(&pgid));

    tm::stop(&run.id, false).unwrap();
    // SAFETY: existence probe only.
    assert!(unsafe { libc::kill(-pgid, 0) } != 0, "process group gone");
    assert!(Path::new(&run.worktree).exists());
    tm::stop(&run.id, true).unwrap();
    assert!(!Path::new(&run.worktree).exists());
    assert!(!tm::list().iter().any(|r| r.id == run.id));

    // Nothing runnable → worktree only, no process.
    let idle = tm::run(&repo, &first, None, sink).unwrap();
    assert!(idle.pid.is_none());
    assert!(idle.log_tail.contains("未检测到"));
    tm::stop(&idle.id, true).unwrap();
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn restore_file_tracked_and_untracked() {
    let repo = temp_repo("restore-test");
    commit(&repo, "tracked.txt", "initial", "init");

    // Modify tracked file
    std::fs::write(repo.join("tracked.txt"), "modified").unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.join("tracked.txt")).unwrap(),
        "modified"
    );
    commands::restore_file(&repo, "tracked.txt").unwrap();
    assert_eq!(
        std::fs::read_to_string(repo.join("tracked.txt")).unwrap(),
        "initial"
    );

    // Create untracked file
    let untracked = repo.join("untracked.txt");
    std::fs::write(&untracked, "new").unwrap();
    assert!(untracked.exists());
    commands::restore_file(&repo, "untracked.txt").unwrap();
    assert!(!untracked.exists());

    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn list_branches_current_first_and_dedup() {
    let repo = temp_repo("branches-test");
    commit(&repo, "a.txt", "1", "init");

    git_ok(&repo, &["branch", "feature-a"]).unwrap();
    git_ok(&repo, &["branch", "feature-b"]).unwrap();
    git_ok(&repo, &["checkout", "feature-a"]).unwrap();

    let branches = commands::list_branches(&repo).unwrap();
    assert_eq!(branches[0], "feature-a");
    assert!(branches.contains(&"main".to_string()));
    assert!(branches.contains(&"feature-b".to_string()));

    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn pending_diff_covers_everything_a_commit_would_record() {
    // Unborn repo: new files still show up with their content.
    let fresh = temp_repo("pending-unborn");
    std::fs::write(fresh.join("first.txt"), "hello\n").unwrap();
    let d = commands::pending_diff(&fresh).unwrap();
    assert!(d.contains("first.txt") && d.contains("+hello"), "{d}");
    std::fs::remove_dir_all(&fresh).unwrap();

    let repo = temp_repo("pending");
    commit(&repo, "a.txt", "a\n", "init");
    std::fs::write(repo.join("a.txt"), "a2\n").unwrap();
    git_ok(&repo, &["add", "a.txt"]).unwrap();
    std::fs::write(repo.join("new.txt"), "brand new\n").unwrap();

    let d = commands::pending_diff(&repo).unwrap();
    assert!(d.contains("+a2"), "staged edit missing: {d}");
    assert!(d.contains("+brand new"), "untracked content missing: {d}");
    // The real staging area is untouched: new.txt is still untracked.
    let st = git_ok(&repo, &["status", "--porcelain"]).unwrap();
    assert!(st.contains("?? new.txt"), "{st}");

    // Nothing pending → empty.
    git_ok(&repo, &["add", "-A"]).unwrap();
    git_ok(&repo, &["commit", "-q", "-m", "save"]).unwrap();
    assert!(commands::pending_diff(&repo).unwrap().trim().is_empty());
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn detailed_branch_listing_and_merge_preview() {
    let repo = temp_repo("branch-detailed");
    commit(
        &repo,
        "main.txt",
        "main content\n",
        "feat: initial commit on main",
    );

    // Create branch feat-1 and commit
    git_ok(&repo, &["checkout", "-b", "feat-1"]).unwrap();
    commit(&repo, "feat1.txt", "feat1\n", "feat: add feature 1");

    // Create branch feat-conflict and commit conflicting change
    git_ok(&repo, &["checkout", "main"]).unwrap();
    git_ok(&repo, &["checkout", "-b", "feat-conflict"]).unwrap();
    commit(
        &repo,
        "feat1.txt",
        "conflicting feat1\n",
        "feat: conflicting change",
    );

    git_ok(&repo, &["checkout", "main"]).unwrap();

    // 1. Test list_branches_detailed
    let branches = commands::list_branches_detailed(&repo).unwrap();
    assert!(branches.len() >= 3);
    let main_branch = branches.iter().find(|b| b.name == "main").unwrap();
    assert_eq!(main_branch.display_name, "main");
    assert!(!main_branch.is_remote);
    assert!(main_branch.is_current_worktree);
    assert_eq!(
        main_branch.last_commit_message.as_deref(),
        Some("feat: initial commit on main")
    );

    let feat1 = branches.iter().find(|b| b.name == "feat-1").unwrap();
    assert!(!feat1.is_remote);
    assert_eq!(
        feat1.last_commit_message.as_deref(),
        Some("feat: add feature 1")
    );

    // 2. Test merge_preview: feat-1 into main (should be clean)
    let preview_clean = commands::merge_preview(&repo, "main", "feat-1").unwrap();
    assert!(preview_clean.can_merge);
    assert!(!preview_clean.has_conflicts);
    assert_eq!(preview_clean.commits_ahead, 1);

    // 3. Test merge_preview: feat-conflict into feat-1 (should conflict on feat1.txt)
    let preview_conflict = commands::merge_preview(&repo, "feat-1", "feat-conflict").unwrap();
    assert!(!preview_conflict.can_merge);
    assert!(preview_conflict.has_conflicts);

    // 4. Test delete_branch
    git_ok(&repo, &["checkout", "-b", "temp-delete"]).unwrap();
    git_ok(&repo, &["checkout", "main"]).unwrap();
    assert!(commands::delete_branch(&repo, "temp-delete", false, true).is_ok());
    let after_delete = commands::list_branches_detailed(&repo).unwrap();
    assert!(!after_delete.iter().any(|b| b.name == "temp-delete"));

    // 5. Test get_pr_url fallback (no remote yet)
    let pr_info = commands::get_pr_url(&repo, "feat-1", Some("main")).unwrap();
    assert!(!pr_info.is_github);
    std::fs::remove_dir_all(&repo).unwrap();
}

/// Main repo on `main` with `a.txt`, plus a linked worktree on `omp/<name>`.
fn repo_with_worktree(tag: &str) -> (PathBuf, PathBuf) {
    let repo = temp_repo(tag);
    commit(&repo, "a.txt", "a\n", "init");
    let wt = worktree::create(&repo, tag, None, None).unwrap();
    (repo, PathBuf::from(wt.path))
}

fn head(dir: &Path) -> String {
    git_ok(dir, &["rev-parse", "HEAD"])
        .unwrap()
        .trim()
        .to_string()
}

#[test]
fn worktree_lists_preserve_independent_status_and_nested_ownership_at_shared_heads() {
    let (repo, wt) = repo_with_worktree("shared-head");
    let initial = head(&wt);
    let detached = worktree::create_detached(&repo, "detached", &initial).unwrap();
    commit(&repo, "new.txt", "change", "move base");
    std::fs::write(wt.join("a.txt"), "dirty").unwrap();
    let cwd = wt.to_string_lossy().into_owned();
    let sessions = vec![
        ("new".into(), cwd.clone()),
        ("main".into(), repo.to_string_lossy().into_owned()),
        ("old".into(), cwd.clone()),
    ];
    let list = worktree::list(&repo, &sessions).unwrap();
    assert_eq!(list[0].session_ids, ["main"]);
    let linked = list.iter().find(|row| row.path == cwd).unwrap();
    assert_eq!(linked.session_ids, ["new", "old"]);
    assert_eq!((linked.ahead, linked.behind, linked.dirty), (0, 1, 1));
    let snapshot = list
        .iter()
        .find(|row| Path::new(&row.path) == detached)
        .unwrap();
    assert_eq!(snapshot.branch, None);
    assert_eq!((snapshot.ahead, snapshot.behind, snapshot.dirty), (0, 1, 0));

    let refs = worktree::list_refs(&repo).unwrap();
    let refs = serde_json::to_value(commands::WorktreeListing::Refs(refs)).unwrap();
    assert_eq!(refs[0]["branch"], "main");
    assert!(refs.as_array().unwrap().iter().any(|entry| {
        entry["path"] == cwd && entry["head"] == initial && entry.get("dirty").is_none()
    }));
    let branches = commands::list_branches_detailed(&repo).unwrap();
    let busy = branches
        .iter()
        .find(|b| b.name == "omp/shared-head")
        .unwrap();
    assert_eq!(busy.worktree_path.as_deref(), Some(cwd.as_str()));

    std::fs::write(wt.join("a.txt"), "a\n").unwrap();
    std::fs::write(detached.join("untracked"), "new").unwrap();
    let refreshed = worktree::list(&repo, &[]).unwrap();
    assert_eq!(refreshed.iter().find(|w| w.path == cwd).unwrap().dirty, 0);
    assert!(worktree::remove(&repo, &detached, false, false).is_err());
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn sync_with_base_merges_and_fast_forwards_checked_out_base() {
    let (repo, wt) = repo_with_worktree("sync");
    commit(&repo, "b.txt", "b\n", "main work");
    commit(&wt, "c.txt", "c\n", "wt work");

    let listed = worktree::list(&repo, &[]).unwrap();
    let info = listed.iter().find(|w| Path::new(&w.path) == wt).unwrap();
    assert_eq!((info.ahead, info.behind), (1, 1));
    let main_info = listed
        .iter()
        .find(|w| w.branch.as_deref() == Some("main"))
        .unwrap();
    assert_eq!((main_info.ahead, main_info.behind), (0, 0));

    let diff = base_sync::diff_base(&wt).unwrap();
    assert!(diff.contains("c.txt") && !diff.contains("b.txt"));

    let res = base_sync::sync_with_base(&wt).unwrap();
    assert_eq!(res.merged_from_base, 1);
    // The wt commit plus the merge commit.
    assert_eq!(res.fast_forwarded, 2);
    assert_eq!(head(&repo), head(&wt));
    assert!(repo.join("c.txt").exists() && wt.join("b.txt").exists());
    let info = worktree::list(&repo, &[])
        .unwrap()
        .into_iter()
        .find(|w| Path::new(&w.path) == wt)
        .unwrap();
    assert_eq!((info.ahead, info.behind), (0, 0));

    // Base itself and dirty worktrees are refused.
    assert!(base_sync::sync_with_base(&repo).is_err());
    std::fs::write(wt.join("dirty.txt"), "x").unwrap();
    assert!(base_sync::sync_with_base(&wt).is_err());
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn sync_with_base_updates_ref_when_base_not_checked_out() {
    let (repo, wt) = repo_with_worktree("syncref");
    git_ok(&repo, &["checkout", "-q", "-b", "parking"]).unwrap();
    commit(&wt, "c.txt", "c\n", "wt work");
    let res = base_sync::sync_with_base(&wt).unwrap();
    assert_eq!((res.merged_from_base, res.fast_forwarded), (0, 1));
    let main = git_ok(&repo, &["rev-parse", "refs/heads/main"]).unwrap();
    assert_eq!(main.trim(), head(&wt));
    std::fs::remove_dir_all(&repo).unwrap();
}

fn conflicting(tag: &str) -> (PathBuf, PathBuf) {
    let (repo, wt) = repo_with_worktree(tag);
    commit(&repo, "a.txt", "main\n", "main edit");
    commit(&wt, "a.txt", "wt\n", "wt edit");
    (repo, wt)
}

#[test]
fn sync_with_base_conflict_aborts_merge() {
    let (repo, wt) = conflicting("syncconf");
    let before = head(&wt);
    let err = base_sync::sync_with_base(&wt).unwrap_err();
    assert!(err.starts_with("CONFLICT:"), "{err}");
    assert!(err.lines().any(|l| l == "a.txt"), "{err}");
    assert!(status::summary(&wt).files.is_empty());
    assert!(git_ok(&wt, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_err());
    assert_eq!(head(&wt), before);
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn rebase_conflict_leaves_no_rebase_in_progress() {
    let (repo, wt) = conflicting("rebconf");
    let before = head(&wt);
    let err = base_sync::rebase_onto_base(&wt).unwrap_err();
    assert!(err.starts_with("CONFLICT:"), "{err}");
    for dir in ["rebase-merge", "rebase-apply"] {
        let p = git_ok(
            &wt,
            &["rev-parse", "--path-format=absolute", "--git-path", dir],
        )
        .unwrap();
        assert!(!Path::new(p.trim()).exists(), "{dir} left behind");
    }
    assert_eq!(head(&wt), before);
    assert!(status::summary(&wt).files.is_empty());
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn discard_all_keeps_ignored_files() {
    let repo = temp_repo("discard");
    commit(
        &repo,
        ".gitignore",
        "ignored.txt\nnode_modules/\n",
        "ignore",
    );
    commit(&repo, "a.txt", "a\n", "init");
    std::fs::write(repo.join("a.txt"), "changed\n").unwrap();
    std::fs::write(repo.join("new.txt"), "new\n").unwrap();
    std::fs::create_dir_all(repo.join("sub")).unwrap();
    std::fs::write(repo.join("sub/x.txt"), "x\n").unwrap();
    std::fs::write(repo.join("ignored.txt"), "keep\n").unwrap();
    std::fs::create_dir_all(repo.join("node_modules")).unwrap();
    std::fs::write(repo.join("node_modules/m.js"), "m\n").unwrap();

    base_sync::discard_all(&repo).unwrap();
    assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "a\n");
    assert!(!repo.join("new.txt").exists() && !repo.join("sub").exists());
    assert!(repo.join("ignored.txt").exists() && repo.join("node_modules/m.js").exists());
    assert!(status::summary(&repo).files.is_empty());
    std::fs::remove_dir_all(&repo).unwrap();
}

#[test]
fn parse_commit_draft_validates_model_reply() {
    use commands::parse_commit_draft as p;
    assert_eq!(
        p(r#"{"type":"fix","scope":"git","summary":"pin role."}"#).unwrap(),
        "fix(git): pin role"
    );
    let chatty = "Problem: x\n```json\n{\"type\":\"feat\",\"summary\":\"add a\",\"bullets\":[\"- one\",\"two\"]}\n```";
    assert_eq!(p(chatty).unwrap(), "feat: add a\n\n- one\n- two");
    assert!(p("I'll write a conventional commit message").is_err());
    assert!(p(r#"{"type":"wip","summary":"x"}"#).is_err());
    assert!(p(r#"{"type":"fix","summary":"x","extra":1}"#).is_err());
    // Over-long summaries are kept intact, never rejected.
    let long = "a".repeat(80);
    assert_eq!(
        p(&format!(r#"{{"type":"fix","summary":"{long}"}}"#)).unwrap(),
        format!("fix: {long}")
    );
}

#[test]
fn orphan_cleanup_revalidates_session_ownership_after_scan() {
    let (repo, wt) = repo_with_worktree("orphan-recheck");
    let root = repo.to_string_lossy().to_string();
    assert!(worktree::orphans(&[root], &[])
        .iter()
        .any(|w| Path::new(&w.path) == wt));
    std::fs::create_dir_all(wt.join("nested")).unwrap();
    let latest = vec![(
        "new-session".into(),
        wt.join("nested").to_string_lossy().to_string(),
    )];
    assert!(worktree::remove_checked(&repo, &wt, true, true, &latest).is_err());
    assert!(wt.join("a.txt").exists());
    // Explicit cleanup of a known idle session supplies only active ownership.
    worktree::remove_checked(&repo, &wt, false, false, &[]).unwrap();
    assert!(!wt.exists());
    std::fs::remove_dir_all(repo).unwrap();
}

#[test]
fn running_time_machine_worktree_cannot_be_reclaimed_even_with_force() {
    let repo = temp_repo("tm-protected");
    let sha = commit(&repo, "a.txt", "keep\n", "init");
    let sink: tm::LogSink = Arc::new(|_, _| {});
    let run = tm::run(&repo, &sha, Some("sleep 30"), sink).unwrap();
    let wt = Path::new(&run.worktree);
    assert!(
        !worktree::orphans(&[repo.to_string_lossy().to_string()], &[])
            .iter()
            .any(|entry| Path::new(&entry.path) == wt)
    );
    let result = worktree::remove_checked(&repo, wt, false, true, &[]);
    assert!(result.is_err());
    assert!(wt.join("a.txt").exists());
    assert!(tm::list().iter().any(|r| r.id == run.id && r.pid.is_some()));
    tm::stop(&run.id, true).unwrap();
    assert!(!wt.exists());
    std::fs::remove_dir_all(repo).unwrap();
}

#[test]
fn guarded_remove_rejects_alias_owner_but_not_path_prefix_neighbor() {
    let (repo, wt) = repo_with_worktree("owner-alias");
    let alias = repo.join("alias");
    std::os::unix::fs::symlink(&wt, &alias).unwrap();
    let alias_owner = vec![("s".into(), alias.to_string_lossy().to_string())];
    assert!(worktree::remove_checked(&repo, &wt, false, true, &alias_owner).is_err());
    let neighbor = vec![("s".into(), format!("{}-neighbor", wt.display()))];
    worktree::remove_checked(&repo, &wt, false, false, &neighbor).unwrap();
    assert!(!wt.exists());
    std::fs::remove_dir_all(repo).unwrap();
}

#[test]
fn branch_cleanup_failure_leaves_disk_listing_reconciliable() {
    let (repo, wt) = repo_with_worktree("partial-clean");
    let branch = git_ok(&wt, &["branch", "--show-current"]).unwrap();
    commit(&wt, "unmerged.txt", "work\n", "unmerged work");
    let error = worktree::remove_checked(&repo, &wt, true, false, &[]).unwrap_err();
    assert!(error.contains("worktree 已删除"), "{error}");
    assert!(!wt.exists());
    assert!(!worktree::list(&repo, &[])
        .unwrap()
        .iter()
        .any(|entry| Path::new(&entry.path) == wt));
    assert!(git_ok(
        &repo,
        &[
            "rev-parse",
            "--verify",
            &format!("refs/heads/{}", branch.trim())
        ]
    )
    .is_ok());
    std::fs::remove_dir_all(repo).unwrap();
}

#[test]
fn derive_repo_folder_name_parses_urls_and_rejects_invalid() {
    assert_eq!(
        commands::derive_repo_folder_name("https://github.com/org/my-repo.git"),
        Some("my-repo".to_string())
    );
    assert_eq!(
        commands::derive_repo_folder_name("https://github.com/org/my-repo.GIT/"),
        Some("my-repo".to_string())
    );
    assert_eq!(
        commands::derive_repo_folder_name("git@github.com:org/ssh-repo.git"),
        Some("ssh-repo".to_string())
    );
    assert_eq!(commands::derive_repo_folder_name("   "), None);
    assert_eq!(
        commands::derive_repo_folder_name("https://github.com/org/.."),
        None
    );
}

#[test]
fn create_project_dir_creates_repo_and_validates_segment() {
    let parent = temp_repo("create-parent");
    let created =
        commands::create_project_dir_internal(parent.to_str().unwrap(), "demo-app", true).unwrap();
    let created_path = PathBuf::from(&created);
    assert!(created_path.is_dir());
    assert!(created_path.join(".git").is_dir());

    assert!(
        commands::create_project_dir_internal(parent.to_str().unwrap(), "../escape", false,)
            .is_err()
    );
    assert!(
        commands::create_project_dir_internal(parent.to_str().unwrap(), "demo-app", false,)
            .is_err()
    );
    std::fs::remove_dir_all(parent).unwrap();
}

#[test]
fn git_clone_repo_rejects_option_injection_and_clones_local_repo() {
    let src = temp_repo("clone-src");
    commit(&src, "README.md", "hello\n", "init");

    let dest_parent = temp_repo("clone-dest");
    assert!(commands::git_clone_repo_internal(
        "-u/tmp/evil",
        dest_parent.to_str().unwrap(),
        None,
        Duration::from_secs(30),
    )
    .is_err());

    let cloned = commands::git_clone_repo_internal(
        src.to_str().unwrap(),
        dest_parent.to_str().unwrap(),
        Some("cloned-app"),
        Duration::from_secs(30),
    )
    .unwrap();
    let cloned_path = PathBuf::from(&cloned);
    assert!(cloned_path.join("README.md").is_file());
    assert!(cloned_path.join(".git").is_dir());

    std::fs::remove_dir_all(src).unwrap();
    std::fs::remove_dir_all(dest_parent).unwrap();
}

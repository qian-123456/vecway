//! Commit log, diffs and resets.

use std::path::Path;

use super::cmd::{git, git_ok};
use super::status::{diff_base, status};
use crate::contracts::{DiffFileStat, GitCommit, GitHistory};

/// Max diff size returned to the UI.
const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
/// Max untracked files rendered in a whole-tree diff.
const MAX_UNTRACKED_DIFFS: usize = 20;

/// Validate a commit id (hex, 4..=40 chars) to prevent option injection.
pub fn valid_sha(sha: &str) -> bool {
    (4..=40).contains(&sha.len()) && sha.chars().all(|c| c.is_ascii_hexdigit())
}

/// Reject paths that could be parsed as options.
fn valid_path(path: &str) -> bool {
    !path.is_empty() && !path.starts_with('-')
}

pub fn parse_log(text: &str) -> Vec<GitCommit> {
    text.split('\x1e')
        .filter_map(|rec| {
            let rec = rec.trim_start_matches('\n');
            if rec.is_empty() {
                return None;
            }
            let mut f = rec.split('\x1f');
            Some(GitCommit {
                sha: f.next()?.to_string(),
                short: f.next()?.to_string(),
                subject: f.next()?.to_string(),
                author: f.next()?.to_string(),
                ts: f.next()?.trim().to_string(),
            })
        })
        .collect()
}

pub fn log(dir: &Path, limit: u32) -> Vec<GitCommit> {
    let n = format!("-n{}", limit.clamp(1, 1000));
    git_ok(
        dir,
        &[
            "log",
            &n,
            "--no-color",
            "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1e",
        ],
    )
    .map(|t| parse_log(&t))
    .unwrap_or_default()
}

fn origin_head(dir: &Path) -> Option<String> {
    let short = |full: &str| full.trim_start_matches("refs/remotes/").to_string();
    git_ok(dir, &["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])
        .ok()
        .map(|t| short(t.trim()))
}

fn local_branch_oid(dir: &Path, name: &str) -> Option<String> {
    let full = format!("refs/heads/{name}");
    git_ok(dir, &["rev-parse", "--verify", "-q", &full])
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn local_main(dir: &Path) -> Option<(String, String)> {
    ["main", "master"]
        .into_iter()
        .find_map(|b| local_branch_oid(dir, b).map(|oid| (b.to_string(), oid)))
}

/// The raw base ref: `origin/HEAD`'s target, else local `main`/`master`.
fn base_ref(dir: &Path) -> Option<String> {
    origin_head(dir).or_else(|| local_main(dir).map(|(name, _)| name))
}

/// Keep the object ID returned by the existence check for worktree comparisons.
pub(super) fn local_base_commit(dir: &Path) -> Option<(String, String)> {
    origin_head(dir)
        .and_then(|remote| {
            let branch = remote.trim_start_matches("origin/");
            local_branch_oid(dir, branch).map(|oid| (branch.to_owned(), oid))
        })
        .or_else(|| local_main(dir))
}

/// Local base branch name (the local counterpart of the history base, else
/// local `main`/`master`). Unlike `fork_base`, returned even when HEAD is it.
pub fn local_base(dir: &Path) -> Option<String> {
    local_base_commit(dir).map(|(name, _)| name)
}

/// The branch a worktree's history forks from: `origin/HEAD`'s target, else
/// local `main`/`master`. None when HEAD itself is the base branch.
pub fn fork_base(dir: &Path) -> Option<String> {
    let base = base_ref(dir)?;
    // Don't fork a worktree against itself (the base's own worktree view).
    // Detached HEAD keeps the base — it can still have a fork point.
    let head_branch = git_ok(dir, &["symbolic-ref", "-q", "--short", "HEAD"])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !head_branch.is_empty()
        && (head_branch == base || head_branch == base.trim_start_matches("origin/"))
    {
        return None;
    }
    Some(base)
}

pub fn history(dir: &Path, limit: u32) -> GitHistory {
    let base = fork_base(dir);
    let fork_point = base.as_deref().and_then(|b| {
        git_ok(dir, &["merge-base", "HEAD", b]).ok().and_then(|s| {
            let sha = s.trim();
            (!sha.is_empty()).then(|| sha.to_string())
        })
    });
    GitHistory {
        commits: log(dir, limit),
        fork_point,
        base,
    }
}

pub(super) fn cap(mut s: String) -> String {
    if s.len() > MAX_DIFF_BYTES {
        let mut end = MAX_DIFF_BYTES;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
        s.push_str("\n… (diff 过大，已截断)\n");
    }
    s
}

/// Diff of an untracked file against /dev/null (exit code 1 means "differs").
fn untracked_diff(dir: &Path, path: &str) -> String {
    git(
        dir,
        &["diff", "--no-color", "--no-index", "--", "/dev/null", path],
    )
    .map(|o| o.text())
    .unwrap_or_default()
}

/// `git_diff`: commit diff when `sha` is set, else working tree vs HEAD
/// (including untracked files), optionally limited to `path`.
pub fn diff(dir: &Path, path: Option<&str>, sha: Option<&str>) -> Result<String, String> {
    if let Some(p) = path {
        if !valid_path(p) {
            return Err("invalid path".into());
        }
    }
    // Paths from status/numstat are relative to the toplevel.
    let top = git_ok(dir, &["rev-parse", "--show-toplevel"])?;
    let top = Path::new(top.trim());
    if let Some(sha) = sha {
        if !valid_sha(sha) {
            return Err("invalid commit id".into());
        }
        let mut args = vec!["show", "--no-color", "--format=medium", "--patch", sha];
        if let Some(p) = path {
            args.extend(["--", p]);
        }
        return git_ok(top, &args).map(cap);
    }
    let base = diff_base(dir);
    let untracked: Vec<String> = status(dir, true)
        .map(|s| {
            s.entries
                .into_iter()
                .filter(|e| e.status == "??")
                .map(|e| e.path)
                .collect()
        })
        .unwrap_or_default();
    let mut out = String::new();
    match path {
        Some(p) if untracked.iter().any(|u| u == p) => {
            out.push_str(&untracked_diff(top, p));
        }
        Some(p) => out.push_str(&git_ok(top, &["diff", "--no-color", base, "--", p])?),
        None => {
            out.push_str(&git_ok(top, &["diff", "--no-color", base])?);
            for u in untracked.iter().take(MAX_UNTRACKED_DIFFS) {
                out.push_str(&untracked_diff(top, u));
            }
            if untracked.len() > MAX_UNTRACKED_DIFFS {
                out.push_str(&format!(
                    "\n… 另有 {} 个未跟踪文件未显示\n",
                    untracked.len() - MAX_UNTRACKED_DIFFS
                ));
            }
        }
    }
    Ok(cap(out))
}

/// Parse `git diff --numstat -z` / `git show --numstat -z --format=` output.
pub fn parse_diff_stats(raw: &[u8]) -> Vec<DiffFileStat> {
    let text = String::from_utf8_lossy(raw);
    let mut stats = Vec::new();
    let mut fields = text.split('\0');
    while let Some(field) = fields.next() {
        let field = field.trim_start_matches(['\r', '\n']);
        if field.is_empty() {
            continue;
        }
        let mut parts = field.splitn(3, '\t');
        let (Some(a), Some(d), Some(p)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let path = if p.is_empty() {
            // Defensive handling for rename format: `a\td\t\0old\0new\0`.
            let _old = fields.next();
            let Some(new_path) = fields.next() else {
                continue;
            };
            if new_path.is_empty() {
                continue;
            }
            new_path.to_string()
        } else {
            p.to_string()
        };
        let (binary, added, deleted) = if a == "-" && d == "-" {
            (true, 0, 0)
        } else {
            (false, a.parse().unwrap_or(0), d.parse().unwrap_or(0))
        };
        stats.push(DiffFileStat {
            path,
            added,
            deleted,
            binary,
        });
    }
    stats
}

/// Per-file line stats for a single commit (`base_sha = None`) or commit range (`base_sha..sha`).
pub fn diff_stats(
    dir: &Path,
    sha: &str,
    base_sha: Option<&str>,
) -> Result<Vec<DiffFileStat>, String> {
    if !valid_sha(sha) {
        return Err("invalid commit id".into());
    }
    if let Some(base) = base_sha {
        if !valid_sha(base) {
            return Err("invalid commit id".into());
        }
    }
    let top = git_ok(dir, &["rev-parse", "--show-toplevel"])?;
    let top = Path::new(top.trim());
    let out = if let Some(base) = base_sha {
        git(top, &["diff", "--numstat", "-z", "--no-renames", base, sha])?
    } else {
        git(
            top,
            &["show", "--numstat", "-z", "--no-renames", "--format=", sha],
        )?
    };
    if !out.ok() {
        return Err(out.err_msg());
    }
    Ok(parse_diff_stats(&out.stdout))
}

/// `git reset --soft|--hard <sha>`.
pub fn reset_to(dir: &Path, sha: &str, mode: &str) -> Result<(), String> {
    if !valid_sha(sha) {
        return Err("invalid commit id".into());
    }
    let flag = match mode {
        "soft" => "--soft",
        "hard" => "--hard",
        _ => return Err(format!("unknown reset mode: {mode}")),
    };
    git_ok(dir, &["reset", flag, sha]).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_log_records() {
        let text = "abc123\x1fabc\x1ffix: thing\x1fAlice\x1f2025-01-01T00:00:00+08:00\x1e\ndef456\x1fdef\x1fsecond\x1fBob\x1f2025-01-02T00:00:00Z\x1e\n";
        let log = parse_log(text);
        assert_eq!(log.len(), 2);
        assert_eq!(log[1].author, "Bob");
        assert_eq!(log[0].sha, "abc123");
        assert_eq!(log[0].subject, "fix: thing");
        assert_eq!(log[0].ts, "2025-01-01T00:00:00+08:00");
    }

    #[test]
    fn sha_validation() {
        assert!(valid_sha("deadbeef"));
        assert!(!valid_sha("--hard"));
        assert!(!valid_sha("abc"));
        assert!(!valid_sha("HEAD~1"));
    }

    struct TempDirGuard(std::path::PathBuf);

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_repo(tag: &str) -> TempDirGuard {
        let dir =
            std::env::temp_dir().join(format!("vecway-git-history-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        git_ok(&dir, &["init", "-q", "-b", "main"]).unwrap();
        git_ok(&dir, &["config", "user.name", "Test"]).unwrap();
        git_ok(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git_ok(&dir, &["config", "commit.gpgsign", "false"]).unwrap();
        TempDirGuard(dir)
    }

    #[test]
    fn parse_diff_stats_handles_text_binary_empty_and_rename() {
        assert!(parse_diff_stats(b"").is_empty());
        assert!(parse_diff_stats(b"\n\0").is_empty());

        let raw = b"12\t3\tsrc/main.rs\0-\t-\tassets/logo.png\x004\t1\t\0old.txt\0new.txt\0";
        let stats = parse_diff_stats(raw);
        assert_eq!(
            stats,
            vec![
                DiffFileStat {
                    path: "src/main.rs".into(),
                    added: 12,
                    deleted: 3,
                    binary: false,
                },
                DiffFileStat {
                    path: "assets/logo.png".into(),
                    added: 0,
                    deleted: 0,
                    binary: true,
                },
                DiffFileStat {
                    path: "new.txt".into(),
                    added: 4,
                    deleted: 1,
                    binary: false,
                },
            ]
        );
    }

    #[test]
    fn diff_stats_commit_range_and_single_commit() {
        let repo = temp_repo("diff-stats");
        let dir = &repo.0;

        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("keep.txt"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(dir.join("drop.txt"), "bye1\nbye2\n").unwrap();
        git_ok(dir, &["add", "-A"]).unwrap();
        git_ok(dir, &["commit", "-q", "-m", "root"]).unwrap();
        let c1 = git_ok(dir, &["rev-parse", "HEAD"]).unwrap();
        let c1 = c1.trim().to_string();

        // Single-commit on root commit.
        let root_stats = diff_stats(dir, &c1, None).unwrap();
        assert_eq!(
            root_stats,
            vec![
                DiffFileStat {
                    path: "drop.txt".into(),
                    added: 2,
                    deleted: 0,
                    binary: false,
                },
                DiffFileStat {
                    path: "keep.txt".into(),
                    added: 3,
                    deleted: 0,
                    binary: false,
                },
            ]
        );

        // Second commit: modify, delete, add text, add binary.
        std::fs::write(dir.join("keep.txt"), "one\ntwo-edited\nthree\nfour\n").unwrap();
        std::fs::remove_file(dir.join("drop.txt")).unwrap();
        std::fs::write(dir.join("sub/added.txt"), "a\nb\nc\nd\n").unwrap();
        std::fs::write(dir.join("image.bin"), b"\x00\x01\x02\x03\x89PNG\r\n\x1a\n").unwrap();
        git_ok(dir, &["add", "-A"]).unwrap();
        git_ok(dir, &["commit", "-q", "-m", "second"]).unwrap();
        let c2 = git_ok(dir, &["rev-parse", "HEAD"]).unwrap();
        let c2 = c2.trim().to_string();

        let expected = vec![
            DiffFileStat {
                path: "drop.txt".into(),
                added: 0,
                deleted: 2,
                binary: false,
            },
            DiffFileStat {
                path: "image.bin".into(),
                added: 0,
                deleted: 0,
                binary: true,
            },
            DiffFileStat {
                path: "keep.txt".into(),
                added: 2,
                deleted: 1,
                binary: false,
            },
            DiffFileStat {
                path: "sub/added.txt".into(),
                added: 4,
                deleted: 0,
                binary: false,
            },
        ];

        // Range diff from subdirectory resolves repo toplevel.
        assert_eq!(
            diff_stats(&dir.join("sub"), &c2, Some(&c1)).unwrap(),
            expected
        );
        // Single-commit diff matches when parent is c1.
        assert_eq!(diff_stats(dir, &c2, None).unwrap(), expected);
    }

    #[test]
    fn diff_stats_rejects_invalid_sha() {
        let repo = temp_repo("diff-stats-invalid");
        let dir = &repo.0;

        assert!(diff_stats(dir, "--stat", None).is_err());
        assert!(diff_stats(dir, "abc", None).is_err());
        assert!(diff_stats(dir, "HEAD~1", None).is_err());
        assert!(diff_stats(dir, "deadbeef", Some("--no-index")).is_err());
        assert!(diff_stats(dir, "deadbeef", Some("bad")).is_err());
    }
}

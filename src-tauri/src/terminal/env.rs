//! PATH augmentation for child processes (macOS GUI apps start with a minimal PATH).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const AGY_BINARY_NAME: &str = if cfg!(windows) { "agy.exe" } else { "agy" };

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"))
}

/// The user's login-shell PATH, computed once (`$SHELL -lc 'echo $PATH'`).
fn login_shell_path() -> Option<String> {
    static CACHE: OnceLock<Option<String>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
            let out = std::process::Command::new(shell)
                .args(["-lc", "echo $PATH"])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
                .ok()?;
            let text = String::from_utf8_lossy(&out.stdout);
            let line = text.lines().last()?.trim().to_string();
            (!line.is_empty()).then_some(line)
        })
        .clone()
}

/// Merge PATH lists left-to-right, dropping empty and duplicate entries.
pub fn merge_paths<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    let mut seen = Vec::<&str>::new();
    for part in parts {
        for entry in part.split(':') {
            if !entry.is_empty() && !seen.contains(&entry) {
                seen.push(entry);
            }
        }
    }
    seen.join(":")
}

/// `~/.local/bin`, `~/.bun/bin`, Homebrew and `/usr/local/bin` prepended to the
/// login-shell PATH and the current process PATH.
pub fn augmented_path() -> String {
    let h = home();
    let extra = [
        h.join(".local/bin"),
        h.join(".bun/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]
    .iter()
    .map(|p| p.to_string_lossy().to_string())
    .collect::<Vec<_>>()
    .join(":");
    let login = login_shell_path().unwrap_or_default();
    let current = std::env::var("PATH").unwrap_or_default();
    merge_paths([
        extra.as_str(),
        login.as_str(),
        current.as_str(),
        "/usr/bin:/bin:/usr/sbin:/sbin",
    ])
}

/// Discover a system-installed `agy` binary on `path_env` or `~/.local/bin`.
pub fn find_agy_on_system(path_env: &str) -> Option<String> {
    find_agy_binary(
        path_env,
        dirs::home_dir().map(|home| home.join(".local/bin")),
    )
}

/// Prefer an installed agy without replacing the user's OMP override.
pub fn resolve_agy_binary(path_env: &str) -> Option<String> {
    if std::env::var_os("PI_AGY_PATH").is_some_and(|value| !value.is_empty()) {
        return None;
    }
    find_agy_on_system(path_env)
}

fn find_agy_binary(path_env: &str, fallback_dir: Option<PathBuf>) -> Option<String> {
    std::env::split_paths(path_env)
        .chain(fallback_dir)
        .find_map(|dir| {
            let path = dir.join(AGY_BINARY_NAME);
            let metadata = path.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if metadata.permissions().mode() & 0o111 == 0 {
                    return None;
                }
            }
            std::path::absolute(path)
                .ok()?
                .into_os_string()
                .into_string()
                .ok()
        })
}

pub fn apply_agy_env(cmd: &mut tokio::process::Command, path_env: &str, use_local_agy: bool) {
    if !use_local_agy {
        return;
    }
    if let Some(path) = resolve_agy_binary(path_env) {
        cmd.env("PI_AGY_PATH", path);
    }
}

/// Locate OMP's managed `agy` binary under `<omp_root>/antigravity-cli/bin`.
pub fn find_managed_agy_binary(managed_dir: &Path) -> Option<String> {
    let install_json = managed_dir.join("install.json");
    if let Ok(raw) = std::fs::read_to_string(&install_json) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(ver) = val.get("version").and_then(|v| v.as_str()) {
                let candidate = managed_dir.join(ver).join(AGY_BINARY_NAME);
                if is_executable_file(&candidate) {
                    return candidate.into_os_string().into_string().ok();
                }
            }
        }
    }
    let entries = std::fs::read_dir(managed_dir).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path().join(AGY_BINARY_NAME);
        if is_executable_file(&candidate) {
            return candidate.into_os_string().into_string().ok();
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

/// Resolve a binary name against the augmented PATH (absolute paths pass through).
pub fn which(bin: &str) -> Option<PathBuf> {
    if bin.contains('/') {
        let p = Path::new(bin);
        return p.is_file().then(|| p.to_path_buf());
    }
    augmented_path()
        .split(':')
        .map(|dir| Path::new(dir).join(bin))
        .find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_dedupes_and_keeps_order() {
        assert_eq!(merge_paths(["/a:/b", "/b::/c", "/a:/d"]), "/a:/b:/c:/d");
    }

    #[test]
    fn apply_agy_env_only_sets_path_when_local_agy_is_enabled() {
        const CHILD: &str = "VECWAY_TEST_APPLY_AGY_ENV_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "terminal::env::tests::apply_agy_env_only_sets_path_when_local_agy_is_enabled",
                ])
                .env(CHILD, "1")
                .env_remove("PI_AGY_PATH")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "child test failed:\n{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }

        let root = std::env::temp_dir().join(format!("vecway-agy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let binary = root.join(AGY_BINARY_NAME);
        std::fs::write(&binary, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let mut disabled = tokio::process::Command::new("unused");
        let mut enabled = tokio::process::Command::new("unused");
        apply_agy_env(&mut disabled, root.to_str().unwrap(), false);
        apply_agy_env(&mut enabled, root.to_str().unwrap(), true);
        let disabled_path = disabled
            .as_std()
            .get_envs()
            .find(|(key, _)| *key == "PI_AGY_PATH");
        let enabled_path = enabled
            .as_std()
            .get_envs()
            .find(|(key, _)| *key == "PI_AGY_PATH");
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(disabled_path, None);
        assert_eq!(
            enabled_path.and_then(|(_, value)| value),
            Some(binary.as_os_str())
        );
    }

    #[test]
    fn resolve_agy_binary_prefers_executable_on_path_over_home_fallback() {
        let root = std::env::temp_dir().join(format!("vecway-agy-{}", uuid::Uuid::new_v4()));
        let directory_candidate = root.join("directory");
        let non_executable = root.join("non-executable");
        let path_bin = root.join("bin");
        let home_bin = root.join(".local/bin");
        std::fs::create_dir_all(directory_candidate.join(AGY_BINARY_NAME)).unwrap();
        for dir in [&non_executable, &path_bin, &home_bin] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join(AGY_BINARY_NAME), "").unwrap();
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for dir in [&path_bin, &home_bin] {
                std::fs::set_permissions(
                    dir.join(AGY_BINARY_NAME),
                    std::fs::Permissions::from_mode(0o755),
                )
                .unwrap();
            }
            std::fs::set_permissions(
                non_executable.join(AGY_BINARY_NAME),
                std::fs::Permissions::from_mode(0o644),
            )
            .unwrap();
        }
        let mut dirs = vec![directory_candidate];
        #[cfg(unix)]
        dirs.push(non_executable);
        let missing_path = std::env::join_paths(&dirs).unwrap();
        dirs.push(path_bin.clone());
        let path = std::env::join_paths(&dirs).unwrap();
        let preferred = find_agy_binary(path.to_str().unwrap(), Some(home_bin.clone()));
        let fallback = find_agy_binary(missing_path.to_str().unwrap(), Some(home_bin.clone()));
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(
            preferred.as_deref(),
            path_bin.join(AGY_BINARY_NAME).to_str()
        );
        assert_eq!(fallback.as_deref(), home_bin.join(AGY_BINARY_NAME).to_str());
    }

    #[test]
    fn augmented_contains_system_dirs() {
        let p = augmented_path();
        assert!(p.split(':').any(|e| e == "/usr/bin"));
        assert!(p.contains(".local/bin"));
        assert!(which("sh").is_some());
        assert!(which("definitely-not-a-binary-xyz").is_none());
    }

    #[test]
    fn find_managed_agy_binary_reads_install_json_and_falls_back_to_subdir() {
        let root =
            std::env::temp_dir().join(format!("vecway-managed-agy-{}", uuid::Uuid::new_v4()));
        let v1_dir = root.join("1.5.20");
        std::fs::create_dir_all(&v1_dir).unwrap();
        let v1_bin = v1_dir.join(AGY_BINARY_NAME);
        std::fs::write(&v1_bin, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&v1_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(find_managed_agy_binary(&root).as_deref(), v1_bin.to_str());

        let v2_dir = root.join("1.5.21");
        std::fs::create_dir_all(&v2_dir).unwrap();
        let v2_bin = v2_dir.join(AGY_BINARY_NAME);
        std::fs::write(&v2_bin, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&v2_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::write(root.join("install.json"), "{\"version\":\"1.5.21\"}").unwrap();
        assert_eq!(find_managed_agy_binary(&root).as_deref(), v2_bin.to_str());
        std::fs::remove_dir_all(root).unwrap();
    }
}

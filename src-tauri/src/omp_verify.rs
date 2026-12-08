//! Two-gate OMP update compatibility verification:
//! - Gate 1 (`omp_update_preflight`): GitHub source diff check between current and target versions.
//! - Gate 2 (`omp_engine_selftest`): Fast offline zero-token engine compatibility self-test,
//!   plus binary backup / atomic restore helpers used by `omp_update_run`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use crate::contracts::{
    OmpPreflightReport, OmpSelfTestCheck, OmpSelfTestReport, OmpTouchedArea, TranscriptKind,
};
use crate::state::AppState;

const GITHUB_OWNER_REPO: &str = "can1357/oh-my-pi";
const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(10);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const RPC_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(8);
const GRACEFUL_EXIT: Duration = Duration::from_millis(300);
const MAX_STDERR_BYTES: usize = 32 * 1024;

#[derive(Debug, Deserialize)]
struct GitHubCompareResponse {
    #[serde(default)]
    files: Vec<GitHubCompareFile>,
}

#[derive(Debug, Deserialize)]
struct GitHubCompareFile {
    filename: String,
}

struct ContractAreaRule {
    area: &'static str,
    label: &'static str,
    matches: fn(&str) -> bool,
}

const CONTRACT_AREAS: &[ContractAreaRule] = &[
    ContractAreaRule {
        area: "rpc",
        label: "RPC 通信协议",
        matches: |p| {
            p.starts_with("rpc/")
                || p.contains("/rpc")
                || p.contains("rpc-ui")
                || p.contains("event-controller")
                || p.contains("frame")
        },
    },
    ContractAreaRule {
        area: "session",
        label: "会话记录格式",
        matches: |p| {
            p.contains("session-manager")
                || p.contains("session/")
                || p.contains("transcript")
                || p.contains("jsonl")
        },
    },
    ContractAreaRule {
        area: "tools",
        label: "工具输出与过滤字段",
        matches: |p| {
            p.starts_with("tools/")
                || p.contains("/tools/")
                || p.contains("tool-result")
                || p.contains("tool_result")
        },
    },
    ContractAreaRule {
        area: "extensions",
        label: "扩展与插件加载",
        matches: |p| {
            p.contains("extensibility/") || p.contains("/extension") || p.starts_with("extension")
        },
    },
    ContractAreaRule {
        area: "subagents",
        label: "子代理与任务调度",
        matches: |p| p.contains("subagent") || p.contains("tools/task"),
    },
    ContractAreaRule {
        area: "models",
        label: "模型与配置解析",
        matches: |p| {
            p.contains("models")
                || p.contains("config")
                || p.contains("provider")
                || p.contains("auth")
        },
    },
];

/// Strips leading `omp/` and `v` prefixes (and any trailing build metadata token).
pub fn normalize_version(raw: &str) -> String {
    let mut s = raw.split_whitespace().next().unwrap_or_default().trim();
    loop {
        if let Some(rest) = s.strip_prefix("omp/").or_else(|| s.strip_prefix("OMP/")) {
            s = rest;
        } else if let Some(rest) = s.strip_prefix('v').or_else(|| s.strip_prefix('V')) {
            s = rest;
        } else {
            break;
        }
    }
    s.to_string()
}

/// Groups changed GitHub file paths into Vecway-critical OMP contract areas.
pub fn classify_changed_files(files: &[String]) -> Vec<OmpTouchedArea> {
    let normalized: Vec<(&String, String)> = files
        .iter()
        .map(|f| (f, f.replace('\\', "/").to_ascii_lowercase()))
        .collect();

    let mut out = Vec::new();
    for rule in CONTRACT_AREAS {
        let mut matched = Vec::new();
        for (orig, lower) in &normalized {
            if (rule.matches)(lower) && !matched.iter().any(|existing| existing == *orig) {
                matched.push((*orig).clone());
            }
        }
        if !matched.is_empty() {
            out.push(OmpTouchedArea {
                area: rule.area.to_string(),
                label: rule.label.to_string(),
                files: matched,
            });
        }
    }
    out
}

fn unreachable_preflight(
    current_version: String,
    target_version: String,
    compare_url: String,
    note: impl Into<String>,
) -> OmpPreflightReport {
    OmpPreflightReport {
        status: "unreachable".to_string(),
        current_version,
        target_version,
        compare_url,
        total_changed_files: 0,
        touched_areas: Vec::new(),
        note: Some(note.into()),
    }
}

async fn fetch_compare(
    client: &reqwest::Client,
    from_ref: &str,
    to_ref: &str,
) -> Result<reqwest::Response, reqwest::Error> {
    let url =
        format!("https://api.github.com/repos/{GITHUB_OWNER_REPO}/compare/{from_ref}...{to_ref}");
    client
        .get(&url)
        .header(reqwest::header::USER_AGENT, "vecway")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
}

/// Gate 1: Compare source changes between `current_version` and `target_version` on GitHub.
/// Never fails the invoke on network/rate-limit errors; degrades cleanly to `status: "unreachable"`.
#[tauri::command]
pub async fn omp_update_preflight(
    current_version: String,
    target_version: String,
) -> Result<OmpPreflightReport, String> {
    let from = normalize_version(&current_version);
    let to = normalize_version(&target_version);
    let mut compare_url = format!("https://github.com/{GITHUB_OWNER_REPO}/compare/v{from}...v{to}");

    if from.is_empty() || to.is_empty() {
        return Ok(unreachable_preflight(
            from,
            to,
            compare_url,
            "当前或目标版本号缺失，无法拉取源码变更对比；更新后仍将自动执行引擎自检",
        ));
    }

    let client = match reqwest::Client::builder()
        .timeout(PREFLIGHT_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            return Ok(unreachable_preflight(
                from,
                to,
                compare_url,
                format!("HTTP 客户端初始化失败（{err}）；更新后仍将自动执行引擎自检"),
            ));
        }
    };

    let v_from = format!("v{from}");
    let v_to = format!("v{to}");
    let mut resp = match fetch_compare(&client, &v_from, &v_to).await {
        Ok(r) => r,
        Err(_) => {
            return Ok(unreachable_preflight(
                from,
                to,
                compare_url,
                "无法连接 GitHub 获取源码变更（离线或网络超时）；更新后仍将自动执行引擎自检",
            ));
        }
    };

    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        match fetch_compare(&client, &from, &to).await {
            Ok(fallback_resp) => {
                if fallback_resp.status().is_success() {
                    compare_url =
                        format!("https://github.com/{GITHUB_OWNER_REPO}/compare/{from}...{to}");
                }
                resp = fallback_resp;
            }
            Err(_) => {
                return Ok(unreachable_preflight(
                    from,
                    to,
                    compare_url,
                    "无法连接 GitHub 获取源码变更（离线或网络超时）；更新后仍将自动执行引擎自检",
                ));
            }
        }
    }

    let status = resp.status();
    if !status.is_success() {
        let note = match status {
            reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => {
                "GitHub API 速率限制，暂无法拉取源码变更；更新后仍将自动执行引擎自检".to_string()
            }
            reqwest::StatusCode::NOT_FOUND => {
                "GitHub 仓库中未找到对应版本标签，无法对比源码变更；更新后仍将自动执行引擎自检"
                    .to_string()
            }
            _ => format!(
                "GitHub API 返回 HTTP {}，暂无法拉取源码变更；更新后仍将自动执行引擎自检",
                status.as_u16()
            ),
        };
        return Ok(unreachable_preflight(from, to, compare_url, note));
    }

    let payload = match resp.json::<GitHubCompareResponse>().await {
        Ok(p) => p,
        Err(_) => {
            return Ok(unreachable_preflight(
                from,
                to,
                compare_url,
                "GitHub 对比响应解析失败；更新后仍将自动执行引擎自检",
            ));
        }
    };

    let filenames: Vec<String> = payload.files.into_iter().map(|f| f.filename).collect();
    let total_changed_files = filenames.len() as u32;
    let touched_areas = classify_changed_files(&filenames);
    let report_status = if touched_areas.is_empty() {
        "safe"
    } else {
        "review"
    }
    .to_string();
    let note = (total_changed_files >= 300)
        .then(|| "变更文件数达到 GitHub API 单页上限（300），可点击链接查看完整对比".to_string());

    Ok(OmpPreflightReport {
        status: report_status,
        current_version: from,
        target_version: to,
        compare_url,
        total_changed_files,
        touched_areas,
        note,
    })
}

/// Aggregates individual check results into an `OmpSelfTestReport`.
pub fn build_selftest_report(
    version: Option<String>,
    duration_ms: u64,
    checks: Vec<OmpSelfTestCheck>,
) -> OmpSelfTestReport {
    let critical_failure = checks.iter().any(|c| !c.passed && c.severity == "critical");
    let passed = checks.iter().all(|c| c.passed);
    OmpSelfTestReport {
        passed,
        critical_failure,
        version,
        duration_ms,
        checks,
    }
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create(prefix: &str) -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).map_err(|e| format!("创建临时目录失败：{e}"))?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(unix)]
struct ProcessGroupGuard {
    pid: Option<u32>,
}

#[cfg(unix)]
impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        if let Some(pid) = self.pid.take() {
            // SAFETY: the group was created by `process_group(0)` for this probe child only;
            // an empty group simply returns ESRCH.
            unsafe {
                libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
}

async fn check_version(
    exe: &Path,
    path_env: &str,
    cwd: &Path,
) -> (OmpSelfTestCheck, Option<String>) {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.current_dir(cwd)
        .arg("--version")
        .env("PATH", path_env)
        .envs(crate::providers::vault::list_env_vars())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                OmpSelfTestCheck {
                    id: "version".to_string(),
                    label: "OMP 版本探测".to_string(),
                    severity: "critical".to_string(),
                    passed: false,
                    detail: Some(format!("无法启动 {}：{e}", exe.display())),
                },
                None,
            );
        }
    };

    let output = match tokio::time::timeout(VERSION_TIMEOUT, child.wait_with_output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(e)) => {
            return (
                OmpSelfTestCheck {
                    id: "version".to_string(),
                    label: "OMP 版本探测".to_string(),
                    severity: "critical".to_string(),
                    passed: false,
                    detail: Some(format!("等待 omp --version 失败：{e}")),
                },
                None,
            );
        }
        Err(_) => {
            return (
                OmpSelfTestCheck {
                    id: "version".to_string(),
                    label: "OMP 版本探测".to_string(),
                    severity: "critical".to_string(),
                    passed: false,
                    detail: Some(format!(
                        "omp --version 超时（{} 秒）",
                        VERSION_TIMEOUT.as_secs()
                    )),
                },
                None,
            );
        }
    };

    let stdout = crate::git::tm::strip_ansi(&String::from_utf8_lossy(&output.stdout));
    let stderr = crate::git::tm::strip_ansi(&String::from_utf8_lossy(&output.stderr));
    let version = stdout
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string);

    if output.status.success() {
        if let Some(ver) = version {
            return (
                OmpSelfTestCheck {
                    id: "version".to_string(),
                    label: "OMP 版本探测".to_string(),
                    severity: "critical".to_string(),
                    passed: true,
                    detail: Some(ver.clone()),
                },
                Some(ver),
            );
        }
        return (
            OmpSelfTestCheck {
                id: "version".to_string(),
                label: "OMP 版本探测".to_string(),
                severity: "critical".to_string(),
                passed: false,
                detail: Some("omp --version 返回了空输出".to_string()),
            },
            None,
        );
    }

    let reason = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("退出状态：{}", output.status));
    (
        OmpSelfTestCheck {
            id: "version".to_string(),
            label: "OMP 版本探测".to_string(),
            severity: "critical".to_string(),
            passed: false,
            detail: Some(reason),
        },
        None,
    )
}

async fn read_rpc_response<R: tokio::io::AsyncBufRead + Unpin>(
    lines: &mut tokio::io::Lines<R>,
    id: &str,
) -> Result<Value, String> {
    loop {
        let line = lines
            .next_line()
            .await
            .map_err(|e| format!("读取 RPC 输出失败：{e}"))?
            .ok_or_else(|| format!("omp 在响应 {id} 前已退出"))?;
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if frame.get("type").and_then(Value::as_str) == Some("response")
            && frame.get("id").and_then(Value::as_str) == Some(id)
        {
            if frame.get("success").and_then(Value::as_bool) == Some(false) {
                let err = frame
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("命令返回失败");
                return Err(format!("{id} 响应失败：{err}"));
            }
            return Ok(frame);
        }
    }
}

async fn run_rpc_handshake(
    stdin: &mut tokio::process::ChildStdin,
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
) -> Result<String, String> {
    let ready_frame = loop {
        let line = lines
            .next_line()
            .await
            .map_err(|e| format!("读取 RPC 输出失败：{e}"))?
            .ok_or_else(|| "omp 在发出 ready 帧前已退出".to_string())?;
        if let Ok(frame) = serde_json::from_str::<Value>(&line) {
            if frame.get("type").and_then(Value::as_str) == Some("ready") {
                break frame;
            }
        }
    };
    let get_state_req = format!("{}\n", json!({ "type": "get_state", "id": "st1" }));
    stdin
        .write_all(get_state_req.as_bytes())
        .await
        .map_err(|e| format!("发送 get_state 失败：{e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("刷新 get_state 失败：{e}"))?;
    let _state_resp = read_rpc_response(lines, "st1").await?;

    let get_cmds_req = format!(
        "{}\n",
        json!({ "type": "get_available_commands", "id": "st2" })
    );
    stdin
        .write_all(get_cmds_req.as_bytes())
        .await
        .map_err(|e| format!("发送 get_available_commands 失败：{e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("刷新 get_available_commands 失败：{e}"))?;
    let _cmds_resp = read_rpc_response(lines, "st2").await?;

    let proto_note = ready_frame
        .get("supportedProtocolVersions")
        .and_then(Value::as_array)
        .map(|arr| {
            let versions: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_u64().map(|n| format!("v{n}")))
                .collect();
            if versions.is_empty() {
                String::new()
            } else {
                format!("（协议 {}）", versions.join("/"))
            }
        })
        .unwrap_or_default();

    Ok(format!(
        "ready → get_state → get_available_commands 全部通过{proto_note}"
    ))
}

fn find_extension_errors(stderr: &str) -> Vec<String> {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter(|line| {
            let lower = line.to_ascii_lowercase();
            let fatal_js = lower.contains("failed to load extension")
                || lower.contains("cannot find module")
                || lower.contains("syntaxerror")
                || lower.contains("referenceerror");
            let ext_error = (lower.contains("extension") || lower.contains("plugin"))
                && (lower.contains("error")
                    || lower.contains("failed")
                    || lower.contains("exception"));
            fatal_js || ext_error
        })
        .take(4)
        .map(str::to_string)
        .collect()
}

fn build_extension_probe_check(
    stderr: &str,
    spawned: bool,
    probed_ext_count: usize,
) -> OmpSelfTestCheck {
    if !spawned {
        return OmpSelfTestCheck {
            id: "extension_probe".to_string(),
            label: "内置扩展加载".to_string(),
            severity: "warning".to_string(),
            passed: false,
            detail: Some("OMP 进程未能启动，未能检查扩展加载状态".to_string()),
        };
    }

    let errors = find_extension_errors(stderr);
    if !errors.is_empty() {
        return OmpSelfTestCheck {
            id: "extension_probe".to_string(),
            label: "内置扩展加载".to_string(),
            severity: "warning".to_string(),
            passed: false,
            detail: Some(errors.join("\n")),
        };
    }

    let detail = if probed_ext_count > 0 {
        format!("已探测 {probed_ext_count} 个内置扩展，未发现加载错误")
    } else {
        "未发现扩展加载错误".to_string()
    };
    OmpSelfTestCheck {
        id: "extension_probe".to_string(),
        label: "内置扩展加载".to_string(),
        severity: "warning".to_string(),
        passed: true,
        detail: Some(detail),
    }
}

async fn check_rpc_and_extensions(
    exe: &Path,
    path_env: &str,
) -> (OmpSelfTestCheck, OmpSelfTestCheck) {
    let temp_dir = match TempDirGuard::create("vecway-omp-selftest") {
        Ok(d) => d,
        Err(e) => {
            return (
                OmpSelfTestCheck {
                    id: "rpc_handshake".to_string(),
                    label: "RPC 协议握手".to_string(),
                    severity: "critical".to_string(),
                    passed: false,
                    detail: Some(e),
                },
                build_extension_probe_check("", false, 0),
            );
        }
    };

    // Only load read-only bundled extensions that do not write per-session files.
    let mut probed_extensions = Vec::new();
    for ext in [
        crate::paths::privacy_extension_path(),
        crate::paths::plan_extension_path(),
    ] {
        if ext.exists() {
            probed_extensions.push(ext);
        }
    }

    let mut cmd = tokio::process::Command::new(exe);
    cmd.kill_on_drop(true);
    cmd.arg("--mode")
        .arg("rpc-ui")
        .arg("--no-session")
        .arg("--cwd")
        .arg(temp_dir.path())
        .current_dir(temp_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PATH", path_env)
        .envs(crate::providers::vault::list_env_vars());
    for (k, v) in crate::privacy::spawn_env() {
        cmd.env(k, v);
    }
    for ext in &probed_extensions {
        cmd.arg("-e").arg(ext);
    }
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                OmpSelfTestCheck {
                    id: "rpc_handshake".to_string(),
                    label: "RPC 协议握手".to_string(),
                    severity: "critical".to_string(),
                    passed: false,
                    detail: Some(format!("无法启动 omp --mode rpc-ui：{e}")),
                },
                build_extension_probe_check("", false, probed_extensions.len()),
            );
        }
    };

    #[cfg(unix)]
    let pg_guard = ProcessGroupGuard { pid: child.id() };

    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        let _ = child.start_kill();
        let _ = child.wait().await;
        #[cfg(unix)]
        drop(pg_guard);
        return (
            OmpSelfTestCheck {
                id: "rpc_handshake".to_string(),
                label: "RPC 协议握手".to_string(),
                severity: "critical".to_string(),
                passed: false,
                detail: Some("无法连接 omp 的标准输入输出管道".to_string()),
            },
            build_extension_probe_check("", false, probed_extensions.len()),
        );
    };

    let stderr_handle = child.stderr.take().map(|stderr| {
        tokio::spawn(async move {
            let mut buf = Vec::new();
            let _ = stderr
                .take(MAX_STDERR_BYTES as u64)
                .read_to_end(&mut buf)
                .await;
            buf
        })
    });

    let mut lines = BufReader::new(stdout).lines();
    let handshake_res = match tokio::time::timeout(
        RPC_HANDSHAKE_TIMEOUT,
        run_rpc_handshake(&mut stdin, &mut lines),
    )
    .await
    {
        Ok(res) => res,
        Err(_) => Err(format!(
            "RPC 握手超时（{} 秒未收到 ready 或命令响应）",
            RPC_HANDSHAKE_TIMEOUT.as_secs()
        )),
    };

    // Cleanly terminate child and its entire process group on all exit paths.
    drop(stdin);
    if tokio::time::timeout(GRACEFUL_EXIT, child.wait())
        .await
        .is_err()
    {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    #[cfg(unix)]
    drop(pg_guard);

    let stderr_raw = match stderr_handle {
        Some(handle) => tokio::time::timeout(Duration::from_millis(500), handle)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let stderr_clean = crate::git::tm::strip_ansi(&String::from_utf8_lossy(&stderr_raw));

    let rpc_check = match handshake_res {
        Ok(detail) => OmpSelfTestCheck {
            id: "rpc_handshake".to_string(),
            label: "RPC 协议握手".to_string(),
            severity: "critical".to_string(),
            passed: true,
            detail: Some(detail),
        },
        Err(err) => {
            let stderr_snippet = stderr_clean
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .take(3)
                .collect::<Vec<_>>()
                .join(" | ");
            let detail = if stderr_snippet.is_empty() {
                err
            } else {
                format!("{err}（stderr: {stderr_snippet}）")
            };
            OmpSelfTestCheck {
                id: "rpc_handshake".to_string(),
                label: "RPC 协议握手".to_string(),
                severity: "critical".to_string(),
                passed: false,
                detail: Some(detail),
            }
        }
    };

    let ext_check = build_extension_probe_check(&stderr_clean, true, probed_extensions.len());
    (rpc_check, ext_check)
}

/// Verifies Vecway's transcript parser handles canonical OMP toolCall + toolResult JSON entries.
pub fn check_transcript_contract() -> OmpSelfTestCheck {
    let assistant_entry = json!({
        "type": "message",
        "id": "probe-a1",
        "parentId": null,
        "timestamp": "2026-01-01T00:00:00Z",
        "message": {
            "role": "assistant",
            "content": [
                {
                    "type": "toolCall",
                    "id": "tc_probe_1",
                    "name": "bash",
                    "arguments": { "command": "echo ok" }
                }
            ]
        }
    });
    let tool_result_entry = json!({
        "type": "message",
        "id": "probe-tr1",
        "parentId": "probe-a1",
        "timestamp": "2026-01-01T00:00:01Z",
        "message": {
            "role": "toolResult",
            "toolCallId": "tc_probe_1",
            "toolName": "bash",
            "isError": false,
            "content": [{ "type": "text", "text": "ok" }]
        }
    });

    let assistant_ok =
        crate::catalog::transcript::normalize_entry(&assistant_entry).is_some_and(|item| {
            item.kind == TranscriptKind::Assistant
                && item.tool_calls.len() == 1
                && item.tool_calls[0].id == "tc_probe_1"
                && item.tool_calls[0].name == "bash"
        });
    let result_ok =
        crate::catalog::transcript::normalize_entry(&tool_result_entry).is_some_and(|item| {
            item.kind == TranscriptKind::ToolResult
                && item.tool_result.as_ref().is_some_and(|tr| {
                    tr.tool_call_id == "tc_probe_1"
                        && tr.tool_name == "bash"
                        && !tr.is_error
                        && (!tr.text.is_empty() || tr.body_omitted)
                })
        });

    if assistant_ok && result_ok {
        OmpSelfTestCheck {
            id: "transcript_contract".to_string(),
            label: "会话记录解析契约".to_string(),
            severity: "warning".to_string(),
            passed: true,
            detail: Some("toolCall / toolResult 标准结构解析正常".to_string()),
        }
    } else {
        OmpSelfTestCheck {
            id: "transcript_contract".to_string(),
            label: "会话记录解析契约".to_string(),
            severity: "warning".to_string(),
            passed: false,
            detail: Some(format!(
                "normalize_entry 契约校验异常（assistant={assistant_ok}, toolResult={result_ok}）"
            )),
        }
    }
}

/// Runs the fast offline zero-token OMP engine compatibility self-test.
pub async fn run_engine_selftest(state: &AppState) -> OmpSelfTestReport {
    let started = Instant::now();
    let (exe, path_env) = crate::settings::omp_exe(state);
    let neutral = crate::settings::neutral_cwd().unwrap_or_else(|_| std::env::temp_dir());

    let (version_check, version) = check_version(&exe, &path_env, &neutral).await;
    let (rpc_check, ext_check) = check_rpc_and_extensions(&exe, &path_env).await;
    let transcript_check = check_transcript_contract();

    build_selftest_report(
        version,
        started.elapsed().as_millis() as u64,
        vec![version_check, rpc_check, ext_check, transcript_check],
    )
}

/// Gate 2: Reusable offline zero-token OMP engine compatibility self-test command.
#[tauri::command]
pub async fn omp_engine_selftest(
    state: tauri::State<'_, AppState>,
) -> Result<OmpSelfTestReport, String> {
    Ok(run_engine_selftest(&state).await)
}

/// Lightweight O(1) file metadata fingerprint used to detect whether an executable changed on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileFingerprint {
    pub len: u64,
    pub modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    pub ino: u64,
}

/// Reads `symlink_metadata` for `path` without following symlinks.
pub fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };
    Some(FileFingerprint {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        ino,
    })
}

/// Outcome of attempting to back up the configured OMP executable prior to `omp update`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OmpBackupOutcome {
    /// Standalone regular executable copied directly to `<target_path>.vecway-backup`.
    BackedUp {
        target_path: PathBuf,
        backup_path: PathBuf,
        before_fingerprint: Option<FileFingerprint>,
    },
    /// Symlink or package-manager managed launcher (e.g. npm / bun / Homebrew): single-file
    /// backup cannot roll back managed package files.
    ManagedInstall {
        target_path: PathBuf,
        reason: String,
    },
    /// Backup could not be created (missing file, non-executable, unwritable parent dir, etc.).
    Unavailable { reason: String },
}

fn is_managed_package_path(path: &Path) -> bool {
    let normalized = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    normalized.contains("/node_modules/") || normalized.contains("/.bun/install/")
}

/// Inspects `bin_path` via `symlink_metadata` and backs up standalone regular executables to
/// `<bin_path>.vecway-backup`. Refuses to fake single-file backups for symlinks or managed
/// package-manager installs (`npm` / `bun` / Homebrew).
pub fn prepare_omp_backup(bin_path: &Path) -> OmpBackupOutcome {
    let meta = match std::fs::symlink_metadata(bin_path) {
        Ok(m) => m,
        Err(err) => {
            return OmpBackupOutcome::Unavailable {
                reason: format!(
                    "无法读取 OMP 可执行文件信息（{}）：{err}",
                    bin_path.display()
                ),
            };
        }
    };

    if meta.file_type().is_symlink() || is_managed_package_path(bin_path) {
        return OmpBackupOutcome::ManagedInstall {
            target_path: bin_path.to_path_buf(),
            reason: "当前 OMP 为符号链接或包管理器托管安装（如 npm / bun / Homebrew），单文件复制无法回滚包目录，请通过对应包管理器（npm / bun）手动降级。".to_string(),
        };
    }

    if !meta.is_file() {
        return OmpBackupOutcome::Unavailable {
            reason: format!("OMP 路径不是常规文件：{}", bin_path.display()),
        };
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return OmpBackupOutcome::Unavailable {
                reason: format!("OMP 文件缺少可执行权限：{}", bin_path.display()),
            };
        }
    }

    let mut backup_os = bin_path.as_os_str().to_os_string();
    backup_os.push(".vecway-backup");
    let backup_path = PathBuf::from(backup_os);

    if let Err(err) = std::fs::copy(bin_path, &backup_path) {
        tracing::warn!(
            target = %bin_path.display(),
            backup = %backup_path.display(),
            %err,
            "omp_verify: failed to create binary backup"
        );
        return OmpBackupOutcome::Unavailable {
            reason: format!("创建备份文件失败（{}）：{err}", backup_path.display()),
        };
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&backup_path, std::fs::Permissions::from_mode(0o755));
    }

    OmpBackupOutcome::BackedUp {
        target_path: bin_path.to_path_buf(),
        backup_path,
        before_fingerprint: file_fingerprint(bin_path),
    }
}

/// Atomically restores `backup_path` over `target_path` (with `0o755` permissions on Unix).
/// Leaves `backup_path` intact on disk so callers only delete it via `cleanup_omp_backup` after
/// verifying the restored binary actually runs.
pub fn restore_omp_backup(target_path: &Path, backup_path: &Path) -> Result<(), String> {
    if !backup_path.is_file() {
        return Err(format!("备份文件不存在：{}", backup_path.display()));
    }

    let mut tmp_os = target_path.as_os_str().to_os_string();
    tmp_os.push(".vecway-restore-tmp");
    let tmp_path = PathBuf::from(tmp_os);

    std::fs::copy(backup_path, &tmp_path).map_err(|e| format!("复制备份文件失败：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) =
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o755))
        {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("设置恢复文件权限失败：{err}"));
        }
    }

    #[cfg(windows)]
    if target_path.exists() {
        let _ = std::fs::remove_file(target_path);
    }

    if let Err(err) = std::fs::rename(&tmp_path, target_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("替换 OMP 二进制失败：{err}"));
    }
    Ok(())
}

/// Returns `true` only when the post-rollback `omp --version` probe succeeds and confirms the
/// configured launcher now resolves back to `version_before` (or away from `broken_version`).
pub fn is_rollback_verified(
    version_before: Option<&str>,
    broken_version: Option<&str>,
    version_after: Option<&str>,
) -> bool {
    let Some(after_raw) = version_after else {
        return false;
    };
    let after = normalize_version(after_raw);
    if after.is_empty() {
        return false;
    }
    if let Some(before_raw) = version_before {
        let before = normalize_version(before_raw);
        if !before.is_empty() {
            return after == before;
        }
    }
    if let Some(broken_raw) = broken_version {
        let broken = normalize_version(broken_raw);
        if !broken.is_empty() {
            return after != broken;
        }
    }
    true
}

/// Returns `true` only when the pre-update standalone executable is untouched on disk and still
/// responds with its pre-update version.
pub fn is_binary_still_working(
    before_fingerprint: Option<&FileFingerprint>,
    target_path: &Path,
    version_before: Option<&str>,
    version_after: Option<&str>,
) -> bool {
    let untouched = before_fingerprint.is_some()
        && file_fingerprint(target_path).as_ref() == before_fingerprint;
    untouched && is_rollback_verified(version_before, None, version_after)
}

/// Removes the backup file if present.
pub fn cleanup_omp_backup(backup_path: &Path) {
    let _ = std::fs::remove_file(backup_path);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_version_strips_prefixes_and_metadata() {
        assert_eq!(normalize_version("omp/18.8.5"), "18.8.5");
        assert_eq!(normalize_version("v18.9.0"), "18.9.0");
        assert_eq!(normalize_version("omp/v18.9.0 (darwin-arm64)"), "18.9.0");
        assert_eq!(normalize_version("  18.8.5  "), "18.8.5");
        assert_eq!(normalize_version(""), "");
    }

    #[test]
    fn classify_changed_files_safe_when_no_critical_paths() {
        let files = vec![
            "README.md".to_string(),
            "docs/getting-started.md".to_string(),
            "packages/coding-agent/src/ui/theme.ts".to_string(),
            "CHANGELOG.md".to_string(),
        ];
        assert!(classify_changed_files(&files).is_empty());
    }

    #[test]
    fn classify_changed_files_groups_critical_areas() {
        let files = vec![
            "packages/coding-agent/src/modes/rpc/rpc-mode.ts".to_string(),
            "packages/coding-agent/src/modes/rpc/frame-codec.ts".to_string(),
            "packages/coding-agent/src/tools/bash.ts".to_string(),
            "packages/coding-agent/src/tools/task.ts".to_string(),
            "packages/coding-agent/src/extensibility/loader.ts".to_string(),
            "packages/coding-agent/src/session/session-manager.ts".to_string(),
            "packages/coding-agent/src/config/models.ts".to_string(),
            "README.md".to_string(),
        ];

        let areas = classify_changed_files(&files);
        let area_ids: Vec<&str> = areas.iter().map(|a| a.area.as_str()).collect();
        assert_eq!(
            area_ids,
            vec![
                "rpc",
                "session",
                "tools",
                "extensions",
                "subagents",
                "models"
            ]
        );

        let rpc = areas.iter().find(|a| a.area == "rpc").unwrap();
        assert_eq!(rpc.files.len(), 2);
        let tools = areas.iter().find(|a| a.area == "tools").unwrap();
        assert_eq!(tools.files.len(), 2);
        let ext = areas.iter().find(|a| a.area == "extensions").unwrap();
        assert_eq!(
            ext.files,
            vec!["packages/coding-agent/src/extensibility/loader.ts"]
        );
        let subagents = areas.iter().find(|a| a.area == "subagents").unwrap();
        assert_eq!(
            subagents.files,
            vec!["packages/coding-agent/src/tools/task.ts"]
        );
    }

    #[test]
    fn standalone_backup_restore_retains_backup_until_cleanup() {
        let dir = TempDirGuard::create("vecway-omp-backup-test").unwrap();
        let standalone_bin = dir.path().join("omp");
        std::fs::write(&standalone_bin, b"#!/bin/sh\necho 18.8.5\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&standalone_bin, std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }

        let (target_path, backup, before_fp) = match prepare_omp_backup(&standalone_bin) {
            OmpBackupOutcome::BackedUp {
                target_path,
                backup_path,
                before_fingerprint,
            } => (target_path, backup_path, before_fingerprint),
            other => panic!("expected BackedUp, got {other:?}"),
        };
        assert_eq!(target_path, standalone_bin);
        assert!(backup.is_file());
        assert!(backup.to_string_lossy().ends_with(".vecway-backup"));
        assert!(is_binary_still_working(
            before_fp.as_ref(),
            &standalone_bin,
            Some("18.8.5"),
            Some("18.8.5"),
        ));

        // Simulate broken upgrade overwriting the standalone binary.
        std::fs::write(&standalone_bin, b"#!/bin/sh\necho 18.9.0-broken\n").unwrap();
        assert!(!is_binary_still_working(
            before_fp.as_ref(),
            &standalone_bin,
            Some("18.8.5"),
            Some("18.9.0-broken"),
        ));

        // Restore original binary: backup file MUST remain on disk until verified + cleaned up.
        restore_omp_backup(&target_path, &backup).expect("restore should succeed");
        assert!(
            backup.is_file(),
            "backup must be retained until caller verifies rollback"
        );
        assert_eq!(
            std::fs::read(&standalone_bin).unwrap(),
            b"#!/bin/sh\necho 18.8.5\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&standalone_bin)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o755);
        }

        // Cleanup removes backup once rollback is verified.
        cleanup_omp_backup(&backup);
        assert!(!backup.exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_launcher_is_classified_as_managed_install_without_backup() {
        let dir = TempDirGuard::create("vecway-omp-symlink-test").unwrap();
        let target = dir.path().join("omp-real");
        std::fs::write(&target, b"#!/bin/sh\necho 18.8.5\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();

        let link = dir.path().join("omp");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        match prepare_omp_backup(&link) {
            OmpBackupOutcome::ManagedInstall {
                target_path,
                reason,
            } => {
                assert_eq!(target_path, link);
                assert!(reason.contains("npm") || reason.contains("bun"));
            }
            other => panic!("expected ManagedInstall for symlink, got {other:?}"),
        }
        assert!(!dir.path().join("omp.vecway-backup").exists());
        assert!(!dir.path().join("omp-real.vecway-backup").exists());
    }

    #[test]
    fn rollback_verification_requires_confirmed_launcher_version() {
        // Confirmed return to pre-update version.
        assert!(is_rollback_verified(
            Some("omp/18.8.5"),
            Some("18.9.0"),
            Some("18.8.5"),
        ));
        // Launcher still reports the broken version -> NOT verified.
        assert!(!is_rollback_verified(
            Some("18.8.5"),
            Some("18.9.0"),
            Some("18.9.0"),
        ));
        // Binary fails to run `--version` after restore -> NOT verified.
        assert!(!is_rollback_verified(Some("18.8.5"), Some("18.9.0"), None,));
        // When pre-update version was unknown, changing away from broken version verifies recovery.
        assert!(is_rollback_verified(None, Some("18.9.0"), Some("18.8.5"),));
        assert!(!is_rollback_verified(None, Some("18.9.0"), Some("18.9.0"),));
    }

    #[test]
    fn selftest_report_critical_vs_warning_aggregation() {
        let all_ok = build_selftest_report(
            Some("18.9.0".into()),
            42,
            vec![
                OmpSelfTestCheck {
                    id: "version".into(),
                    label: "OMP 版本探测".into(),
                    severity: "critical".into(),
                    passed: true,
                    detail: Some("18.9.0".into()),
                },
                OmpSelfTestCheck {
                    id: "extension_probe".into(),
                    label: "内置扩展加载".into(),
                    severity: "warning".into(),
                    passed: true,
                    detail: None,
                },
            ],
        );
        assert!(all_ok.passed);
        assert!(!all_ok.critical_failure);

        let warn_only = build_selftest_report(
            Some("18.9.0".into()),
            55,
            vec![
                OmpSelfTestCheck {
                    id: "version".into(),
                    label: "OMP 版本探测".into(),
                    severity: "critical".into(),
                    passed: true,
                    detail: None,
                },
                OmpSelfTestCheck {
                    id: "extension_probe".into(),
                    label: "内置扩展加载".into(),
                    severity: "warning".into(),
                    passed: false,
                    detail: Some("minor extension warning".into()),
                },
            ],
        );
        assert!(!warn_only.passed);
        assert!(!warn_only.critical_failure);

        let critical_fail = build_selftest_report(
            None,
            100,
            vec![
                OmpSelfTestCheck {
                    id: "rpc_handshake".into(),
                    label: "RPC 协议握手".into(),
                    severity: "critical".into(),
                    passed: false,
                    detail: Some("timeout".into()),
                },
                OmpSelfTestCheck {
                    id: "transcript_contract".into(),
                    label: "会话记录解析契约".into(),
                    severity: "warning".into(),
                    passed: true,
                    detail: None,
                },
            ],
        );
        assert!(!critical_fail.passed);
        assert!(critical_fail.critical_failure);
    }

    #[test]
    fn extension_stderr_detection_filters_fatal_lines() {
        let clean = build_extension_probe_check("DeprecationWarning: minor note\n", true, 2);
        assert!(clean.passed);

        let broken = build_extension_probe_check(
            "Error: Failed to load extension /tmp/privacy.ts: Cannot find module 'foo'\n",
            true,
            2,
        );
        assert!(!broken.passed);
        assert!(broken.detail.unwrap().contains("Failed to load extension"));
    }

    #[test]
    fn transcript_contract_check_passes() {
        let check = check_transcript_contract();
        assert!(check.passed);
        assert_eq!(check.severity, "warning");
    }
}

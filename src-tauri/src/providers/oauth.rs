//! [providers] OAuth and RPC login process manager.
//! Drives `omp --mode rpc` to execute graphical/browser login flows (e.g. OpenAI Codex OAuth,
//! API key prompts, extension UI requests).
//!
//! Concurrency and safety:
//! - Child processes are spawned without secrets or provider environments.
//! - Writing to child stdin is serialized and never holds locks during I/O.
//! - Frame bodies carrying secrets are never logged; only event kinds and provider IDs.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{oneshot, Mutex};

use crate::contracts::OauthUiEvent;

#[derive(Clone, Copy, PartialEq, Eq)]
enum LoginMode {
    Rpc,
    Terminal,
}

struct LoginProc {
    provider_id: String,
    mode: LoginMode,
    stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    child: Arc<Mutex<tokio::process::Child>>,
    cancel_tx: Option<oneshot::Sender<()>>,
    reader: tokio::task::JoinHandle<()>,
}

static ACTIVE: Mutex<Option<LoginProc>> = Mutex::const_new(None);
static LAST: Mutex<Option<OauthUiEvent>> = Mutex::const_new(None);

/// Clean up active process if it matches the target provider.
async fn cleanup_active(target_provider_id: &str) {
    let mut guard = ACTIVE.lock().await;
    if let Some(proc) = &*guard {
        if proc.provider_id == target_provider_id {
            if let Some(proc) = guard.take() {
                let mut child = proc.child.lock().await;
                let _ = child.kill().await;
            }
        }
    }
}

/// Validate that a URL has a permitted HTTP or HTTPS scheme.
pub fn validate_url_scheme(url: &str) -> Result<(), String> {
    let lower = url.trim().to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        Ok(())
    } else {
        Err("仅支持 HTTP/HTTPS 协议".to_string())
    }
}

/// Open a URL in the user's default system browser.
pub fn open_browser_url(url: &str) -> Result<(), String> {
    validate_url_scheme(url)?;
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    #[cfg(target_os = "windows")]
    {
        // No shell: the URL is passed as a single argv entry (cmd's `start` would split on `&`).
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
    }
    Ok(())
}

/// Map an incoming RPC line JSON frame to an `OauthUiEvent`.
/// Pure function for testability.
pub fn map_rpc_frame(val: &serde_json::Value, provider_id: &str) -> Option<OauthUiEvent> {
    let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if msg_type == "extension_ui_request" {
        let method = val.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let req_id = val.get("id").and_then(|v| v.as_str()).map(String::from);
        match method {
            "open_url" => {
                let url = val.get("url").and_then(|v| v.as_str()).map(String::from);
                let launch_url = val
                    .get("launchUrl")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let instructions = val
                    .get("instructions")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                Some(OauthUiEvent {
                    kind: "openUrl".to_string(),
                    provider_id: provider_id.to_string(),
                    url,
                    launch_url,
                    instructions,
                    request_id: req_id,
                    ..Default::default()
                })
            }
            "input" => {
                let title = val.get("title").and_then(|v| v.as_str()).map(String::from);
                let placeholder = val
                    .get("placeholder")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let timeout_ms = val
                    .get("timeout")
                    .or_else(|| val.get("timeoutMs"))
                    .and_then(|v| v.as_u64());
                Some(OauthUiEvent {
                    kind: "needsInput".to_string(),
                    provider_id: provider_id.to_string(),
                    request_id: req_id,
                    title,
                    placeholder,
                    timeout_ms,
                    ..Default::default()
                })
            }
            "notify" => {
                let message = val
                    .get("message")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                Some(OauthUiEvent {
                    kind: "notify".to_string(),
                    provider_id: provider_id.to_string(),
                    request_id: req_id,
                    message,
                    ..Default::default()
                })
            }
            "cancel" => Some(OauthUiEvent {
                kind: "cancelledRequest".to_string(),
                provider_id: provider_id.to_string(),
                request_id: req_id,
                ..Default::default()
            }),
            other => {
                let message = val
                    .get("message")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .or_else(|| serde_json::to_string(val).ok());
                Some(OauthUiEvent {
                    kind: "ui".to_string(),
                    provider_id: provider_id.to_string(),
                    request_id: req_id,
                    method: Some(other.to_string()),
                    message,
                    ..Default::default()
                })
            }
        }
    } else if msg_type == "response" {
        let cmd = val.get("command").and_then(|v| v.as_str()).unwrap_or("");
        let id = val.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if cmd == "login" || id == "login" {
            let success = val
                .get("success")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let error = val.get("error").and_then(|v| v.as_str()).map(String::from);
            Some(OauthUiEvent {
                kind: "completed".to_string(),
                provider_id: provider_id.to_string(),
                ok: Some(success),
                error: if success {
                    None
                } else {
                    error.or_else(|| Some("登录未成功".to_string()))
                },
                ..Default::default()
            })
        } else {
            None
        }
    } else {
        None
    }
}

async fn query_login_providers(
    stdin: &mut (impl tokio::io::AsyncWrite + Unpin),
    stdout: impl tokio::io::AsyncRead + Unpin,
) -> Result<Vec<serde_json::Value>, String> {
    // RPC buffers ordinary commands during startup; ready is informational, not
    // a prerequisite for writing. Correlate the response instead of guessing readiness.
    stdin
        .write_all(b"{\"id\":\"lp\",\"type\":\"get_login_providers\"}\n")
        .await
        .map_err(|e| format!("发送 get_login_providers 命令失败: {e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("刷新标准输入失败: {e}"))?;
    let mut lines = tokio::io::BufReader::new(stdout).lines();
    while let Some(line) = lines
        .next_line()
        .await
        .map_err(|e| format!("读取登录提供方失败: {e}"))?
    {
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if val.get("type").and_then(|v| v.as_str()) != Some("response")
            || val.get("id").and_then(|v| v.as_str()) != Some("lp")
            || val.get("command").and_then(|v| v.as_str()) != Some("get_login_providers")
        {
            continue;
        }
        if val.get("success").and_then(|v| v.as_bool()) != Some(true) {
            return Err(val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("获取登录提供方失败")
                .to_string());
        }
        return val
            .pointer("/data/providers")
            .and_then(|v| v.as_array())
            .cloned()
            .ok_or_else(|| "omp 返回的登录提供方列表格式无效".to_string());
    }
    Err("omp 探测进程在返回登录提供方前已退出".to_string())
}

fn oauth_base_command(binary: &str, use_local_agy: bool) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(if binary.trim().is_empty() {
        "omp"
    } else {
        binary
    });
    cmd.kill_on_drop(true);
    cmd.current_dir(std::env::temp_dir());
    let aug_path = crate::terminal::env::augmented_path();
    cmd.env("PATH", &aug_path);
    cmd.envs(super::vault::list_env_vars());
    crate::terminal::env::apply_agy_env(&mut cmd, &aug_path, use_local_agy);
    cmd.stdin(std::process::Stdio::piped());
    cmd.stdout(std::process::Stdio::piped());
    cmd
}

fn oauth_rpc_command(binary: &str, use_local_agy: bool) -> tokio::process::Command {
    let mut cmd = oauth_base_command(binary, use_local_agy);
    cmd.args([
        "--mode",
        "rpc",
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-rules",
    ]);
    cmd
}

fn oauth_terminal_command(
    binary: &str,
    use_local_agy: bool,
    provider_id: &str,
) -> tokio::process::Command {
    let mut cmd = oauth_base_command(binary, use_local_agy);
    cmd.args(["login", provider_id]);
    cmd
}

/// Providers whose OAuth login requires secret/pasted input unsupported by `omp --mode rpc`
/// (upstream `rpc-mode.ts` rejects `prompt.secret`, e.g. `antigravity-cli`).
fn uses_terminal_login(provider_id: &str) -> bool {
    provider_id == "antigravity-cli"
}

/// Query actual kernel metadata without requiring a configured/credentialed LLM.
pub async fn oauth_login_providers(
    binary: &str,
    use_local_agy: bool,
) -> Result<Vec<serde_json::Value>, String> {
    // The official role resolver tries available models, then the full catalog.
    // @tiny uses the kernel's own small-chat defaults without inventing credentials
    // or coupling this metadata request to a concrete provider/model ID.
    let mut cmd = oauth_rpc_command(binary, use_local_agy);
    cmd.args(["--model", "@tiny"]);
    cmd.stderr(std::process::Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 omp 探测进程失败: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("无法打开子进程标准输入")?;
    let stdout = child.stdout.take().ok_or("无法打开子进程标准输出")?;
    let result = tokio::time::timeout(
        Duration::from_secs(15),
        query_login_providers(&mut stdin, stdout),
    )
    .await
    .unwrap_or_else(|_| Err("读取 get_login_providers 响应超时".to_string()));
    drop(stdin);
    let _ = child.kill().await;
    result
}

/// Start an OAuth / account login flow for a provider.
pub async fn oauth_login_start(
    app: tauri::AppHandle,
    provider_id: String,
    binary: &str,
    use_local_agy: bool,
) -> Result<(), String> {
    let mut active_guard = ACTIVE.lock().await;
    if active_guard.is_some() {
        return Err("已有登录流程进行中".to_string());
    }

    let mode = if uses_terminal_login(&provider_id) {
        LoginMode::Terminal
    } else {
        LoginMode::Rpc
    };
    let mut cmd = match mode {
        LoginMode::Terminal => oauth_terminal_command(binary, use_local_agy, &provider_id),
        LoginMode::Rpc => oauth_rpc_command(binary, use_local_agy),
    };
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 omp 登录进程失败: {e}"))?;
    let stdin = child.stdin.take().ok_or("无法打开子进程标准输入")?;
    let stdout = child.stdout.take().ok_or("无法打开子进程标准输出")?;
    let stderr = child.stderr.take().ok_or("无法打开子进程标准错误")?;

    let started_ev = OauthUiEvent {
        kind: "started".to_string(),
        provider_id: provider_id.clone(),
        ..Default::default()
    };
    *LAST.lock().await = Some(started_ev.clone());
    let _ = app.emit("providers:oauth", &started_ev);

    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    let stdin_arc = Arc::new(Mutex::new(stdin));
    let child_arc = Arc::new(Mutex::new(child));
    // Register the reader while holding ACTIVE so cancel cannot miss a reader
    // that would otherwise start after its process was already cancelled.
    let reader_stdin = Arc::clone(&stdin_arc);
    let reader_child = Arc::clone(&child_arc);
    let pid_clone = provider_id.clone();
    let reader = tokio::spawn(async move {
        reader_task(
            app,
            pid_clone,
            mode,
            ReaderHandles {
                stdout,
                stderr,
                stdin: reader_stdin,
                child: reader_child,
            },
            cancel_rx,
        )
        .await;
    });

    *active_guard = Some(LoginProc {
        provider_id: provider_id.clone(),
        mode,
        stdin: Arc::clone(&stdin_arc),
        child: Arc::clone(&child_arc),
        cancel_tx: Some(cancel_tx),
        reader,
    });
    drop(active_guard);

    Ok(())
}

struct ReaderHandles {
    stdout: tokio::process::ChildStdout,
    stderr: tokio::process::ChildStderr,
    stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    child: Arc<Mutex<tokio::process::Child>>,
}

async fn reader_task(
    app: tauri::AppHandle,
    provider_id: String,
    mode: LoginMode,
    handles: ReaderHandles,
    cancel_rx: oneshot::Receiver<()>,
) {
    let ReaderHandles {
        stdout,
        stderr,
        stdin,
        child,
    } = handles;
    let mut tail = VecDeque::new();
    let result = {
        let capture = capture_stderr_tail(stderr, &mut tail);
        match mode {
            LoginMode::Rpc => {
                let login = run_login(&app, &provider_id, stdout, stdin, cancel_rx);
                tokio::pin!(login, capture);
                tokio::select! {
                    result = &mut login => {
                        if result.is_err() {
                            // Stdout may reach EOF first. Give stderr time to drain,
                            // but don't wait indefinitely if a descendant inherited it.
                            let _ = tokio::time::timeout(Duration::from_millis(100), &mut capture).await;
                        }
                        result.map_err(str::to_string)
                    }
                    _ = &mut capture => login.await.map_err(str::to_string),
                }
            }
            LoginMode::Terminal => {
                let login = run_terminal_login(&app, &provider_id, stdout, child, cancel_rx);
                tokio::pin!(login, capture);
                tokio::select! {
                    result = &mut login => {
                        if result.is_err() {
                            let _ = tokio::time::timeout(Duration::from_millis(100), &mut capture).await;
                        }
                        result
                    }
                    _ = &mut capture => login.await,
                }
            }
        }
    };
    if let Err(error) = result {
        let stderr = String::from_utf8_lossy(tail.make_contiguous());
        let stderr = stderr.trim();
        let ev = OauthUiEvent {
            kind: "completed".to_string(),
            provider_id: provider_id.clone(),
            ok: Some(false),
            error: Some(if stderr.is_empty() {
                error
            } else {
                format!("{error}\n{stderr}")
            }),
            ..Default::default()
        };
        *LAST.lock().await = Some(ev.clone());
        let _ = app.emit("providers:oauth", &ev);
    }
    cleanup_active(&provider_id).await;
}

const STDERR_TAIL_BYTES: usize = 4096;

async fn capture_stderr_tail(mut stderr: impl AsyncRead + Unpin, tail: &mut VecDeque<u8>) {
    let mut chunk = [0; 1024];
    while let Ok(n) = stderr.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        let discard = (tail.len() + n).saturating_sub(STDERR_TAIL_BYTES);
        tail.drain(..discard);
        tail.extend(&chunk[..n]);
    }
}

async fn run_login(
    app: &tauri::AppHandle,
    provider_id: &str,
    stdout: tokio::process::ChildStdout,
    stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    mut cancel_rx: oneshot::Receiver<()>,
) -> Result<(), &'static str> {
    let mut lines = tokio::io::BufReader::new(stdout).lines();

    // Step A: Wait for ready frame
    let ready = tokio::time::timeout(Duration::from_secs(15), async {
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) {
                if val.get("type").and_then(|v| v.as_str()) == Some("ready") {
                    return true;
                }
            }
        }
        false
    })
    .await;
    match ready {
        Ok(true) => {}
        Ok(false) => return Err("omp 登录进程就绪前已退出"),
        Err(_) => return Err("omp 登录服务就绪超时"),
    }

    // Step B: Send login command
    let login_cmd = serde_json::json!({
        "id": "login",
        "type": "login",
        "providerId": provider_id,
    });
    let mut stdin_guard = stdin.lock().await;
    let mut cmd_str = login_cmd.to_string();
    cmd_str.push('\n');
    let write_res = stdin_guard.write_all(cmd_str.as_bytes()).await;
    let flush_res = stdin_guard.flush().await;
    drop(stdin_guard);

    if write_res.is_err() || flush_res.is_err() {
        return Err("发送登录请求失败");
    }

    // Step C: Frame loop
    loop {
        tokio::select! {
            _ = &mut cancel_rx => return Ok(()),
            line_res = lines.next_line() => {
                match line_res {
                    Ok(Some(line)) => {
                        let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) else {
                            continue;
                        };
                        if let Some(ev) = map_rpc_frame(&val, provider_id) {
                            if ev.kind == "openUrl" {
                                if let Some(target) = ev.launch_url.as_deref().or(ev.url.as_deref()) {
                                    let _ = open_browser_url(target);
                                }
                            }
                            let is_completed = ev.kind == "completed";
                            *LAST.lock().await = Some(ev.clone());
                            let _ = app.emit("providers:oauth", &ev);
                            if is_completed {
                                return Ok(());
                            }
                        }
                    }
                    Ok(None) | Err(_) => return Err("登录进程已退出"),
                }
            }
        }
    }
}

/// Incremental parser for `omp login <provider>` stdout output.
struct TerminalLoginParser {
    provider_id: String,
    buf: String,
    prompt_lines: Vec<String>,
    expecting_url: bool,
    pending_url: Option<String>,
    url_emitted: bool,
    prompt_seq: u32,
}

impl TerminalLoginParser {
    fn new(provider_id: String) -> Self {
        Self {
            provider_id,
            buf: String::new(),
            prompt_lines: Vec::new(),
            expecting_url: false,
            pending_url: None,
            url_emitted: false,
            prompt_seq: 0,
        }
    }

    fn flush_pending_url(&mut self, instructions: Option<String>, events: &mut Vec<OauthUiEvent>) {
        if let Some(url) = self.pending_url.take() {
            self.url_emitted = true;
            events.push(OauthUiEvent {
                kind: "openUrl".to_string(),
                provider_id: self.provider_id.clone(),
                url: Some(url),
                instructions,
                ..Default::default()
            });
        }
    }

    fn next_request_id(&mut self, prefix: &str) -> String {
        self.prompt_seq += 1;
        format!("{prefix}-{}", self.prompt_seq)
    }

    fn push(&mut self, chunk: &str) -> Vec<OauthUiEvent> {
        let mut events = Vec::new();
        self.buf.push_str(chunk);

        while let Some(pos) = self.buf.find('\n') {
            let raw_line = self.buf[..pos].trim_end_matches('\r').to_string();
            self.buf.drain(..=pos);
            let trimmed = raw_line.trim();

            if let Some(_url) = self.pending_url.as_ref() {
                if trimmed.is_empty() {
                    self.flush_pending_url(None, &mut events);
                } else if !trimmed.starts_with("Local shortcut") {
                    self.flush_pending_url(Some(trimmed.to_string()), &mut events);
                }
                continue;
            }

            if self.expecting_url {
                if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
                    self.expecting_url = false;
                    self.pending_url = Some(trimmed.to_string());
                    continue;
                }
                if !trimmed.is_empty() {
                    self.expecting_url = false;
                }
            }

            if trimmed == "Open this URL in your browser:" {
                self.prompt_lines.clear();
                self.expecting_url = true;
                continue;
            }

            if trimmed.is_empty() {
                if !self.prompt_lines.is_empty() {
                    self.prompt_lines.push(String::new());
                }
                continue;
            }

            if !self.url_emitted
                && (trimmed.starts_with("⚠")
                    || !self.prompt_lines.is_empty()
                    || trimmed.contains("accept the risk"))
            {
                self.prompt_lines.push(trimmed.to_string());
            } else {
                events.push(OauthUiEvent {
                    kind: "notify".to_string(),
                    provider_id: self.provider_id.clone(),
                    message: Some(trimmed.to_string()),
                    ..Default::default()
                });
            }
        }

        // Check for an interactive prompt waiting on stdin (no trailing newline, ends with `: `).
        if self.buf.ends_with(": ") {
            if self.pending_url.is_some() {
                self.flush_pending_url(None, &mut events);
            }
            let prompt_line = self.buf[..self.buf.len() - 2].trim().to_string();
            self.buf.clear();

            if !self.url_emitted {
                // Risk acknowledgement prompt: `... Type "yes" to accept the risk and continue (yes)`
                let (title_tail, placeholder) = if let Some(open) = prompt_line.rfind(" (") {
                    if prompt_line.ends_with(')') {
                        (
                            prompt_line[..open].trim().to_string(),
                            Some(prompt_line[open + 2..prompt_line.len() - 1].to_string()),
                        )
                    } else {
                        (prompt_line, None)
                    }
                } else {
                    (prompt_line, None)
                };
                self.prompt_lines.push(title_tail);
                let title = std::mem::take(&mut self.prompt_lines)
                    .join("\n")
                    .trim()
                    .to_string();
                let req_id = self.next_request_id("risk");
                events.push(OauthUiEvent {
                    kind: "needsInput".to_string(),
                    provider_id: self.provider_id.clone(),
                    request_id: Some(req_id),
                    title: Some(title),
                    placeholder,
                    timeout_ms: Some(600_000),
                    ..Default::default()
                });
            } else {
                self.prompt_lines.clear();
                let req_id = self.next_request_id("code");
                events.push(OauthUiEvent {
                    kind: "needsInput".to_string(),
                    provider_id: self.provider_id.clone(),
                    request_id: Some(req_id),
                    title: Some(prompt_line),
                    timeout_ms: Some(600_000),
                    ..Default::default()
                });
            }
        }

        events
    }

    fn finish(&mut self) -> Vec<OauthUiEvent> {
        let mut events = Vec::new();
        self.flush_pending_url(None, &mut events);
        events
    }
}

async fn run_terminal_login(
    app: &tauri::AppHandle,
    provider_id: &str,
    mut stdout: tokio::process::ChildStdout,
    child: Arc<Mutex<tokio::process::Child>>,
    mut cancel_rx: oneshot::Receiver<()>,
) -> Result<(), String> {
    let mut parser = TerminalLoginParser::new(provider_id.to_string());
    let mut chunk = [0u8; 4096];

    loop {
        tokio::select! {
            _ = &mut cancel_rx => return Ok(()),
            read_res = stdout.read(&mut chunk) => {
                match read_res {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&chunk[..n]);
                        for ev in parser.push(&text) {
                            *LAST.lock().await = Some(ev.clone());
                            let _ = app.emit("providers:oauth", &ev);
                        }
                    }
                    Err(e) => return Err(format!("读取登录输出失败: {e}")),
                }
            }
        }
    }

    for ev in parser.finish() {
        *LAST.lock().await = Some(ev.clone());
        let _ = app.emit("providers:oauth", &ev);
    }

    let status = child
        .lock()
        .await
        .wait()
        .await
        .map_err(|e| format!("等待登录进程退出失败: {e}"))?;

    if status.success() {
        let ev = OauthUiEvent {
            kind: "completed".to_string(),
            provider_id: provider_id.to_string(),
            ok: Some(true),
            ..Default::default()
        };
        *LAST.lock().await = Some(ev.clone());
        let _ = app.emit("providers:oauth", &ev);
        Ok(())
    } else {
        Err("登录未成功".to_string())
    }
}

/// Respond to an active OAuth/RPC prompt.
pub async fn oauth_login_respond(payload: serde_json::Value) -> Result<(), String> {
    let (mode, stdin_arc, child_arc) = {
        let guard = ACTIVE.lock().await;
        let Some(proc) = &*guard else {
            return Err("没有进行中的登录流程".to_string());
        };
        (proc.mode, Arc::clone(&proc.stdin), Arc::clone(&proc.child))
    };

    if mode == LoginMode::Terminal {
        if payload.get("cancelled").and_then(|v| v.as_bool()) == Some(true) {
            let _ = child_arc.lock().await.kill().await;
            return Ok(());
        }
        let value = payload
            .get("value")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .replace(['\r', '\n'], "");
        let mut line = value;
        line.push('\n');
        let mut stdin = stdin_arc.lock().await;
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("写入响应失败: {e}"))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("刷新输入失败: {e}"))?;
        return Ok(());
    }

    let mut stdin = stdin_arc.lock().await;
    let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    line.push('\n');
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("写入响应失败: {e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("刷新输入失败: {e}"))?;
    Ok(())
}

/// Kill before releasing ownership. A failed kill remains retryable and must not
/// report cancellation success or drop the only process handle.
async fn cancel_active(active: &Mutex<Option<LoginProc>>) -> Result<Option<String>, String> {
    let mut guard = active.lock().await;
    let Some(proc) = guard.as_mut() else {
        return Ok(None);
    };
    proc.child
        .lock()
        .await
        .kill()
        .await
        .map_err(|e| format!("取消登录进程失败: {e}"))?;
    if let Some(tx) = proc.cancel_tx.take() {
        let _ = tx.send(());
    }
    // The reader may still be waiting for ready, not yet selecting cancel_rx.
    // Abort it before another flow can reuse the same provider ID.
    proc.reader.abort();
    let _ = (&mut proc.reader).await;
    let proc = guard.take().expect("active process is still owned");
    Ok(Some(proc.provider_id))
}

/// Cancel the active OAuth login process.
pub async fn oauth_login_cancel(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(provider_id) = cancel_active(&ACTIVE).await? {
        let ev = OauthUiEvent {
            kind: "completed".to_string(),
            provider_id,
            ok: Some(false),
            error: Some("已取消".to_string()),
            ..Default::default()
        };
        *LAST.lock().await = Some(ev.clone());
        let _ = app.emit("providers:oauth", &ev);
    }
    Ok(())
}

/// Open a URL explicitly in the user's default browser (must be HTTP/HTTPS).
pub async fn oauth_login_open_url(url: String) -> Result<(), String> {
    open_browser_url(&url)
}

/// Retrieve the current login status snapshot.
/// Returns `{ active: bool, ...OauthUiEvent fields }` or `None` if never invoked.
pub async fn oauth_login_status() -> Result<Option<serde_json::Value>, String> {
    let is_active = ACTIVE.lock().await.is_some();
    let last = LAST.lock().await.clone();

    match &last {
        Some(ev) => {
            let mut val = serde_json::to_value(ev).map_err(|e| e.to_string())?;
            if let serde_json::Value::Object(map) = &mut val {
                map.insert("active".to_string(), serde_json::Value::Bool(is_active));
            }
            Ok(Some(val))
        }
        None => {
            if is_active {
                Ok(Some(serde_json::json!({ "active": true })))
            } else {
                Ok(None)
            }
        }
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogoutIdentity {
    email: Option<String>,
    account_id: Option<String>,
}

impl LogoutIdentity {
    fn matches(&self, key: &str, email: Option<&str>, account_id: Option<&str>) -> bool {
        // OMP may qualify a base identity with `|org:<id>`. The organization
        // itself is not an account ID, nor is an arbitrary substring a key.
        let base = key.split_once("|org:").map_or(key, |(base, _)| base);
        let key_email = base.strip_prefix("email:").filter(|v| !v.is_empty());
        let key_account = base.strip_prefix("account:").filter(|v| !v.is_empty());
        let data_email = self
            .email
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());
        let data_account = self
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty());

        // Disagreeing persisted identities cannot safely identify a target.
        if key_email
            .zip(data_email)
            .is_some_and(|(a, b)| !a.eq_ignore_ascii_case(b))
            || key_account.zip(data_account).is_some_and(|(a, b)| a != b)
        {
            return false;
        }
        let stored_email = key_email.or(data_email);
        let stored_account = key_account.or(data_account);
        (stored_email.is_some() || stored_account.is_some())
            && email.is_none_or(|e| stored_email.is_some_and(|s| s.eq_ignore_ascii_case(e)))
            && account_id.is_none_or(|id| stored_account == Some(id))
    }
}

fn unique_logout_id(
    conn: &rusqlite::Connection,
    provider_id: &str,
    email: Option<&str>,
    account_id: Option<&str>,
) -> Result<i64, String> {
    let read_error = |e| format!("读取凭据失败: {e}");
    let mut stmt = conn
        .prepare(
            "SELECT id, identity_key, data, credential_type IS 'oauth' FROM auth_credentials \
             WHERE provider = ?1 AND disabled_cause IS NULL",
        )
        .map_err(read_error)?;
    let rows = stmt
        .query_map([provider_id], |row| {
            let id = row.get::<_, i64>(0)?;
            if !row.get::<_, bool>(3)? {
                return Ok((id, false));
            }
            let key = row.get::<_, Option<String>>(1)?;
            // Sealed OMP rows expose only identity_key. Never infer a second
            // selector from an org qualifier or assume an unreadable field matched.
            let identity: LogoutIdentity = match row.get_ref(2)? {
                rusqlite::types::ValueRef::Text(data) => {
                    serde_json::from_slice(data).unwrap_or_default()
                }
                _ => LogoutIdentity::default(),
            };
            let matches = identity.matches(key.as_deref().unwrap_or_default(), email, account_id);
            Ok((id, matches))
        })
        .map_err(read_error)?;

    let mut matched = None;
    for row in rows {
        let (id, matches) = row.map_err(read_error)?;
        // Omitted selectors are supported only for a sole, named credential.
        if !matches && (email.is_some() || account_id.is_some()) {
            continue;
        }
        if !matches || matched.is_some() {
            return Err("无法唯一识别授权账号，未退出任何账号".to_string());
        }
        matched = Some(id);
    }
    matched.ok_or_else(|| "未找到匹配的授权账号，未退出任何账号".to_string())
}

/// Soft-disable stored credentials for one identified account, or all accounts when explicitly requested.
pub fn logout_credentials_conn(
    conn: &mut rusqlite::Connection,
    provider_id: &str,
    email: Option<&str>,
    account_id: Option<&str>,
    logout_all: bool,
) -> Result<u32, String> {
    // Match and disable in one snapshot, so a concurrent login cannot replace
    // the selected credential or add a second match between these operations.
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| format!("退出登录失败: {e}"))?;
    let id = if logout_all {
        None
    } else {
        Some(unique_logout_id(
            &tx,
            provider_id,
            email.map(str::trim),
            account_id.map(str::trim),
        )?)
    };
    let count = tx
        .execute(
            "UPDATE auth_credentials SET disabled_cause = 'deleted by user', \
             updated_at = CAST(strftime('%s','now') AS INTEGER) \
             WHERE provider = ?1 AND disabled_cause IS NULL AND (?2 OR id = ?3)",
            rusqlite::params![provider_id, logout_all, id],
        )
        .map_err(|e| format!("退出登录失败: {e}"))?;
    tx.commit().map_err(|e| format!("退出登录失败: {e}"))?;
    Ok(count as u32)
}

/// Log out of a provider account: stop any running login, disable credentials, drop usage cache.
pub async fn oauth_logout(
    state: &crate::state::AppState,
    provider_id: &str,
    email: Option<&str>,
    account_id: Option<&str>,
    logout_all: bool,
) -> Result<u32, String> {
    cleanup_active(provider_id).await;
    let db_path = super::omp_config::home_agent_dir().join("agent.db");
    let (pid, em, ac) = (
        provider_id.to_string(),
        email.map(str::to_string),
        account_id.map(str::to_string),
    );
    let count = tokio::task::spawn_blocking(move || {
        let mut conn =
            rusqlite::Connection::open(&db_path).map_err(|e| format!("打开 agent.db 失败: {e}"))?;
        let _ = conn.busy_timeout(Duration::from_secs(5));
        logout_credentials_conn(&mut conn, &pid, em.as_deref(), ac.as_deref(), logout_all)
    })
    .await
    .map_err(|e| format!("退出登录失败: {e}"))??;

    let path = crate::terminal::env::augmented_path();
    let bin_setting = state.settings.read().omp_binary.clone();
    let bin = if !bin_setting.trim().is_empty() {
        bin_setting
    } else {
        crate::terminal::env::which("omp")
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| "omp".to_string())
    };
    let _ = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::process::Command::new(&bin)
            .args(["usage", "invalidate"])
            .env("PATH", &path)
            .envs(super::vault::list_env_vars())
            .current_dir(std::env::temp_dir())
            .output(),
    )
    .await;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stderr_tail_keeps_recent_diagnostics_from_oversized_output() {
        let mut stderr = vec![b'x'; STDERR_TAIL_BYTES * 2];
        let diagnostic = b"\nagy: failed to start\n";
        stderr.extend_from_slice(diagnostic);
        let mut tail = VecDeque::new();
        capture_stderr_tail(stderr.as_slice(), &mut tail).await;
        let tail = tail.make_contiguous();
        assert_eq!(tail.len(), STDERR_TAIL_BYTES);
        assert!(tail.ends_with(diagnostic));
    }

    #[tokio::test]
    async fn metadata_request_precedes_ready_and_preserves_kernel_flags() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        for ready in [true, false] {
            let (mut client, server) = tokio::io::duplex(4096);
            let (client_read, mut client_write) = tokio::io::split(&mut client);
            let peer = tokio::spawn(async move {
                let (read, mut write) = tokio::io::split(server);
                let mut lines = tokio::io::BufReader::new(read).lines();
                let request: serde_json::Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                assert_eq!(request["type"], "get_login_providers");
                if ready {
                    write.write_all(b"{\"type\":\"ready\"}\n").await.unwrap();
                }
                write.write_all(b"{\"type\":\"response\",\"id\":\"other\",\"command\":\"get_login_providers\",\"success\":true,\"data\":{\"providers\":[]}}\n").await.unwrap();
                write.write_all(b"{\"type\":\"response\",\"id\":\"lp\",\"command\":\"get_login_providers\",\"success\":true,\"data\":{\"providers\":[{\"id\":\"synthetic\",\"available\":false,\"authenticated\":true}]}}\n").await.unwrap();
            });
            let providers = tokio::time::timeout(
                Duration::from_secs(1),
                query_login_providers(&mut client_write, client_read),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(
                providers,
                vec![serde_json::json!({"id":"synthetic","available":false,"authenticated":true})]
            );
            peer.await.unwrap();
        }
    }

    #[tokio::test]
    async fn metadata_response_errors_and_eof_are_not_timeouts() {
        for (frame, expected) in [
            ("", "已退出"),
            (
                "{\"type\":\"response\",\"id\":\"lp\",\"command\":\"get_login_providers\",\"success\":false,\"error\":\"synthetic rejection\"}\n",
                "synthetic rejection",
            ),
            (
                "{\"type\":\"response\",\"id\":\"lp\",\"command\":\"get_login_providers\",\"success\":true,\"data\":{}}\n",
                "格式无效",
            ),
        ] {
            let mut stdin = tokio::io::sink();
            let error = query_login_providers(&mut stdin, frame.as_bytes())
                .await
                .unwrap_err();
            assert!(error.contains(expected), "{error}");
        }
    }

    #[tokio::test]
    async fn cancellation_reaps_child_and_stops_reader_before_releasing_slot() {
        // Synthetic local pipe process only: no OMP, provider, credentials or network.
        let mut child = tokio::process::Command::new("sh")
            .args(["-c", "read value"])
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = Arc::new(Mutex::new(child.stdin.take().unwrap()));
        let child = Arc::new(Mutex::new(child));
        let reader = tokio::spawn(std::future::pending::<()>());
        let reader_abort = reader.abort_handle();
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let active = Mutex::new(Some(LoginProc {
            provider_id: "synthetic".to_string(),
            mode: LoginMode::Rpc,
            stdin,
            child: Arc::clone(&child),
            cancel_tx: Some(cancel_tx),
            reader,
        }));
        assert_eq!(
            cancel_active(&active).await.unwrap().as_deref(),
            Some("synthetic")
        );
        assert!(active.lock().await.is_none());
        assert!(child.lock().await.try_wait().unwrap().is_some());
        cancel_rx.await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while !reader_abort.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(cancel_active(&active).await.unwrap().is_none());
    }

    fn logout_db() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, \
             credential_type TEXT, identity_key TEXT, data TEXT, disabled_cause TEXT, \
             updated_at INTEGER);",
        )
        .unwrap();
        conn
    }

    fn add_cred(conn: &rusqlite::Connection, provider: &str, key: &str, data: &str) {
        conn.execute(
            "INSERT INTO auth_credentials (provider, credential_type, identity_key, data) \
             VALUES (?1, 'oauth', ?2, ?3)",
            [provider, key, data],
        )
        .unwrap();
    }

    fn active(conn: &rusqlite::Connection) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM auth_credentials WHERE disabled_cause IS NULL",
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn logout_single_account() {
        let mut conn = logout_db();
        add_cred(&conn, "devin", "email:a@x.com", r#"{"email":"a@x.com"}"#);
        assert_eq!(
            logout_credentials_conn(&mut conn, "devin", None, None, false),
            Ok(1)
        );
        assert_eq!(active(&conn), 0);
    }

    #[test]
    fn logout_one_of_many_by_email() {
        let mut conn = logout_db();
        add_cred(&conn, "p", "email:a@x.com", r#"{"email":"a@x.com"}"#);
        add_cred(&conn, "p", "email:b@x.com", r#"{"email":"b@x.com"}"#);
        add_cred(&conn, "q", "email:a@x.com", r#"{"email":"a@x.com"}"#);
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", Some("a@x.com"), None, false),
            Ok(1)
        );
        assert_eq!(active(&conn), 2);
    }

    #[test]
    fn logout_many_without_match_fails() {
        let mut conn = logout_db();
        add_cred(&conn, "p", "email:a@x.com", r#"{"email":"a@x.com"}"#);
        add_cred(&conn, "p", "email:b@x.com", r#"{"email":"b@x.com"}"#);
        assert!(logout_credentials_conn(&mut conn, "p", Some("c@x.com"), None, false).is_err());
        assert!(logout_credentials_conn(&mut conn, "p", None, None, false).is_err());
        assert_eq!(active(&conn), 2);
    }

    #[test]
    fn logout_requires_full_identity_not_a_prefix_or_embedded_key() {
        let mut conn = logout_db();
        add_cred(&conn, "p", "email:a@x.com.au|org:personal", "{}");
        add_cred(&conn, "p", "account:acct-123|org:team", "{}");
        add_cred(&conn, "p", "project:email:a@x.com", "{}");
        add_cred(&conn, "p", "org:account:acct-1", "{}");
        assert!(logout_credentials_conn(&mut conn, "p", Some("a@x.com"), None, false).is_err());
        assert!(logout_credentials_conn(&mut conn, "p", None, Some("acct-1"), false).is_err());
        assert!(logout_credentials_conn(&mut conn, "p", None, Some("ACCT-123"), false).is_err());
        assert_eq!(active(&conn), 4);
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", Some("A@x.com.au"), None, false),
            Ok(1)
        );
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", None, Some("acct-123"), false),
            Ok(1)
        );
        assert_eq!(active(&conn), 2);
    }

    #[test]
    fn logout_shared_email_requires_a_unique_matching_account() {
        let mut conn = logout_db();
        add_cred(&conn, "p", "email:a@x.com|org:one", r#"{"accountId":"one"}"#);
        add_cred(&conn, "p", "email:A@x.com|org:two", r#"{"accountId":"two"}"#);
        add_cred(&conn, "p", "email:b@x.com|org:two", r#"{"accountId":"two"}"#);
        for (email, id) in [
            (Some("a@x.com"), None),
            (None, Some("two")),
            (Some("b@x.com"), Some("one")),
            (Some("a@x.com"), Some("stale")),
        ] {
            assert!(logout_credentials_conn(&mut conn, "p", email, id, false).is_err());
        }
        assert_eq!(active(&conn), 3);
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", Some("a@x.com"), Some("two"), false),
            Ok(1)
        );
        let disabled: String = conn
            .query_row(
                "SELECT identity_key FROM auth_credentials WHERE disabled_cause IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(disabled, "email:A@x.com|org:two");
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", Some("a@x.com"), None, false),
            Ok(1)
        );
    }

    #[test]
    fn logout_sealed_rows_only_match_the_visible_identity() {
        let mut conn = logout_db();
        add_cred(&conn, "p", "email:a@x.com|org:org-1", "sealed-data");
        add_cred(&conn, "p", "account:acct-2", "sealed-data");
        assert!(logout_credentials_conn(
            &mut conn,
            "p",
            Some("a@x.com"),
            Some("org-1"),
            false,
        )
        .is_err());
        assert!(logout_credentials_conn(&mut conn, "p", None, Some("org-1"), false).is_err());
        assert_eq!(active(&conn), 2);
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", Some("a@x.com"), None, false),
            Ok(1)
        );
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", None, Some("acct-2"), false),
            Ok(1)
        );
    }

    #[test]
    fn logout_duplicate_rows_and_conflicting_identities_fail_closed() {
        let mut conn = logout_db();
        assert!(logout_credentials_conn(&mut conn, "p", None, None, false).is_err());
        add_cred(&conn, "p", "account:one", "{}");
        assert!(logout_credentials_conn(&mut conn, "p", None, Some(" "), false).is_err());
        add_cred(&conn, "p", "account:one", "{}");
        assert!(logout_credentials_conn(&mut conn, "p", None, None, false).is_err());
        assert!(logout_credentials_conn(&mut conn, "p", None, Some("one"), false).is_err());
        add_cred(&conn, "p", "email:a@x.com", r#"{"email":"b@x.com"}"#);
        assert!(logout_credentials_conn(&mut conn, "p", Some("a@x.com"), None, false).is_err());
        assert!(logout_credentials_conn(&mut conn, "p", Some("b@x.com"), None, false).is_err());
        assert_eq!(active(&conn), 3);
    }

    #[test]
    fn anonymous_credentials_require_explicit_provider_wide_logout() {
        let mut conn = logout_db();
        add_cred(&conn, "devin", "", r#"{"access":"x"}"#);
        add_cred(&conn, "devin", "", r#"{"access":"another-account"}"#);
        add_cred(
            &conn,
            "other",
            "email:keep@x.com",
            r#"{"email":"keep@x.com"}"#,
        );
        conn.execute(
            "INSERT INTO auth_credentials (provider, credential_type, identity_key, data) \
             VALUES ('devin', 'api_key', NULL, '{\"key\":\"y\"}')",
            [],
        )
        .unwrap();
        assert!(logout_credentials_conn(
            &mut conn,
            "devin",
            Some("u@x.com"),
            Some("user-1"),
            false
        )
        .is_err());
        assert_eq!(active(&conn), 4);
        assert_eq!(
            logout_credentials_conn(&mut conn, "devin", None, None, true),
            Ok(3)
        );
        assert_eq!(active(&conn), 1);
    }

    /// Stale external identity hints never disable another stored account.
    #[test]
    fn logout_explicit_unmatched_filter_never_falls_back() {
        let mut conn = logout_db();
        add_cred(
            &conn,
            "p",
            "email:alice@x.com",
            r#"{"email":"alice@x.com"}"#,
        );
        let err =
            logout_credentials_conn(&mut conn, "p", Some("bob@x.com"), None, false).unwrap_err();
        assert!(err.contains("未找到匹配的授权账号"), "{err}");
        assert_eq!(active(&conn), 1);
        let err =
            logout_credentials_conn(&mut conn, "p", None, Some("acct-bob"), false).unwrap_err();
        assert!(err.contains("未找到匹配的授权账号"), "{err}");
        assert_eq!(active(&conn), 1);
        assert_eq!(
            logout_credentials_conn(&mut conn, "p", Some("alice@x.com"), None, false),
            Ok(1)
        );
        assert_eq!(active(&conn), 0);
    }

    #[test]
    fn test_url_validation() {
        assert!(validate_url_scheme("https://auth.openai.com/oauth").is_ok());
        assert!(validate_url_scheme("http://localhost:1455/callback").is_ok());
        assert!(validate_url_scheme("javascript:alert(1)").is_err());
        assert!(validate_url_scheme("file:///etc/passwd").is_err());
        assert!(validate_url_scheme("data:text/html,...").is_err());
    }

    #[test]
    fn test_map_rpc_frames() {
        // open_url
        let open_url_frame = serde_json::json!({
            "type": "extension_ui_request",
            "id": "req-1",
            "method": "open_url",
            "url": "https://auth.openai.com/oauth",
            "instructions": "Log in with browser"
        });
        let ev = map_rpc_frame(&open_url_frame, "openai-codex").unwrap();
        assert_eq!(ev.kind, "openUrl");
        assert_eq!(ev.provider_id, "openai-codex");
        assert_eq!(ev.url.as_deref(), Some("https://auth.openai.com/oauth"));
        assert_eq!(ev.request_id.as_deref(), Some("req-1"));

        // input
        let input_frame = serde_json::json!({
            "type": "extension_ui_request",
            "id": "req-2",
            "method": "input",
            "title": "API Key",
            "placeholder": "sk-...",
            "timeout": 60000
        });
        let ev2 = map_rpc_frame(&input_frame, "zai").unwrap();
        assert_eq!(ev2.kind, "needsInput");
        assert_eq!(ev2.title.as_deref(), Some("API Key"));
        assert_eq!(ev2.placeholder.as_deref(), Some("sk-..."));
        assert_eq!(ev2.timeout_ms, Some(60000));

        // notify
        let notify_frame = serde_json::json!({
            "type": "extension_ui_request",
            "id": "req-3",
            "method": "notify",
            "message": "Waiting for auth..."
        });
        let ev3 = map_rpc_frame(&notify_frame, "openai-codex").unwrap();
        assert_eq!(ev3.kind, "notify");
        assert_eq!(ev3.message.as_deref(), Some("Waiting for auth..."));

        // cancel
        let cancel_frame = serde_json::json!({
            "type": "extension_ui_request",
            "id": "req-4",
            "method": "cancel"
        });
        let ev4 = map_rpc_frame(&cancel_frame, "openai-codex").unwrap();
        assert_eq!(ev4.kind, "cancelledRequest");

        // completed success
        let resp_success = serde_json::json!({
            "type": "response",
            "command": "login",
            "success": true
        });
        let ev5 = map_rpc_frame(&resp_success, "openai-codex").unwrap();
        assert_eq!(ev5.kind, "completed");
        assert_eq!(ev5.ok, Some(true));
        assert_eq!(ev5.error, None);

        // completed error
        let resp_fail = serde_json::json!({
            "type": "response",
            "command": "login",
            "success": false,
            "error": "Terminal UI required for secret input"
        });
        let ev6 = map_rpc_frame(&resp_fail, "zai").unwrap();
        assert_eq!(ev6.kind, "completed");
        assert_eq!(ev6.ok, Some(false));
        assert_eq!(
            ev6.error.as_deref(),
            Some("Terminal UI required for secret input")
        );
    }

    #[test]
    fn test_terminal_login_parser_antigravity_flow() {
        let mut parser = TerminalLoginParser::new("antigravity-cli".to_string());

        // 1. Risk acknowledgement prompt (arrives without trailing newline)
        let evs = parser.push(
            "⚠ Antigravity CLI (Gemini, Claude, GPT-OSS): use at your own risk\n\n\
             Google explicitly supports ACP-compatible editors.\n\n\
             Type \"yes\" to accept the risk and continue (yes): ",
        );
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].kind, "needsInput");
        assert_eq!(evs[0].placeholder.as_deref(), Some("yes"));
        assert!(evs[0]
            .title
            .as_deref()
            .unwrap_or("")
            .contains("Type \"yes\" to accept the risk and continue"));

        // 2. Progress notification
        let evs = parser.push("Preparing the Antigravity CLI...\n");
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].kind, "notify");
        assert_eq!(
            evs[0].message.as_deref(),
            Some("Preparing the Antigravity CLI...")
        );

        // 3. Auth URL + instructions + code prompt (split across chunks)
        let evs1 = parser.push(
            "\nOpen this URL in your browser:\n\
             https://accounts.google.com/o/oauth2/auth?client_id=abc\n",
        );
        assert!(evs1.is_empty());

        let evs2 = parser.push(
            "Sign in with Google, then paste the authorization code or the callback URL.\n\n\
             Paste the authorization code (or callback URL): ",
        );
        assert_eq!(evs2.len(), 2);
        assert_eq!(evs2[0].kind, "openUrl");
        assert_eq!(
            evs2[0].url.as_deref(),
            Some("https://accounts.google.com/o/oauth2/auth?client_id=abc")
        );
        assert_eq!(
            evs2[0].instructions.as_deref(),
            Some("Sign in with Google, then paste the authorization code or the callback URL.")
        );
        assert_eq!(evs2[1].kind, "needsInput");
        assert_eq!(
            evs2[1].title.as_deref(),
            Some("Paste the authorization code (or callback URL)")
        );
    }
}

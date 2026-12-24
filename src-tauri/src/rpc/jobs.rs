//! The RPC protocol has no job commands. Keep the status extension's narrow
//! request channel private to its process; never issue a prompt or a bash call.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
pub(crate) struct JobBridge {
    path: PathBuf,
    key: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StopJob {
    id: String,
    started_at: u64,
}

impl JobBridge {
    pub(super) fn prepare(cmd: &mut Command) -> Option<Self> {
        // sun_path is only 104 bytes on macOS; TMPDIR may itself be longer.
        #[cfg(unix)]
        let path = {
            use std::os::unix::fs::DirBuilderExt;
            let dir = PathBuf::from("/tmp").join(format!("vecway-{}", Uuid::new_v4()));
            std::fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
            dir.join("jobs.sock")
        };
        #[cfg(windows)]
        let path = PathBuf::from(format!(r"\\.\pipe\vecway-{}", Uuid::new_v4()));
        let key = Uuid::new_v4().to_string();
        cmd.env("OMPWS_JOBS_SOCKET", &path)
            .env("OMPWS_JOBS_KEY", &key);
        Some(Self { path, key })
    }

    async fn request(&self, mut request: Value) -> std::io::Result<Value> {
        #[cfg(unix)]
        let mut stream = tokio::net::UnixStream::connect(&self.path).await?;
        #[cfg(windows)]
        let mut stream = tokio::net::windows::named_pipe::ClientOptions::new().open(&self.path)?;
        request["key"] = json!(self.key);
        let mut bytes = serde_json::to_vec(&request)?;
        bytes.push(b'\n');
        stream.write_all(&bytes).await?;
        let mut reply = Vec::new();
        stream.take(8 * 1024 * 1024).read_to_end(&mut reply).await?;
        Ok(serde_json::from_slice(&reply)?)
    }
}

#[cfg(unix)]
impl Drop for JobBridge {
    fn drop(&mut self) {
        if super::handoff::committed() {
            return;
        }
        // The extension normally unlinks the socket itself. Also clean up on crash.
        let _ = std::fs::remove_file(&self.path);
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::remove_dir(parent);
        }
    }
}

// Polls that race detachment quiesce until the next process start. An explicit
// stop is a user action and must still explain why it could not complete.
fn inactive_session(stop: bool) -> Result<Value, String> {
    if stop {
        Err("session is not live".into())
    } else {
        Ok(Value::Bool(false))
    }
}

#[tauri::command]
pub(crate) async fn rpc_session_jobs(
    session_id: String,
    revision: Option<String>,
    stop: Option<StopJob>,
) -> Result<Value, String> {
    let stopping_job = stop.is_some();
    let Some(handle) = super::get_handle(&session_id) else {
        return inactive_session(stopping_job);
    };
    let Some(bridge) = handle.jobs.as_ref() else {
        return if stop.is_none() {
            Ok(Value::Bool(false))
        } else {
            Err("job bridge unavailable".into())
        };
    };
    let _guard = if stop.is_some() {
        let guard = handle.dispatch_lock.lock().await;
        if super::automation_resume_guarded(handle.pid) {
            return Err("自动化恢复运行中，暂不能执行此操作".into());
        }
        Some(guard)
    } else {
        None
    };
    let is_current = || {
        super::get_handle(&session_id)
            .is_some_and(|current| std::sync::Arc::ptr_eq(&current, &handle))
            && handle.session_id.read().as_str() == session_id
    };
    let mut shutdown = handle.shutdown.subscribe();
    if !is_current() {
        return inactive_session(stopping_job);
    }
    let request = json!({"sessionId": session_id, "revision": revision, "stop": stop});
    let result = tokio::select! {
        biased;
        _ = shutdown.wait_for(|closed| *closed) => return inactive_session(stopping_job),
        result = tokio::time::timeout(Duration::from_secs(2), bridge.request(request)) => result,
    };
    if !is_current() {
        return inactive_session(stopping_job);
    }
    let reply = match result {
        Ok(Ok(reply)) => reply,
        // Legacy hosts cannot expose snapshots. Don't keep retrying a missing
        // endpoint or report an error every time the user looks at the chat.
        Ok(Err(error))
            if stop.is_none()
                && matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                ) =>
        {
            return Ok(Value::Bool(false));
        }
        Ok(Err(_)) => return Err("job bridge unavailable".into()),
        Err(_) => return Err("job request timed out".into()),
    };
    if stop.is_some() && reply == false {
        return Err("job is no longer running in this session".into());
    }
    Ok(reply)
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::{process::mark_shutting_down_and_detach, registry, SessionHandle};
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn detaching_quiesces_polls_without_suppressing_stop_errors() {
        let session_id = format!("jobs-detaching-{}", Uuid::new_v4());
        let bridge = JobBridge::prepare(&mut Command::new("omp")).unwrap();
        let listener = UnixListener::bind(&bridge.path).unwrap();
        let handle = Arc::new(SessionHandle {
            jobs: Some(bridge),
            ..SessionHandle::for_test()
        });
        *handle.session_id.write() = session_id.clone();
        registry()
            .write()
            .insert(session_id.clone(), handle.clone());

        let detach_during_request = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            mark_shutting_down_and_detach(&handle);
            // Hold the incomplete reply open until the caller returns.
            socket
        };
        let (poll, _socket) = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(
                rpc_session_jobs(session_id.clone(), None, None),
                detach_during_request,
            )
        })
        .await
        .expect("detaching should cancel the pending read without waiting for the socket");
        assert_eq!(poll.unwrap(), Value::Bool(false));
        let poll = rpc_session_jobs(session_id.clone(), None, None).await;
        assert_eq!(poll.unwrap(), Value::Bool(false));
        let stop = StopJob {
            id: "build".into(),
            started_at: 100,
        };
        let error = rpc_session_jobs(session_id, None, Some(stop)).await;
        assert_eq!(error.unwrap_err(), "session is not live");
    }

    #[tokio::test]
    async fn requests_are_bound_to_the_spawned_process_and_do_not_leave_socket_files() {
        let bridge = JobBridge::prepare(&mut Command::new("omp")).unwrap();
        let dir = bridge.path.parent().unwrap().to_owned();
        assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o077, 0);
        let listener = UnixListener::bind(&bridge.path).unwrap();
        let request = json!({"sessionId": "s", "stop": {"id": "build", "startedAt": 100}});
        let serve = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(stream);
            let mut line = String::new();
            socket.read_line(&mut line).await.unwrap();
            let received: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(received["key"], bridge.key);
            assert_eq!(received["sessionId"], "s");
            assert_eq!(received["stop"], request["stop"]);
            socket
                .write_all(br#"{"revision":"fresh","jobs":[]}"#)
                .await
                .unwrap();
        };
        let (reply, ()) = tokio::join!(bridge.request(request.clone()), serve);
        assert_eq!(reply.unwrap()["revision"], "fresh");
        drop(bridge);
        assert!(!dir.exists());
    }
}

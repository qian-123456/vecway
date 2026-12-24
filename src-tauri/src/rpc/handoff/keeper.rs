//! A short-lived, headless copy of Vecway holds the original OMP descriptors
//! between GUI processes. No second OMP writer, transcript edits or prompts.
use super::super::{process, SessionHandle};
use crate::contracts::{LiveSessionInfo, PendingUiRequest};
use rustix::net::{self, RecvAncillaryMessage, SendAncillaryMessage};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, IoSlice, IoSliceMut, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::watch;
use uuid::Uuid;

pub const UPDATE_KEEPER_FLAG: &str = "--vecway-rpc-keeper-v1";
const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REPLAY: usize = 8 * 1024 * 1024;
const MAX_METADATA: usize = 16 * 1024 * 1024;
type Pipes = [OwnedFd; 3];

pub(crate) struct Transfer {
    pipes: parking_lot::Mutex<Option<Pipes>>,
    pub(in crate::rpc) pause: watch::Sender<bool>,
    pub(in crate::rpc) paused: watch::Sender<Option<usize>>,
    pub(in crate::rpc) initial_limit: usize,
}

impl Default for Transfer {
    fn default() -> Self {
        Self {
            pipes: Default::default(),
            pause: watch::channel(false).0,
            paused: watch::channel(None).0,
            initial_limit: 0,
        }
    }
}

impl Transfer {
    pub(in crate::rpc) fn capture(
        stdin: &impl AsFd,
        stdout: &impl AsFd,
        stderr: Option<&impl AsFd>,
    ) -> Self {
        let pipes = stderr.and_then(|err| {
            Some([
                stdin.as_fd().try_clone_to_owned().ok()?,
                stdout.as_fd().try_clone_to_owned().ok()?,
                err.as_fd().try_clone_to_owned().ok()?,
            ])
        });
        Self {
            pipes: parking_lot::Mutex::new(pipes),
            ..Self::default()
        }
    }

    pub(super) fn available(&self) -> bool {
        self.pipes.lock().is_some()
    }

    pub(in crate::rpc) fn close(&self) {
        self.pipes.lock().take();
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Snapshot {
    pub info: LiveSessionInfo,
    pub omp_fingerprint: Option<String>,
    pub native_hash: String,
    pub pending_ui: Vec<PendingUiRequest>,
    pub plan: Option<Value>,
    pub automation: Option<Value>,
    pub jobs: Option<Value>,
    pub subagents: HashSet<String>,
    pub streaming: bool,
    pub waiting: bool,
    pub settled: bool,
    pub limit: usize,
    pub next_request: u64,
}

impl Snapshot {
    fn capture(handle: &SessionHandle) -> io::Result<Self> {
        Ok(Self {
            info: handle.info(),
            omp_fingerprint: handle.omp_fingerprint.clone(),
            native_hash: handle.native_hash.clone(),
            pending_ui: handle.pending_ui.lock().clone(),
            plan: handle.plan_status.lock().clone(),
            automation: handle.automation_status.lock().clone(),
            jobs: handle.jobs.as_ref().map(serde_json::to_value).transpose()?,
            subagents: handle.active_subagents.lock().clone(),
            streaming: handle.streaming.load(Ordering::Acquire),
            waiting: handle.awaiting_async_work.load(Ordering::Acquire),
            settled: handle.settled.load(Ordering::Acquire),
            limit: handle
                .transfer
                .paused
                .borrow()
                .ok_or_else(|| io::Error::other("reader not paused"))?,
            next_request: process::REQ_COUNTER.load(Ordering::Acquire),
        })
    }
}

// Length framing keeps a metadata read from swallowing the descriptor marker.
fn send_bytes(socket: &mut UnixStream, bytes: &[u8]) -> io::Result<()> {
    socket.write_all(&(bytes.len() as u64).to_be_bytes())?;
    socket.write_all(bytes)
}

fn receive_bytes(socket: &mut UnixStream, limit: usize) -> io::Result<Vec<u8>> {
    let mut len = [0; 8];
    socket.read_exact(&mut len)?;
    let len = u64::from_be_bytes(len);
    if len > limit as u64 {
        return Err(io::Error::other("handoff payload too large"));
    }
    let mut bytes = vec![0; len as usize];
    socket.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn send_pipes(socket: &UnixStream, pipes: &Pipes) -> io::Result<()> {
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(3))];
    let mut control = net::SendAncillaryBuffer::new(&mut space);
    let fds = pipes.each_ref().map(AsFd::as_fd);
    if !control.push(SendAncillaryMessage::ScmRights(&fds))
        || net::sendmsg(
            socket,
            &[IoSlice::new(b"P")],
            &mut control,
            net::SendFlags::empty(),
        )? != 1
    {
        return Err(io::Error::other("could not send OMP pipes"));
    }
    Ok(())
}

fn receive_pipes(socket: &UnixStream) -> io::Result<Pipes> {
    let mut space = [MaybeUninit::uninit(); rustix::cmsg_space!(ScmRights(3))];
    let mut control = net::RecvAncillaryBuffer::new(&mut space);
    let mut marker = [0];
    net::recvmsg(
        socket,
        &mut [IoSliceMut::new(&mut marker)],
        &mut control,
        net::RecvFlags::empty(),
    )?;
    if let Some(RecvAncillaryMessage::ScmRights(fds)) = control.drain().next() {
        let fds: Vec<_> = fds.collect();
        if marker == *b"P" && fds.len() == 3 {
            for fd in &fds {
                rustix::io::fcntl_setfd(fd, rustix::io::FdFlags::CLOEXEC)?;
            }
            return fds
                .try_into()
                .map_err(|_| io::Error::other("missing OMP pipe"));
        }
    }
    Err(io::Error::other("missing OMP pipes"))
}

pub(super) fn ticket_path() -> PathBuf {
    crate::paths::data_dir().join(".rpc-update-v1")
}

fn socket_dir(id: &Uuid) -> PathBuf {
    PathBuf::from("/tmp").join(format!("vecway-{id}"))
}

fn timed(socket: UnixStream) -> io::Result<UnixStream> {
    socket.set_read_timeout(Some(TIMEOUT))?;
    socket.set_write_timeout(Some(TIMEOUT))?;
    Ok(socket)
}

pub(super) struct Keeper {
    control: UnixStream,
    handles: Vec<Arc<SessionHandle>>,
    ticket: Option<PathBuf>,
    committed: bool,
}

impl Drop for Keeper {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        // No keeper read is allowed before the old GUI has closed the socket.
        let _ = self.control.write_all(b"C");
        for handle in &self.handles {
            handle.transfer.pause.send_replace(false);
        }
        if let Some(path) = self.ticket.take() {
            let _ = fs::remove_file(path);
        }
    }
}

impl Keeper {
    pub(super) async fn prepare(
        handles: Vec<Arc<SessionHandle>>,
        relaunch: bool,
    ) -> io::Result<Option<Self>> {
        let mut command = Command::new(std::env::current_exe()?);
        command.arg(UPDATE_KEEPER_FLAG);
        Self::start(handles, relaunch, command, ticket_path()).await
    }

    async fn start(
        handles: Vec<Arc<SessionHandle>>,
        relaunch: bool,
        mut command: Command,
        path: PathBuf,
    ) -> io::Result<Option<Self>> {
        let (control, child) = UnixStream::pair()?;
        let mut keeper = Self {
            control: timed(control)?,
            handles,
            ticket: None,
            committed: false,
        };
        let mut process = command
            .stdin(Stdio::from(OwnedFd::from(child)))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()?;
        std::thread::spawn(move || {
            let _ = process.wait();
        });
        if relaunch {
            tokio::time::timeout(TIMEOUT, async {
                for handle in &keeper.handles {
                    handle.flush_for_update().await.map_err(io::Error::other)?;
                    handle.transfer.pause.send_replace(true);
                }
                for handle in &keeper.handles {
                    let mut ack = handle.transfer.paused.subscribe();
                    ack.wait_for(Option::is_some)
                        .await
                        .map_err(io::Error::other)?;
                }
                Ok::<_, io::Error>(())
            })
            .await??;
        }
        tokio::task::spawn_blocking(move || {
            let id = Uuid::new_v4();
            let token = Uuid::new_v4();
            let count = if relaunch { keeper.handles.len() } else { 0 };
            keeper.control.write_all(id.as_bytes())?;
            keeper.control.write_all(token.as_bytes())?;
            keeper.control.write_all(&(count as u32).to_be_bytes())?;
            if relaunch {
                for handle in &keeper.handles {
                    if !super::transferable(handle) {
                        return Err(io::Error::other("session changed during handoff"));
                    }
                    let data = serde_json::to_vec(&Snapshot::capture(handle)?)?;
                    send_bytes(&mut keeper.control, &data)?;
                    let guard = handle.transfer.pipes.lock();
                    send_pipes(
                        &keeper.control,
                        guard
                            .as_ref()
                            .ok_or_else(|| io::Error::other("session closed"))?,
                    )?;
                }
            }
            let mut ready = [0; 4];
            keeper.control.read_exact(&mut ready)?;
            if ready != *b"RPC1" {
                return Err(io::Error::other("incompatible session keeper"));
            }
            if !relaunch {
                return Ok(None);
            }
            let mut ticket = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&path)?;
            keeper.ticket = Some(path);
            ticket.write_all(id.as_bytes())?;
            ticket.write_all(token.as_bytes())?;
            Ok(Some(keeper))
        })
        .await?
    }

    pub(super) fn check(&mut self) -> io::Result<()> {
        self.control.write_all(b"?")?;
        let mut response = [0];
        self.control.read_exact(&mut response)?;
        if response != *b"Y" {
            return Err(io::Error::other("session keeper not ready"));
        }
        Ok(())
    }

    pub(super) fn commit(&mut self) {
        self.committed = true;
        // Keep the socket alive until process exit. EOF commits; a rollback
        // sends an explicit cancellation byte before closing instead.
    }
}

struct Held {
    metadata: Vec<u8>,
    pipes: Pipes,
    replay: Vec<u8>,
}

fn serve(mut owner: UnixStream) -> io::Result<()> {
    let mut id = [0; 16];
    let mut token = [0; 16];
    let mut count = [0; 4];
    owner.read_exact(&mut id)?;
    owner.read_exact(&mut token)?;
    owner.read_exact(&mut count)?;
    let mut sessions = Vec::new();
    for _ in 0..u32::from_be_bytes(count) {
        let metadata = receive_bytes(&mut owner, MAX_METADATA)?;
        // The installed executable must understand this exact snapshot before
        // the running executable relinquishes ownership.
        let _: Snapshot = serde_json::from_slice(&metadata)?;
        sessions.push(Held {
            metadata,
            pipes: receive_pipes(&owner)?,
            replay: Vec::new(),
        });
    }
    let dir = socket_dir(&Uuid::from_bytes(id));
    fs::DirBuilder::new().mode(0o700).create(&dir)?;
    let path = dir.join("rpc");
    let result = (|| {
        let listener = UnixListener::bind(&path)?;
        owner.write_all(b"RPC1")?;
        if sessions.is_empty() {
            return Ok(());
        }
        owner.set_read_timeout(None)?;
        let mut command = [0];
        while owner.read(&mut command)? != 0 {
            if command != *b"?" {
                return Ok(());
            }
            owner.write_all(b"Y")?;
        }
        relay(listener, &token, &mut sessions)
    })();
    let _ = fs::remove_file(path);
    let _ = fs::remove_dir(dir);
    result
}

fn relay(listener: UnixListener, token: &[u8; 16], sessions: &mut [Held]) -> io::Result<()> {
    listener.set_nonblocking(true)?;
    let deadline = Instant::now() + Duration::from_secs(300);
    let mut buf = [0; 65536];
    // The OMP pipes are nonblocking. Once the bounded backlog fills, leave
    // further bytes in the pipe (backpressure), never discard a frame.
    while Instant::now() < deadline {
        match listener.accept() {
            Ok((socket, _)) => {
                let mut socket = timed(socket)?;
                let mut proof = [0; 16];
                if socket.read_exact(&mut proof).is_err() || &proof != token {
                    continue;
                }
                socket.write_all(&(sessions.len() as u32).to_be_bytes())?;
                for session in sessions {
                    send_bytes(&mut socket, &session.metadata)?;
                    send_bytes(&mut socket, &session.replay)?;
                    send_pipes(&socket, &session.pipes)?;
                }
                return Ok(());
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(error),
        }
        let mut progress = false;
        for session in &mut *sessions {
            let limit = buf.len().min(MAX_REPLAY - session.replay.len());
            if limit > 0 {
                if let Ok(n) = rustix::io::read(&session.pipes[1], &mut buf[..limit]) {
                    session.replay.extend_from_slice(&buf[..n]);
                    progress |= n > 0;
                }
            }
            let _ = rustix::io::read(&session.pipes[2], &mut buf[..]);
        }
        if !progress {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    Err(io::Error::new(io::ErrorKind::TimedOut, "no reconnect"))
}

pub fn run_update_keeper() -> i32 {
    let result = io::stdin()
        .as_fd()
        .try_clone_to_owned()
        .map(UnixStream::from)
        .and_then(timed)
        .and_then(serve);
    i32::from(result.is_err())
}

pub(super) async fn reconnect(sink: process::OutSink) -> io::Result<Vec<String>> {
    reconnect_from(sink, ticket_path()).await
}

async fn reconnect_from(sink: process::OutSink, path: PathBuf) -> io::Result<Vec<String>> {
    let ticket_file = path.clone();
    let received = tokio::task::spawn_blocking(move || {
        let mut ticket = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)?;
        let mut id = [0; 16];
        let mut token = [0; 16];
        ticket.read_exact(&mut id)?;
        ticket.read_exact(&mut token)?;
        let socket = socket_dir(&Uuid::from_bytes(id)).join("rpc");
        let mut stream = timed(UnixStream::connect(socket)?)?;
        stream.write_all(&token)?;
        let mut count = [0; 4];
        stream.read_exact(&mut count)?;
        let mut received = Vec::new();
        for _ in 0..u32::from_be_bytes(count) {
            let snapshot: Snapshot =
                serde_json::from_slice(&receive_bytes(&mut stream, MAX_METADATA)?)?;
            let replay = receive_bytes(&mut stream, MAX_REPLAY)?;
            let pipes = receive_pipes(&stream)?;
            received.push((snapshot, replay, pipes));
        }
        Ok::<_, io::Error>(received)
    })
    .await?;
    let _ = fs::remove_file(ticket_file);
    let mut ids = Vec::new();
    for (snapshot, replay, pipes) in received? {
        ids.push(snapshot.info.session_id.clone());
        process::reattach(sink.clone(), snapshot, replay, pipes)?;
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::{self, process::OutEvent};
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    #[ignore = "private subprocess entry point for the handoff test"]
    fn keeper_child() {
        assert_eq!(run_update_keeper(), 0);
    }

    fn command() -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args([
            "--ignored",
            "--exact",
            "rpc::handoff::keeper::tests::keeper_child",
        ]);
        cmd
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    #[ignore = "private outgoing app process for the handoff test"]
    fn outgoing_app() {
        let dir = PathBuf::from(std::env::var_os("VECWAY_TEST_HANDOFF_DIR").unwrap());
        let opts = crate::contracts::StartOpts {
            cwd: dir.display().to_string(),
            ..Default::default()
        };
        let settings = crate::contracts::Settings {
            omp_binary: dir.join("omp").display().to_string(),
            ..Default::default()
        };
        runtime().block_on(async {
            let handle = process::spawn_with_sink(&opts, &settings, Arc::new(|_| {}))
                .await
                .unwrap();
            process::send_command(&handle, json!({"type":"prompt", "message":"one turn"}))
                .await
                .unwrap();
            fs::write(dir.join("pid"), handle.pid.to_string()).unwrap();
            let mut keeper = Keeper::start(vec![handle], true, command(), dir.join("ticket"))
                .await
                .unwrap()
                .unwrap();
            keeper.check().unwrap();
            keeper.commit();
            super::super::COMMITTED.store(true, Ordering::Release);
        });
    }

    #[tokio::test]
    async fn update_handoff_keeps_child_alive_after_original_host_exits() {
        let id = Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(format!("vecway-handoff-{id}"));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let exe = dir.join("omp");
        fs::write(&exe, r#"#!/bin/sh
printf '%s\n' '{"type":"ready"}'
count=0
while IFS= read -r line; do
    request=${line#*\"id\":\"}
    request=${request%%\"*}
    case "$line" in
        *'"type":"prompt"'*) count=$((count+1)); printf '%s\n' '{"type":"agent_start"}' ;;
    esac
    printf '{"type":"response","id":"%s","success":true,"data":{"sessionId":"%s","pid":%s,"count":%s}}\n' "$request" "$VECWAY_TEST_HANDOFF_ID" "$$" "$count"
done
"#).unwrap();
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o700)).unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "rpc::handoff::keeper::tests::outgoing_app",
            ])
            .env("VECWAY_TEST_HANDOFF_DIR", &dir)
            .env("VECWAY_TEST_HANDOFF_ID", &id)
            .env("OMPWS_DATA_DIR", &dir)
            .env("PI_CODING_AGENT_DIR", dir.join("agent"))
            .status()
            .unwrap();
        assert!(status.success());
        let pid: u32 = fs::read_to_string(dir.join("pid"))
            .unwrap()
            .parse()
            .unwrap();
        reconnect_from(Arc::new(|_| {}), dir.join("ticket"))
            .await
            .unwrap();
        let handle = rpc::get_handle(&id).unwrap();
        let response = tokio::time::timeout(
            TIMEOUT,
            process::send_command(&handle, json!({"type":"get_state"})),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(response["data"]["pid"], pid);
        assert_eq!(response["data"]["count"], 1);
        process::stop_handle(&handle).await.unwrap();
        assert!(rpc::get_handle(&id).is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn update_handoff_preserves_one_writer_across_rollback_and_relaunch() {
        let id = Uuid::new_v4().to_string();
        let ticket = std::env::temp_dir().join(format!("vecway-ticket-{id}"));
        let (input, mut commands) = UnixStream::pair().unwrap();
        let (output, mut frames) = UnixStream::pair().unwrap();
        let (stderr, _log) = UnixStream::pair().unwrap();
        for socket in [&input, &output, &stderr] {
            socket.set_nonblocking(true).unwrap();
        }
        commands.set_read_timeout(Some(TIMEOUT)).unwrap();
        let first = runtime();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sink: process::OutSink = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        first.block_on(async {
            let mut original = SessionHandle::for_test();
            original.pid = std::process::id();
            *original.session_id.write() = id.clone();
            original.transfer.paused.send_replace(Some(1024 * 1024));
            let snapshot = Snapshot::capture(&original).unwrap();
            process::reattach(
                sink.clone(),
                snapshot,
                Vec::new(),
                [input.into(), output.into(), stderr.into()],
            )
            .unwrap();
            let handle = rpc::get_handle(&id).unwrap();
            assert!(matches!(
                rx.recv().await,
                Some(OutEvent::Process { running: true, .. })
            ));
            let pending = handle.pending.insert("busy".into());
            assert!(!super::super::transferable(&handle));
            handle.pending.resolve("busy", json!({}));
            pending.await.unwrap();
            process::send_raw(&handle, json!({"type":"prompt","message":"once"}))
                .await
                .unwrap();
            let canceled = Keeper::start(vec![handle.clone()], true, command(), ticket.clone())
                .await
                .unwrap()
                .unwrap();
            frames.write_all(b"{\"type\":\"agent_start\"}\n").unwrap();
            drop(canceled);
            assert!(!ticket.exists());
            let Some(OutEvent::Frame { frame, .. }) =
                tokio::time::timeout(TIMEOUT, rx.recv()).await.unwrap()
            else {
                panic!("lost frame during rollback")
            };
            assert_eq!(frame["type"], "agent_start");
            let mut keeper = Keeper::start(vec![handle], true, command(), ticket.clone())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(ticket.metadata().unwrap().permissions().mode() & 0o077, 0);
            keeper.check().unwrap();
            keeper.commit();
            rpc::registry().write().remove(&id);
        });
        drop(first);
        // Split an RPC frame across the gap. The new GUI must consume buffered
        // bytes before live output, with no second prompt or duplicate frame.
        frames
            .write_all(b"{\"type\":\"message_update\",\"part\":1}\n{\"type\":\"message_")
            .unwrap();
        runtime().block_on(async {
            assert_eq!(
                reconnect_from(sink, ticket.clone()).await.unwrap(),
                [id.clone()]
            );
            assert!(!ticket.exists());
            let handle = rpc::get_handle(&id).unwrap();
            assert_eq!(handle.pid, std::process::id());
            assert!(handle.streaming.load(Ordering::SeqCst));
            frames.write_all(b"end\",\"part\":2}\n").unwrap();
            assert!(matches!(
                rx.recv().await,
                Some(OutEvent::Process { running: true, .. })
            ));
            for expected in [1, 2] {
                let Some(OutEvent::Frame { frame, .. }) =
                    tokio::time::timeout(TIMEOUT, rx.recv()).await.unwrap()
                else {
                    panic!("lost progress")
                };
                assert_eq!(frame["part"], expected);
            }
            process::send_raw(&handle, json!({"type":"get_state"}))
                .await
                .unwrap();
            handle.flush_for_update().await.unwrap();
            drop(frames);
            assert!(handle.wait_exited(TIMEOUT).await);
            assert!(rpc::get_handle(&id).is_none());
        });
        let mut sent = String::new();
        commands.read_to_string(&mut sent).unwrap();
        let sent: Vec<Value> = sent
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(
            sent,
            [
                json!({"type":"prompt","message":"once"}),
                json!({"type":"get_state"})
            ]
        );
    }
}

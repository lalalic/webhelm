use crate::windows::{client_pid, pipe};
use std::{collections::VecDeque, io, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{BufReader, ReadHalf, WriteHalf},
    net::windows::named_pipe::NamedPipeServer,
    process::{Child, Command},
    time::timeout,
};
use webhelm_protocol::{FrameReader, MAX_FRAME, MAX_SYNC_FRAME};
pub(in crate::worker) struct Channels {
    pub async_read: FrameReader<BufReader<ReadHalf<NamedPipeServer>>>,
    pub async_write: WriteHalf<NamedPipeServer>,
    pub sync_read: FrameReader<BufReader<ReadHalf<NamedPipeServer>>>,
    pub sync_write: WriteHalf<NamedPipeServer>,
    pub outgoing: VecDeque<Vec<u8>>,
    pub offset: usize,
}
pub(in crate::worker) async fn spawn(node: &Path, entry: &Path) -> io::Result<(Child, Channels)> {
    let nonce = crate::windows::nonce()?;
    let prefix = format!(r"\\.\pipe\webhelm-worker-{}-{nonce}", std::process::id());
    let a = format!("{prefix}-async");
    let b = format!("{prefix}-sync");
    let asynchronous = pipe(&a, true)?;
    let synchronous = pipe(&b, true)?;
    let child = Command::new(node)
        .arg(entry)
        .env("WEBHELM_WORKER_ASYNC_PIPE", &a)
        .env("WEBHELM_WORKER_SYNC_PIPE", &b)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;
    let pid = child
        .id()
        .ok_or_else(|| io::Error::other("Worker PID unavailable"))?;
    timeout(Duration::from_secs(15), async {
        asynchronous.connect().await?;
        synchronous.connect().await?;
        Ok::<_, io::Error>(())
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Worker pipe handshake"))??;
    if client_pid(&asynchronous)? != pid || client_pid(&synchronous)? != pid {
        return Err(io::Error::other("Worker pipe client PID mismatch"));
    }
    let (ar, aw) = tokio::io::split(asynchronous);
    let (sr, sw) = tokio::io::split(synchronous);
    Ok((
        child,
        Channels {
            async_read: FrameReader::new(BufReader::new(ar), MAX_FRAME),
            async_write: aw,
            sync_read: FrameReader::new(BufReader::new(sr), MAX_SYNC_FRAME),
            sync_write: sw,
            outgoing: VecDeque::new(),
            offset: 0,
        },
    ))
}

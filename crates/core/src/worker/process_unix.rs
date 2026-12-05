use std::{
    collections::VecDeque,
    io,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{net::UnixStream as StdStream, process::CommandExt},
    },
    path::Path,
    process::Stdio,
};
use tokio::{
    io::BufReader,
    net::{
        UnixStream,
        unix::{OwnedReadHalf, OwnedWriteHalf},
    },
    process::{Child, Command},
};
use webhelm_protocol::{ASYNC_FD, FrameReader, MAX_FRAME, MAX_SYNC_FRAME, SYNC_FD};

pub(in crate::worker) struct Channels {
    pub async_read: FrameReader<BufReader<OwnedReadHalf>>,
    pub async_write: OwnedWriteHalf,
    pub sync_read: FrameReader<BufReader<OwnedReadHalf>>,
    pub sync_write: OwnedWriteHalf,
    pub outgoing: VecDeque<Vec<u8>>,
    pub offset: usize,
}

fn duplicate(fd: i32) -> io::Result<OwnedFd> {
    // Avoid dup2 collisions with the fixed inherited descriptor numbers.
    let new = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10) };
    if new < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fcntl returned a new owned descriptor.
    Ok(unsafe { OwnedFd::from_raw_fd(new) })
}

fn parent_socket(stream: StdStream) -> io::Result<UnixStream> {
    stream.set_nonblocking(true)?;
    UnixStream::from_std(stream)
}

pub(in crate::worker) async fn spawn(node: &Path, entry: &Path) -> io::Result<(Child, Channels)> {
    let (parent_async, child_async) = StdStream::pair()?;
    let (parent_sync, child_sync) = StdStream::pair()?;
    let a = duplicate(child_async.as_raw_fd())?;
    let b = duplicate(child_sync.as_raw_fd())?;
    let (async_read, async_write) = parent_socket(parent_async)?.into_split();
    let (sync_read, sync_write) = parent_socket(parent_sync)?.into_split();
    let mut command = Command::new(node);
    command
        .arg(entry)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    // SAFETY: the child pre-exec callback only uses async-signal-safe dup2.
    unsafe {
        command.as_std_mut().pre_exec(move || {
            if libc::dup2(a.as_raw_fd(), ASYNC_FD) < 0 || libc::dup2(b.as_raw_fd(), SYNC_FD) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn()?;
    drop(command);
    drop(child_async);
    drop(child_sync);
    Ok((
        child,
        Channels {
            async_read: FrameReader::new(BufReader::new(async_read), MAX_FRAME),
            async_write,
            sync_read: FrameReader::new(BufReader::new(sync_read), MAX_SYNC_FRAME),
            sync_write,
            outgoing: VecDeque::new(),
            offset: 0,
        },
    ))
}

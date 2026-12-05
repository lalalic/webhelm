//! Bounded newline JSON IPC, with platform-specific local endpoints.
use serde_json::{Value, json};
use std::{io, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    time::timeout,
};
const LIMIT: u64 = 8_000_000;
#[cfg(unix)]
mod unix {
    use std::{
        fs::{self, File, OpenOptions},
        io::{self, Write},
        os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
        path::{Path, PathBuf},
    };
    use tokio::net::{UnixListener, UnixStream};

    struct OwnedPath {
        path: PathBuf,
        dev: u64,
        ino: u64,
    }
    impl OwnedPath {
        fn capture(path: &Path) -> io::Result<Self> {
            let m = fs::symlink_metadata(path)?;
            Ok(Self {
                path: path.to_owned(),
                dev: m.dev(),
                ino: m.ino(),
            })
        }
    }
    impl Drop for OwnedPath {
        fn drop(&mut self) {
            if let Ok(m) = fs::symlink_metadata(&self.path)
                && m.dev() == self.dev
                && m.ino() == self.ino
            {
                let _ = fs::remove_file(&self.path);
            }
        }
    }

    pub struct IpcEndpoint {
        listener: UnixListener,
        _socket: OwnedPath,
        _lock: OwnedPath,
        _lock_file: File,
    }
    impl IpcEndpoint {
        pub fn bind(path: &Path, lock: &Path) -> io::Result<Self> {
            let parent = path
                .parent()
                .ok_or_else(|| io::Error::other("Socket requires a parent"))?;
            let m = fs::symlink_metadata(parent)?;
            if !m.is_dir()
                || m.mode() & 0o077 != 0
                || m.uid() != unsafe { libc::geteuid() }
                || lock.parent() != Some(parent)
                || path == lock
            {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "IPC requires a private owned runtime directory",
                ));
            }
            // Do not replace a running daemon, stale lock, or foreign socket.
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(lock)?;
            let owned_lock = OwnedPath::capture(lock)?;
            writeln!(file, "{}", std::process::id())?;
            let listener = UnixListener::bind(path)?;
            let owned_socket = OwnedPath::capture(path)?;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
            Ok(Self {
                listener,
                _socket: owned_socket,
                _lock: owned_lock,
                _lock_file: file,
            })
        }
        pub async fn accept(&self) -> io::Result<UnixStream> {
            Ok(self.listener.accept().await?.0)
        }
    }
}
#[cfg(unix)]
pub use unix::IpcEndpoint;
#[cfg(windows)]
#[path = "ipc_windows.rs"]
mod windows;
#[cfg(windows)]
pub use windows::IpcEndpoint;
/// One newline-delimited JSON request, one response. Once a handler starts
/// it is not cancelled merely because the client disconnects.
pub async fn serve_connection<S, F, Fut>(stream: S, handler: F) -> io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnOnce(Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let (read, mut write) = tokio::io::split(stream);
    let mut read = BufReader::new(read).take(LIMIT + 1);
    let mut data = Vec::new();
    let n = timeout(Duration::from_secs(10), read.read_until(b'\n', &mut data))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "IPC request timed out"))??;
    let response = if n as u64 > LIMIT {
        json!({"error":"WebHelm IPC request too large"})
    } else if data.last() != Some(&b'\n') {
        json!({"error":"Incomplete WebHelm IPC request"})
    } else {
        match serde_json::from_slice::<Value>(&data) {
            Ok(v) if v.is_object() => match handler(v).await {
                Ok(v) => v,
                Err(e) => json!({"error":e}),
            },
            _ => json!({"error":"Invalid WebHelm IPC request"}),
        }
    };
    let mut bytes = serde_json::to_vec(&response).map_err(io::Error::other)?;
    if bytes.len() as u64 >= LIMIT {
        bytes = serde_json::to_vec(&json!({"error":"WebHelm IPC response too large"})).unwrap();
    }
    bytes.push(b'\n');
    timeout(Duration::from_secs(10), write.write_all(&bytes))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "IPC response write timed out"))??;
    write.shutdown().await
}

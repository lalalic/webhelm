//! Private local named pipe. A stable Windows file lock and first pipe
//! instance prevent two owners. Never remove an ambiguous prior receipt.
use crate::windows::{nonce, pipe, pipe_name, private_path};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};
use tokio::net::windows::named_pipe::NamedPipeServer;
pub struct IpcEndpoint {
    name: String,
    listener: tokio::sync::Mutex<NamedPipeServer>,
    lock: PathBuf,
    _owner: File,
}
impl IpcEndpoint {
    pub fn bind(path: &Path, lock: &Path) -> io::Result<Self> {
        let parent = path
            .parent()
            .ok_or_else(|| io::Error::other("Missing IPC parent"))?;
        if lock.parent() != Some(parent) || path == lock || !fs::symlink_metadata(parent)?.is_dir()
        {
            return Err(io::Error::other("Invalid IPC layout"));
        }
        private_path(parent, true)?;
        let token = nonce()?;
        let name = pipe_name(&token)?;
        let mut file = OpenOptions::new().write(true).create_new(true).open(lock)?;
        // If pipe creation fails, preserve the receipt rather than risk takeover.
        writeln!(
            file,
            "{}",
            serde_json::json!({"pid":std::process::id(),"nonce":token})
        )?;
        file.sync_all()?;
        private_path(lock, false)?;
        let listener = pipe(&name, true)?;
        Ok(Self {
            name,
            listener: tokio::sync::Mutex::new(listener),
            lock: lock.to_owned(),
            _owner: file,
        })
    }
    pub async fn accept(&self) -> io::Result<NamedPipeServer> {
        let mut server = self.listener.lock().await;
        server.connect().await?;
        let next = pipe(&self.name, false)?;
        Ok(std::mem::replace(&mut *server, next))
    }
}
impl Drop for IpcEndpoint {
    fn drop(&mut self) {
        // Windows permits deleting a file opened with std's default sharing mode.
        // Only remove our own create_new receipt, never a foreign lock.
        if fs::read_to_string(&self.lock).is_ok_and(|s| {
            serde_json::from_str::<serde_json::Value>(&s).is_ok_and(|v| {
                v["pid"] == std::process::id()
                    && v["nonce"].as_str().and_then(|n| pipe_name(n).ok()).as_ref()
                        == Some(&self.name)
            })
        }) {
            let _ = fs::remove_file(&self.lock);
        }
    }
}

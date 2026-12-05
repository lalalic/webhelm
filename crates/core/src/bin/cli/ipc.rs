use serde_json::{Value, json};
use std::{env, fs, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    time::timeout,
};

#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(unix)]
use tokio::net::UnixStream;
#[cfg(windows)]
use tokio::net::windows::named_pipe::ClientOptions;
pub fn home() -> Result<PathBuf, String> {
    #[cfg(unix)]
    {
        env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or("HOME required".into())
    }
    #[cfg(windows)]
    {
        webhelm_core::windows::home()
    }
}
pub fn config() -> Result<PathBuf, String> {
    Ok(env::var_os("WEBHELM_CONFIG_ROOT")
        .map(PathBuf::from)
        .unwrap_or(home()?.join(".config/webhelm")))
}
pub fn runtime() -> Result<PathBuf, String> {
    Ok(env::var_os("WEBHELM_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or(config()?.join("runtime")))
}
pub fn socket() -> Result<PathBuf, String> {
    Ok(env::var_os("WEBHELM_SOCKET")
        .map(PathBuf::from)
        .unwrap_or(runtime()?.join("session-node.sock")))
}
fn present(p: &std::path::Path) -> Result<bool, String> {
    match fs::symlink_metadata(p) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}
pub fn selection() -> Result<Value, String> {
    let p = config()?.join("engine-selection.json");
    if !present(&p)? {
        return Ok(json!({"schema":1,"engine":"node"}));
    }
    let m = fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    if m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err("Invalid private engine receipt".into());
    }
    #[cfg(windows)]
    webhelm_core::windows::private_path(&p, false).map_err(|e| e.to_string())?;
    if !m.is_file() || m.len() > 16384 {
        return Err("Invalid private engine receipt".into());
    }
    let v: Value = serde_json::from_slice(&fs::read(p).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if v["schema"] != 1 || !matches!(v["engine"].as_str(), Some("node" | "rust")) {
        return Err("Invalid engine selection".into());
    }
    if v["engine"] == "rust"
        && (!v["release"]
            .as_str()
            .is_some_and(|s| std::path::Path::new(s).is_absolute())
            || !v["sha256"].as_str().is_some_and(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            || !v["version"].as_str().is_some_and(|s| {
                s.split('.').count() == 3
                    && s.split('.')
                        .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            }))
    {
        return Err("Invalid Rust engine selection".into());
    }
    Ok(v)
}
fn duration(op: &str) -> Duration {
    let ms = match op {
        "ping" => 5000,
        "heartbeat" | "list" => 15000,
        "capacity" => 30000,
        "stop" | "start" | "start-local-file" | "design-start-local-file" => 90000,
        "stop-all" | "stop-workspace" => 120000,
        "exec" => 45000,
        "platform-run" => 240000,
        _ => 60000,
    };
    Duration::from_millis(
        env::var("WEBHELM_IPC_TIMEOUT_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|n| *n > 0)
            .map(|n| n.clamp(50, 300000))
            .unwrap_or(ms),
    )
}
pub async fn request(payload: Value) -> Result<Value, String> {
    let op = payload["op"].as_str().unwrap_or("unknown");
    let mut bytes = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    if bytes.len() > 8_000_000 {
        return Err("WebHelm IPC request too large".into());
    }
    timeout(duration(op), async {
        #[cfg(unix)]
        let mut conn = UnixStream::connect(socket()?)
            .await
            .map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let mut conn = {
            let lock = env::var_os("WEBHELM_LOCK")
                .map(PathBuf::from)
                .unwrap_or(runtime()?.join("session-node.lock"));
            webhelm_core::windows::private_path(&lock, false).map_err(|e| e.to_string())?;
            if fs::metadata(&lock).map_err(|e| e.to_string())?.len() > 1024 {
                return Err("Invalid Windows IPC receipt size".into());
            }
            let v: Value = serde_json::from_slice(&fs::read(&lock).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
            let pid = v["pid"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|p| *p > 1)
                .ok_or("Invalid IPC PID")?;
            let name =
                webhelm_core::windows::pipe_name(v["nonce"].as_str().ok_or("Missing IPC nonce")?)
                    .map_err(|e| e.to_string())?;
            let client = loop {
                match ClientOptions::new().open(&name) {
                    Ok(p) => break p,
                    Err(e) if e.raw_os_error() == Some(231) => {
                        tokio::time::sleep(Duration::from_millis(25)).await
                    }
                    Err(e) => return Err(e.to_string()),
                }
            };
            if webhelm_core::windows::server_pid(&client).map_err(|e| e.to_string())? != pid {
                return Err("Windows IPC server PID mismatch".into());
            }
            client
        };
        conn.write_all(&bytes).await.map_err(|e| e.to_string())?;
        let mut line = Vec::new();
        BufReader::new(conn)
            .take(8_000_001)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|e| e.to_string())?;
        if line.len() > 8_000_000 {
            return Err("WebHelm IPC response too large".into());
        }
        if line.last() != Some(&b'\n') {
            return Err(format!("WebHelm IPC {op} closed without response"));
        }
        let result: Value = serde_json::from_slice(&line).map_err(|e| e.to_string())?;
        if let Some(e) = result["error"].as_str().filter(|s| !s.is_empty()) {
            return Err(e.into());
        }
        Ok(result)
    })
    .await
    .map_err(|_| format!("WebHelm IPC {op} timed out"))?
}
pub async fn ready() -> Result<Value, String> {
    if env::var("WEBHELM_RUST_ONLY").as_deref() == Ok("1") {
        let p = request(json!({"op":"ping"})).await?;
        if p["ok"] != true || p["implementation"] != "rust-development" {
            return Err("Expected the isolated Rust development daemon".into());
        }
        return Ok(p);
    }
    let standard = config()?.join("runtime");
    if runtime()? != standard
        || socket()? != standard.join("session-node.sock")
        || env::var_os("WEBHELM_LOCK").is_some_and(|p| p != standard.join("session-node.lock"))
    {
        return Err("Explicit isolated Rust runtime required (WEBHELM_RUST_ONLY=1)".into());
    }
    if present(&config()?.join("engine-switch.lock"))? {
        return Err(
            "Engine switch is in progress or unresolved; refusing implicit daemon startup".into(),
        );
    }
    let choice = selection()?;
    let p = match request(json!({"op":"ping"})).await {
        Ok(p) => p,
        Err(_) if choice["engine"] == "rust" => {
            // Existing verified lifecycle transaction retains startup/recovery ownership.
            super::compat(&["ensure".into()])?;
            request(json!({"op":"ping"})).await?
        }
        Err(e) => return Err(format!("No Rust release selected; run webhelm setup: {e}")),
    };
    if p["ok"] != true
        || choice["engine"] != "rust"
        || p["implementation"] != "rust-production"
        || p["version"] != choice["version"]
        || p["release_root"] != choice["release"]
    {
        return Err("Run explicit verified Rust engine migration before using the 3.0 CLI".into());
    }
    if present(&config()?.join("engine-switch.lock"))? || selection()? != choice {
        return Err("Engine selection changed during startup".into());
    }
    Ok(p)
}
pub async fn owned(id: &str) -> Result<(), String> {
    if id.is_empty() {
        return Err("session id is required".into());
    }
    let list = request(json!({"op":"list"})).await?;
    if !list["sessions"].as_array().is_some_and(|s| {
        s.iter()
            .any(|v| v["workspace"] == "WebHelm" && v["session_id"] == id)
    }) {
        return Err(format!(
            "Session {id} is not owned by the WebHelm CLI workspace"
        ));
    }
    Ok(())
}

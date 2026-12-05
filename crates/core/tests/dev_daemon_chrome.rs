// Run the actual Rust executable and the unchanged Node CLI in separate
// processes. The executable launches its own isolated Chrome and refuses
// to reuse any existing profile directory.
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    process::Command,
    time::{sleep, timeout},
};

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
async fn cli(root: &Path, node: &Path, runtime: &Path, args: &[&str]) -> std::process::Output {
    Command::new(node)
        .arg(root.join("bin/webhelm.mjs"))
        .args(args)
        .env("WEBHELM_SOURCE_MODE", "1")
        .env("WEBHELM_RUST_ONLY", "1")
        .env("WEBHELM_RUNTIME_DIR", runtime)
        .env("WEBHELM_SOCKET", runtime.join("session-node.sock"))
        .env("WEBHELM_LOCK", runtime.join("session-node.lock"))
        .env("WEBHELM_CONFIG_ROOT", runtime.join("config"))
        .env("WEBHELM_LOCAL_ROOT", runtime.join("local"))
        .env("WEBHELM_CDP_URL", "http://127.0.0.1:1")
        .stdin(Stdio::null())
        .output()
        .await
        .unwrap()
}
async fn json_cli(root: &Path, node: &Path, runtime: &Path, args: &[&str]) -> Value {
    let output = cli(root, node, runtime, args).await;
    assert!(
        output.status.success(),
        "CLI failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}
async fn ping(socket: &Path) -> Option<Value> {
    timeout(Duration::from_millis(400), async {
        let mut stream = UnixStream::connect(socket).await.ok()?;
        stream.write_all(b"{\"op\":\"ping\"}\n").await.ok()?;
        let mut reply = String::new();
        BufReader::new(stream).read_line(&mut reply).await.ok()?;
        serde_json::from_str(&reply).ok()
    })
    .await
    .ok()
    .flatten()
}
#[tokio::test]
#[ignore = "requires local Chrome and Node; creates disposable daemon/profile"]
async fn isolated_executable_legacy_cli_and_graceful_cleanup() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let scratch = Scratch(PathBuf::from(format!(
        "/tmp/wh-rust-dev-{}-{nonce}",
        std::process::id()
    )));
    std::fs::create_dir(&scratch.0).unwrap();
    let runtime = scratch.0.join("runtime");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    let node =
        PathBuf::from(std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into()));
    let chrome =
        PathBuf::from(std::env::var_os("WEBHELM_TEST_CHROME").unwrap_or_else(|| {
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()
        }));
    let bin = env!("CARGO_BIN_EXE_webhelm-rust-dev");
    let mut child = Command::new(bin)
        .arg("--isolated")
        .arg("--runtime-dir")
        .arg(&runtime)
        .arg("--repo-root")
        .arg(&root)
        .arg("--node")
        .arg(&node)
        .arg("--chrome")
        .arg(&chrome)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pid = child.id().unwrap();
    let socket = runtime.join("session-node.sock");
    let ready = timeout(Duration::from_secs(25), async {
        loop {
            if let Some(v) = ping(&socket).await {
                break v;
            }
            assert!(
                child.try_wait().unwrap().is_none(),
                "Rust daemon exited before ready"
            );
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(ready["implementation"], "rust-development");
    assert_eq!(ready["pid"], pid);
    let second = Command::new(bin)
        .arg("--isolated")
        .arg("--runtime-dir")
        .arg(&runtime)
        .arg("--repo-root")
        .arg(&root)
        .arg("--node")
        .arg(&node)
        .arg("--chrome")
        .arg(&chrome)
        .output()
        .await
        .unwrap();
    assert!(!second.status.success());
    assert!(String::from_utf8_lossy(&second.stderr).contains("must be new"));
    let start = json_cli(
        &root,
        &node,
        &runtime,
        &[
            "session",
            "start",
            "--url",
            "data:text/html,<title>Rust daemon</title>",
        ],
    )
    .await;
    let id = start["session_id"].as_str().unwrap();
    let code = runtime.join("code.mjs");
    std::fs::write(&code, "await wait_for_load();\nawait title()").unwrap();
    assert_eq!(
        json_cli(
            &root,
            &node,
            &runtime,
            &["session", "exec", id, "--code-file", code.to_str().unwrap()]
        )
        .await["value"],
        "Rust daemon"
    );
    assert_eq!(
        json_cli(&root, &node, &runtime, &["session", "list"]).await["session_count"],
        1
    );
    // An active Session blocks upgrade; no existing Session is evicted.
    let mut stream = UnixStream::connect(&socket).await.unwrap();
    stream
        .write_all(b"{\"op\":\"upgrade-prepare\"}\n")
        .await
        .unwrap();
    let mut reply = String::new();
    BufReader::new(stream).read_line(&mut reply).await.unwrap();
    let deferred: Value = serde_json::from_str(&reply).unwrap();
    assert_eq!(deferred["deferred"], true);
    assert_eq!(deferred["reason"], "daemon_busy");
    // A real local HTML file and relative script are served on an isolated
    // loopback port, and that port closes when its Session is stopped.
    let dir = scratch.0.join("site");
    std::fs::create_dir(&dir).unwrap();
    let html = dir.join("index.html");
    std::fs::write(
        &html,
        r#"<title>Loading</title><script src="app.js"></script>"#,
    )
    .unwrap();
    std::fs::write(dir.join("app.js"), "document.title='Local HTML proof';").unwrap();
    let local = json_cli(
        &root,
        &node,
        &runtime,
        &["session", "start", "--file", html.to_str().unwrap()],
    )
    .await;
    let local_id = local["session_id"].as_str().unwrap();
    let url = local["url"].as_str().unwrap();
    assert!(url.starts_with("http://127.0.0.1:"));
    assert_eq!(
        json_cli(
            &root,
            &node,
            &runtime,
            &[
                "session",
                "exec",
                local_id,
                "--code-file",
                code.to_str().unwrap()
            ]
        )
        .await["value"],
        "Local HTML proof"
    );
    let port = url
        .split('/')
        .nth(2)
        .unwrap()
        .split(':')
        .next_back()
        .unwrap()
        .parse::<u16>()
        .unwrap();
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
    );
    assert_eq!(
        json_cli(&root, &node, &runtime, &["session", "stop", local_id]).await["returned_to_idle"],
        true
    );
    assert!(
        tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err()
    );
    println!("RUST LOCAL FILE PASS: relative script executed, per-session HTTP server closed");
    // Leave the Session active. SIGTERM must drain/release it and reap Chrome.
    assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGTERM) }, 0);
    let output = timeout(Duration::from_secs(30), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        output.status.success(),
        "shutdown failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let lines: Vec<Value> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    let startup = lines.iter().find(|v| v["ready"] == true).unwrap();
    let stopped = lines.iter().find(|v| v["stopped"] == true).unwrap();
    assert_eq!(stopped["held_leases"], 0);
    assert_eq!(stopped["cleanup"]["stopped_count"], 1);
    let chrome_pid = startup["chrome_pid"].as_u64().unwrap();
    assert_eq!(unsafe { libc::kill(chrome_pid as i32, 0) }, -1);
    assert!(!socket.exists());
    assert!(!runtime.join("session-node.lock").exists());
    // Rust-only CLI must not start the legacy daemon when the endpoint is gone.
    let failed = cli(&root, &node, &runtime, &["session", "list"]).await;
    assert!(!failed.status.success());
    assert!(!socket.exists());
    assert!(!runtime.join("session-node.lock").exists());
    println!(
        "RUST DEV DAEMON PASS: independent executable, legacy CLI, exclusive fresh profile, SIGTERM Session drain and Chrome reap, Rust-only no fallback"
    );
}

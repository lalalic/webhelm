use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, UnixStream},
    process::Command,
    time::{sleep, timeout},
};

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
async fn request(socket: &Path, value: Value) -> Result<Value, String> {
    let mut stream = UnixStream::connect(socket)
        .await
        .map_err(|e| e.to_string())?;
    stream
        .write_all(format!("{value}\n").as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(stream)
        .read_line(&mut line)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&line).map_err(|e| e.to_string())
}
async fn ready(socket: &Path, previous: Option<u64>) -> Value {
    timeout(Duration::from_secs(25), async {
        loop {
            if let Ok(Ok(v)) = timeout(
                Duration::from_millis(300),
                request(socket, json!({"op":"ping"})),
            )
            .await
                && v["implementation"] == "rust-development"
                && v["pid"].as_u64() != previous
            {
                break v;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap()
}
fn group_workers(group: u64) -> Vec<u64> {
    let output = std::process::Command::new("ps")
        .args(["-axo", "pid=,pgid=,stat=,command="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let fields: Vec<_> = line.split_whitespace().take(3).collect();
            if fields.len() == 3
                && fields[1].parse::<u64>().ok() == Some(group)
                && !fields[2].starts_with('Z')
                && (line.contains("action-worker/session-process.mjs")
                    || line.contains("service-worker/bridge.mjs"))
            {
                fields[0].parse().ok()
            } else {
                None
            }
        })
        .collect()
}
#[tokio::test]
#[ignore = "requires isolated real Chrome and Node; force-kills only supervised fixture daemon"]
async fn supervisor_reaps_workers_and_recovers_profile_after_sigkill() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let scratch = Scratch(PathBuf::from(format!(
        "/tmp/wh-supervisor-{}-{nonce}",
        std::process::id()
    )));
    std::fs::create_dir(&scratch.0).unwrap();
    let runtime = scratch.0.join("runtime");
    let socket = runtime.join("session-node.sock");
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
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", server.local_addr().unwrap());
    let server = tokio::spawn(async move {
        while let Ok((mut stream, _)) = server.accept().await {
            tokio::spawn(async move {
                let mut buf = [0; 4096];
                let _ = stream.read(&mut buf).await;
                let body = "<title>Recovery fixture</title>";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            });
        }
    });
    let output = std::fs::File::create(scratch.0.join("supervisor.log")).unwrap();
    let errors = output.try_clone().unwrap();
    let mut supervisor = Command::new(env!("CARGO_BIN_EXE_webhelm-rust-dev"))
        .args(["--supervise", "--isolated", "--runtime-dir"])
        .arg(&runtime)
        .arg("--repo-root")
        .arg(&root)
        .arg("--node")
        .arg(node)
        .arg("--chrome")
        .arg(chrome)
        .stdout(Stdio::from(output))
        .stderr(Stdio::from(errors))
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let supervisor_pid = supervisor.id().unwrap();
    let test_runtime = runtime.clone();
    let test_socket = socket.clone();
    let result = async move {
        let runtime = test_runtime;
        let socket = test_socket;
        let first = ready(&socket, None).await;
        let pid = first["pid"].as_u64().unwrap();
        let session = request(&socket, json!({"op":"start","url":url}))
            .await
            .unwrap();
        let id = session["session_id"].as_str().unwrap();
        let set=request(&socket,json!({"op":"exec","session_id":id,"code":"await wait_for_load();\nawait js(\"localStorage.setItem('webhelmProof','persisted');document.title\")"})).await.unwrap();
        assert_eq!(set["value"], "Recovery fixture");
        // Allow Chrome to flush localStorage. Then leave a CPU-bound worker
        // running; the old worker cannot handle EOF on its JS event loop.
        sleep(Duration::from_secs(8)).await;
        let pending_socket = socket.clone();
        let pending_id = id.to_owned();
        let blocked = tokio::spawn(async move {
            request(&pending_socket,json!({"op":"exec","session_id":pending_id,"code":"await Promise.resolve();\nwhile(true){}"})).await
        });
        sleep(Duration::from_millis(200)).await;
        let workers = group_workers(pid);
        assert_eq!(
            workers.len(),
            2,
            "expected policy child plus actual Action Worker"
        );
        assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);
        let second = ready(&socket, Some(pid)).await;
        let pid2 = second["pid"].as_u64().unwrap();
        assert_ne!(pid, pid2);
        assert!(
            group_workers(pid).is_empty(),
            "old Worker/Policy group must be dead"
        );
        let _ = blocked.await;
        assert_eq!(
            request(&socket, json!({"op":"list"})).await.unwrap()["session_count"],
            0
        );
        assert!(
            request(&socket, json!({"op":"heartbeat","session_id":id}))
                .await
                .unwrap()["error"]
                .is_string()
        );
        let next = request(&socket, json!({"op":"start","url":url}))
            .await
            .unwrap();
        let next_id = next["session_id"].as_str().unwrap();
        let read=request(&socket,json!({"op":"exec","session_id":next_id,"code":"await wait_for_load();\nawait js(\"localStorage.getItem('webhelmProof')\")"})).await.unwrap();
        assert_eq!(
            read["value"], "persisted",
            "same isolated profile should preserve site data"
        );
        assert_eq!(
            request(&socket, json!({"op":"stop","session_id":next_id}))
                .await
                .unwrap()["returned_to_idle"],
            true
        );
        assert!(
            !runtime.join("chrome-2").exists(),
            "crash recovery reuses original verified profile"
        );
        let marker: Value = serde_json::from_slice(
            &std::fs::read(runtime.join("running-generation.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(marker["generation"], 2);
        assert_eq!(marker["profile_generation"], 1);
    };
    // Ensure cleanup even if an assertion panics in the test body.
    let test = tokio::spawn(result);
    let result = test.await;
    let _ = unsafe { libc::kill(supervisor_pid as i32, libc::SIGTERM) };
    let status = timeout(Duration::from_secs(30), supervisor.wait())
        .await
        .unwrap()
        .unwrap();
    server.abort();
    let logs = std::fs::read_to_string(scratch.0.join("supervisor.log")).unwrap();
    assert!(status.success(), "{logs}");
    if let Err(e) = result {
        panic!("Recovery test: {e}\n{logs}");
    }
    assert!(logs.contains("\"crash_recovered\":true"), "{logs}");
    assert!(!socket.exists());
    println!(
        "RUST SUPERVISOR CHROME PASS: actual SIGKILL, CPU-bound Worker and Policy group cleanup, stale socket recovery, same Chrome profile localStorage, expired old Session, clean second generation shutdown"
    );
}

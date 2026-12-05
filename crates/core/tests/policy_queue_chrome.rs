use serde_json::{Value, json};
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
async fn call(socket: &Path, value: Value) -> Value {
    request(socket, value).await.unwrap()
}
async fn cli(root: &Path, node: &Path, runtime: &Path, platforms: &Path, args: &[&str]) -> Value {
    let result = Command::new(node)
        .arg(root.join("bin/webhelm.mjs"))
        .args(args)
        .env("WEBHELM_SOURCE_MODE", "1")
        .env("WEBHELM_RUST_ONLY", "1")
        .env("WEBHELM_RUNTIME_DIR", runtime)
        .env("WEBHELM_SOCKET", runtime.join("session-node.sock"))
        .env("WEBHELM_LOCK", runtime.join("session-node.lock"))
        .env("WEBHELM_CONFIG_ROOT", runtime.join("config"))
        .env("WEBHELM_LOCAL_ROOT", runtime.join("local"))
        .env("WEBHELM_ACTIONS_HOME", runtime.join("local"))
        .env("WEBHELM_PLATFORM_DIR", platforms)
        .env_remove("WEBHELM_PACKS_HOME")
        .stdin(Stdio::null())
        .output()
        .await
        .unwrap();
    assert!(
        result.status.success(),
        "CLI: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}
#[tokio::test]
#[ignore = "requires local Chrome and Node; disposable policy DB, no external sends"]
async fn rust_scheduler_runs_unchanged_js_policy_and_actual_node_actions() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let scratch = Scratch(PathBuf::from(format!(
        "/tmp/wh-rust-q-{}-{nonce}",
        std::process::id()
    )));
    std::fs::create_dir(&scratch.0).unwrap();
    let runtime = scratch.0.join("runtime");
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    let platforms = root.join("crates/core/tests/fixtures/policy-platforms");
    let node =
        PathBuf::from(std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into()));
    let chrome =
        PathBuf::from(std::env::var_os("WEBHELM_TEST_CHROME").unwrap_or_else(|| {
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()
        }));
    let mut child = Command::new(env!("CARGO_BIN_EXE_webhelm-rust-dev"))
        .arg("--isolated")
        .arg("--runtime-dir")
        .arg(&runtime)
        .arg("--repo-root")
        .arg(&root)
        .arg("--node")
        .arg(&node)
        .arg("--chrome")
        .arg(&chrome)
        .arg("--platforms-root")
        .arg(&platforms)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let pid = child.id().unwrap();
    let socket = runtime.join("session-node.sock");
    let ping = timeout(Duration::from_secs(25), async {
        loop {
            if let Ok(Ok(v)) = timeout(
                Duration::from_millis(300),
                request(&socket, json!({"op":"ping"})),
            )
            .await
            {
                break v;
            }
            assert!(
                child.try_wait().unwrap().is_none(),
                "Daemon exited before ready"
            );
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(ping["implementation"], "rust-development");
    let ready = scratch.0.join("ready");
    let output = scratch.0.join("deliveries.jsonl");
    let cfg = |key: &str, message: &str, mergeable: bool| json!({"idempotency_key":key,"message":message,"group":"same-thread","ready_file":ready,"output_file":output,"mergeable":mergeable});
    let enqueue = |config| json!({"op":"queue-enqueue","platform":"proof","queue":"delivery","config":config});
    let a = cfg("a", "A", false);
    let first = call(&socket, enqueue(a.clone())).await;
    assert_eq!(first["ok"], true, "{first}");
    let duplicate = call(&socket, enqueue(a.clone())).await;
    assert_eq!(duplicate["queue_id"], first["queue_id"]);
    assert!(
        call(&socket, enqueue(cfg("a", "different", false))).await["error"]
            .as_str()
            .unwrap()
            .contains("idempotency")
    );
    let config_file = scratch.0.join("config.json");
    std::fs::write(&config_file, cfg("b", "B", true).to_string()).unwrap();
    let second = cli(
        &root,
        &node,
        &runtime,
        &platforms,
        &[
            "platform",
            "run",
            "proof",
            "deliver",
            "--config",
            config_file.to_str().unwrap(),
        ],
    )
    .await;
    assert_eq!(second["result"]["status"], "queued", "{second}");
    let bid = second["result"]["queue_id"].clone();
    let merged = call(&socket, enqueue(cfg("c", "C", true))).await;
    assert_eq!(
        merged["queue_id"], bid,
        "merge must preserve pending tail id"
    );
    let alias = call(&socket, enqueue(cfg("c", "C", true))).await;
    assert_eq!(alias["queue_id"], bid);
    let d = call(&socket, enqueue(cfg("d", "D", false))).await;
    assert_eq!(
        call(
            &socket,
            json!({"op":"queue-cancel","queue_id":d["queue_id"]})
        )
        .await["state"],
        "CANCELLED"
    );
    assert!(!output.exists());
    assert_eq!(
        call(&socket, json!({"op":"credits-status"})).await["balance"],
        0
    );
    let paid=call(&socket,json!({"op":"platform-run","platform":"proof","action":"paid","auto_session":true,"config":{}})).await;
    assert_eq!(paid["result"]["ok"], false);
    assert!(
        paid["result"]["error"]
            .as_str()
            .unwrap()
            .contains("Insufficient local credits")
    );
    assert_eq!(paid["result"]["cleanup"]["returned_to_idle"], true);

    std::fs::write(&ready, "go").unwrap();
    timeout(Duration::from_secs(25), async {
        loop {
            let list = call(&socket, json!({"op":"queue-list"})).await;
            if list["items"].as_array().is_some_and(Vec::is_empty) && output.is_file() {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let deliveries: Vec<Value> = std::fs::read_to_string(&output)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(
        deliveries,
        json!([{"message":"A","group":"same-thread"},{"message":"B+C","group":"same-thread"}])
            .as_array()
            .unwrap()
            .clone()
    );
    // Leave a real durable, not-ready item queued across the daemon restart.
    std::fs::remove_file(&ready).unwrap();
    let pending = call(&socket, enqueue(cfg("e", "E", false))).await;
    timeout(Duration::from_secs(10), async {
        loop {
            let list = call(&socket, json!({"op":"queue-list"})).await;
            if list["items"].as_array().is_some_and(|rows| {
                rows.iter().any(|row| {
                    row["id"] == pending["queue_id"]
                        && row["state"] == "QUEUED"
                        && row["receipt"] == "not_ready"
                })
            }) {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    // The pending durable item must remain untouched throughout the
    // prepare/commit interval, even when the readiness condition changes.
    let prepared = timeout(Duration::from_secs(8), async {
        loop {
            let v = call(&socket, json!({"op":"upgrade-prepare"})).await;
            if v["ready"] == true {
                break v;
            }
            assert_eq!(v["deferred"], true);
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(prepared["pid"], pid);
    assert_eq!(
        call(&socket, json!({"op":"ping"})).await["queue_paused"],
        true
    );
    assert!(
        call(&socket, json!({"op":"start","url":"about:blank"})).await["error"]
            .as_str()
            .unwrap()
            .contains("upgrade in progress")
    );
    assert!(call(&socket, enqueue(cfg("blocked", "BLOCKED", false))).await["error"].is_string());
    std::fs::write(&ready, "ready").unwrap();
    sleep(Duration::from_millis(600)).await;
    assert_eq!(std::fs::read_to_string(&output).unwrap().lines().count(), 2);
    std::fs::remove_file(&ready).unwrap();
    assert_eq!(
        call(&socket, json!({"op":"upgrade-release"})).await["released"],
        true
    );
    assert_eq!(
        call(&socket, json!({"op":"ping"})).await["queue_paused"],
        false
    );
    timeout(Duration::from_secs(8), async {
        loop {
            if call(&socket, json!({"op":"upgrade-prepare"})).await["ready"] == true {
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        call(&socket, json!({"op":"upgrade-commit"})).await["stopping"],
        true
    );
    println!(
        "RUST UPGRADE CHROME PASS: prepare fence, blocked IPC and scheduling, release, commit, durable queue retained"
    );

    let stopped = timeout(Duration::from_secs(30), child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        stopped.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&stopped.stdout),
        String::from_utf8_lossy(&stopped.stderr)
    );
    let db = runtime.join("services/queues/proof/delivery.sqlite3");
    let rows=Command::new(&node).args(["--input-type=module","-e",r#"import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[1],{readOnly:true});console.log(JSON.stringify(db.prepare('SELECT id,state,attempts,receipt FROM items ORDER BY seq').all()));db.close();"#]).arg(db).output().await.unwrap();
    assert!(
        rows.status.success(),
        "{}",
        String::from_utf8_lossy(&rows.stderr)
    );
    let rows: Value = serde_json::from_slice(&rows.stdout).unwrap();
    assert_eq!(rows[0]["id"], first["queue_id"]);
    assert_eq!(rows[1]["id"], bid);
    assert_eq!(rows[0]["state"], "SENT");
    assert_eq!(rows[1]["state"], "SENT");
    assert_eq!(rows[0]["attempts"], 1);
    assert_eq!(rows[1]["attempts"], 1);
    assert_eq!(rows[0]["receipt"], "dom-click");
    assert_eq!(rows[1]["receipt"], "dom-click");
    assert_eq!(rows[2]["state"], "CANCELLED");
    assert_eq!(rows[3]["id"], pending["queue_id"]);
    assert_eq!(rows[3]["state"], "QUEUED");
    let marker: Value =
        serde_json::from_slice(&std::fs::read(runtime.join("clean-shutdown.json")).unwrap())
            .unwrap();
    assert_eq!(marker["generation"], 1);
    // Resume the same durable queue and wallet with a fresh isolated Chrome.
    // Seed only this disposable, stopped fixture wallet. This verifies
    // settlement through the real Rust/Node boundary, not payment/top-up.
    let wallet = runtime.join("services/credits.sqlite3");
    let seeded=Command::new(&node).args(["--input-type=module","-e",r#"import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[1]);db.prepare('UPDATE wallet SET balance=3').run();db.close();"#]).arg(&wallet).output().await.unwrap();
    assert!(
        seeded.status.success(),
        "{}",
        String::from_utf8_lossy(&seeded.stderr)
    );
    let launch = || {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_webhelm-rust-dev"));
        cmd.arg("--isolated")
            .arg("--runtime-dir")
            .arg(&runtime)
            .arg("--repo-root")
            .arg(&root)
            .arg("--node")
            .arg(&node)
            .arg("--chrome")
            .arg(&chrome)
            .arg("--platforms-root")
            .arg(&platforms)
            .arg("--resume")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        cmd
    };
    let mut resumed = launch().spawn().unwrap();
    let resumed_pid = resumed.id().unwrap();
    let reply = timeout(Duration::from_secs(25), async {
        loop {
            if let Ok(Ok(v)) = timeout(
                Duration::from_millis(300),
                request(&socket, json!({"op":"ping"})),
            )
            .await
            {
                break v;
            }
            assert!(
                resumed.try_wait().unwrap().is_none(),
                "resumed daemon exited"
            );
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(reply["pid"], resumed_pid);
    assert!(!runtime.join("clean-shutdown.json").exists());
    assert!(runtime.join("chrome-2").is_dir());
    assert!(
        !launch().output().await.unwrap().status.success(),
        "second resume must be rejected"
    );
    assert_eq!(
        call(&socket, enqueue(a)).await["queue_id"],
        first["queue_id"]
    );
    assert_eq!(
        call(&socket, enqueue(cfg("c", "C", true))).await["queue_id"],
        bid
    );
    let queued = call(&socket, json!({"op":"queue-list"})).await;
    assert_eq!(queued["items"].as_array().unwrap().len(), 1);
    assert_eq!(queued["items"][0]["id"], pending["queue_id"]);
    let e = call(&socket, enqueue(cfg("e", "E", false))).await;
    assert_eq!(e["queue_id"], pending["queue_id"]);
    std::fs::write(&ready, "go").unwrap();
    timeout(Duration::from_secs(25), async {
        loop {
            if call(&socket, json!({"op":"queue-list"})).await["items"]
                .as_array()
                .is_some_and(Vec::is_empty)
                && std::fs::read_to_string(&output).unwrap().lines().count() == 3
            {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    // Run paid success and failure on the real browser after clean resume.
    assert_eq!(
        call(&socket, json!({"op":"credits-status"})).await["balance"],
        3
    );
    let paid=call(&socket,json!({"op":"platform-run","platform":"proof","action":"paid-success","auto_session":true,"url":"data:text/html,<title>Paid fixture</title>","config":{}})).await;
    assert_eq!(paid["result"]["ok"], true, "{paid}");
    assert_eq!(paid["result"]["credits"]["charged"], 1);
    assert_eq!(paid["result"]["credits"]["balance"], 2);
    assert_eq!(paid["result"]["cleanup"]["returned_to_idle"], true);
    let failed=call(&socket,json!({"op":"platform-run","platform":"proof","action":"paid","auto_session":true,"config":{}})).await;
    assert_eq!(failed["result"]["ok"], false);
    assert_eq!(failed["result"]["cleanup"]["returned_to_idle"], true);
    let wallet = call(&socket, json!({"op":"credits-status"})).await;
    assert_eq!(wallet["balance"], 2);
    assert!(
        wallet["history"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["action"] == "paid-success"
                && r["state"] == "completed"
                && r["credits"] == 1)
    );
    assert!(
        wallet["history"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["action"] == "paid" && r["state"] == "released" && r["credits"] == 1)
    );
    println!(
        "RUST PAID SETTLEMENT CHROME PASS: isolated seeded wallet, paid DOM proof debited 1, failed Action released hold, durable usage history"
    );
    assert_eq!(unsafe { libc::kill(resumed_pid as i32, libc::SIGTERM) }, 0);
    let stopped = timeout(Duration::from_secs(30), resumed.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        stopped.status.success(),
        "{}",
        String::from_utf8_lossy(&stopped.stderr)
    );
    let delivered: Vec<Value> = std::fs::read_to_string(&output)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(
        delivered
            .iter()
            .map(|v| v["message"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["A", "B+C", "E"]
    );
    let marker: Value =
        serde_json::from_slice(&std::fs::read(runtime.join("clean-shutdown.json")).unwrap())
            .unwrap();
    assert_eq!(marker["generation"], 2);
    assert_ne!(e["queue_id"], first["queue_id"]);
    println!(
        "RUST RESUME CHROME PASS: two daemon generations, durable idempotency, no replay of SENT records, new delivery, exclusive runtime owner"
    );
    println!(
        "RUST QUEUE CHROME PASS: real Rust scheduler, original SQLite policy, unchanged CLI enqueue, FIFO, idempotent alias/merge, cancellation, credits rejection, DOM sends, durable SENT receipts"
    );
}

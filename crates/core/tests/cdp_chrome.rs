// Opt-in real Chrome test. Never attaches to the production Chrome profile.
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{sleep, timeout};
use webhelm_core::browser::{BrowserConnection, CdpClient};

struct Chrome {
    child: Child,
    profile: PathBuf,
}
impl Drop for Chrome {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        for _ in 0..20 {
            if std::fs::remove_dir_all(&self.profile).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
async fn chrome() -> (Chrome, u16) {
    let chrome = std::env::var_os("WEBHELM_TEST_CHROME")
        .unwrap_or_else(|| "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into());
    assert!(Path::new(&chrome).is_file(), "Set WEBHELM_TEST_CHROME");
    static SERIAL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let serial = SERIAL.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let profile = std::env::temp_dir().join(format!(
        "webhelm-rust-cdp-{}-{nonce}-{serial}",
        std::process::id()
    ));
    std::fs::create_dir(&profile).unwrap();
    let child = Command::new(chrome)
        .arg(format!("--user-data-dir={}", profile.display()))
        .args([
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--remote-debugging-port=0",
            "about:blank",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let instance = Chrome { child, profile };
    let port = timeout(Duration::from_secs(20), async {
        loop {
            if let Ok(data) = std::fs::read_to_string(instance.profile.join("DevToolsActivePort"))
                && let Some(port) = data.lines().next().and_then(|s| s.parse::<u16>().ok())
            {
                break port;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    (instance, port)
}
async fn target(c: &CdpClient) -> (String, String) {
    let t = c
        .send("Target.createTarget", json!({"url":"about:blank"}), None)
        .await
        .unwrap()["targetId"]
        .as_str()
        .unwrap()
        .to_owned();
    let s = c
        .send(
            "Target.attachToTarget",
            json!({"targetId":t,"flatten":true}),
            None,
        )
        .await
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    (t, s)
}
async fn eval(c: &CdpClient, s: &str, expr: &str) -> Value {
    c.send(
        "Runtime.evaluate",
        json!({"expression":expr,"returnByValue":true,"awaitPromise":true}),
        Some(s),
    )
    .await
    .unwrap()["result"]["value"]
        .clone()
}

#[tokio::test]
#[ignore = "requires a local Chrome executable; uses a disposable profile"]
async fn real_chrome_shared_socket_events_concurrency_and_reconnect() {
    let (_chrome, port) = chrome().await;
    let mut connection = BrowserConnection::new(port);
    let c = connection.get().await.unwrap();
    let version = c.send("Browser.getVersion", json!({}), None).await.unwrap();
    assert!(version["product"].as_str().unwrap().contains("Chrome"));
    let ((a, sa), (b, sb)) = tokio::join!(target(&c), target(&c));
    let mut events = c.subscribe();
    c.send("Page.enable", json!({}), Some(&sa)).await.unwrap();
    c.send(
        "Page.navigate",
        json!({"url":"data:text/html,<title>Rust CDP</title>"}),
        Some(&sa),
    )
    .await
    .unwrap();
    timeout(Duration::from_secs(5), async {
        loop {
            let e = events.recv().await.unwrap();
            if e.method == "Page.loadEventFired" && e.session_id.as_deref() == Some(&sa) {
                break;
            }
        }
    })
    .await
    .unwrap();
    let (v1, v2) = tokio::join!(eval(&c, &sa, "document.title"), eval(&c, &sb, "21*2"));
    assert_eq!(v1, "Rust CDP");
    assert_eq!(v2, 42);
    let screenshot = c
        .send("Page.captureScreenshot", json!({"format":"png"}), Some(&sa))
        .await
        .unwrap();
    assert!(screenshot["data"].as_str().unwrap().starts_with("iVBOR"));
    connection.close().await;
    assert!(c.is_closed());
    // Explicit new connection. Old attached Session IDs are not reused.
    let c = connection.get().await.unwrap();
    let attached = c
        .send(
            "Target.attachToTarget",
            json!({"targetId":a,"flatten":true}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        eval(
            &c,
            attached["sessionId"].as_str().unwrap(),
            "document.title"
        )
        .await,
        "Rust CDP"
    );
    for id in [a, b] {
        assert_eq!(
            c.send("Target.closeTarget", json!({"targetId":id}), None)
                .await
                .unwrap()["success"],
            true
        );
    }
    connection.close().await;
    println!(
        "RUST CDP CHROME PASS: real browser, parallel targets, event routing, PNG screenshot, reconnect and reattach"
    );
}

#[tokio::test]
#[ignore = "requires a local Chrome executable; uses a disposable profile"]
async fn real_extension_lease_rust_session_node_action_and_release() {
    use std::sync::Arc;
    use webhelm_core::session::{ManagedSession, extension::ExtensionRpc, lease::LeasePool};
    let (_chrome, port) = chrome().await;
    let mut connection = BrowserConnection::new(port);
    let c = connection.get().await.unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let extension = Arc::new(ExtensionRpc::new(c.clone()));
    extension
        .load(&root.join("runtime/extension"))
        .await
        .unwrap();
    let pool = Arc::new(LeasePool::new(c.clone(), extension));
    let workspace = pool.ensure_default().await.unwrap();
    assert_eq!(workspace, "WebHelm");
    let node = std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into());
    let entry = root.join("runtime/action-worker/session-process.mjs");
    let url = "data:text/html,%3Ctitle%3ERust%20Action%3C/title%3E%3Cinput%20id=message%3E%3Cbutton%20id=submit%20onclick=%22document.getElementById('result').textContent=document.getElementById('message').value%22%3ESend%3C/button%3E%3Coutput%20id=result%3E%3C/output%3E";
    let a = ManagedSession::start(
        c.clone(),
        pool.clone(),
        "rust-a".into(),
        &workspace,
        url,
        Path::new(&node),
        &entry,
    )
    .await
    .unwrap();
    let b = ManagedSession::start(
        c.clone(),
        pool.clone(),
        "rust-b".into(),
        &workspace,
        url,
        Path::new(&node),
        &entry,
    )
    .await
    .unwrap();
    assert_ne!(a.lease.tab_id, b.lease.tab_id);
    assert_ne!(a.lease.target_id, b.lease.target_id);
    assert_eq!(pool.held_count().await, 2);
    let dur = Duration::from_secs(10);
    for session in [&a, &b] {
        assert_eq!(
            session
                .exec("await wait_for_load()", dur)
                .await
                .unwrap()
                .result
                .unwrap()["value"],
            true
        );
    }
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/browser-action.mjs");
    let (ra, rb) = tokio::join!(
        a.action("fixture", "probe", &fixture, json!({"text":"中文 A"}), dur),
        b.action("fixture", "probe", &fixture, json!({"text":"B"}), dur)
    );
    let ra = ra.unwrap().result.unwrap();
    let rb = rb.unwrap().result.unwrap();
    assert_eq!(ra["text"], "中文 A");
    assert_eq!(rb["text"], "B");
    assert_eq!(ra["target"], a.lease.target_id);
    assert_eq!(rb["target"], b.lease.target_id);
    assert_ne!(ra["pid"], rb["pid"]);
    let blocked = a
        .exec(
            &format!("await js('document.title',{})", json!(b.lease.target_id)),
            dur,
        )
        .await
        .unwrap()
        .result
        .unwrap_err();
    assert!(blocked.message.contains("outside active Session"));
    let snapshot = a
        .exec("await snapshot()", dur)
        .await
        .unwrap()
        .result
        .unwrap();
    assert!(
        snapshot["value"]
            .as_str()
            .unwrap()
            .contains("[ref=drust-a-")
    );
    let result = a
        .exec(
            "await js(\"new Promise(resolve=>setTimeout(()=>resolve(true),350))\")",
            Duration::from_millis(100),
        )
        .await;
    assert!(result.is_err(), "Rust worker deadline must revoke Session");
    a.stop(dur).await.unwrap();
    assert_eq!(pool.held_count().await, 1);
    let idle = c
        .send(
            "Target.getTargetInfo",
            json!({"targetId":a.lease.target_id}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(idle["targetInfo"]["url"], a.lease.idle_url);
    assert_eq!(
        b.exec(
            r##"await js('document.querySelector("#result").textContent')"##,
            dur
        )
        .await
        .unwrap()
        .result
        .unwrap()["value"],
        "B"
    );
    b.stop(dur).await.unwrap();
    assert_eq!(pool.held_count().await, 0);
    let state = pool.capacity(&workspace).await.unwrap();
    assert_eq!(state["leasedTabIds"].as_array().unwrap().len(), 0);
    connection.close().await;
    println!(
        "RUST SESSION CHROME PASS: real Extension leases, independent Node Actions, DOM fill/click, cross-target rejection, original tabs returned to idle"
    );
}

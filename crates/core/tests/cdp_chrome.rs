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
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let profile =
        std::env::temp_dir().join(format!("webhelm-rust-cdp-{}-{nonce}", std::process::id()));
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

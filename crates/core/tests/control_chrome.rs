// Exercise the actual Extension mailbox and Design Mode rollback without
// signing in to ChatGPT or using a production profile.
#[path = "support/chrome.rs"]
mod support;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use support::chrome;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::watch,
    time::{sleep, timeout},
};
use webhelm_core::{
    browser::{BrowserConnection, CdpClient},
    session::{extension::ExtensionRpc, lease::LeasePool, registry::SessionRegistry},
};

async fn rpc(c: &CdpClient, method: &str, args: Value) -> Value {
    let targets = c.send("Target.getTargets", json!({}), None).await.unwrap();
    let target = targets["targetInfos"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| {
            t["type"] == "service_worker"
                && t["url"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/")
        })
        .expect("Extension worker");
    let attach = c
        .send(
            "Target.attachToTarget",
            json!({"targetId":target["targetId"],"flatten":true}),
            None,
        )
        .await
        .unwrap();
    let sid = attach["sessionId"].as_str().unwrap();
    let r=c.send("Runtime.evaluate",json!({"expression":format!("globalThis.browserWorkspaceManagerRpc({})",json!({"method":method,"args":args})),"returnByValue":true,"awaitPromise":true}),Some(sid)).await.unwrap();
    c.send("Target.detachFromTarget", json!({"sessionId":sid}), None)
        .await
        .unwrap();
    assert_eq!(r["result"]["value"]["ok"], true, "{r}");
    r["result"]["value"]["result"].clone()
}

#[tokio::test]
#[ignore = "requires real Chrome Extension and Node; isolated profile"]
async fn extension_control_stop_and_design_rollback() {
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
    pool.ensure_default().await.unwrap();
    let node =
        PathBuf::from(std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into()));
    let registry = Arc::new(SessionRegistry::new(
        c.clone(),
        pool.clone(),
        node,
        root.join("runtime/action-worker/session-process.mjs"),
    ));
    let (shutdown, rx) = watch::channel(false);
    let control = tokio::spawn(registry.clone().run_control(rx));
    let a = registry
        .handle(json!({"op":"start","url":"data:text/html,<title>Control A</title>"}))
        .await
        .unwrap();
    let id = a["session_id"].as_str().unwrap();
    let b = registry
        .handle(json!({"op":"start","url":"data:text/html,<title>Control B</title>"}))
        .await
        .unwrap();
    let bid = b["session_id"].as_str().unwrap();
    assert_eq!(
        registry
            .handle(json!({"op":"exec","session_id":id,"code":"await wait_for_load()"}))
            .await
            .unwrap()["value"],
        true
    );
    assert_eq!(
        registry
            .handle(json!({"op":"exec","session_id":bid,"code":"await wait_for_load()"}))
            .await
            .unwrap()["value"],
        true
    );
    assert_eq!(
        registry
            .handle(json!({"op":"design-status"}))
            .await
            .unwrap()["sessions"],
        json!([])
    );
    let attach = registry
        .handle(json!({"op":"design-attach","session_id":id}))
        .await
        .unwrap_err();
    assert!(
        attach.contains("Design Mode") || attach.contains("ChatGPT conversation"),
        "{attach}"
    );
    assert_eq!(
        registry.handle(json!({"op":"list"})).await.unwrap()["session_count"],
        2
    );

    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/page", server.local_addr().unwrap());
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = server.accept().await {
            tokio::spawn(async move {
                let mut buf = [0; 4096];
                let _ = socket.read(&mut buf).await;
                let body = "<title>Local Design fixture</title>";
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
            });
        }
    });
    let failed = registry
        .handle(json!({"op":"design-start","url":url}))
        .await
        .unwrap_err();
    assert!(
        failed.contains("Design Mode") || failed.contains("ChatGPT conversation"),
        "{failed}"
    );
    assert_eq!(
        registry.handle(json!({"op":"list"})).await.unwrap()["session_count"],
        2
    );
    assert_eq!(pool.held_count().await, 2);
    assert_eq!(
        registry
            .handle(json!({"op":"design-status"}))
            .await
            .unwrap()["sessions"],
        json!([])
    );

    // Publish the real Rust ownership snapshot, then use the exact mailbox
    // RPC used by the Extension popup, not the Rust stop handler.
    registry.publish_heartbeat().await.unwrap();
    let status = rpc(&c, "workspace.control.status", json!({})).await;
    assert_eq!(status["connected"], true);
    assert_eq!(status["sessionCount"], 2);
    assert!(
        status["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["session_id"] == id && s["tabIds"].as_array().unwrap().len() == 1)
    );
    let request = rpc(
        &c,
        "workspace.control.requestStop",
        json!({"action":"stop","sessionId":id}),
    )
    .await;
    let result = timeout(Duration::from_secs(10), async {
        loop {
            let state = rpc(&c, "workspace.control.status", json!({})).await;
            let last = &state["lastResult"];
            if last["id"] == request["id"] {
                break last.clone();
            }
            sleep(Duration::from_millis(150)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["stoppedCount"], 1);
    assert_eq!(pool.held_count().await, 1);
    assert_eq!(
        registry
            .handle(json!({"op":"exec","session_id":bid,"code":"await title()"}))
            .await
            .unwrap()["value"],
        "Control B"
    );
    let stopped = registry
        .handle(json!({"op":"stop-workspace","workspace":"WebHelm"}))
        .await
        .unwrap();
    assert_eq!(stopped["stopped_count"], 1);
    assert_eq!(pool.held_count().await, 0);
    shutdown.send(true).unwrap();
    control.await.unwrap();
    registry.publish_heartbeat().await.unwrap();
    assert_eq!(
        rpc(&c, "workspace.control.status", json!({})).await["sessionCount"],
        0
    );
    server.abort();
    connection.close().await;
    println!(
        "RUST CONTROL CHROME PASS: real Extension heartbeat/mailbox stop, failed Design start rollback, failed attach preserves existing Session, all leases returned"
    );
}

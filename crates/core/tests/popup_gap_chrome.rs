// Explicit acceptance probe, rather than pretending the existing Workspace
// grouping E2E proves Rust Session ownership of child browser targets.
#[path = "support/chrome.rs"]
mod support;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::time::{sleep, timeout};
use webhelm_core::{
    browser::BrowserConnection,
    session::{extension::ExtensionRpc, lease::LeasePool, registry::SessionRegistry},
};

#[tokio::test]
#[ignore = "manual popup acceptance gate; expected to fail until automatic ownership is implemented"]
async fn popup_session_ownership_probe() {
    let (_chrome, port) = support::chrome().await;
    let mut connection = BrowserConnection::new(port);
    let c = connection.get().await.unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let extension = Arc::new(ExtensionRpc::new(c.clone()));
    extension
        .load(&root.join("runtime/extension"))
        .await
        .unwrap();
    extension.wait_ready().await.unwrap();
    let pool = Arc::new(LeasePool::new(c.clone(), extension.clone()));
    pool.ensure_default().await.unwrap();
    let registry = Arc::new(SessionRegistry::new(
        c.clone(),
        pool.clone(),
        PathBuf::from(std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into())),
        root.join("runtime/action-worker/session-process.mjs"),
    ));
    let s=registry.handle(json!({"op":"start","url":"data:text/html,<title>Popup parent</title><button id='open' onclick=\"window.open('about:blank','_blank')\">Open</button>"})).await.unwrap();
    let sid = s["session_id"].as_str().unwrap();
    let parent = s["target_id"].as_str().unwrap();
    registry.publish_heartbeat().await.unwrap();
    let before = pool.capacity("WebHelm").await.unwrap();
    let run=registry.handle(json!({"op":"exec","session_id":sid,"code":"await wait_for_load();\nawait click('#open')"})).await.unwrap();
    assert_eq!(run["ok"], true, "{run}");
    let child = timeout(Duration::from_secs(8), async {
        loop {
            let targets = c.send("Target.getTargets", json!({}), None).await.unwrap();
            if let Some(t) = targets["targetInfos"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["type"] == "page" && t["openerId"] == parent)
            {
                break t.clone();
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let target = child["targetId"].as_str().unwrap();
    // Allow the Extension's actual tabs/webNavigation adoption callbacks
    // to settle before reading its physical Workspace snapshot.
    sleep(Duration::from_secs(1)).await;
    let physical = pool.capacity("WebHelm").await.unwrap();
    let list = registry
        .handle(json!({"op":"exec","session_id":sid,"code":"await list_tabs()"}))
        .await
        .unwrap();
    let owned = list["value"]
        .as_array()
        .is_some_and(|a| a.iter().any(|t| t["targetId"] == target));
    let grouped = physical["tabIds"].as_array().is_some_and(|a| {
        a.iter()
            .any(|id| !before["tabIds"].as_array().unwrap().contains(id))
    });
    let receipt = registry
        .handle(json!({"op":"stop","session_id":sid}))
        .await
        .unwrap();
    let info = c
        .send("Target.getTargetInfo", json!({"targetId":target}), None)
        .await
        .ok();
    let remaining_url = info.as_ref().and_then(|v| v["targetInfo"]["url"].as_str());
    let released = info.is_none()
        || remaining_url.is_some_and(|u| {
            u.starts_with("chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/helm.html")
                && u.contains("role=idle")
        });
    // Close only the disposable fixture target, never a user browser tab.
    if info.is_some() {
        let _ = c
            .send("Target.closeTarget", json!({"targetId":target}), None)
            .await;
    }
    assert_eq!(receipt["returned_to_idle"], true);
    let result: Value = json!({"popup_created":true,"extension_grouped":grouped,"rust_session_owned":owned,"popup_released":released,"remaining_url":remaining_url,"pass":owned&&released});
    println!("RUST POPUP ACCEPTANCE {result}");
    connection.close().await;
    assert!(
        owned && released,
        "Popup ownership/release migration incomplete: {result}"
    );
}

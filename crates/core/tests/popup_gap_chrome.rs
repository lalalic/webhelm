// Regression for Session-owned popup adoption and isolation on real Chrome.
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
#[ignore = "requires real isolated Chrome and Node; popup ownership acceptance"]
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
    let second=registry.handle(json!({"op":"start","url":"data:text/html,<title>Other Session</title><button id='open' onclick=\"window.open('about:blank','_blank')\">Open</button>"})).await.unwrap();
    let other = second["session_id"].as_str().unwrap();
    let other_root = second["target_id"].as_str().unwrap();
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
    // A second Session must neither see nor attach the first one's popup.
    let other_list = registry
        .handle(json!({"op":"exec","session_id":other,"code":"await list_tabs()"}))
        .await
        .unwrap();
    assert!(
        !other_list["value"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["targetId"] == target)
    );
    let denied=registry.handle(json!({"op":"exec","session_id":other,"code":format!("await switch_tab({})",json!(target))})).await.unwrap();
    assert_eq!(denied["ok"], false, "{denied}");
    let switched=registry.handle(json!({"op":"exec","session_id":sid,"code":format!("await switch_tab({})",json!(target))})).await.unwrap();
    assert_eq!(switched["value"], target);
    // A child can open a nested child. Both remain Session-owned even
    // though neither has a reusable pool slot.
    let nested=registry.handle(json!({"op":"exec","session_id":sid,"code":"await js(\"document.body.innerHTML='<button id=nest>Open nested</button>';document.querySelector('#nest').onclick=()=>window.open('about:blank','_blank');true\");\nawait click('#nest')"})).await.unwrap();
    assert_eq!(nested["ok"], true, "{nested}");
    let nested_target = timeout(Duration::from_secs(8), async {
        loop {
            let targets = c.send("Target.getTargets", json!({}), None).await.unwrap();
            if let Some(t) = targets["targetInfos"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["type"] == "page" && t["openerId"] == target)
            {
                break t["targetId"].as_str().unwrap().to_owned();
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    // Open a separate Popup in the other Session. Do not call list_tabs
    // for it: release must discover children even after the last action.
    let other_open=registry.handle(json!({"op":"exec","session_id":other,"code":"await wait_for_load();\nawait click('#open')"})).await.unwrap();
    assert_eq!(other_open["ok"], true, "{other_open}");
    let other_popup = timeout(Duration::from_secs(8), async {
        loop {
            let targets = c.send("Target.getTargets", json!({}), None).await.unwrap();
            if let Some(t) = targets["targetInfos"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["type"] == "page" && t["openerId"] == other_root)
            {
                break t["targetId"].as_str().unwrap().to_owned();
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let all = registry
        .handle(json!({"op":"exec","session_id":sid,"code":"await list_tabs()"}))
        .await
        .unwrap();
    let all = all["value"].as_array().unwrap();
    assert!(all.iter().any(|t| t["targetId"] == nested_target));
    assert!(!all.iter().any(|t| t["targetId"] == other_popup));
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
    assert_eq!(receipt["closed_tabs"], 2);
    assert_eq!(receipt["returned_tabs"], 1);
    assert!(
        c.send(
            "Target.getTargetInfo",
            json!({"targetId":nested_target}),
            None
        )
        .await
        .is_err()
    );
    assert!(
        c.send(
            "Target.getTargetInfo",
            json!({"targetId":other_popup}),
            None
        )
        .await
        .is_ok()
    );
    let stop_other = registry
        .handle(json!({"op":"stop","session_id":other}))
        .await
        .unwrap();
    assert_eq!(stop_other["closed_tabs"], 1);
    assert_eq!(stop_other["returned_tabs"], 1);
    assert!(
        c.send(
            "Target.getTargetInfo",
            json!({"targetId":other_popup}),
            None
        )
        .await
        .is_err()
    );
    assert_eq!(pool.held_count().await, 0);
    let result: Value = json!({"popup_created":true,"extension_grouped":grouped,"rust_session_owned":owned,"popup_released":released,"remaining_url":remaining_url,"pass":owned&&released});
    println!(
        "RUST POPUP CHROME PASS: nested children, cross-session isolation, last-action adoption and cleanup {result}"
    );
    connection.close().await;
    assert!(
        owned && released,
        "Popup ownership/release migration incomplete: {result}"
    );
}

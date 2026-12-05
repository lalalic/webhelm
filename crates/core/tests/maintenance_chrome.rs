#[path = "support/chrome.rs"]
mod support;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::time::sleep;
use webhelm_core::{
    browser::BrowserConnection,
    session::{extension::ExtensionRpc, lease::LeasePool, registry::SessionRegistry},
};

#[tokio::test]
#[ignore = "real isolated Chrome; workspace and GC integration"]
async fn workspace_capacity_and_idle_gc_fence_active_calls() {
    let (_chrome, port) = support::chrome().await;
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
    let registry = Arc::new(SessionRegistry::new(
        c.clone(),
        pool.clone(),
        PathBuf::from(std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into())),
        root.join("runtime/action-worker/session-process.mjs"),
    ));
    let call = |v: Value| registry.handle(v);
    let workspace = "Rust maintenance";
    call(json!({"op":"workspace-create","name":workspace,"pool_size":3,"show_in_menu":false}))
        .await
        .unwrap();
    let cap = call(json!({"op":"capacity","workspace":workspace}))
        .await
        .unwrap();
    assert_eq!(cap["available"], 3);
    assert_eq!(cap["leased"], 0);
    assert!(cap["observedAt"].as_str().unwrap().ends_with("Z"));
    let started=call(json!({"op":"start","workspace":" Rust maintenance ","url":"data:text/html,<title>GC</title>"})).await.unwrap();
    let sid = started["session_id"].as_str().unwrap();
    assert_eq!(
        call(json!({"op":"capacity","workspace":workspace}))
            .await
            .unwrap()["available"],
        2
    );
    assert!(
        call(json!({"op":"workspace-delete","name":" Rust maintenance ","force":true}))
            .await
            .is_err()
    );
    call(json!({"op":"workspace-configure","name":workspace,"show_in_menu":true}))
        .await
        .unwrap();
    call(json!({"op":"workspace-resize","name":workspace,"pool_size":2}))
        .await
        .unwrap();
    assert_eq!(
        call(json!({"op":"capacity","workspace":workspace}))
            .await
            .unwrap()["available"],
        1
    );
    let request = json!({"op":"exec","session_id":sid,"code":"await sleep(700);\n42"});
    let registry2 = registry.clone();
    let running = tokio::spawn(async move { registry2.handle(request).await.unwrap() });
    sleep(Duration::from_millis(150)).await;
    let queued_request = json!({"op":"exec","session_id":sid,"code":"await sleep(300);\n43"});
    let registry2 = registry.clone();
    let queued = tokio::spawn(async move { registry2.handle(queued_request).await.unwrap() });
    sleep(Duration::from_millis(100)).await;
    assert!(
        registry.collect_idle(Duration::ZERO).await.is_empty(),
        "GC must not revoke admitted calls"
    );
    assert_eq!(
        call(json!({"op":"heartbeat","session_id":sid}))
            .await
            .unwrap()["alive"],
        true
    );
    assert_eq!(running.await.unwrap()["value"], 42);
    assert_eq!(queued.await.unwrap()["value"], 43);
    assert!(
        registry
            .collect_idle(Duration::from_secs(300))
            .await
            .is_empty()
    );
    registry
        .handle(json!({"op":"ask-user","session_id":sid,"message":"Login needed"}))
        .await
        .unwrap();
    // Waiting for the user follows exactly the same collector policy.
    let results = registry.collect_idle(Duration::ZERO).await;
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].1.as_ref().unwrap()["returned_to_idle"], true);
    assert_eq!(pool.held_count().await, 0);
    assert!(
        call(json!({"op":"heartbeat","session_id":sid}))
            .await
            .is_err()
    );
    assert_eq!(
        call(json!({"op":"workspace-delete","name":workspace}))
            .await
            .unwrap()["deleted"],
        true
    );
    connection.close().await;
    println!(
        "RUST MAINTENANCE CHROME PASS: capacity parity, workspace create/configure/resize/delete, active lease protection, GC admission fence and idle release"
    );
}

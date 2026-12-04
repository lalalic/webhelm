// Real Chrome: multi-tab helpers remain fenced to a single Session.
#[path = "support/chrome.rs"]
mod support;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use support::chrome;
use webhelm_core::{
    browser::BrowserConnection,
    session::{ManagedSession, extension::ExtensionRpc, lease::LeasePool},
};

const DEADLINE: Duration = Duration::from_secs(15);
async fn value(s: &ManagedSession, code: &str) -> Value {
    s.exec(code, DEADLINE).await.unwrap().result.unwrap()["value"].clone()
}

#[tokio::test]
#[ignore = "requires local Chrome and Node; isolated managed profile"]
async fn multiple_owned_tabs_preserve_capabilities_and_release() {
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
    let node =
        PathBuf::from(std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into()));
    let entry = root.join("runtime/action-worker/session-process.mjs");
    let a = ManagedSession::start(
        c.clone(),
        pool.clone(),
        "multi-a".into(),
        &workspace,
        "data:text/html,<title>Root A</title>",
        &node,
        &entry,
    )
    .await
    .unwrap();
    let b = ManagedSession::start(
        c.clone(),
        pool.clone(),
        "multi-b".into(),
        &workspace,
        "data:text/html,<title>Root B</title>",
        &node,
        &entry,
    )
    .await
    .unwrap();
    assert_eq!(value(&a, "await wait_for_load()").await, true);
    assert_eq!(value(&b, "await wait_for_load()").await, true);
    let root_id = a.lease.target_id.clone();
    let child=value(&a,r#"await new_tab("data:text/html,<title>Child A</title><iframe srcdoc='frame body'></iframe>")"#).await;
    let child_id = child.as_str().unwrap();
    assert_ne!(child_id, root_id);
    assert_ne!(child_id, b.lease.target_id);
    assert_eq!(a.current_target().as_deref(), Some(child_id));
    assert_eq!(a.tab_ids().len(), 2);
    assert_eq!(pool.held_count().await, 3);
    assert_eq!(value(&a, "await wait_for_load()").await, true);
    assert_eq!(value(&a, "helpers.target_id").await, child);
    assert_eq!(value(&a, "await title()").await, "Child A");
    assert_eq!(
        value(
            &a,
            &format!("await js('document.title',{})", json!(root_id))
        )
        .await,
        "Root A"
    );
    let tabs = value(&a, "await list_tabs()").await;
    assert_eq!(tabs.as_array().unwrap().len(), 2);
    assert!(
        !tabs
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["targetId"] == b.lease.target_id)
    );
    let error = a
        .exec(
            &format!("await switch_tab({})", json!(b.lease.target_id)),
            DEADLINE,
        )
        .await
        .unwrap()
        .result
        .unwrap_err();
    assert!(error.message.contains("outside active Session"));
    let frames = value(&a, "await list_frames()").await;
    let frame = frames
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["url"] == "about:srcdoc")
        .expect("child frame");
    assert_eq!(
        value(
            &a,
            &format!(
                "await js_in_frame({},'document.body.textContent')",
                json!(frame["id"])
            )
        )
        .await,
        "frame body"
    );
    assert_eq!(
        value(&a, "await add_init_script('globalThis.webhelmProof=123')").await,
        json!({"registered":true})
    );
    let next = value(
        &a,
        r#"await goto_url('data:text/html,<title>Reloaded</title>')"#,
    )
    .await;
    assert_eq!(next["title"], "Reloaded");
    assert_eq!(value(&a, "await js('globalThis.webhelmProof')").await, 123);

    // The two operations overlap: the JS helper retains its target pin
    // until its Chrome promise resolves, so close_tab must fail closed.
    let blocked=value(&a,r#"await (async()=>{const pending=js('new Promise(resolve=>setTimeout(()=>resolve(true),500))'); await sleep(50);let error;try{await close_tab()}catch(e){error=e.message}return {error,done:await pending}})()"#).await;
    assert!(
        blocked["error"]
            .as_str()
            .unwrap()
            .contains("pending helper operations"),
        "{blocked}"
    );
    assert_eq!(blocked["done"], true);
    assert_eq!(
        value(&a, "await close_tab()").await["returned_to_idle"],
        true
    );
    assert_eq!(a.current_target().as_deref(), Some(root_id.as_str()));
    assert_eq!(pool.held_count().await, 2);
    // Confirm the exact closed target is idle and init script is gone.
    let target = c
        .send("Target.getTargetInfo", json!({"targetId":child_id}), None)
        .await
        .unwrap();
    assert!(
        target["targetInfo"]["url"]
            .as_str()
            .unwrap()
            .contains("role=idle")
    );
    let attach = c
        .send(
            "Target.attachToTarget",
            json!({"targetId":child_id,"flatten":true}),
            None,
        )
        .await
        .unwrap();
    let sid = attach["sessionId"].as_str().unwrap();
    let read = c
        .send(
            "Runtime.evaluate",
            json!({"expression":"typeof globalThis.webhelmProof","returnByValue":true}),
            Some(sid),
        )
        .await
        .unwrap();
    assert_eq!(read["result"]["value"], "undefined");
    c.send("Target.detachFromTarget", json!({"sessionId":sid}), None)
        .await
        .unwrap();

    let child = value(
        &a,
        r#"await new_tab("data:text/html,<title>Second A</title>")"#,
    )
    .await;
    assert_eq!(value(&a, "await wait_for_load()").await, true);
    assert_eq!(
        value(&a, &format!("await switch_tab({})", json!(root_id))).await,
        root_id
    );
    assert_eq!(value(&a, "await title()").await, "Root A");
    assert_eq!(a.stop(DEADLINE).await.unwrap(), 2);
    assert_eq!(pool.held_count().await, 1);
    assert_eq!(value(&b, "await title()").await, "Root B");
    let released = c
        .send("Target.getTargetInfo", json!({"targetId":child}), None)
        .await
        .unwrap();
    assert!(
        released["targetInfo"]["url"]
            .as_str()
            .unwrap()
            .contains("role=idle")
    );
    assert_eq!(b.stop(DEADLINE).await.unwrap(), 1);
    assert_eq!(pool.held_count().await, 0);
    connection.close().await;
    println!(
        "RUST MULTI TAB CHROME PASS: two Sessions, explicit owned target evaluation, frame/initial script, pending-effect close fence, all tabs returned to idle"
    );
}

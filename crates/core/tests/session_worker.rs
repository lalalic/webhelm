#![cfg(unix)]
use serde_json::{Value, json};
use std::{
    io,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::Notify,
    time::{sleep, timeout},
};
use webhelm_core::worker::{HelperBroker, HelperFuture, Invocation, SessionWorker};
use webhelm_protocol::undefined;

const NORMAL: Duration = Duration::from_secs(5);

#[derive(Default)]
struct Broker {
    calls: AtomicUsize,
    slow_entered: Arc<AtomicBool>,
    release: Arc<Notify>,
}
impl HelperBroker for Broker {
    fn call(&self, name: String, args: Vec<Value>) -> HelperFuture {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let entered = self.slow_entered.clone();
        let release = self.release.clone();
        Box::pin(async move {
            match name.as_str() {
                "probe" => {
                    assert_eq!(args, vec![undefined(), json!("中文😀")]);
                    Ok(json!({"from":"rust","text":"中文😀"}))
                }
                "webmcp.tools" => Ok(json!(["fixture-tool"])),
                "large" => Ok(json!("x".repeat(2 * 1024 * 1024))),
                "slow" => {
                    entered.store(true, Ordering::SeqCst);
                    release.notified().await;
                    Ok(json!(true))
                }
                _ => Err("unexpected helper".into()),
            }
        })
    }
    fn synchronous(&self, name: &str, _: &[Value]) -> Result<Value, String> {
        match name {
            "target_id" | "targetId" => Ok(json!("rust-owned-tab")),
            "events" => Ok(json!([{"method":"fixture-event"}])),
            _ => Err("unexpected synchronous helper".into()),
        }
    }
}

fn names() -> Vec<String> {
    ["probe", "events", "slow", "large"]
        .into_iter()
        .map(str::to_owned)
        .collect()
}
fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}
async fn worker() -> SessionWorker {
    let node = std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into());
    SessionWorker::spawn(
        Path::new(&node),
        &root().join("runtime/action-worker/session-process.mjs"),
        NORMAL,
    )
    .await
    .unwrap()
}
fn exec(code: &str) -> Invocation {
    Invocation::Exec {
        session_id: "rust-session".into(),
        code: code.into(),
    }
}
fn action(mode: &str) -> Invocation {
    Invocation::Action {
        platform: "fixture".into(),
        action: "probe".into(),
        file: Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/action.mjs")
            .to_str()
            .unwrap()
            .into(),
        config: json!({"mode":mode,"input":"中文😀"}),
    }
}
fn gone(pid: u32) {
    let status = unsafe { libc::kill(pid as i32, 0) };
    assert_eq!(status, -1, "Worker PID {pid} still exists");
    assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
}

#[tokio::test]
async fn real_worker_preserves_actions_vm_helpers_logs_and_cache() {
    let mut w = worker().await;
    let pid = w.pid().unwrap();
    let b = Arc::new(Broker::default());
    let names = names();
    let first = w
        .run(exec("let counter = 40"), &names, b.clone(), NORMAL)
        .await
        .unwrap();
    assert_eq!(first.result.unwrap(), json!({"value":40}));
    let second = w
        .run(
            exec("console.log('out');\nconsole.warn('err');\ncounter + 2"),
            &names,
            b.clone(),
            NORMAL,
        )
        .await
        .unwrap();
    assert_eq!(second.result.unwrap(), json!({"value":42}));
    assert_eq!(second.stdout, ["out"]);
    assert_eq!(second.stderr, ["err"]);
    let r = w
        .run(action("normal"), &names, b.clone(), NORMAL)
        .await
        .unwrap();
    assert_eq!(r.stdout, ["rust receipt {\"count\":1}"]);
    assert_eq!(
        r.result.unwrap(),
        json!({"pid":pid,"count":1,"target":"rust-owned-tab",
        "events":[{"method":"fixture-event"}],"answer":{"from":"rust","text":"中文😀"},
        "tools":["fixture-tool"],"native":"native"})
    );
    let r = w
        .run(action("normal"), &names, b.clone(), NORMAL)
        .await
        .unwrap()
        .result
        .unwrap();
    assert_eq!(r["count"], 2);
    assert_eq!(r["pid"], pid);
    assert_eq!(w.pending_effects(), 0);
    w.stop().await.unwrap();
    gone(pid);
}

#[tokio::test]
async fn blocked_worker_does_not_block_another_session() {
    let (mut blocked, mut healthy) = tokio::join!(worker(), worker());
    let pid = blocked.pid().unwrap();
    let b = Arc::new(Broker::default());
    let names = names();
    let (failed, ok) = tokio::join!(
        blocked.run(
            action("hang"),
            &names,
            b.clone(),
            Duration::from_millis(350)
        ),
        healthy.run(action("normal"), &names, b.clone(), NORMAL)
    );
    assert_eq!(failed.unwrap_err().kind(), io::ErrorKind::TimedOut);
    assert!(blocked.poisoned());
    gone(pid);
    assert_eq!(ok.unwrap().result.unwrap()["pid"], healthy.pid().unwrap());
    assert!(!healthy.poisoned());
    healthy.stop().await.unwrap();
}

#[tokio::test]
async fn ordinary_error_is_reusable_but_worker_crash_is_terminal() {
    let mut w = worker().await;
    let pid = w.pid().unwrap();
    let b = Arc::new(Broker::default());
    let names = names();
    let failed = w
        .run(action("error"), &names, b.clone(), NORMAL)
        .await
        .unwrap()
        .result
        .unwrap_err();
    assert_eq!(failed.name, "TypeError");
    assert_eq!(failed.message, "fixture error");
    assert!(!w.poisoned());
    assert!(
        w.run(action("crash"), &names, b.clone(), NORMAL)
            .await
            .is_err()
    );
    assert!(w.poisoned());
    gone(pid);
    assert!(
        w.run(action("normal"), &names, b.clone(), NORMAL)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn core_effect_remains_accounted_after_timeout() {
    let mut w = worker().await;
    let pid = w.pid().unwrap();
    let b = Arc::new(Broker::default());
    let names = names();
    let error = w
        .run(
            action("slow"),
            &names,
            b.clone(),
            Duration::from_millis(350),
        )
        .await
        .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    assert!(b.slow_entered.load(Ordering::SeqCst));
    assert_eq!(w.pending_effects(), 1);
    gone(pid);
    b.release.notify_one();
    timeout(NORMAL, async {
        while w.pending_effects() != 0 {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn stale_helper_is_rejected_without_invoking_broker() {
    let mut w = worker().await;
    let b = Arc::new(Broker::default());
    let names = names();
    assert_eq!(
        w.run(action("save"), &names, b.clone(), NORMAL)
            .await
            .unwrap()
            .result
            .unwrap(),
        true
    );
    let r = w
        .run(action("stale"), &names, b.clone(), NORMAL)
        .await
        .unwrap()
        .result
        .unwrap();
    assert_eq!(r, "Action worker capability expired");
    assert_eq!(b.calls.load(Ordering::SeqCst), 0);
    w.stop().await.unwrap();
}

#[tokio::test]
async fn async_backpressure_does_not_starve_sync_helpers() {
    let mut w = worker().await;
    let b = Arc::new(Broker::default());
    let r = w
        .run(action("large"), &names(), b, NORMAL)
        .await
        .unwrap()
        .result
        .unwrap();
    assert_eq!(r, json!({"target":"rust-owned-tab","length":2097152}));
    w.stop().await.unwrap();
}

#[tokio::test]
async fn cancellation_revokes_worker_and_async_vm_deadline_kills_loop() {
    let mut w = worker().await;
    let pid = w.pid().unwrap();
    let b = Arc::new(Broker::default());
    assert!(
        timeout(
            Duration::from_millis(150),
            w.run(action("hang"), &names(), b.clone(), NORMAL)
        )
        .await
        .is_err()
    );
    assert!(w.poisoned());
    w.stop().await.unwrap();
    gone(pid);

    let mut w = worker().await;
    let pid = w.pid().unwrap();
    let error = w
        .run(
            exec("await Promise.resolve();\nwhile(true){}"),
            &names(),
            b,
            Duration::from_millis(250),
        )
        .await
        .unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    assert!(w.poisoned());
    gone(pid);
}

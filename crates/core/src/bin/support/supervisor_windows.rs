//! Windows supervisor: exact parent identity and stable ownership lock.
//! A Core-owned kill-on-close Job contains the worker and policy process
//! tree, not the independent managed Chrome. Uncertain crash receipts
//! deliberately block startup; do not pretend a dead PID proves recovery.
use std::ffi::OsString;
use tokio::{
    process::Command,
    time::{Duration, sleep},
};
pub fn managed_parent() -> Result<u32, String> {
    let expected = std::env::var("WEBHELM_MANAGED_SUPERVISOR_PID")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|p| *p > 1)
        .ok_or("Managed Core must be launched by its supervisor")?;
    if !parent_alive(expected) {
        return Err("Managed supervisor parent identity mismatch".into());
    }
    Ok(expected)
}
pub fn parent_alive(expected: u32) -> bool {
    webhelm_core::windows::same_parent(expected)
}
pub async fn wait_parent_lost(expected: Option<u32>) {
    if let Some(pid) = expected {
        while parent_alive(pid) {
            sleep(Duration::from_millis(500)).await;
        }
    } else {
        std::future::pending::<()>().await;
    }
}
pub async fn run(args: Vec<OsString>) -> Result<(), String> {
    let managed = args.first().is_some_and(|a| a == "--managed");
    if managed && args.len() != 2 {
        return Err("Managed supervisor requires one release root".into());
    }
    if !managed && !args.first().is_some_and(|a| a == "--isolated") {
        return Err("Invalid Windows supervisor mode".into());
    }
    if args
        .iter()
        .any(|a| a == "--recover" || a.to_string_lossy().starts_with("--live-test-"))
        || std::env::var("WEBHELM_MANAGED_COLD_RECOVERY").as_deref() == Ok("1")
    {
        return Err(
            "Windows recovery of ambiguous ownership is not supported; preserve the receipts"
                .into(),
        );
    }
    let _lock = if managed {
        let home = super::platform::home()?;
        Some(super::runtime::supervisor_lock(
            &home.join(".config/webhelm/runtime"),
        )?)
    } else {
        None
    };
    let mut cmd = Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
    cmd.args(args);
    if managed {
        cmd.env(
            "WEBHELM_MANAGED_SUPERVISOR_PID",
            std::process::id().to_string(),
        );
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    println!(
        "{}",
        serde_json::json!({"supervisor_pid":std::process::id(),"child_pid":child.id(),"restarted":false})
    );
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("Windows Core exited unexpectedly; recovery remains fenced".into());
    }
    Ok(())
}

//! IPC-compatible upgrade handshake. Kept separate from daemon startup.
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::watch;
use webhelm_core::{
    session::registry::SessionRegistry,
    upgrade::{Admission, UpgradeGate},
};

pub async fn handshake(
    gate: &Arc<UpgradeGate>,
    registry: &SessionRegistry,
    req: &Value,
    shutdown: &watch::Sender<bool>,
) -> Option<Result<Value, String>> {
    match req["op"].as_str()? {
        "upgrade-prepare" => Some(
            async {
                if let Err(reason) = gate.begin() {
                    return Ok(json!({"ok":true,"deferred":true,"reason":reason}));
                }
                let result = registry.restart_state().await;
                let ready = result.as_ref().is_ok_and(|r| r["restart_allowed"] == true);
                gate.finish(ready);
                let mut state = result
                    .unwrap_or_else(|error| json!({"restart_allowed":false,"policy_error":error}));
                state["ok"] = json!(true);
                if ready {
                    state["ready"] = json!(true);
                    state["pid"] = json!(std::process::id());
                    state["version"] = json!(env!("CARGO_PKG_VERSION"));
                } else {
                    state["deferred"] = json!(true);
                    state["reason"] = json!("daemon_busy");
                }
                Ok(state)
            }
            .await,
        ),
        "upgrade-release" => Some(gate.release().map(|()| json!({"ok":true,"released":true}))),
        "upgrade-commit" => Some(gate.commit().map(|()| {
            let _ = shutdown.send(true);
            json!({"ok":true,"stopping":true,"pid":std::process::id()})
        })),
        _ => None,
    }
}
pub fn admit(gate: &Arc<UpgradeGate>, req: &Value) -> Result<Option<Admission>, String> {
    // Read-only ping is always permitted. Block all other IPC (including
    // queue mutations) during cutover, not just new browser Sessions.
    if req["op"] == "ping" {
        Ok(None)
    } else {
        gate.enter().map(Some)
    }
}

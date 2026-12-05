//! IPC-compatible upgrade handshake. Kept separate from daemon startup.
use super::runtime::write_receipt;
use serde_json::{Value, json};
use std::sync::Arc;
use std::{fs, io, path::Path};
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
    runtime_dir: &Path,
    chrome_pid: u32,
) -> Option<Result<Value, String>> {
    match req["op"].as_str()? {
        "upgrade-prepare" => Some(
            async {
                if req.get("force").is_some_and(|v|!v.is_boolean()){
                    return Err("force must be boolean".into());
                }
                if let Err(reason) = gate.begin() {
                    return Ok(json!({"ok":true,"deferred":true,"reason":reason}));
                }
                let force=req["force"]==true;
                let result=if force {
                    Ok(json!({"restart_allowed":true,"forced":true,"warning":"Active Sessions may be stopped and Tabs may navigate during shutdown"}))
                }else{
                    registry.restart_state().await
                };
                let mut ready = result.as_ref().is_ok_and(|r| r["restart_allowed"] == true);
                let mut handoff_count=0;
                let mut error=None;
                if ready && !force && chrome_pid>0 {
                    match registry.handoff_snapshot().await {
                        Ok(sessions) if !sessions.is_empty() => {
                            handoff_count=sessions.len();
                            let path=runtime_dir.join("session-handoff.json");
                            if let Err(e)=write_receipt(&path,&json!({
                                "schema":1,"chrome_pid":chrome_pid,"sessions":sessions,
                            })){
                                ready=false;
                                error=Some(format!("Session handoff receipt: {e}"));
                            }
                        }
                        Ok(_)=>{},
                        Err(e)=>{ready=false;error=Some(e);}
                    }
                }
                gate.finish(ready);
                let mut state = result
                    .unwrap_or_else(|error| json!({"restart_allowed":false,"policy_error":error}));
                state["ok"] = json!(true);
                if let Some(error)=error{state["handoff_error"]=json!(error);}
                if ready {
                    state["handoff_sessions"]=json!(handoff_count);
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
        "upgrade-release" => Some(gate.release().and_then(|()|{
            let path=runtime_dir.join("session-handoff.json");
            match fs::remove_file(path) {
                Ok(())=>{},
                Err(e) if e.kind()==io::ErrorKind::NotFound=>{},
                Err(e)=>return Err(e.to_string()),
            }
            Ok(json!({"ok":true,"released":true}))
        })),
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

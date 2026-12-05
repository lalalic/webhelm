//! IPC-compatible upgrade handshake. Kept separate from daemon startup.
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::watch;
use webhelm_core::{
    session::{lease::LeasePool, registry::SessionRegistry},
    upgrade::{Admission, UpgradeGate},
};

pub async fn handshake(
    gate: &Arc<UpgradeGate>,
    registry: &SessionRegistry,
    pool: &LeasePool,
    req: &Value,
    shutdown: &watch::Sender<bool>,
) -> Option<Result<Value, String>> {
    match req["op"].as_str()?{
        "upgrade-prepare"=>Some(async{
            if let Err(reason)=gate.begin(){return Ok(json!({"ok":true,"deferred":true,"reason":reason}));}
            let result=registry.handle(json!({"op":"list"})).await;
            let count=result.as_ref().ok().and_then(|r|r["session_count"].as_u64());
            let ready=count==Some(0)&&pool.held_count().await==0;
            gate.finish(ready);
            if ready{Ok(json!({"ok":true,"ready":true,"pid":std::process::id(),"version":env!("CARGO_PKG_VERSION")}))}
            else{Ok(json!({"ok":true,"deferred":true,"reason":"daemon_busy","session_count":count}))}
        }.await),
        "upgrade-release"=>Some(gate.release().map(|()|json!({"ok":true,"released":true}))),
        "upgrade-commit"=>Some(gate.commit().map(|()|{
            let _=shutdown.send(true);
            json!({"ok":true,"stopping":true,"pid":std::process::id()})
        })),
        _=>None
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

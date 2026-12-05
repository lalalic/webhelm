//! Isolated Node policy service. Browser and worker authority remain Rust.
mod bridge;
use crate::{session::registry::SessionRegistry, upgrade::UpgradeGate};
pub use bridge::PolicyService;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::{sync::watch, task::JoinSet, time::interval};

pub(super) async fn callback(
    registry: &SessionRegistry,
    op: &str,
    args: Value,
) -> Result<Value, String> {
    match op {
        "start" | "stop" => {
            let mut req = args;
            req["op"] = json!(op);
            registry.handle(req).await
        }
        "action" => registry.resolved_action(args).await,
        "ads-collect" => registry.collect_ads(args).await,
        "demo-info" | "demo-evaluate" | "demo-capture-start" | "demo-capture-frame"
        | "demo-capture-stop" => registry.demo_transport(op, args).await,
        "site-list" | "site-report" | "keepalive-capacity" | "page-info" => {
            registry.site_control(op, args).await
        }
        _ => Err("Unknown private policy callback".into()),
    }
}
pub async fn scheduler(
    service: Arc<PolicyService>,
    mut shutdown: watch::Receiver<bool>,
    gate: Arc<UpgradeGate>,
) -> Result<(), String> {
    let mut tick = interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut jobs = JoinSet::new();
    let result = loop {
        if *shutdown.borrow() {
            break Ok(());
        }
        tokio::select! {
            changed=shutdown.changed()=>{if changed.is_err()||*shutdown.borrow(){break Ok(());}},
            _=tick.tick()=>{
                let Ok(admission)=gate.enter()else{continue;};
                // A claim owns the admission until every dispatched callback
                // finishes. Sharing it across jobs prevents a gap at dispatch.
                let admission=Arc::new(admission);
                let claims=match service.request("queue-claim",json!({})).await{Ok(v)=>v,Err(e)=>break Err(e)};
                let Some(ids)=claims.as_array()else{break Err("Invalid queue claim receipt".into());};
                for id in ids{
                    let service=service.clone();let id=id.clone();
                    let admission=admission.clone();
                    jobs.spawn(async move{let _admission=admission;service.request("queue-process",json!({"id":id})).await});
                }
            },
            result=jobs.join_next(),if !jobs.is_empty()=>{
                match result{
                    Some(Ok(Ok(_)))=>{},
                    Some(Ok(Err(e)))=>break Err(e),
                    Some(Err(e))=>break Err(e.to_string()),
                    None=>{},
                }
            }
        }
    };
    let mut error = result.err();
    while let Some(job) = jobs.join_next().await {
        match job {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => {
                error.get_or_insert(e);
            }
            Err(e) => {
                error.get_or_insert(e.to_string());
            }
        }
    }
    match error {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

pub async fn handle(
    service: &PolicyService,
    registry: &SessionRegistry,
    req: Value,
) -> Result<Value, String> {
    let op = req["op"].as_str().ok_or("Missing op")?;
    match op {
        "demo" | "platform-cli-plan" | "platform-run" | "credits-status" | "queue-enqueue"
        | "queue-list" | "queue-cancel" | "queue-receipt" | "stats-status" | "stats-settings"
        | "credits-topup" | "credits-refresh" | "credits-import" => {
            service.request(op, req.clone()).await
        }
        _ => registry.handle(req).await,
    }
}
pub struct ServicePaths<'a> {
    pub node: &'a Path,
    pub entry: &'a Path,
    pub runtime: &'a Path,
    pub socket: &'a Path,
    pub platforms: &'a Path,
    pub managed: Option<(&'a Path, &'a Path)>,
}

pub async fn keepalive(
    service: Arc<PolicyService>,
    mut shutdown: watch::Receiver<bool>,
    gate: Arc<UpgradeGate>,
) -> Result<(), String> {
    let mut tick = interval(Duration::from_secs(30));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    while !*shutdown.borrow() {
        tokio::select! {
            changed=shutdown.changed()=>{if changed.is_err()||*shutdown.borrow(){break;}},
            _=tick.tick()=>{
                let Ok(_admission)=gate.enter()else{continue;};
                if let Err(e)=service.request("keepalive-tick",json!({})).await{
                    eprintln!("Rust site keep-alive: {e}");
                }
                if let Err(e)=service.request("stats-tick",json!({})).await{
                    eprintln!("Rust statistics: {e}");
                }
            }
        }
    }
    Ok(())
}

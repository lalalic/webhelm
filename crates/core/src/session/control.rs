//! Control snapshots include pending leases; popup stops never bypass the
//! same drain and release path used by the CLI.
use super::registry::{SessionRegistry, now};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio::{sync::watch, task::JoinSet, time::interval};

impl SessionRegistry {
    pub(super) async fn visible_sessions(&self) -> Vec<Value> {
        let mut visible = BTreeMap::new();
        let entries = self.sessions.lock().await;
        for (id, entry) in entries.iter() {
            visible.insert(
                id.clone(),
                json!({"session_id":id,"workspace":entry.session.lease.workspace,
                "last_used_at":entry.last_used.load(std::sync::atomic::Ordering::Acquire),
                "tabId":null,"tabIds":[],"user_action":entry.user_action_view()}),
            );
        }
        for (id, workspace, tab_id) in self.pool.ownership().await {
            let v=visible.entry(id.clone()).or_insert_with(||json!({"session_id":id,"workspace":workspace,"last_used_at":now(),"tabId":null,"tabIds":[]}));
            v["tabIds"].as_array_mut().unwrap().push(json!(tab_id));
        }
        for (id, v) in &mut visible {
            let tabs = v["tabIds"].as_array().unwrap();
            let current = entries.get(id).and_then(|e| e.session.current_tab_id());
            let tab = current
                .filter(|tab| tabs.iter().any(|t| t.as_u64() == Some(*tab)))
                .or_else(|| tabs.first().and_then(Value::as_u64));
            v["tabId"] = json!(tab);
        }
        visible.into_values().collect()
    }
    async fn queue_items(&self) -> Vec<Value> {
        let Some(service) = self.policy_service() else {
            return Vec::new();
        };
        match service.request("queue-list", json!({})).await {
            Ok(v) => v["items"].as_array().cloned().unwrap_or_default(),
            Err(e) => {
                eprintln!("Rust queue status: {e}");
                Vec::new()
            }
        }
    }
    pub async fn collect_ads(&self, args: Value) -> Result<Value, String> {
        self.pool.control("ads.collect", args).await
    }
    pub async fn publish_heartbeat(&self) -> Result<Value, String> {
        self.pool
            .control(
                "workspace.control.heartbeat",
                json!({"sessions":self.visible_sessions().await,"queue":self.queue_items().await}),
            )
            .await
    }
    pub(super) async fn stop_matching(&self, workspace: Option<&str>) -> Result<Value, String> {
        let ids: Vec<_> = self
            .sessions
            .lock()
            .await
            .iter()
            .filter(|(_, e)| workspace.is_none_or(|w| e.session.lease.workspace == w))
            .map(|(id, _)| id.clone())
            .collect();
        let mut stopped = Vec::new();
        let mut errors = Vec::new();
        for id in ids {
            match self.stop(&id).await {
                Ok(value) => stopped.push(value),
                Err(error) => errors.push(json!({"session_id":id,"error":error})),
            }
        }
        Ok(
            json!({"ok":errors.is_empty(),"stopped_count":stopped.len(),"stopped":stopped,"errors":errors}),
        )
    }
    pub async fn management_cli(
        &self,
        request: Value,
        admission: &crate::upgrade::Admission,
    ) -> Result<Value, String> {
        let _exclusive = admission.exclusive()?;
        if !self.sessions.lock().await.is_empty() || self.pool.held_count().await != 0 {
            return Err("Finish active Sessions before changing Actions".into());
        }
        self.policy_service()
            .ok_or("Policy service unavailable")?
            .request("management-cli", request)
            .await
    }
    async fn handle_control(
        &self,
        request: Value,
        admission: &crate::upgrade::Admission,
    ) -> Result<(), String> {
        let id = request["id"]
            .as_str()
            .ok_or("Missing Extension request id")?;
        let result = match request["action"].as_str() {
            Some("resume-user") => {
                self.resume_user(
                    &json!({"session_id":request["sessionId"],"request_id":request["requestId"]}),
                )
                .await
            }
            Some("stop") => self
                .stop(request["sessionId"].as_str().unwrap_or(""))
                .await
                .map(|s| json!({"ok":true,"stopped":s})),
            Some("stop-all") => self.stop_matching(None).await,
            Some("stop-workspace") => match request["workspace"].as_str() {
                Some(w) => self.stop_matching(Some(w)).await,
                None => Err("Missing workspace".into()),
            },
            Some("queue-cancel") => match self.policy_service() {
                Some(service) => {
                    service
                        .request("queue-cancel", json!({"queue_id":request["queueId"]}))
                        .await
                }
                None => Err("Queue service unavailable".into()),
            },
            Some(
                "setup-status"
                | "setup-healagent"
                | "setup-improve-enable"
                | "setup-improve-disable"
                | "actions-catalog"
                | "stats-status"
                | "stats-enable"
                | "stats-disable"
                | "stats-ads-enable"
                | "stats-ads-disable"
                | "credits-status"
                | "credits-topup"
                | "credits-refresh",
            ) => match self.policy_service() {
                Some(service) => service.request("management-control", request.clone()).await,
                None => Err("Policy service unavailable".into()),
            },
            Some("pack-install" | "pack-remove") => {
                async {
                    let _exclusive = admission.exclusive()?;
                    if !self.sessions.lock().await.is_empty() || self.pool.held_count().await != 0 {
                        return Err("Finish active Sessions before changing Actions".into());
                    }
                    let service = self.policy_service().ok_or("Policy service unavailable")?;
                    service.request("management-control", request.clone()).await
                }
                .await
            }
            _ => Err("Unknown Extension control action".into()),
        };
        let response = result.unwrap_or_else(|error| json!({"ok":false,"error":error}));
        self.pool
            .control(
                "workspace.control.complete",
                json!({"id":id,"response":response}),
            )
            .await?;
        Ok(())
    }
    pub async fn run_control(self: Arc<Self>, shutdown: watch::Receiver<bool>) {
        self.run_control_gated(
            shutdown,
            crate::upgrade::UpgradeGate::new(Duration::from_secs(60)),
        )
        .await
    }
    pub async fn run_control_gated(
        self: Arc<Self>,
        mut shutdown: watch::Receiver<bool>,
        gate: Arc<crate::upgrade::UpgradeGate>,
    ) {
        let mut tick = interval(Duration::from_secs(2));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut pending = JoinSet::new();
        let mut updates = interval(Duration::from_secs(300));
        updates.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        updates.tick().await;
        while !*shutdown.borrow() {
            tokio::select! {
                changed=shutdown.changed()=>{if changed.is_err()||*shutdown.borrow(){break;}},
                _=tick.tick()=>{
                    // Do not hold the heartbeat behind a potentially lengthy
                    // stop/release. The Extension processes only one request.
                    if pending.is_empty() && let Ok(admission)=gate.enter(){
                        let admission=Arc::new(admission);
                        if let Ok(ended)=self.ended_design_sessions().await {
                            for id in ended{
                                let this=self.clone();
                                let admission=admission.clone();
                                pending.spawn(async move{let _admission=admission;this.stop(&id).await.map(|_|())});
                            }
                        }
                        // Run idle collection outside the heartbeat loop.
                        // It uses the same stop/release path as explicit stop.
                        let this=self.clone();
                        let gc_admission=admission.clone();
                        pending.spawn(async move{
                            let _admission=gc_admission;
                            for (id,result) in this.collect_idle(Duration::from_secs(300)).await{
                                if let Err(error)=result{eprintln!("Rust Session GC {id}: {error}");}
                            }
                            Ok(())
                        });
                        match self.pool.control("workspace.control.poll",json!({"sessions":self.visible_sessions().await,"queue":self.queue_items().await})).await{
                            Ok(request) if request.is_object()=>{
                                let this=self.clone();
                                pending.spawn(async move{let _admission=admission;this.handle_control(request,&_admission).await});
                            }
                            Ok(_)=>{},
                            Err(error)=>eprintln!("Rust control poll: {error}"),
                        }
                    }else if let Err(error)=self.publish_heartbeat().await{eprintln!("Rust control heartbeat: {error}");}
                },
                _=updates.tick(),if pending.is_empty()=>{
                    if let Ok(admission)=gate.enter()&&let Ok(exclusive)=admission.exclusive()
                        &&self.sessions.lock().await.is_empty()&&self.pool.held_count().await==0&&let Some(service)=self.policy_service(){
                        pending.spawn(async move{
                            let (_admission,_exclusive)=(admission,exclusive);
                            service.request("official-tick",json!({})).await.map(|_|())
                        });
                    }
                },
                result=pending.join_next(),if !pending.is_empty()=>{
                    if let Some(Ok(Err(error)))=result{eprintln!("Rust control completion: {error}");}
                },
            }
        }
        while let Some(result) = pending.join_next().await {
            if let Ok(Err(error)) = result {
                eprintln!("Rust control completion: {error}");
            }
        }
    }
}

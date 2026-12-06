use super::{ManagedSession, lease::LeasePool};
use crate::browser::CdpClient;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::Read,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const DEADLINE: Duration = Duration::from_secs(30);
pub(super) struct Entry {
    pub(super) session: ManagedSession,
    pub(super) last_used: AtomicU64,
    pub(super) activity: std::sync::Mutex<usize>,
    pub(super) heal_token: std::sync::Mutex<Option<String>>,
    pub(super) design: Mutex<super::design::DesignState>,
    pub(super) user_action: std::sync::Mutex<Option<super::user_action::UserAction>>,
    pub(super) resume_gate: Mutex<()>,
    pub(super) stop_gate: Mutex<()>,
    pub(super) local_file: Mutex<Option<String>>,
    pub(super) returned_tabs: Mutex<Option<super::ReleaseCounts>>,
}
pub struct SessionRegistry {
    browser: CdpClient,
    pub(super) pool: Arc<LeasePool>,
    node: PathBuf,
    entry: PathBuf,
    pub(super) sessions: Mutex<HashMap<String, Arc<Entry>>>,
    pub(super) design_gate: Mutex<()>,
    pub(super) policy: std::sync::Mutex<Option<std::sync::Weak<crate::services::PolicyService>>>,
}
pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(super) fn id() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|v| format!("{v:02x}")).collect())
}
pub(super) fn required<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}
impl SessionRegistry {
    pub fn new(browser: CdpClient, pool: Arc<LeasePool>, node: PathBuf, entry: PathBuf) -> Self {
        Self {
            browser,
            pool,
            node,
            entry,
            sessions: Mutex::new(HashMap::new()),
            design_gate: Mutex::new(()),
            policy: std::sync::Mutex::new(None),
        }
    }
    pub fn attach_policy_service(&self, service: &Arc<crate::services::PolicyService>) {
        *self.policy.lock().unwrap() = Some(Arc::downgrade(service));
    }
    pub fn detach_policy_service(&self) {
        *self.policy.lock().unwrap() = None;
    }
    pub(crate) fn policy_service(&self) -> Option<Arc<crate::services::PolicyService>> {
        self.policy
            .lock()
            .unwrap()
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
    }
    pub(super) async fn get(&self, id: &str) -> Result<Arc<Entry>, String> {
        self.sessions
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| format!("unknown session_id: {id}"))
    }
    async fn list(&self) -> Vec<Value> {
        self.sessions.lock().await.values().map(|e|json!({
            "session_id":e.session.id,"workspace":e.session.lease.workspace,
            "target_id":e.session.current_target(),"last_used_at":e.last_used.load(Ordering::Acquire),
            "user_action":e.user_action_view()
        })).collect()
    }
    pub(super) async fn stop(&self, id: &str) -> Result<Value, String> {
        let e = self.get(id).await?;
        let _stop = e.stop_gate.lock().await;
        if !self.sessions.lock().await.contains_key(id) {
            return Ok(json!({"session_id":id,"already_closed":true}));
        }
        {
            let _activity = e.activity.lock().unwrap();
            if e.heal_token.lock().unwrap().is_some() {
                return Err("Session is held by HealAgent".into());
            }
            e.session.begin_close();
        }
        self.close_demo(id, &e).await?;
        self.close_design_record(id).await?;
        let mut released = e.returned_tabs.lock().await;
        let returned = match *released {
            Some(n) => n,
            None => {
                let n = e.session.stop_with_counts(Duration::from_secs(60)).await?;
                *released = Some(n);
                n
            }
        };
        drop(released);
        // Once the physical tab has returned, close the private loopback
        // server. Keep the Session entry for cleanup retry on failure.
        let local_file = e.local_file.lock().await.clone();
        if let Some(file) = local_file {
            self.close_local_file(&file).await?;
            *e.local_file.lock().await = None;
        }
        self.sessions.lock().await.remove(id);
        Ok(
            json!({"session_id":id,"workspace":e.session.lease.workspace,
            "target_id":e.session.lease.target_id,"closed_tabs":returned.closed,"returned_tabs":returned.returned,
            "returned_to_idle":true,"release_error":null}),
        )
    }
    pub(super) async fn start(&self, req: Value) -> Result<Value, String> {
        self.start_with_resource(req, None).await
    }
    async fn start_with_resource(
        &self,
        req: Value,
        local_file: Option<String>,
    ) -> Result<Value, String> {
        let workspace = req["workspace"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("WebHelm");
        let url = req["url"].as_str().unwrap_or("about:blank");
        let id = id()?;
        // IDs are generated from OS entropy; never replace an entry.
        if self.sessions.lock().await.contains_key(&id) {
            return Err("Session ID collision".into());
        }
        let session = ManagedSession::start(
            self.browser.clone(),
            self.pool.clone(),
            id.clone(),
            workspace,
            url,
            &self.node,
            &self.entry,
        )
        .await?;
        let receipt = json!({"session_id":id,"workspace":workspace,"target_id":session.lease.target_id,
                    "url":url,"workspace_supported":true});
        self.sessions.lock().await.insert(
            id,
            Arc::new(Entry {
                session,
                last_used: AtomicU64::new(now()),
                activity: std::sync::Mutex::new(0),
                heal_token: std::sync::Mutex::new(None),
                design: Mutex::new(super::design::DesignState::default()),
                stop_gate: Mutex::new(()),
                user_action: std::sync::Mutex::new(None),
                resume_gate: Mutex::new(()),
                local_file: Mutex::new(local_file),
                returned_tabs: Mutex::new(None),
            }),
        );
        Ok(receipt)
    }
    pub(super) async fn close_local_file(&self, id: &str) -> Result<(), String> {
        let service = self
            .policy_service()
            .ok_or("Local file service unavailable")?;
        service
            .request("local-file-close", json!({"id":id}))
            .await?;
        Ok(())
    }
    pub(super) async fn start_local_file(&self, req: Value) -> Result<Value, String> {
        let file = required(&req, "file")?;
        let service = self
            .policy_service()
            .ok_or("Local file service unavailable")?;
        let resource = service
            .request("local-file-start", json!({"file":file}))
            .await?;
        let id = required(&resource, "id")?.to_owned();
        let url = required(&resource, "url")?;
        let started = self
            .start_with_resource(
                json!({"url":url,"workspace":req["workspace"]}),
                Some(id.clone()),
            )
            .await;
        match started {
            Ok(mut receipt) => {
                receipt["file"] = json!(file);
                Ok(receipt)
            }
            Err(error) => {
                self.close_local_file(&id)
                    .await
                    .map_err(|e| format!("{error}; local file cleanup: {e}"))?;
                Err(error)
            }
        }
    }
    pub(crate) async fn site_control(&self, op: &str, args: Value) -> Result<Value, String> {
        match op {
            "site-list" => {
                self.pool
                    .control("workspace.control.site.list", json!({}))
                    .await
            }
            "site-report" => {
                self.pool
                    .control("workspace.control.site.report", args)
                    .await
            }
            "keepalive-capacity" => {
                let r = self.pool.capacity("WebHelm").await?;
                let max = r["maxCapacity"]
                    .as_u64()
                    .or(r["poolSize"].as_u64())
                    .unwrap_or(0);
                let leased = r["leasedTabIds"]
                    .as_array()
                    .map(|a| a.len() as u64)
                    .unwrap_or(max);
                Ok(json!({"available":max.saturating_sub(leased)}))
            }
            "page-info" => {
                let entry = self.get(required(&args, "session_id")?).await?;
                let _activity = entry.enter()?;
                let r = entry
                    .session
                    .exec("await page_info()", Duration::from_secs(10))
                    .await?;
                let value = r.result.map_err(|e| e.message)?;
                Ok(value["value"].clone())
            }
            _ => Err("Unsupported site callback".into()),
        }
    }
    // Only the private policy child can resolve action paths. This is not
    // exposed as a public daemon operation.
    pub(crate) async fn resolved_action(&self, req: Value) -> Result<Value, String> {
        let id = required(&req, "session_id")?;
        let entry = self.get(id).await?;
        let _activity = entry.enter()?;
        let file = PathBuf::from(required(&req, "file")?);
        if !file.is_absolute() || !file.is_file() {
            return Err("Invalid resolved Action path".into());
        }
        let result = entry
            .session
            .action(
                required(&req, "platform")?,
                required(&req, "action")?,
                &file,
                req["config"].clone(),
                Duration::from_secs(180),
            )
            .await;
        entry.last_used.store(now(), Ordering::Release);
        let r = result?;
        if r.result
            .as_ref()
            .is_err_and(|e| e.name == "HealAgentRequested")
        {
            if req["healagent"].is_null() {
                let error = r.result.as_ref().err().ok_or("Missing handoff")?;
                let handoff: Value = serde_json::from_str(&error.message)
                    .map_err(|_| "Invalid HealAgent handoff")?;
                return Ok(
                    json!({"ok":false,"logs":r.stdout,"error":handoff["error"].as_str().unwrap_or("Action recovery requested")}),
                );
            }
            return self.heal_action(&entry, &req, &file, r).await;
        }
        Ok(match r.result {
            Ok(value) => json!({"ok":true,"logs":r.stdout,"wire_value":value}),
            Err(error) => {
                json!({"ok":false,"logs":r.stdout,"error":format!("{}: {}",error.name,error.message)})
            }
        })
    }
    pub async fn handle(&self, req: Value) -> Result<Value, String> {
        match required(&req, "op")? {
            "ping" => Ok(
                json!({"ok":true,"version":env!("CARGO_PKG_VERSION"),"pid":std::process::id(),
                "implementation":"rust-development","session_count":self.sessions.lock().await.len()}),
            ),
            "restart-state" => self.restart_state().await,
            "list" => {
                let sessions = self.list().await;
                Ok(json!({"session_count":sessions.len(),"sessions":sessions}))
            }
            "start" => self.start(req).await,
            "start-local-file" => self.start_local_file(req).await,
            "design-start-local-file" => self.design_start(req).await,
            "heartbeat" => {
                let id = required(&req, "session_id")?;
                let e = self.get(id).await?;
                let n = e.heartbeat()?;
                Ok(json!({"session_id":id,"alive":true,"last_used_at":n}))
            }
            "ask-user" => self.ask_user(&req).await,
            "resume-user" => self.resume_user(&req).await,
            "exec" => {
                let id = required(&req, "session_id")?;
                let e = self.get(id).await?;
                let _activity = e.enter_heal(req["heal_token"].as_str())?;
                let r = e.session.exec(required(&req, "code")?, DEADLINE).await;
                e.last_used.store(now(), Ordering::Release);
                let r = r?;
                let mut receipt = json!({"session_id":id,"workspace":e.session.lease.workspace,
                    "target_id":e.session.current_target(),"stdout":r.stdout.join("\n"),"stderr":r.stderr.join("\n")});
                match r.result {
                    Ok(v) => {
                        receipt["ok"] = json!(true);
                        if let Some(object) = v.as_object() {
                            for (k, v) in object {
                                if k == "value" || k == "value_repr" {
                                    receipt[k] = v.clone();
                                }
                            }
                        }
                    }
                    Err(e) => {
                        receipt["ok"] = json!(false);
                        receipt["error"] = json!(format!("{}: {}", e.name, e.message));
                    }
                }
                Ok(receipt)
            }
            "stop" => self.stop(required(&req, "session_id")?).await,
            "stop-all" => self.stop_matching(None).await,
            "stop-workspace" => self.stop_matching(Some(required(&req, "workspace")?)).await,
            "design-start" => self.design_start(req).await,
            "design-attach" => self.design_attach(required(&req, "session_id")?).await,
            "design-stop" => self.design_stop(required(&req, "session_id")?).await,
            "design-status" => self.design_status().await,
            "capacity" => Ok(self.workspace_capacity(&req).await),
            "workspace-create"
            | "workspace-configure"
            | "workspace-resize"
            | "workspace-delete" => self.workspace_op(&req).await,
            op => Err(format!(
                "Rust development daemon operation not migrated: {op}"
            )),
        }
    }
}

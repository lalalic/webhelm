//! Session-owned tab registry. Every page capability is pinned to its
//! selected attachment for the entire call; close/release cannot race it.
mod demo;
mod popup;
use super::{
    helpers::BrowserBroker,
    lease::{Lease, LeasePool},
};
use crate::{
    browser::CdpClient,
    worker::{HelperBroker, HelperFuture},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::time::{Instant, sleep};
use webhelm_protocol::undefined;

struct Tab {
    broker: Arc<BrowserBroker>,
    pins: usize,
    closing: bool,
}
struct State {
    current: Option<String>,
    tabs: BTreeMap<String, Tab>,
    excluded: HashSet<String>,
}
#[derive(Clone)]
pub(super) struct SessionBroker {
    browser: CdpClient,
    pool: Arc<LeasePool>,
    session_id: String,
    workspace: String,
    state: Arc<Mutex<State>>,
    lifecycle: Arc<tokio::sync::Mutex<()>>,
    revoked: Arc<AtomicBool>,
    healing: Arc<AtomicBool>,
    capture: Arc<tokio::sync::Mutex<Option<demo::Capture>>>,
}
struct Pin {
    state: Arc<Mutex<State>>,
    broker: Arc<BrowserBroker>,
}
impl Drop for Pin {
    fn drop(&mut self) {
        if let Some(tab) = self
            .state
            .lock()
            .unwrap()
            .tabs
            .get_mut(&self.broker.lease.target_id)
        {
            tab.pins -= 1;
        }
    }
}
fn target_arg(v: Option<&Value>) -> Result<Option<&str>, String> {
    match v {
        None => Ok(None),
        Some(v) if v.is_null() || *v == undefined() => Ok(None),
        Some(v) => v
            .as_str()
            .or(v["targetId"].as_str())
            .or(v["target_id"].as_str())
            .map(Some)
            .ok_or_else(|| "Invalid target".into()),
    }
}
impl SessionBroker {
    pub fn new(
        browser: CdpClient,
        pool: Arc<LeasePool>,
        lease: Lease,
        id: String,
        excluded: HashSet<String>,
    ) -> Self {
        let workspace = lease.workspace.clone();
        let target = lease.target_id.clone();
        let broker = Arc::new(BrowserBroker::new(browser.clone(), lease, id.clone()));
        Self {
            browser,
            pool,
            session_id: id,
            workspace,
            state: Arc::new(Mutex::new(State {
                current: Some(target.clone()),
                excluded,
                tabs: BTreeMap::from([(
                    target,
                    Tab {
                        broker,
                        pins: 0,
                        closing: false,
                    },
                )]),
            })),
            lifecycle: Arc::new(tokio::sync::Mutex::new(())),
            revoked: Arc::new(AtomicBool::new(false)),
            healing: Arc::new(AtomicBool::new(false)),
            capture: demo::new_capture(),
        }
    }
    pub(super) fn set_healing(&self, value: bool) {
        self.healing.store(value, Ordering::Release);
    }
    pub fn names() -> Vec<String> {
        let mut names = BrowserBroker::names();
        names.extend(
            [
                "new_tab",
                "close_tab",
                "switch_tab",
                "activate_tab",
                "list_tabs",
                "workspace_status",
                "workspace_capacity",
                "workspace_list",
            ]
            .into_iter()
            .map(str::to_owned),
        );
        names
    }
    pub(super) fn restart_quiescent(&self) -> bool {
        self.available()
            && self.capture.try_lock().is_ok_and(|c| c.is_none())
            && self
                .state
                .lock()
                .unwrap()
                .tabs
                .values()
                .all(|t| t.pins == 0 && !t.closing)
    }
    pub fn available(&self) -> bool {
        self.check().is_ok()
    }
    pub fn current_tab_id(&self) -> Option<u64> {
        let state = self.state.lock().unwrap();
        state
            .current
            .as_ref()
            .and_then(|id| state.tabs.get(id))
            .map(|t| t.broker.lease.tab_id)
            .filter(|id| *id > 0)
    }
    pub fn current(&self) -> Option<String> {
        self.state.lock().unwrap().current.clone()
    }
    pub fn tab_ids(&self) -> Vec<u64> {
        self.state
            .lock()
            .unwrap()
            .tabs
            .values()
            .map(|t| t.broker.lease.tab_id)
            .filter(|id| *id > 0)
            .collect()
    }
    pub fn revoke(&self) {
        self.revoked.store(true, Ordering::Release);
        for tab in self.state.lock().unwrap().tabs.values() {
            tab.broker.revoke();
        }
    }
    fn check(&self) -> Result<(), String> {
        if self.revoked.load(Ordering::Acquire) || self.browser.is_closed() {
            Err("Session capability expired".into())
        } else {
            Ok(())
        }
    }
    fn pin(&self, target: Option<&str>) -> Result<Pin, String> {
        self.check()?;
        let mut state = self.state.lock().unwrap();
        let id = target
            .map(str::to_owned)
            .or_else(|| state.current.clone())
            .ok_or("No active Session tab")?;
        let tab = state
            .tabs
            .get_mut(&id)
            .filter(|t| !t.closing)
            .ok_or("Target outside active Session")?;
        self.check()?;
        tab.pins += 1;
        Ok(Pin {
            state: self.state.clone(),
            broker: tab.broker.clone(),
        })
    }
    fn select(state: &mut State, target: Option<String>) {
        state.current = target;
        for (id, tab) in &state.tabs {
            tab.broker.set_active(state.current.as_ref() == Some(id));
        }
    }
    async fn switch(&self, target: &str) -> Result<Value, String> {
        let _gate = self.lifecycle.lock().await;
        self.check()?;
        self.refresh_popups_locked().await?;
        if self.recording().await && self.current().as_deref() != Some(target) {
            return Err("Stop demo recording before switching tabs".into());
        }
        let mut state = self.state.lock().unwrap();
        if !state.tabs.get(target).is_some_and(|t| !t.closing) {
            return Err("Target outside active Session".into());
        }
        Self::select(&mut state, Some(target.into()));
        Ok(json!(target))
    }
    async fn new_tab(&self, url: &str) -> Result<Value, String> {
        let _gate = self.lifecycle.lock().await;
        self.check()?;
        self.refresh_popups_locked().await?;
        if self.recording().await {
            return Err("Stop demo recording before creating a tab".into());
        }
        let lease = self.pool.acquire(&self.workspace, &self.session_id).await?;
        let snapshot = match Self::target_snapshot(&self.browser).await {
            Ok(v) => v,
            Err(e) => {
                self.pool.release(&lease).await?;
                return Err(e);
            }
        };
        // A recycled pool tab may have old opener descendants. Do not
        // inherit any preexisting direct child of this newly leased root.
        self.state.lock().unwrap().excluded.extend(
            snapshot
                .iter()
                .filter(|t| t["openerId"] == lease.target_id)
                .filter_map(|t| t["targetId"].as_str().map(str::to_owned)),
        );
        let target = lease.target_id.clone();
        let broker = Arc::new(BrowserBroker::new(
            self.browser.clone(),
            lease,
            self.session_id.clone(),
        ));
        {
            let mut state = self.state.lock().unwrap();
            broker.set_active(false);
            let revoked = self.check().is_err();
            if revoked {
                broker.revoke();
            }
            state.tabs.insert(
                target.clone(),
                Tab {
                    broker: broker.clone(),
                    pins: 0,
                    closing: revoked,
                },
            );
        }
        self.check()?;
        let result = broker
            .cdp("Page.navigate", json!({"url":url}))
            .await
            .and_then(|r| match r["errorText"].as_str() {
                Some(e) => Err(e.into()),
                None => Ok(()),
            });
        if let Err(error) = result {
            // A failed/uncertain navigation retains the lease until safe cleanup.
            let cleanup = self.close_locked(&target).await;
            return Err(match cleanup {
                Ok(()) => error,
                Err(e) => format!("{error}; lease retained: {e}"),
            });
        }
        self.check()?;
        Self::select(&mut self.state.lock().unwrap(), Some(target.clone()));
        Ok(json!(target))
    }
    async fn close_locked(&self, target: &str) -> Result<(), String> {
        let broker = {
            let mut state = self.state.lock().unwrap();
            let tab = state
                .tabs
                .get_mut(target)
                .ok_or("Target outside active Session")?;
            if tab.pins != 0 {
                return Err("Tab has pending helper operations; lease retained".into());
            }
            tab.closing = true;
            tab.broker.revoke();
            tab.broker.clone()
        };
        if !broker.lease.is_popup() || self.pool.target_exists(target).await? {
            broker.cleanup_init_scripts().await?;
        }
        self.pool.release(&broker.lease).await?;
        let mut state = self.state.lock().unwrap();
        state.tabs.remove(target);
        if state.current.as_deref() == Some(target) {
            let next = state
                .tabs
                .iter()
                .find(|(_, t)| !t.closing)
                .map(|(id, _)| id.clone());
            Self::select(&mut state, next);
        }
        Ok(())
    }
    async fn close_tab(&self, target: Option<&str>) -> Result<Value, String> {
        let _gate = self.lifecycle.lock().await;
        self.check()?;
        self.refresh_popups_locked().await?;
        let id = target
            .map(str::to_owned)
            .or_else(|| self.current())
            .ok_or("No active Session tab")?;
        self.close_locked(&id).await?;
        Ok(json!({"closed":true,"target_id":id,"returned_to_idle":true}))
    }
    pub async fn release_all(&self, deadline: Duration) -> Result<super::ReleaseCounts, String> {
        self.revoke();
        let _gate = tokio::time::timeout(deadline, self.lifecycle.lock())
            .await
            .map_err(|_| "Session tab lifecycle still active")?;
        let end = Instant::now() + deadline;
        loop {
            if self
                .state
                .lock()
                .unwrap()
                .tabs
                .values()
                .all(|t| t.pins == 0)
            {
                break;
            }
            if Instant::now() >= end {
                return Err("Session tab effects still pending; leases retained".into());
            }
            sleep(Duration::from_millis(25)).await;
        }
        // A popup may have been opened by the last Action, without a
        // subsequent list_tabs call. Reconcile once more after draining.
        self.refresh_popups_locked().await?;
        let mut ids: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .tabs
            .iter()
            .map(|(id, t)| (id.clone(), t.broker.lease.is_popup()))
            .collect();
        ids.sort_by_key(|(_, popup)| !*popup);
        let mut counts = super::ReleaseCounts::default();
        for (id, popup) in ids {
            self.close_locked(&id).await?;
            if popup {
                counts.closed += 1;
            } else {
                counts.returned += 1;
            }
        }
        Ok(counts)
    }
    async fn list_tabs(&self) -> Result<Value, String> {
        self.refresh_popups().await?;
        let result = self
            .browser
            .send("Target.getTargets", json!({}), None)
            .await
            .map_err(|e| e.to_string())?;
        self.check()?;
        let state = self.state.lock().unwrap();
        let tabs: Vec<_> = result["targetInfos"]
            .as_array()
            .ok_or("Missing targetInfos")?
            .iter()
            .filter(|t| {
                t["type"] == "page"
                    && t["targetId"]
                        .as_str()
                        .is_some_and(|id| state.tabs.contains_key(id))
            })
            .cloned()
            .collect();
        Ok(json!(tabs))
    }
    async fn invoke(&self, name: &str, args: Vec<Value>) -> Result<Value, String> {
        self.check()?;
        if self.healing.load(Ordering::Acquire) {
            if matches!(
                name,
                "new_tab" | "close_tab" | "switch_tab" | "activate_tab"
            ) {
                return Err(
                    "HealAgent must use the existing Tab without changing or activating it".into(),
                );
            }
            if name == "js"
                && target_arg(args.get(1))?.is_some_and(|id| self.current().as_deref() != Some(id))
            {
                return Err("HealAgent cannot access another Tab".into());
            }
        }
        match name {
            "new_tab" => {
                self.new_tab(
                    args.first()
                        .and_then(Value::as_str)
                        .unwrap_or("about:blank"),
                )
                .await
            }
            "close_tab" => self.close_tab(target_arg(args.first())?).await,
            "switch_tab" => {
                self.switch(target_arg(args.first())?.ok_or("Missing tab target")?)
                    .await
            }
            "activate_tab" => {
                self.refresh_popups().await?;
                let p = self.pin(target_arg(args.first())?)?;
                let result = self
                    .browser
                    .send(
                        "Target.activateTarget",
                        json!({"targetId":p.broker.lease.target_id}),
                        None,
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                self.check()?;
                Ok(result)
            }
            "list_tabs" => self.list_tabs().await,
            "workspace_status" => self.pool.capacity(&self.workspace).await,
            "workspace_capacity" => {
                let r = self.pool.capacity(&self.workspace).await?;
                let idle = r["idleTabIds"].as_array().map(Vec::len);
                let leased = r["leasedTabIds"].as_array().map(Vec::len);
                let max = r["maxCapacity"].as_u64().or(r["poolSize"].as_u64());
                Ok(
                    json!({"name":r["name"],"poolSize":r["poolSize"],"maxCapacity":max,
                    "physicalTabs":r["physicalTabs"].as_u64().or(idle.zip(leased).map(|(a,b)|(a+b) as u64)),
                    "idle":idle,"leased":leased,"available":max.zip(leased).map(|(a,b)|a.saturating_sub(b as u64))}),
                )
            }
            "workspace_list" => self.pool.list_workspaces().await,
            _ => {
                let explicit = if name == "js" {
                    target_arg(args.get(1))?
                } else {
                    None
                };
                if explicit.is_some() {
                    self.refresh_popups().await?;
                }
                let pin = self.pin(explicit)?;
                pin.broker.call(name.into(), args).await
            }
        }
    }
}
impl HelperBroker for SessionBroker {
    fn call(&self, name: String, args: Vec<Value>) -> HelperFuture {
        let broker = self.clone();
        Box::pin(async move { broker.invoke(&name, args).await })
    }
    fn synchronous(&self, name: &str, args: &[Value]) -> Result<Value, String> {
        self.check()?;
        let state = self.state.lock().unwrap();
        let Some(target) = state.current.as_ref() else {
            return match name {
                "target_id" | "targetId" => Ok(undefined()),
                "events" => Ok(json!([])),
                _ => Err("Unknown synchronous helper".into()),
            };
        };
        let tab = state
            .tabs
            .get(target)
            .filter(|t| !t.closing)
            .ok_or("Session tab closing")?;
        tab.broker.synchronous(name, args)
    }
}

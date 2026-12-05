//! Registry-level admission and idle collection. A GC decision is atomic
//! with admission, including calls waiting for the per-session Worker lock.
use super::registry::{Entry, SessionRegistry, now, required};
use serde_json::{Value, json};
use std::{sync::atomic::Ordering, time::Duration};

pub(super) struct Activity<'a>(&'a Entry);
impl Drop for Activity<'_> {
    fn drop(&mut self) {
        let mut active = self.0.activity.lock().unwrap();
        self.0.last_used.store(now(), Ordering::Release);
        *active -= 1;
    }
}
impl Entry {
    pub(super) fn enter(&self) -> Result<Activity<'_>, String> {
        self.enter_heal(None)
    }
    pub(super) fn enter_heal(&self, token: Option<&str>) -> Result<Activity<'_>, String> {
        let mut active = self.activity.lock().unwrap();
        let heal = self.heal_token.lock().unwrap();
        if heal.as_deref() != token {
            return Err("Session execution is reserved for its HealAgent".into());
        }
        if !self.session.available() {
            return Err("Session is closing or expired".into());
        }
        *active += 1;
        self.last_used.store(now(), Ordering::Release);
        Ok(Activity(self))
    }
    pub(super) fn heartbeat(&self) -> Result<u64, String> {
        let _gate = self.activity.lock().unwrap();
        if !self.session.available() {
            return Err("Session is closing or expired".into());
        }
        let at = now();
        self.last_used.store(at, Ordering::Release);
        Ok(at)
    }
}
impl SessionRegistry {
    // Advisory outside upgrade-prepare, authoritative only under its admission fence.
    pub async fn restart_state(&self) -> Result<Value, String> {
        let entries: Vec<_> = self.sessions.lock().await.values().cloned().collect();
        let mut exempt = std::collections::HashMap::new();
        if !entries.is_empty() {
            let workspaces = self.pool.list_workspaces().await?;
            let policies = workspaces["workspaces"]
                .as_array()
                .ok_or("Invalid Workspace policies")?;
            for e in &entries {
                let opted_in = policies.iter().any(|p| {
                    p["name"] == e.session.lease.workspace
                        && p["initialized"] == true
                        && p["blockRuntimeRestart"] == false
                });
                if opted_in
                    && !e.session.broker.tab_ids().is_empty()
                    && *e.activity.lock().unwrap() == 0
                    && e.session.restart_quiescent()
                    && e.user_action_view().is_null()
                    && e.design.try_lock().is_ok_and(|d| !d.active())
                {
                    exempt.insert(
                        e.session.id.clone(),
                        (
                            e.session.lease.workspace.clone(),
                            e.session.broker.tab_ids().into_iter().collect(),
                        ),
                    );
                }
            }
        }
        let blocking = entries.len() - exempt.len();
        let leases = self.pool.blocking_lease_count(&exempt).await;
        Ok(
            json!({"session_count":entries.len(),"blocking_session_count":blocking,
            "blocking_lease_count":leases,"restart_allowed":blocking==0 && leases==0}),
        )
    }
    pub async fn collect_idle(&self, ttl: Duration) -> Vec<(String, Result<Value, String>)> {
        let entries: Vec<_> = self.sessions.lock().await.values().cloned().collect();
        let mut selected = Vec::new();
        for entry in entries {
            let active = entry.activity.lock().unwrap();
            let age = now().saturating_sub(entry.last_used.load(Ordering::Acquire));
            // Worker effects may outlive a returned or timed-out invocation.
            if *active == 0 && entry.session.collectable(age >= ttl.as_millis() as u64) {
                entry.session.begin_close();
                selected.push(entry.session.id.clone());
            }
        }
        let mut results = Vec::new();
        for id in selected {
            let receipt = self.stop(&id).await;
            results.push((id, receipt));
        }
        results
    }
    pub(super) async fn workspace_capacity(&self, req: &Value) -> Value {
        let name = req["workspace"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("WebHelm");
        let stamp = utc_stamp();
        match self.pool.capacity(name).await {
            Ok(state) => {
                let idle = state["idleTabIds"]
                    .as_array()
                    .map(|v| v.len() as u64)
                    .or(state["idle"].as_u64());
                let leased = state["leasedTabIds"]
                    .as_array()
                    .map(|v| v.len() as u64)
                    .or(state["leased"].as_u64());
                let pool = state["poolSize"].as_u64();
                let max = state["maxCapacity"].as_u64().or(pool);
                json!({"name":name,"poolSize":pool,"idle":idle,"leased":leased,
                    "available":max.zip(leased).map(|(m,l)|m.saturating_sub(l)),"observedAt":stamp,"reason":null})
            }
            Err(error) => {
                json!({"name":name,"poolSize":null,"idle":null,"leased":null,"available":null,
                "observedAt":stamp,"reason":format!("WebHelm capacity unavailable: {error}")})
            }
        }
    }
    pub(super) async fn workspace_op(&self, req: &Value) -> Result<Value, String> {
        let name = required(req, "name")?.trim();
        if name.trim().is_empty() {
            return Err("workspace name required".into());
        }
        let op = required(req, "op")?;
        let mut args = json!({"name":name});
        if let Some(v) = req.get("block_runtime_restart") {
            if !v.is_boolean() {
                return Err("block_runtime_restart must be a boolean".into());
            }
            args["blockRuntimeRestart"] = v.clone();
        }
        let method = match op {
            "workspace-create" => {
                args["poolSize"] = req["pool_size"].clone();
                if args["poolSize"].is_null() {
                    args["poolSize"] = json!(8);
                }
                if let Some(v) = req.get("show_in_menu") {
                    args["showInMenu"] = v.clone();
                }
                "workspace.create"
            }
            "workspace-configure" => {
                if let Some(v) = req.get("show_in_menu") {
                    args["showInMenu"] = v.clone();
                }
                "workspace.configure"
            }
            "workspace-resize" => {
                args["poolSize"] = req["pool_size"].clone();
                "workspace.resize"
            }
            "workspace-delete" => {
                args["force"] = json!(req["force"].as_bool().unwrap_or(false));
                "workspace.delete"
            }
            _ => return Err("Unknown workspace operation".into()),
        };
        self.pool.mutate_workspace(name, method, args).await
    }
}

// Match the existing ISO UTC timestamp contract without adding a dependency.
fn utc_stamp() -> String {
    let milliseconds = now();
    let seconds = (milliseconds / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    if unsafe { libc::gmtime_r(&seconds, &mut tm) }.is_null() {
        return String::new();
    }
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        milliseconds % 1000
    )
}

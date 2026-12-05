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
        let mut active = self.activity.lock().unwrap();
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
    let seconds = milliseconds / 1000;
    let z = (seconds / 86400) as i64 + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let y = y + if m <= 2 { 1 } else { 0 };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        seconds / 3600 % 24,
        seconds / 60 % 60,
        seconds % 60,
        milliseconds % 1000
    )
}

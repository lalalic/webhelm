use super::extension::{ExtensionRpc, field};
use crate::browser::CdpClient;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::sleep};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Lease {
    pub workspace: String,
    pub tab_id: u64,
    pub target_id: String,
    pub attachment: String,
    pub idle_url: String,
}

// Holds the sole lease registry for this browser connection. Uncertain
// allocation/release quarantines the tab rather than handing it to another run.
struct HeldLease {
    workspace: String,
    session_id: String,
    lease: Option<Lease>,
}
pub struct LeasePool {
    browser: CdpClient,
    extension: Arc<ExtensionRpc>,
    held: Mutex<HashMap<u64, HeldLease>>,
}
impl LeasePool {
    pub fn new(browser: CdpClient, extension: Arc<ExtensionRpc>) -> Self {
        Self {
            browser,
            extension,
            held: Mutex::new(HashMap::new()),
        }
    }
    // Called only for the supervised disposable Chrome profile after all
    // previous Core/Node processes are confirmed dead. Reclaim physical
    // tabs; do not pretend old VM or Session ids are recoverable.
    pub async fn recover_isolated_leases(&self) -> Result<(), String> {
        let held = self.held.lock().await;
        if !held.is_empty() {
            return Err("Cannot recover while leases are owned".into());
        }
        self.extension
            .call("workspace.releaseAll", json!({}))
            .await?;
        Ok(())
    }
    pub async fn ensure_default(&self) -> Result<String, String> {
        let result = self
            .extension
            .call(
                "workspace.migrateDefault",
                json!({"activeLegacySessions":0}),
            )
            .await?;
        let name = field(&result, "name")?;
        self.extension
            .call("workspace.ensure", json!({"name":name}))
            .await?;
        Ok(name.into())
    }
    pub async fn capacity(&self, workspace: &str) -> Result<Value, String> {
        self.extension
            .call("workspace.status", json!({"name":workspace}))
            .await
    }
    pub async fn list_workspaces(&self) -> Result<Value, String> {
        self.extension.call("workspace.list", json!({})).await
    }
    pub(super) async fn mutate_workspace(
        &self,
        name: &str,
        method: &str,
        args: Value,
    ) -> Result<Value, String> {
        // Serialize workspace changes with pending/active allocations.
        let held = self.held.lock().await;
        let count = held.values().filter(|h| h.workspace == name).count() as u64;
        if method == "workspace.delete" && count > 0 {
            return Err(
                "Workspace has active or pending Rust leases; stop Sessions before delete".into(),
            );
        }
        if method == "workspace.resize" && count > args["poolSize"].as_u64().unwrap_or(0) {
            return Err("Workspace resize would reduce capacity below held leases".into());
        }
        self.extension.call(method, args).await
    }
    pub async fn acquire(&self, workspace: &str, session_id: &str) -> Result<Lease, String> {
        let mut held = self.held.lock().await;
        let excluded: Vec<_> = held.keys().copied().collect();
        let reply = self
            .extension
            .call(
                "workspace.acquireIdentity",
                json!({"name":workspace,"excludedTabIds":excluded}),
            )
            .await?;
        let tab_id = reply["tabId"].as_u64().ok_or("Invalid lease tab ID")?;
        if held.contains_key(&tab_id) {
            return Err("Extension returned already-owned tab".into());
        }
        held.insert(
            tab_id,
            HeldLease {
                workspace: workspace.into(),
                session_id: session_id.into(),
                lease: None,
            },
        );
        let identity = field(&reply, "identityUrl")?;
        let idle = field(&reply, "idleUrl")?.to_owned();
        let target = self.extension.find_target(identity).await?;
        if held
            .values()
            .filter_map(|h| h.lease.as_ref())
            .any(|l| l.target_id == target)
        {
            return Err("Extension returned already-owned target".into());
        }
        let attached = self
            .browser
            .send(
                "Target.attachToTarget",
                json!({"targetId":target,"flatten":true}),
                None,
            )
            .await
            .map_err(|e| e.to_string())?;
        let attachment = field(&attached, "sessionId")?.to_owned();
        let lease = Lease {
            workspace: workspace.into(),
            tab_id,
            target_id: target,
            attachment,
            idle_url: idle,
        };
        held.get_mut(&tab_id).unwrap().lease = Some(lease.clone());
        for domain in ["Page", "DOM", "Runtime", "Network"] {
            if let Err(error) = self
                .browser
                .send(
                    &format!("{domain}.enable"),
                    json!({}),
                    Some(&lease.attachment),
                )
                .await
            {
                // Keep ownership on uncertain setup; never allocate this tab twice.
                return Err(error.to_string());
            }
        }
        Ok(lease)
    }
    pub async fn release(&self, lease: &Lease) -> Result<(), String> {
        let mut held = self.held.lock().await;
        let current = held
            .get(&lease.tab_id)
            .and_then(|h| h.lease.as_ref())
            .ok_or("Unknown lease")?;
        if current != lease {
            return Err("Lease identity changed".into());
        }
        self.browser
            .send(
                "Page.navigate",
                json!({"url":lease.idle_url}),
                Some(&lease.attachment),
            )
            .await
            .map_err(|e| e.to_string())?;
        let mut confirmed = false;
        for _ in 0..60 {
            let r = self
                .browser
                .send(
                    "Target.getTargetInfo",
                    json!({"targetId":lease.target_id}),
                    None,
                )
                .await
                .map_err(|e| e.to_string())?;
            if r["targetInfo"]["url"] == lease.idle_url {
                confirmed = true;
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
        if !confirmed {
            return Err("Idle navigation not confirmed; lease retained".into());
        }
        self.browser
            .send(
                "Target.detachFromTarget",
                json!({"sessionId":lease.attachment}),
                None,
            )
            .await
            .map_err(|e| e.to_string())?;
        held.remove(&lease.tab_id);
        Ok(())
    }
    // Includes leases that have been reserved but are not yet visible in
    // the Session registry, so the Extension cannot reclaim a pending tab.
    pub(super) async fn ownership(&self) -> Vec<(String, String, u64)> {
        self.held
            .lock()
            .await
            .iter()
            .map(|(tab, h)| (h.session_id.clone(), h.workspace.clone(), *tab))
            .collect()
    }
    pub(super) async fn control(&self, method: &str, args: Value) -> Result<Value, String> {
        self.extension.call(method, args).await
    }
    pub async fn held_count(&self) -> usize {
        self.held.lock().await.len()
    }
}

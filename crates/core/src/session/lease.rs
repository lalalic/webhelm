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
impl Lease {
    pub(super) fn is_popup(&self) -> bool {
        self.tab_id == 0
    }
}
struct HeldLease {
    workspace: String,
    session_id: String,
    lease: Option<Lease>,
}
pub struct LeasePool {
    browser: CdpClient,
    extension: Arc<ExtensionRpc>,
    held: Mutex<HashMap<u64, HeldLease>>,
    popups: Mutex<HashMap<String, (String, Lease)>>,
}
impl LeasePool {
    pub fn new(browser: CdpClient, extension: Arc<ExtensionRpc>) -> Self {
        Self {
            browser,
            extension,
            held: Mutex::new(HashMap::new()),
            popups: Mutex::new(HashMap::new()),
        }
    }
    // Called only for the supervised disposable Chrome profile after all
    // previous Core/Node processes are confirmed dead. Reclaim physical
    // tabs; do not pretend old VM or Session ids are recoverable.
    pub async fn recover_managed_leases(&self) -> Result<(), String> {
        // Do not release user-owned split companions through a broad
        // workspace reset when the old design binding cannot be reconciled.
        let designs = self
            .control("workspace.control.design.sessions", json!({}))
            .await?;
        if !designs.as_array().is_some_and(|v| v.is_empty()) {
            return Err(
                "Managed crash has unresolved Design Mode ownership; refusing recovery".into(),
            );
        }
        self.recover_isolated_leases().await
    }
    pub async fn recover_isolated_leases(&self) -> Result<(), String> {
        let held = self.held.lock().await;
        if !held.is_empty() || !self.popups.lock().await.is_empty() {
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
        let popups = self.popups.lock().await;
        let count = held.values().filter(|h| h.workspace == name).count() as u64
            + popups.values().filter(|(_, l)| l.workspace == name).count() as u64;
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
    pub async fn adopt(
        &self,
        tab_id: u64,
        target: &str,
        workspace: &str,
        session_id: &str,
        idle_url: &str,
    ) -> Result<Lease, String> {
        let mut held = self.held.lock().await;
        if held.contains_key(&tab_id) {
            return Err("Handoff Tab already owned".into());
        }
        let status = self.capacity(workspace).await?;
        let leases = status["leasedTabIds"]
            .as_array()
            .ok_or("No leased tabs in Workspace")?;
        if !leases.iter().any(|v| v.as_u64() == Some(tab_id)) {
            return Err("Handoff Tab no longer leased in original Workspace".into());
        }
        let info = self
            .browser
            .send("Target.getTargetInfo", json!({"targetId":target}), None)
            .await
            .map_err(|e| e.to_string())?;
        if info["targetInfo"]["targetId"] != target || info["targetInfo"]["type"] != "page" {
            return Err("Handoff target unavailable".into());
        }
        let tab=self.extension.upgrade_eval(&format!(
            "chrome.tabs.get({tab_id}).then(t=>({{id:t.id,url:t.url,groupId:t.groupId,active:t.active}}))"
        )).await?;
        if tab["id"] != tab_id || tab["url"] != info["targetInfo"]["url"] || tab["groupId"] == -1 {
            return Err("Handoff Chrome Tab or Group identity changed".into());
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
            target_id: target.into(),
            attachment,
            idle_url: idle_url.into(),
        };
        held.insert(
            tab_id,
            HeldLease {
                workspace: workspace.into(),
                session_id: session_id.into(),
                lease: Some(lease.clone()),
            },
        );
        for domain in ["Page", "DOM", "Runtime", "Network"] {
            self.browser
                .send(
                    &format!("{domain}.enable"),
                    json!({}),
                    Some(&lease.attachment),
                )
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(lease)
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
        if self.popups.lock().await.contains_key(&target) {
            return Err("Extension returned popup owned by a Session".into());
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
    // Popup children are CDP-owned, not reusable pool slots. Reserve the
    // actual target and prove the opener belongs to this Session under the
    // same ownership locks used by ordinary tab allocations. Never guess
    // the Chrome extension tab id from a URL or title.
    pub(super) async fn adopt_popup(
        &self,
        workspace: &str,
        session_id: &str,
        target: &str,
        opener: &str,
    ) -> Result<Lease, String> {
        let held = self.held.lock().await;
        let mut popups = self.popups.lock().await;
        let parent = held.values().any(|h| {
            h.session_id == session_id
                && h.workspace == workspace
                && h.lease.as_ref().is_some_and(|l| l.target_id == opener)
        }) || popups
            .get(opener)
            .is_some_and(|(s, l)| s == session_id && l.workspace == workspace);
        if !parent {
            return Err("Popup opener is not owned by this Session".into());
        }
        if held
            .values()
            .any(|h| h.lease.as_ref().is_some_and(|l| l.target_id == target))
        {
            return Err("Popup target is a pooled lease".into());
        }
        let info = self
            .browser
            .send("Target.getTargetInfo", json!({"targetId":target}), None)
            .await
            .map_err(|e| e.to_string())?;
        let v = &info["targetInfo"];
        if v["type"] != "page"
            || v["openerId"] != opener
            || v["targetId"] != target
            || v["url"]
                .as_str()
                .is_some_and(|u| u.starts_with("chrome://") || u.starts_with("chrome-extension://"))
        {
            return Err("Popup target identity changed or unsupported browser page".into());
        }
        let lease = if let Some((owner, lease)) = popups.get(target) {
            if owner != session_id {
                return Err("Popup already owned by another Session".into());
            }
            lease.clone()
        } else {
            let a = self
                .browser
                .send(
                    "Target.attachToTarget",
                    json!({"targetId":target,"flatten":true}),
                    None,
                )
                .await
                .map_err(|e| e.to_string())?;
            let lease = Lease {
                workspace: workspace.into(),
                tab_id: 0,
                target_id: target.into(),
                attachment: field(&a, "sessionId")?.into(),
                idle_url: String::new(),
            };
            popups.insert(target.into(), (session_id.into(), lease.clone()));
            lease
        };
        for domain in ["Page", "DOM", "Runtime", "Network"] {
            self.browser
                .send(
                    &format!("{domain}.enable"),
                    json!({}),
                    Some(&lease.attachment),
                )
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(lease)
    }
    pub(super) async fn target_exists(&self, target: &str) -> Result<bool, String> {
        let reply = self
            .browser
            .send("Target.getTargets", json!({}), None)
            .await
            .map_err(|e| e.to_string())?;
        Ok(reply["targetInfos"]
            .as_array()
            .ok_or("Missing targetInfos")?
            .iter()
            .any(|t| t["targetId"] == target))
    }
    async fn release_popup(&self, lease: &Lease) -> Result<(), String> {
        let mut popups = self.popups.lock().await;
        if !popups
            .get(&lease.target_id)
            .is_some_and(|(_, l)| l == lease)
        {
            return Err("Unknown popup ownership".into());
        }
        if self.target_exists(&lease.target_id).await? {
            let reply = self
                .browser
                .send(
                    "Target.closeTarget",
                    json!({"targetId":lease.target_id}),
                    None,
                )
                .await
                .map_err(|e| e.to_string())?;
            if reply["success"] != true {
                return Err("Popup close not acknowledged; ownership retained".into());
            }
            let mut closed = false;
            for _ in 0..60 {
                if !self.target_exists(&lease.target_id).await? {
                    closed = true;
                    break;
                }
                sleep(Duration::from_millis(50)).await;
            }
            if !closed {
                return Err("Popup close not confirmed; ownership retained".into());
            }
        }
        popups.remove(&lease.target_id);
        Ok(())
    }
    pub async fn release(&self, lease: &Lease) -> Result<(), String> {
        if lease.is_popup() {
            return self.release_popup(lease).await;
        }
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
    // Only fully registered, restart-tolerant leases may be drained on cutover.
    // Unresolved allocations and popup children remain blocking.
    pub(super) async fn blocking_lease_count(
        &self,
        exempt: &std::collections::HashMap<String, (String, std::collections::HashSet<u64>)>,
    ) -> usize {
        let held = self.held.lock().await;
        let blocking = held
            .iter()
            .filter(|(tab, h)| {
                h.lease.is_none()
                    || !exempt.get(&h.session_id).is_some_and(|(workspace, tabs)| {
                        workspace == &h.workspace && tabs.contains(tab)
                    })
            })
            .count();
        // A missing registry-owned lease is also an ownership inconsistency.
        let missing = exempt
            .iter()
            .map(|(id, (workspace, tabs))| {
                tabs.iter()
                    .filter(|tab| {
                        !held.get(tab).is_some_and(|h| {
                            h.session_id == *id && h.workspace == *workspace && h.lease.is_some()
                        })
                    })
                    .count()
            })
            .sum::<usize>();
        blocking + missing + self.popups.lock().await.len()
    }
    pub async fn held_count(&self) -> usize {
        self.held.lock().await.len() + self.popups.lock().await.len()
    }
}

//! Upgrade-only parking of inactive extension idle pages.
//! Chrome destroys extension pages during Extensions.loadUnpacked. Navigate
//! idle tabs away before reload so their native Tab and Group identities survive.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};
use webhelm_core::session::extension::ExtensionRpc;

#[derive(Serialize, Deserialize, Clone)]
pub struct Tab {
    id: i64,
    #[serde(rename = "groupId")]
    group: i64,
    #[serde(rename = "windowId")]
    window: i64,
    index: i64,
    url: String,
    workspace: String,
}
#[derive(Serialize, Deserialize)]
struct Journal {
    schema: u32,
    chrome_pid: u32,
    tabs: Vec<Tab>,
}
pub struct Parking {
    path: PathBuf,
    chrome_pid: u32,
    tabs: Vec<Tab>,
}
const PREFIX: &str = "chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/";
const SNAPSHOT: &str = "(async()=>({tabs:(await chrome.tabs.query({})).map(({id,groupId,windowId,index,url,active,pendingUrl})=>({id,groupId,windowId,index,url,active,pendingUrl,...(url?.startsWith('chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/')?{path:new URL(url).pathname,workspace:new URL(url).searchParams.get('workspace'),role:new URL(url).searchParams.get('role')}: {})})),groups:(await chrome.tabGroups.query({})).map(({id,title,windowId,collapsed})=>({id,title,windowId,collapsed}))}))()";
pub async fn snapshot(extension: &ExtensionRpc) -> Result<Value, String> {
    extension.upgrade_eval(SNAPSHOT).await
}
impl Parking {
    fn journal_path(config: &Path) -> PathBuf {
        config.join("runtime/extension-parked.json")
    }
    fn save(&self) -> Result<(), String> {
        let j = json!({"schema":1,"chrome_pid":self.chrome_pid,"tabs":self.tabs});
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&self.path)
            .map_err(|e| e.to_string())?;
        f.write_all(j.to_string().as_bytes())
            .map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())
    }
    pub fn pending(config: &Path, pid: u32) -> Result<Option<Self>, String> {
        let path = Self::journal_path(config);
        match std::fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.to_string()),
            Ok(_) => {}
        }
        let j: Journal = serde_json::from_value(super::runtime::read_receipt(&path)?)
            .map_err(|e| e.to_string())?;
        if j.schema != 1 || j.chrome_pid != pid || j.tabs.len() > 128 {
            return Err("Pending Extension parking journal does not match Chrome".into());
        }
        Ok(Some(Self {
            path,
            chrome_pid: pid,
            tabs: j.tabs,
        }))
    }
    pub async fn begin(extension: &ExtensionRpc, config: &Path, pid: u32) -> Result<Self, String> {
        if Self::pending(config, pid)?.is_some() {
            return Err("Unresolved Extension parking journal".into());
        }
        let snapshot = snapshot(extension).await?;
        let tabs = snapshot["tabs"].as_array().ok_or("Missing Chrome tabs")?;
        let groups = snapshot["groups"]
            .as_array()
            .ok_or("Missing Chrome groups")?;
        let mut parked = Vec::new();
        for tab in tabs {
            let url = tab["url"].as_str().unwrap_or("");
            if tab["pendingUrl"]
                .as_str()
                .is_some_and(|s| s.starts_with(PREFIX))
            {
                return Err("WebHelm navigation is pending; silent upgrade deferred".into());
            }
            if !url.starts_with(PREFIX) {
                continue;
            }
            if tab["active"] == true || tab["pendingUrl"].as_str().is_some_and(|s| !s.is_empty()) {
                return Err("Visible or loading WebHelm page; silent upgrade deferred".into());
            }
            let workspace = tab["workspace"]
                .as_str()
                .filter(|w| !w.is_empty())
                .ok_or("Missing Workspace identity")?;
            if tab["path"] != "/helm.html" || tab["role"] != "idle" {
                return Err("Non-idle WebHelm page is open; silent upgrade deferred".into());
            }
            let group = tab["groupId"].as_i64().ok_or("Missing group id")?;
            if group < 0
                || !groups
                    .iter()
                    .any(|g| g["id"] == group && g["title"] == workspace)
            {
                return Err("WebHelm idle Tab group changed; silent upgrade deferred".into());
            }
            let id = tab["id"].as_i64().ok_or("Missing tab id")?;
            if parked.len() >= 128 {
                return Err("Too many WebHelm tabs for safe upgrade".into());
            }
            parked.push(Tab {
                id,
                group,
                window: tab["windowId"].as_i64().ok_or("Missing window")?,
                index: tab["index"].as_i64().ok_or("Missing tab index")?,
                url: url.into(),
                workspace: workspace.into(),
            });
        }
        // Preserve the whole configured group: no unrecognized extension
        // page or in-flight navigation may be silently discarded.
        for t in &parked {
            if !groups
                .iter()
                .any(|g| g["id"] == t.group && g["windowId"] == t.window)
                || !tabs
                    .iter()
                    .any(|v| v["id"] == t.id && v["groupId"] == t.group)
            {
                return Err("WebHelm group identity is unstable".into());
            }
        }

        let me = Self {
            path: Self::journal_path(config),
            chrome_pid: pid,
            tabs: parked,
        };
        if me.tabs.is_empty() {
            return Ok(me);
        }
        me.save()?; // Durable before any navigation; rollback can restore.
        for tab in &me.tabs {
            let updated=extension.upgrade_eval(&format!("chrome.tabs.update({},{{url:'http://127.0.0.1:9/__webhelm_upgrade_parked__',active:false}}).then(t=>({{id:t.id,groupId:t.groupId,active:t.active}}))",tab.id)).await?;
            if updated["id"] != tab.id
                || updated["groupId"] != tab.group
                || updated["active"] == true
            {
                return Err(format!(
                    "Parking changed WebHelm Tab identity or activation: actual={updated}, expected {}",
                    json!({"tabId":tab.id,"groupId":tab.group})
                ));
            }
        }
        // Navigation is asynchronous even after chrome.tabs.update resolves.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(7);
        loop {
            if me.check_parked(extension).await.is_ok() {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                me.check_parked(extension).await?;
                return Err("Timed out parking WebHelm idle Tabs".into());
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        Ok(me)
    }
    async fn check_parked(&self, extension: &ExtensionRpc) -> Result<(), String> {
        let now = snapshot(extension).await?;
        for tab in &self.tabs {
            let t = now["tabs"]
                .as_array()
                .and_then(|a| a.iter().find(|v| v["id"] == tab.id))
                .ok_or("Parked WebHelm Tab was closed")?;
            if t["groupId"] != tab.group
                || t["windowId"] != tab.window
                || t["index"] != tab.index
                || t["active"] == true
                || !t["url"]
                    .as_str()
                    .is_some_and(|s| s == "http://127.0.0.1:9/__webhelm_upgrade_parked__")
            {
                return Err(format!(
                    "Parked WebHelm Tab identity changed: actual={t}, expected {}",
                    json!({"tabId":tab.id,"groupId":tab.group,"url":"http://127.0.0.1:9/__webhelm_upgrade_parked__"})
                ));
            }
        }
        Ok(())
    }
    pub async fn restore(&self, extension: &ExtensionRpc) -> Result<(), String> {
        if self.tabs.is_empty() {
            return Ok(());
        }
        // Cross-version startup may have reloaded the service worker; call
        // Chrome tabs on the *new* worker, never a stale attached context.
        for tab in &self.tabs {
            let before = snapshot(extension).await?;
            let t = before["tabs"]
                .as_array()
                .and_then(|a| a.iter().find(|v| v["id"] == tab.id))
                .ok_or("Parked WebHelm Tab disappeared during extension reload")?;
            if t["groupId"] != tab.group
                || t["windowId"] != tab.window
                || t["index"] != tab.index
                || t["active"] == true
            {
                return Err("Extension reload changed a parked Tab or Group".into());
            }
            let _=extension.upgrade_eval(&format!(
                "chrome.tabs.update({},{{url:{},active:false}}).then(t=>({{id:t.id,groupId:t.groupId,active:t.active}}))",
                tab.id,json!(tab.url)
            )).await?;
        }
        for tab in &self.tabs {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let v = snapshot(extension).await?;
                let t = v["tabs"]
                    .as_array()
                    .and_then(|a| a.iter().find(|v| v["id"] == tab.id))
                    .ok_or("Restored WebHelm Tab disappeared")?;
                if t["url"] == tab.url
                    && t["index"] == tab.index
                    && t["groupId"] == tab.group
                    && t["windowId"] == tab.window
                    && t["active"] == false
                {
                    break;
                }
                if tokio::time::Instant::now() >= deadline {
                    return Err("Restored WebHelm Tab identity mismatch".into());
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
        Ok(())
    }
    pub fn complete(self) -> Result<(), String> {
        if !self.path.exists() {
            return Ok(());
        }
        fs::remove_file(&self.path).map_err(|e| e.to_string())
    }
    pub fn len(&self) -> usize {
        self.tabs.len()
    }
}

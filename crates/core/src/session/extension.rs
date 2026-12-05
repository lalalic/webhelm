//! Internal privileged RPC to the existing WebHelm Extension. No action
//! receives this object or an extension debugger attachment.
use crate::browser::CdpClient;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use tokio::{sync::Mutex, time::sleep};

pub const EXTENSION_ID: &str = "kkkpgmhpoeceojalkpfdidffdfnlgdog";
const PREFIX: &str = "chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/";

pub struct ExtensionRpc {
    browser: CdpClient,
    cached: Mutex<Option<(String, String)>>,
}
pub(super) fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key].as_str().ok_or_else(|| format!("Missing {key}"))
}

impl ExtensionRpc {
    pub fn new(browser: CdpClient) -> Self {
        Self {
            browser,
            cached: Mutex::new(None),
        }
    }
    // Caller must own the Chrome lifecycle and establish that no leases are
    // active. This is also used by the disposable real Chrome test.
    pub async fn load(&self, path: &Path) -> Result<(), String> {
        let path = path.canonicalize().map_err(|e| e.to_string())?;
        let mut cache = self.cached.lock().await;
        if let Some((_, id)) = cache.take() {
            self.detach(&id).await;
        }
        let result = self
            .browser
            .send("Extensions.loadUnpacked", json!({"path":path}), None)
            .await
            .map_err(|e| e.to_string())?;
        *cache = None;
        if result["id"] != EXTENSION_ID {
            return Err("Unexpected Extension ID".into());
        }
        Ok(())
    }
    // Legacy Chrome lacks Extensions.loadUnpacked. Trigger its installed
    // worker's reload without creating or activating a browser Tab.
    pub async fn reload_installed(&self) -> Result<(), String> {
        self.wait_ready_silent().await?;
        let reply = self
            .upgrade_eval("setTimeout(() => chrome.runtime.reload(), 100); true")
            .await?;
        if reply != json!(true) {
            return Err("Extension reload not scheduled".into());
        }
        sleep(Duration::from_millis(500)).await;
        Ok(())
    }
    // Observe the live worker's manifest, without waiting for its application
    // RPC promises. A new Core performs the full RPC readiness handshake.
    pub async fn verify_reloaded(&self, expected: &str) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            let result = async {
                let targets = self.targets().await?;
                let worker = Self::worker(&targets).ok_or("Extension worker unavailable")?;
                let id = self.attach(field(worker, "targetId")?).await?;
                let reply = self.browser.send_with_timeout("Runtime.evaluate",
                    json!({"expression":"chrome.runtime.getManifest().version","returnByValue":true}),
                    Some(&id),Duration::from_secs(2)).await;
                self.detach(&id).await;
                let value=reply.map_err(|e|e.to_string())?;
                if value["result"]["value"] != expected { return Err(format!("Extension worker version mismatch: {:?}", value["result"]["value"])); }
                Ok(())
            }.await;
            match result {
                Ok(()) => return Ok(()),
                Err(e) if tokio::time::Instant::now() >= deadline => return Err(e),
                Err(_) => {}
            }
            sleep(Duration::from_millis(200)).await;
        }
    }
    // Privileged, read-only/controlled Chrome API evaluation for the one-shot
    // extension upgrade owner. Never exposed through Session helpers.
    pub async fn upgrade_eval(&self, expression: &str) -> Result<Value, String> {
        let targets = self.targets().await?;
        let target = Self::worker(&targets).ok_or("Extension worker unavailable")?;
        let attached = self.attach(field(target, "targetId")?).await?;
        let reply = self
            .browser
            .send_with_timeout(
                "Runtime.evaluate",
                json!({"expression":expression,"returnByValue":true,"awaitPromise":true}),
                Some(&attached),
                Duration::from_secs(12),
            )
            .await;
        self.detach(&attached).await;
        let value = reply.map_err(|e| e.to_string())?;
        if value.get("exceptionDetails").is_some() {
            return Err(format!(
                "Extension upgrade evaluation failed: {}",
                value["exceptionDetails"]
            ));
        }
        value["result"]
            .get("value")
            .cloned()
            .ok_or("Extension upgrade returned no value".into())
    }
    // Upgrade admission must never manufacture a temporary Extension Tab.
    // Use the Chrome ServiceWorker CDP domain to wake an MV3 worker directly
    // when it sleeps; fail closed on browsers lacking this capability.
    pub async fn wait_ready_silent(&self) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let mut started = false;
        loop {
            let reason = match self
                .upgrade_eval(
                    "globalThis.browserWorkspaceManagerRpc({method:'workspace.list',args:{}})",
                )
                .await
            {
                Ok(v) if v["ok"] == true && v["result"]["workspaces"].is_array() => return Ok(()),
                Ok(v) => format!("Incomplete Extension RPC: {v}"),
                Err(e) => {
                    if e.contains("Extension worker unavailable") && !started {
                        self.browser
                            .send(
                                "ServiceWorker.startWorker",
                                json!({"scopeURL":PREFIX}),
                                None,
                            )
                            .await
                            .map_err(|e| {
                                format!("Silent Extension worker activation unavailable: {e}")
                            })?;
                        started = true;
                    }
                    e
                }
            };
            if tokio::time::Instant::now() >= deadline {
                return Err(format!(
                    "Extension worker not ready without a Tab: {reason}"
                ));
            }
            sleep(Duration::from_millis(150)).await;
        }
    }
    pub async fn verify_version_silent(&self, expected: &str) -> Result<(), String> {
        self.wait_ready_silent().await?;
        let v = self
            .upgrade_eval("chrome.runtime.getManifest().version")
            .await?;
        if v != expected {
            return Err(format!(
                "Extension version mismatch: {v}, expected {expected}"
            ));
        }
        Ok(())
    }
    // A freshly reloaded MV3 worker may exist as a target before its
    // RPC handler is registered. Retry only this read-only readiness probe.
    pub async fn wait_ready(&self) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            match self.call("workspace.list", json!({})).await {
                Ok(v) if v["workspaces"].is_array() => return Ok(()),
                Ok(_) => {
                    if tokio::time::Instant::now() >= deadline {
                        return Err("Invalid Extension workspace list".into());
                    }
                }
                Err(e) => {
                    if tokio::time::Instant::now() >= deadline {
                        return Err(e);
                    }
                }
            }
            sleep(Duration::from_millis(150)).await;
        }
    }
    pub async fn verify_version(&self, expected: &str) -> Result<(), String> {
        self.wait_ready().await?;
        let cache = self.cached.lock().await;
        let (_, id) = cache.as_ref().ok_or("Missing Extension attachment")?;
        let r = self
            .browser
            .send(
                "Runtime.evaluate",
                json!({"expression":"chrome.runtime.getManifest().version","returnByValue":true}),
                Some(id),
            )
            .await
            .map_err(|e| e.to_string())?;
        if r["result"]["value"] != expected {
            return Err(format!(
                "Chrome Extension version mismatch: {:?}, expected {expected}",
                r["result"]["value"]
            ));
        }
        Ok(())
    }
    async fn targets(&self) -> Result<Vec<Value>, String> {
        let result = self
            .browser
            .send("Target.getTargets", json!({}), None)
            .await
            .map_err(|e| e.to_string())?;
        result["targetInfos"]
            .as_array()
            .cloned()
            .ok_or("Missing targetInfos".into())
    }
    fn worker(targets: &[Value]) -> Option<&Value> {
        targets.iter().find(|t| {
            t["type"] == "service_worker"
                && t["url"].as_str().is_some_and(|u| u.starts_with(PREFIX))
        })
    }
    async fn attach(&self, target: &str) -> Result<String, String> {
        let r = self
            .browser
            .send(
                "Target.attachToTarget",
                json!({"targetId":target,"flatten":true}),
                None,
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(field(&r, "sessionId")?.into())
    }
    async fn detach(&self, id: &str) {
        let _ = self
            .browser
            .send("Target.detachFromTarget", json!({"sessionId":id}), None)
            .await;
    }
    async fn evaluate(&self, id: &str, expr: String) -> Result<Value, String> {
        let r = self
            .browser
            .send(
                "Runtime.evaluate",
                json!({"expression":expr,"returnByValue":true,"awaitPromise":true}),
                Some(id),
            )
            .await
            .map_err(|e| e.to_string())?;
        if let Some(e) = r.get("exceptionDetails") {
            return Err(e["exception"]["description"]
                .as_str()
                .or(e["text"].as_str())
                .unwrap_or("Extension evaluation failed")
                .into());
        }
        let v = &r["result"]["value"];
        if v["ok"] != true {
            return Err(v["error"]["message"]
                .as_str()
                .unwrap_or("Extension RPC failed")
                .into());
        }
        Ok(v["result"].clone())
    }
    async fn wake(&self, targets: &[Value]) -> Result<(), String> {
        let page = targets.iter().find(|t| {
            t["type"] == "page"
                && t["url"].as_str().is_some_and(|u| {
                    u.starts_with(PREFIX)
                        && (u.contains("/helm.html") || u.contains("/workspace.html"))
                })
        });
        let (target, temporary) = if let Some(page) = page {
            (field(page, "targetId")?.to_owned(), false)
        } else {
            let r = self
                .browser
                .send(
                    "Target.createTarget",
                    json!({"url":format!("{PREFIX}helm.html?webhelm_wakeup=1"),"background":true}),
                    None,
                )
                .await
                .map_err(|e| e.to_string())?;
            (field(&r, "targetId")?.into(), true)
        };
        let result = async {
            let id = self.attach(&target).await?;
            let mut result = Err("Extension did not wake".into());
            for _ in 0..20 {
                result = self
                    .evaluate(
                        &id,
                        "chrome.runtime.sendMessage({method:'workspace.list'})".into(),
                    )
                    .await
                    .map(|_| ());
                if result.is_ok() {
                    break;
                }
                sleep(Duration::from_millis(100)).await;
            }
            self.detach(&id).await;
            result
        }
        .await;
        if temporary {
            let _ = self
                .browser
                .send("Target.closeTarget", json!({"targetId":target}), None)
                .await;
        }
        result
    }
    pub(super) async fn call(&self, method: &str, args: Value) -> Result<Value, String> {
        let mut cache = self.cached.lock().await;
        let mut targets = self.targets().await?;
        if Self::worker(&targets).is_none() {
            self.wake(&targets).await?;
            for _ in 0..30 {
                targets = self.targets().await?;
                if Self::worker(&targets).is_some() {
                    break;
                }
                sleep(Duration::from_millis(100)).await;
            }
        }
        let target = field(
            Self::worker(&targets).ok_or("Extension worker unavailable")?,
            "targetId",
        )?;
        if cache.as_ref().is_none_or(|(t, _)| t != target) {
            *cache = Some((target.into(), self.attach(target).await?));
        }
        let id = &cache.as_ref().unwrap().1;
        let expr = format!(
            "globalThis.browserWorkspaceManagerRpc({})",
            json!({"method":method,"args":args})
        );
        let result = self.evaluate(id, expr).await;
        if result.is_err()
            && let Some((_, id)) = cache.take()
        {
            self.detach(&id).await;
        }
        // Never retry a mutation with an uncertain result.
        result
    }
    pub(super) async fn find_target(&self, url: &str) -> Result<String, String> {
        for _ in 0..100 {
            let targets = self.targets().await?;
            let matches: Vec<_> = targets
                .iter()
                .filter(|t| t["type"] == "page" && t["url"] == url)
                .collect();
            if matches.len() > 1 {
                return Err("Ambiguous lease target identity".into());
            }
            if let Some(t) = matches.first() {
                return Ok(field(t, "targetId")?.into());
            }
            sleep(Duration::from_millis(50)).await;
        }
        Err("Extension lease target not found".into())
    }
}

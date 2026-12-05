//! CDP opener-based popup reconciliation.
use super::*;
impl SessionBroker {
    pub(in crate::session) async fn target_snapshot(
        browser: &CdpClient,
    ) -> Result<Vec<Value>, String> {
        let r = browser
            .send("Target.getTargets", json!({}), None)
            .await
            .map_err(|e| e.to_string())?;
        r["targetInfos"]
            .as_array()
            .cloned()
            .ok_or("Missing targetInfos".into())
    }
    pub(in crate::session) async fn baseline(
        browser: &CdpClient,
    ) -> Result<HashSet<String>, String> {
        Ok(Self::target_snapshot(browser)
            .await?
            .iter()
            .filter_map(|t| t["targetId"].as_str().map(str::to_owned))
            .collect())
    }
    // Only descendants of a Session-owned opener, created since lease
    // acquisition, are candidates. Resolve the complete live ancestry,
    // including nested popups, without exposing arbitrary targets.
    pub(super) async fn refresh_popups_locked(&self) -> Result<(), String> {
        let targets = Self::target_snapshot(&self.browser).await?;
        loop {
            let candidate = {
                let state = self.state.lock().unwrap();
                targets.iter().find_map(|t| {
                    if t["type"] != "page" {
                        return None;
                    }
                    let id = t["targetId"].as_str()?;
                    let opener = t["openerId"].as_str()?;
                    let url = t["url"].as_str().unwrap_or("");
                    if state.tabs.contains_key(id)
                        || state.excluded.contains(id)
                        || !state.tabs.contains_key(opener)
                        || url.starts_with("chrome://")
                        || url.starts_with("chrome-extension://")
                    {
                        return None;
                    }
                    Some((id.to_owned(), opener.to_owned()))
                })
            };
            let Some((id, opener)) = candidate else {
                return Ok(());
            };
            let lease = self
                .pool
                .adopt_popup(&self.workspace, &self.session_id, &id, &opener)
                .await?;
            let broker = Arc::new(BrowserBroker::new(
                self.browser.clone(),
                lease,
                self.session_id.clone(),
            ));
            broker.set_active(false);
            if self.revoked.load(Ordering::Acquire) {
                broker.revoke();
            }
            self.state.lock().unwrap().tabs.insert(
                id,
                Tab {
                    broker,
                    pins: 0,
                    closing: false,
                },
            );
        }
    }
    pub(super) async fn refresh_popups(&self) -> Result<(), String> {
        let _gate = self.lifecycle.lock().await;
        self.check()?;
        self.refresh_popups_locked().await
    }
}

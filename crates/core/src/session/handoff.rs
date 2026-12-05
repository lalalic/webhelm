//! Session ownership handoff across a clean, fenced Runtime-only upgrade.
//! Never navigates, activates or recreates a Chrome Tab.
use super::{
    ManagedSession,
    registry::{Entry, SessionRegistry, now, required},
};
use crate::browser::CdpClient;
use serde_json::{Value, json};
use std::time::Duration;
use std::{
    collections::HashSet,
    path::Path,
    sync::{Arc, atomic::AtomicU64},
};
use tokio::sync::Mutex;

impl SessionRegistry {
    pub async fn handoff_snapshot(&self) -> Result<Vec<Value>, String> {
        let state = self.restart_state().await?;
        if state["restart_allowed"] != true {
            return Err("Handoff requires quiescent restart-tolerant Sessions".into());
        }
        let entries = self.sessions.lock().await;
        if entries.len() > 24 {
            return Err("Too many Sessions for safe handoff receipt".into());
        }
        let mut result = Vec::with_capacity(entries.len());
        for (id, e) in entries.iter() {
            // The first handoff contract is deliberately single-root only.
            // Popup/companion ownership cannot be serialized safely.
            let root = &e.session.lease;
            if root.tab_id == 0
                || e.session.tab_ids() != vec![root.tab_id]
                || e.session.current_target().as_deref() != Some(&root.target_id)
                || e.local_file.lock().await.is_some()
            {
                return Err(format!("Session {id} cannot be handed off losslessly"));
            }
            result.push(json!({
                "session_id":id,"workspace":root.workspace,
                "tab_id":root.tab_id,"target_id":root.target_id,
                "idle_url":root.idle_url
            }));
        }
        Ok(result)
    }
    pub async fn handoff_stop_workers(&self) -> Result<usize, String> {
        let entries: Vec<_> = self.sessions.lock().await.values().cloned().collect();
        for entry in &entries {
            entry
                .session
                .stop_worker_for_handoff(Duration::from_secs(20))
                .await?;
        }
        Ok(entries.len())
    }
    pub async fn restore_handoff(
        &self,
        browser: CdpClient,
        handoff: &Value,
        node: &Path,
        entry: &Path,
    ) -> Result<usize, String> {
        let sessions = handoff["sessions"]
            .as_array()
            .ok_or("Invalid handoff session list")?;
        if sessions.len() > 64 {
            return Err("Too many handoff Sessions".into());
        }
        let mut seen = HashSet::new();
        for record in sessions {
            let id = required(record, "session_id")?.to_owned();
            if !seen.insert(id.clone()) {
                return Err("Repeated handoff Session ID".into());
            }
            let workspace = required(record, "workspace")?;
            let tab_id = record["tab_id"]
                .as_u64()
                .filter(|n| *n > 0)
                .ok_or("Invalid handoff Tab ID")?;
            let target = required(record, "target_id")?;
            let idle = required(record, "idle_url")?;
            let session = ManagedSession::adopt(
                browser.clone(),
                self.pool.clone(),
                id.clone(),
                workspace,
                tab_id,
                target,
                idle,
                node,
                entry,
            )
            .await?;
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
                    local_file: Mutex::new(None),
                    returned_tabs: Mutex::new(None),
                }),
            );
        }
        Ok(sessions.len())
    }
}

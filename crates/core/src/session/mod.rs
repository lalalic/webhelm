//! R3 initial managed single-tab Session path. The complete production
//! Session/Action helper contract will be migrated incrementally.
mod control;
mod demo;
mod design;
mod diagnostics;
pub mod extension;
mod files;
mod handoff;
mod healagent;
mod healagent_fixes;
mod helpers;
pub mod lease;
mod maintenance;
mod network;
pub mod registry;
mod tabs;
mod user_action;
mod webmcp;
use crate::{
    browser::CdpClient,
    worker::{Invocation, RunReceipt, SessionWorker},
};
use lease::{Lease, LeasePool};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tabs::SessionBroker;
use tokio::{
    sync::Mutex,
    time::{sleep, timeout},
};

#[derive(Clone, Copy, Default)]
pub(super) struct ReleaseCounts {
    pub(super) returned: usize,
    pub(super) closed: usize,
}

pub struct ManagedSession {
    pub id: String,
    pub lease: Lease,
    broker: Arc<SessionBroker>,
    worker: Mutex<SessionWorker>,
    closing: AtomicBool,
}
impl ManagedSession {
    pub async fn start(
        browser: CdpClient,
        pool: Arc<LeasePool>,
        id: String,
        workspace: &str,
        url: &str,
        node: &Path,
        entry: &Path,
    ) -> Result<Self, String> {
        let lease = pool.acquire(workspace, &id).await?;
        let baseline = match SessionBroker::baseline(&browser).await {
            Ok(v) => v,
            Err(e) => {
                pool.release(&lease).await?;
                return Err(e);
            }
        };
        let result = async {
            let nav = browser
                .send("Page.navigate", json!({"url":url}), Some(&lease.attachment))
                .await
                .map_err(|e| e.to_string())?;
            if let Some(error) = nav["errorText"].as_str() {
                return Err(error.to_owned());
            }
            SessionWorker::spawn(node, entry, Duration::from_secs(5))
                .await
                .map_err(|e| e.to_string())
        }
        .await;
        match result {
            Ok(worker) => Ok(Self {
                broker: Arc::new(SessionBroker::new(
                    browser,
                    pool,
                    lease.clone(),
                    id.clone(),
                    baseline,
                )),
                id,
                lease,
                worker: Mutex::new(worker),
                closing: AtomicBool::new(false),
            }),
            Err(error) => {
                pool.release(&lease)
                    .await
                    .map_err(|e| format!("{error}; lease cleanup failed: {e}"))?;
                Err(error)
            }
        }
    }
    pub async fn adopt(
        browser: CdpClient,
        pool: Arc<LeasePool>,
        id: String,
        workspace: &str,
        tab_id: u64,
        target: &str,
        idle_url: &str,
        node: &Path,
        entry: &Path,
    ) -> Result<Self, String> {
        let lease = pool.adopt(tab_id, target, workspace, &id, idle_url).await?;
        let baseline = tabs::SessionBroker::baseline(&browser).await?;
        let worker = SessionWorker::spawn(node, entry, Duration::from_secs(5))
            .await
            .map_err(|e| e.to_string())?;
        Ok(Self {
            broker: Arc::new(SessionBroker::new(
                browser,
                pool,
                lease.clone(),
                id.clone(),
                baseline,
            )),
            id,
            lease,
            worker: Mutex::new(worker),
            closing: AtomicBool::new(false),
        })
    }
    pub async fn stop_worker_for_handoff(&self, deadline: Duration) -> Result<(), String> {
        self.begin_close();
        let mut worker = timeout(deadline, self.worker.lock())
            .await
            .map_err(|_| "Handoff Worker drain timed out")?;
        worker.stop().await.map_err(|e| e.to_string())?;
        if worker.pending_effects() != 0 {
            return Err("Handoff still has pending Worker effects".into());
        }
        // Do NOT call release_all. The next Core restores this exact Tab
        // and Session ID after the old CDP connection closes.
        Ok(())
    }
    pub fn current_tab_id(&self) -> Option<u64> {
        self.broker.current_tab_id()
    }
    pub fn available(&self) -> bool {
        !self.closing.load(Ordering::Acquire) && self.broker.available()
    }
    pub fn current_target(&self) -> Option<String> {
        self.broker.current()
    }
    pub fn tab_ids(&self) -> Vec<u64> {
        self.broker.tab_ids()
    }
    pub async fn exec(&self, code: &str, deadline: Duration) -> Result<RunReceipt, String> {
        self.run(
            Invocation::Exec {
                session_id: self.id.clone(),
                code: code.into(),
            },
            deadline,
        )
        .await
    }
    pub async fn action(
        &self,
        platform: &str,
        action: &str,
        file: &Path,
        config: Value,
        deadline: Duration,
    ) -> Result<RunReceipt, String> {
        self.run(
            Invocation::Action {
                platform: platform.into(),
                action: action.into(),
                file: file.to_str().ok_or("Invalid Action path")?.into(),
                config,
            },
            deadline,
        )
        .await
    }
    async fn verify_healed(
        &self,
        platform: &str,
        action: &str,
        file: &Path,
        config: Value,
        candidate: Value,
        output: Value,
    ) -> Result<RunReceipt, String> {
        self.run(
            Invocation::Verify {
                platform: platform.into(),
                action: action.into(),
                file: file.to_str().ok_or("Invalid Action path")?.into(),
                config,
                candidate,
                output,
            },
            Duration::from_secs(30),
        )
        .await
    }
    async fn heal_ready(&self) -> bool {
        self.available()
            && self
                .worker
                .try_lock()
                .is_ok_and(|w| !w.poisoned() && w.pending_effects() == 0)
    }
    async fn run(&self, invocation: Invocation, deadline: Duration) -> Result<RunReceipt, String> {
        if self.closing.load(Ordering::Acquire) {
            return Err("Session closing".into());
        }
        let mut worker = self.worker.lock().await;
        if self.closing.load(Ordering::Acquire) {
            return Err("Session closing".into());
        }
        let result = worker
            .run(
                invocation,
                &SessionBroker::names(),
                self.broker.clone(),
                deadline,
            )
            .await
            .map_err(|e| e.to_string());
        if worker.poisoned() {
            self.broker.revoke();
        }
        result
    }
    pub(super) fn restart_quiescent(&self) -> bool {
        self.available() && self.collectable(true) && self.broker.restart_quiescent()
    }
    pub(super) fn collectable(&self, idle: bool) -> bool {
        if self.closing.load(Ordering::Acquire) {
            return false;
        }
        self.worker
            .try_lock()
            .is_ok_and(|worker| worker.pending_effects() == 0 && (idle || worker.poisoned()))
    }
    pub(super) fn begin_close(&self) {
        self.closing.store(true, Ordering::Release);
        self.broker.revoke();
    }
    pub async fn stop(&self, deadline: Duration) -> Result<usize, String> {
        let counts = self.stop_with_counts(deadline).await?;
        Ok(counts.returned + counts.closed)
    }
    pub(super) async fn stop_with_counts(
        &self,
        deadline: Duration,
    ) -> Result<ReleaseCounts, String> {
        self.begin_close();
        let mut worker = timeout(deadline, self.worker.lock())
            .await
            .map_err(|_| "Session drain timed out")?;
        worker.stop().await.map_err(|e| e.to_string())?;
        timeout(deadline, async {
            while worker.pending_effects() > 0 {
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .map_err(|_| "Session effects still pending; lease retained")?;
        self.broker.release_all(deadline).await
    }
}

impl Drop for ManagedSession {
    fn drop(&mut self) {
        self.broker.revoke();
    }
}

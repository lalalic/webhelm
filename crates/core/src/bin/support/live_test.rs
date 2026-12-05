//! Explicit, temporary exclusive borrow of an already-running local Chrome.
//! Production IPC is fenced; test Sessions and SQLite remain isolated.
#[cfg(unix)]
use std::process::Command;
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::{sync::watch, time::interval};
use webhelm_core::{ipc::IpcEndpoint, session::registry::SessionRegistry};

pub struct LiveTest {
    pub owner_dir: PathBuf,
    pub port: u16,
    pub pid: u32,
    pub profile: PathBuf,
}
impl LiveTest {
    pub fn verify(&self) -> Result<(), String> {
        if self.port == 0 || self.pid <= 1 {
            return Err("Invalid borrowed Chrome identity".into());
        }
        super::runtime::private_dir(&self.owner_dir)?;
        #[cfg(windows)]
        {
            return webhelm_core::windows::verify_chrome(self.pid, self.port, &self.profile)
                .map_err(|e| e.to_string());
        }
        #[cfg(unix)]
        {
            let ps = Command::new("ps")
                .args(["-p", &self.pid.to_string(), "-o", "command="])
                .output()
                .map_err(|e| e.to_string())?;
            let command = String::from_utf8(ps.stdout).map_err(|e| e.to_string())?;
            if !ps.status.success()
                || !command.contains(&format!("--user-data-dir={}", self.profile.display()))
                || !command.contains(&format!("--remote-debugging-port={}", self.port))
                || !command.to_ascii_lowercase().contains("chrome")
            {
                return Err("Borrowed Chrome PID/profile/port mismatch".into());
            }
            let lsof = if cfg!(target_os = "macos") {
                "/usr/sbin/lsof"
            } else {
                "lsof"
            };
            let output = Command::new(lsof)
                .args([
                    "-nP",
                    "-a",
                    "-p",
                    &self.pid.to_string(),
                    &format!("-iTCP:{}", self.port),
                    "-sTCP:LISTEN",
                ])
                .output()
                .map_err(|e| format!("Cannot inspect Chrome listening port using {lsof}: {e}"))?;
            if !output.status.success() {
                return Err("Borrowed Chrome PID is not listening on expected port".into());
            }
            Ok(())
        }
    }
    pub fn fence(&self) -> Result<IpcEndpoint, String> {
        self.verify()?;
        IpcEndpoint::bind(
            &self.owner_dir.join("session-node.sock"),
            &self.owner_dir.join("session-node.lock"),
        )
        .map_err(|e| format!("Cannot exclusively borrow Chrome: {e}"))
    }
}
pub async fn heartbeat(registry: Arc<SessionRegistry>, mut stop: watch::Receiver<bool>) {
    let mut tick = interval(Duration::from_secs(2));
    while !*stop.borrow() {
        tokio::select! {
            changed=stop.changed()=>{if changed.is_err()||*stop.borrow(){break;}},
            _=tick.tick()=>{if let Err(e)=registry.publish_heartbeat().await{eprintln!("Live test heartbeat: {e}");}}
        }
    }
}

// Read the real Extension registry and invoke the production scheduler
// for explicitly selected existing sites, without adding/resuming any.
pub async fn site_list(
    browser: &webhelm_core::browser::CdpClient,
) -> Result<serde_json::Value, String> {
    let v = super::live_design::extension_eval(
        browser,
        "globalThis.browserWorkspaceManagerRpc({method:'workspace.control.site.list',args:{}})"
            .into(),
    )
    .await?;
    if v["ok"] != true || !v["result"].is_array() {
        return Err("Could not read Extension site registry".into());
    }
    Ok(v["result"].clone())
}

//! Managed mode borrows an existing, positively identified Chrome and uses
//! the same IPC/SQLite paths as the Node incumbent. No Chrome launch or
//! reload occurs inside this mode; no automatic stale lock removal.
use super::{
    live_test::LiveTest,
    runtime::{Runtime, private_dir},
};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use webhelm_core::{browser::CdpClient, session::lease::LeasePool};

#[derive(Clone)]
pub struct Managed {
    pub config: PathBuf,
    pub local: PathBuf,
    pub chrome: Value,
    pub version: String,
}
impl Managed {
    pub fn prepare(repo: &Path, node: &Path) -> Result<(Self, Runtime, LiveTest), String> {
        let home = PathBuf::from(std::env::var_os("HOME").ok_or("HOME required")?)
            .canonicalize()
            .map_err(|e| e.to_string())?;
        let config = home.join(".config/webhelm");
        let local = home.join(".local/webhelm");
        let dir = config.join("runtime");
        private_dir(&config)?;
        private_dir(&dir)?;
        let profile = local
            .join("chrome")
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if config.join("chrome").exists()
            && config
                .join("chrome")
                .canonicalize()
                .map_err(|e| e.to_string())?
                != profile
        {
            return Err("Conflicting Chrome Profiles".into());
        }
        let platforms = local
            .join("platforms")
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if !platforms.is_dir() {
            return Err("Managed platform root missing".into());
        }
        if node.canonicalize().map_err(|e| e.to_string())?
            != repo
                .join("bin/node")
                .canonicalize()
                .map_err(|e| e.to_string())?
        {
            return Err("Managed mode requires release-bundled Node".into());
        }
        let read = |p: &Path| -> Result<Value, String> {
            let bytes = std::fs::read(p).map_err(|e| e.to_string())?;
            if bytes.len() > 65536 {
                return Err("Invalid managed metadata size".into());
            }
            serde_json::from_slice(&bytes).map_err(|e| e.to_string())
        };
        let mut chrome = read(&config.join("managed-chrome.json"))?;
        let port = chrome["port"]
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())
            .filter(|p| *p > 0)
            .ok_or("Invalid managed port")?;
        let pid = chrome["pid"]
            .as_u64()
            .and_then(|p| u32::try_from(p).ok())
            .ok_or("Invalid managed PID")?;
        if chrome["profile_dir"]
            .as_str()
            .map(Path::new)
            .and_then(|p| p.canonicalize().ok())
            .as_ref()
            != Some(&profile)
        {
            return Err("Managed Chrome profile mismatch".into());
        }
        let browser = LiveTest {
            owner_dir: dir.clone(),
            port,
            pid,
            profile,
        };
        browser.verify()?;
        chrome["mode"] = json!("managed");
        chrome["reused"] = json!(true);
        chrome["endpoint"] = json!(format!("http://127.0.0.1:{port}"));
        let pkg = read(&repo.join("package.json"))?;
        let version = pkg["version"].as_str().ok_or("Missing version")?.to_owned();
        if version != env!("CARGO_PKG_VERSION") {
            return Err("Rust binary/release version mismatch".into());
        }
        let runtime = Runtime::prepare_managed(dir, platforms)?;
        Ok((
            Self {
                config,
                local,
                chrome,
                version,
            },
            runtime,
            browser,
        ))
    }
    pub async fn health(
        &self,
        browser: &CdpClient,
        pool: &Arc<LeasePool>,
    ) -> Result<Value, String> {
        // Existing Chrome identity was checked before the exclusive IPC
        // bind. CDP and the actual Extension workspace must still respond.
        browser
            .send("Browser.getVersion", json!({}), None)
            .await
            .map_err(|e| e.to_string())?;
        let state = pool.capacity("WebHelm").await?;
        if state["initialized"] != true || state["physicalTabs"].as_u64().unwrap_or(0) == 0 {
            return Err("Managed workspace unavailable".into());
        }
        Ok(
            json!({"status":"healthy","managed_chrome_pid":self.chrome["pid"],"group_id":state["groupId"],"physical_tabs":state["physicalTabs"]}),
        )
    }
}

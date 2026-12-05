//! Managed mode borrows an existing, positively identified Chrome and uses
//! the same IPC/SQLite paths as the Node incumbent. Clean cold startup
//! uses the established managed Chrome launcher under exclusive IPC ownership.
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
    profile: PathBuf,
}
impl Managed {
    pub fn prepare(
        repo: &Path,
        node: &Path,
        recover: bool,
    ) -> Result<(Self, Runtime, Option<LiveTest>), String> {
        let home =
            super::platform::canonical(&super::platform::home()?).map_err(|e| e.to_string())?;
        let config = home.join(".config/webhelm");
        let local = home.join(".local/webhelm");
        let dir = config.join("runtime");
        private_dir(&config)?;
        private_dir(&dir)?;
        let profile =
            super::platform::canonical(&local.join("chrome")).map_err(|e| e.to_string())?;
        if config.join("chrome").exists()
            && super::platform::canonical(&config.join("chrome")).map_err(|e| e.to_string())?
                != profile
        {
            return Err("Conflicting Chrome Profiles".into());
        }
        let platforms =
            super::platform::canonical(&local.join("platforms")).map_err(|e| e.to_string())?;
        if !platforms.is_dir() {
            return Err("Managed platform root missing".into());
        }
        #[cfg(windows)]
        for p in [&local, &profile, &platforms] {
            webhelm_core::windows::private_path(p, true).map_err(|e| e.to_string())?;
        }

        let metadata: Value = serde_json::from_slice(
            &std::fs::read(repo.join("bundle-manifest.json")).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        if metadata["node_mode"] == "device" {
            if node.starts_with(home.join(".local/share/webhelm"))
                || (repo.join("bin/node").exists() || repo.join("bin/node.exe").exists())
            {
                return Err("Device Node prerequisite required; bundled Node forbidden".into());
            }
            let result=std::process::Command::new(node).args(["-e","const {DatabaseSync}=require('node:sqlite');new DatabaseSync(':memory:').close()"]).output().map_err(|e|e.to_string())?;
            if !result.status.success() {
                return Err("Device Node with working node:sqlite required".into());
            }
        } else if node
            != repo
                .join("bin/node")
                .canonicalize()
                .map_err(|e| e.to_string())?
        {
            return Err("Legacy managed release requires its original bundled Node".into());
        }
        let read = |p: &Path| -> Result<Value, String> {
            let bytes = std::fs::read(p).map_err(|e| e.to_string())?;
            if bytes.len() > 65536 {
                return Err("Invalid managed metadata size".into());
            }
            serde_json::from_slice(&bytes).map_err(|e| e.to_string())
        };
        let state = config.join("managed-chrome.json");
        let mut chrome = match std::fs::symlink_metadata(&state) {
            Ok(m) if m.is_file() => read(&state)?,
            Ok(_) => return Err("Invalid Chrome state file".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Null,
            Err(e) => return Err(e.to_string()),
        };
        let mut browser = None;
        if !chrome.is_null() {
            let candidate = Self::browser_from(&dir, &profile, &chrome)?;
            match candidate.verify() {
                Ok(()) => {
                    Self::independent(&candidate)?;
                    chrome["profile_dir"] = json!(profile);
                    chrome["mode"] = json!("managed");
                    chrome["reused"] = json!(true);
                    chrome["endpoint"] = json!(format!("http://127.0.0.1:{}", candidate.port));
                    browser = Some(candidate);
                }
                Err(e) => {
                    // A running or recycled PID is not proof that Chrome
                    // is stopped. Never launch in this ambiguous state.
                    if super::platform::pid_alive(candidate.pid).ok() != Some(false) {
                        return Err(e);
                    }
                }
            }
        }
        if browser.is_none() {
            if recover || std::env::var("WEBHELM_MANAGED_PREPARED").as_deref() == Ok("1") {
                return Err("Switch/recovery requires the original managed Chrome".into());
            }
            Self::assert_profile_stopped(&profile)?;
            chrome = Value::Null;
        }
        let pkg = read(&repo.join("package.json"))?;
        let version = pkg["version"].as_str().ok_or("Missing version")?.to_owned();
        if version != env!("CARGO_PKG_VERSION") {
            return Err("Rust binary/release version mismatch".into());
        }
        let managed = Self {
            config,
            local,
            chrome,
            version,
            profile,
        };
        let runtime = Runtime::prepare_managed(dir, platforms, recover, &managed.identity())?;
        Ok((managed, runtime, browser))
    }
    fn browser_from(dir: &Path, profile: &Path, chrome: &Value) -> Result<LiveTest, String> {
        let port = chrome["port"]
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())
            .filter(|p| *p > 0)
            .ok_or("Invalid managed port")?;
        let pid = chrome["pid"]
            .as_u64()
            .and_then(|p| u32::try_from(p).ok())
            .filter(|p| *p > 1 && *p <= i32::MAX as u32)
            .ok_or("Invalid managed PID")?;
        if chrome["profile_dir"]
            .as_str()
            .map(Path::new)
            .and_then(|p| super::platform::canonical(p).ok())
            .as_deref()
            != Some(profile)
        {
            return Err("Managed Chrome profile mismatch".into());
        }
        Ok(LiveTest {
            owner_dir: dir.to_owned(),
            port,
            pid,
            profile: profile.to_owned(),
        })
    }
    fn independent(browser: &LiveTest) -> Result<(), String> {
        #[cfg(windows)]
        {
            if browser.pid == std::process::id() {
                return Err("Chrome cannot be Core".into());
            }
            return Ok(());
        }
        #[cfg(unix)]
        {
            let group = unsafe { libc::getpgid(browser.pid as i32) };
            if group <= 0 || group == unsafe { libc::getpgrp() } {
                return Err("Managed Chrome must be outside the Core process group".into());
            }
            Ok(())
        }
    }
    fn assert_profile_stopped(profile: &Path) -> Result<(), String> {
        #[cfg(windows)]
        {
            return webhelm_core::windows::assert_profile_stopped(profile)
                .map_err(|e| e.to_string());
        }
        #[cfg(unix)]
        {
            let result = std::process::Command::new("ps")
                .args(["-axo", "stat=,command="])
                .output()
                .map_err(|e| e.to_string())?;
            if !result.status.success() {
                return Err("Cannot inspect Chrome Profile processes".into());
            }
            let needle = format!("--user-data-dir={}", profile.display());
            if String::from_utf8_lossy(&result.stdout)
                .lines()
                .any(|line| !line.trim_start().starts_with('Z') && line.contains(&needle))
            {
                return Err("Managed Profile has a live process; refusing cold launch".into());
            }
            Ok(())
        }
    }
    // A closed CDP socket is not proof of browser death. Only a vanished
    // recorded PID and a quiescent exact Profile allow a later cold start.
    pub async fn restart_for_upgrade(
        &mut self,
        old: &LiveTest,
        node: &Path,
        repo: &Path,
    ) -> Result<LiveTest, String> {
        if std::env::var("WEBHELM_MANAGED_PREPARED").as_deref() != Ok("1")
            || std::env::var("WEBHELM_MANAGED_UPGRADE_EXTENSION").as_deref() != Ok("1")
        {
            return Err("Explicit prepared Extension upgrade required".into());
        }
        old.verify()?;
        Self::independent(old)?;
        // Cross-version activation restarts the independently owned browser
        // gracefully on the exact same profile. Never SIGKILL or remove it.
        #[cfg(windows)]
        {
            // Chrome has already been positively identified. Use its own
            // CDP Browser.close to perform an orderly profile flush.
            let mut connection = webhelm_core::browser::BrowserConnection::new(old.port);
            let client = connection.get().await.map_err(|e| e.to_string())?;
            let _ = client.send("Browser.close", json!({}), None).await;
        }
        #[cfg(unix)]
        if unsafe { libc::kill(old.pid as i32, libc::SIGTERM) } != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        self.confirm_browser_stopped().await?;
        self.cold_start(node, repo).await
    }
    pub async fn confirm_browser_stopped(&self) -> Result<(), String> {
        let pid = self.chrome["pid"]
            .as_u64()
            .and_then(|p| i32::try_from(p).ok())
            .filter(|p| *p > 1)
            .ok_or("Invalid managed Chrome PID")?;
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                if !super::platform::pid_alive(pid as u32).map_err(|e| e.to_string())? {
                    Self::assert_profile_stopped(&self.profile)?;
                    return Ok(());
                }
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        })
        .await
        .map_err(|_| {
            "Chrome death or Profile quiescence not confirmed; ownership retained".to_owned()
        })?
    }
    pub async fn cold_start(&mut self, node: &Path, repo: &Path) -> Result<LiveTest, String> {
        Self::assert_profile_stopped(&self.profile)?;
        let output = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            tokio::process::Command::new(node)
                .arg(repo.join("runtime/managed-chrome-start.mjs"))
                .env("WEBHELM_MANAGED_BOOTSTRAP", "1")
                .env("WEBHELM_CONFIG_ROOT", &self.config)
                .env("WEBHELM_LOCAL_ROOT", &self.local)
                .env_remove("WEBHELM_CDP_URL")
                .env_remove("BU_CDP_URL")
                .env_remove("WEBHELM_EXTENSION_HOME")
                .env("WEBHELM_SOURCE_MODE", "0")
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| "Managed Chrome startup timed out")?
        .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err(format!(
                "Managed Chrome launch failed: {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        let chrome: Value = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
        if chrome["mode"] != "managed" || chrome["reused"] != false {
            return Err("Cold startup did not launch the expected managed Chrome".into());
        }
        let browser = Self::browser_from(&self.config.join("runtime"), &self.profile, &chrome)?;
        browser.verify()?;
        Self::independent(&browser)?;
        self.chrome = chrome;
        Ok(browser)
    }
    pub fn identity(&self) -> Value {
        json!({"pid":self.chrome["pid"],"port":self.chrome["port"],"profile_dir":self.chrome["profile_dir"]})
    }
    #[cfg(unix)]
    pub fn verify_recovery_chrome(dir: &Path, identity: &Value, group: u32) -> Result<(), String> {
        let pid = identity["pid"]
            .as_u64()
            .and_then(|p| u32::try_from(p).ok())
            .ok_or("Missing crash Chrome PID")?;
        let port = identity["port"]
            .as_u64()
            .and_then(|p| u16::try_from(p).ok())
            .ok_or("Missing crash Chrome port")?;
        let profile = PathBuf::from(
            identity["profile_dir"]
                .as_str()
                .ok_or("Missing crash Chrome profile")?,
        );
        let browser = LiveTest {
            owner_dir: dir.to_owned(),
            pid,
            port,
            profile,
        };
        browser.verify()?;
        let pgid = unsafe { libc::getpgid(pid as i32) };
        if pgid <= 0 || pgid == group as i32 {
            return Err("Managed Chrome is not independent of the crashed group".into());
        }
        Ok(())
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

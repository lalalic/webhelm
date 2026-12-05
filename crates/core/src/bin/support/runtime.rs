//! Development-only restart contract. Resume is permitted only after the
//! previous daemon drained all callbacks, stopped Sessions and reaped Chrome.
//! An abrupt exit deliberately leaves no resume token.
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

#[cfg(unix)]
use std::{
    os::fd::AsRawFd,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt},
};
#[cfg(unix)]
fn private_meta(m: &fs::Metadata) -> bool {
    m.uid() == unsafe { libc::geteuid() } && m.mode() & 0o077 == 0
}
fn parent_pid() -> Result<u32, String> {
    #[cfg(unix)]
    {
        Ok(unsafe { libc::getppid() } as u32)
    }
    #[cfg(windows)]
    {
        webhelm_core::windows::parent_pid().map_err(|e| e.to_string())
    }
}
const MARKER: &str = "clean-shutdown.json";
const CRASH: &str = "crash-recovery.json";
const RUNNING: &str = "running-generation.json";
pub(super) fn read_receipt(path: &Path) -> Result<Value, String> {
    let m = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    webhelm_core::windows::private_path(path, false).map_err(|e| e.to_string())?;
    if !m.is_file() || m.len() > 16384 {
        return Err("Invalid runtime receipt".into());
    }
    #[cfg(unix)]
    if !private_meta(&m) {
        return Err("Invalid runtime receipt permissions".into());
    }
    serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
pub(super) fn write_receipt(path: &Path, value: &Value) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut f = options.open(path).map_err(|e| e.to_string())?;
    writeln!(f, "{value}").map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())
}

pub fn private_dir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        let m = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        if !m.is_dir() || !private_meta(&m) {
            return Err(format!(
                "Expected private owned directory: {}",
                path.display()
            ));
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        webhelm_core::windows::private_path(path, true)
            .map_err(|e| format!("Expected private Windows directory {}: {e}", path.display()))
    }
}
pub fn create_private(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        fs::create_dir(path).map_err(|e| e.to_string())?;
        private_dir(path)
    }
}

pub(super) fn lifetime_lock(dir: &Path) -> Result<File, String> {
    owned_lock(dir, "runtime-owner.lock")
}
pub fn supervisor_lock(dir: &Path) -> Result<File, String> {
    private_dir(dir)?;
    owned_lock(dir, "managed-supervisor.lock")
}
fn owned_lock(dir: &Path, name: &str) -> Result<File, String> {
    // Keep one stable inode across clean restarts. Never unlink this file.
    let path = dir.join(name);
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    options
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    #[cfg(windows)]
    {
        if path.exists() {
            webhelm_core::windows::private_path(&path, false).map_err(|e| e.to_string())?;
        }
    }
    let file = options.open(&path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        let m = file.metadata().map_err(|e| e.to_string())?;
        if !m.is_file() || !private_meta(&m) || m.nlink() != 1 {
            return Err("Invalid runtime ownership lock".into());
        }
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err("Runtime is owned by another daemon".into());
        }
    }
    #[cfg(windows)]
    {
        webhelm_core::windows::private_path(&path, false).map_err(|e| e.to_string())?;
        file.try_lock()
            .map_err(|e| format!("Runtime is owned by another daemon: {e}"))?;
    }
    Ok(file)
}
pub struct Runtime {
    pub dir: PathBuf,
    pub generation: u64,
    pub platforms: PathBuf,
    profile_generation: u64,
    pub recovered: bool,
    _owner: File,
}
impl Runtime {
    // Explicit managed mode uses the legacy runtime directory and never
    // removes a stale owner record. A crash requires supervised recovery.
    pub fn prepare_managed(
        dir: PathBuf,
        platforms: PathBuf,
        recover: bool,
        chrome: &Value,
    ) -> Result<Self, String> {
        private_dir(&dir)?;
        let owner = lifetime_lock(&dir)?;
        for file in [RUNNING, MARKER] {
            match fs::symlink_metadata(dir.join(file)) {
                Ok(_) => return Err(format!("Managed runtime has unresolved receipt: {file}")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        let generation = if recover {
            let v = read_receipt(&dir.join(CRASH))?;
            if v["schema"] != 1
                || v["mode"] != "managed"
                || v["recovered"] != true
                || v["supervisor_pid"] != parent_pid()?
                || v["platforms"] != json!(platforms)
                || v["chrome"] != *chrome
            {
                return Err("Managed recovery receipt identity mismatch".into());
            }
            v["generation"]
                .as_u64()
                .and_then(|g| g.checked_add(1))
                .ok_or("Invalid generation")?
        } else {
            match fs::symlink_metadata(dir.join(CRASH)) {
                Ok(_) => {
                    return Err("Managed recovery receipt requires its original supervisor".into());
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
            1
        };
        Ok(Self {
            dir,
            platforms,
            generation,
            profile_generation: 1,
            recovered: recover,
            _owner: owner,
        })
    }
    pub fn mark_managed_running(&self, chrome: &Value, supervisor_pid: u32) -> Result<(), String> {
        write_receipt(
            &self.dir.join(RUNNING),
            &json!({"schema":1,"mode":"managed","pid":std::process::id(),
            "generation":self.generation,"platforms":self.platforms,"chrome":chrome,
            "supervisor_pid":supervisor_pid}),
        )?;
        if self.recovered {
            fs::remove_file(self.dir.join(CRASH)).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    pub fn mark_managed_clean(&self) -> Result<(), String> {
        fs::remove_file(self.dir.join(RUNNING)).map_err(|e| e.to_string())
    }
    #[cfg(test)]
    pub fn prepare(dir: PathBuf, platforms: PathBuf, resume: bool) -> Result<Self, String> {
        Self::prepare_mode(dir, platforms, resume, false)
    }
    pub fn prepare_mode(
        dir: PathBuf,
        platforms: PathBuf,
        resume: bool,
        recover: bool,
    ) -> Result<Self, String> {
        if !resume && !recover {
            create_private(&dir).map_err(|e| format!("Runtime directory must be new: {e}"))?;
            if platforms == dir.join("platforms") {
                create_private(&platforms)?;
            }
            create_private(&dir.join("services"))?;
            let owner = lifetime_lock(&dir)?;
            return Ok(Self {
                _owner: owner,
                dir,
                platforms,
                generation: 1,
                profile_generation: 1,
                recovered: false,
            });
        }
        private_dir(&dir)?;
        private_dir(&dir.join("services"))?;
        let owner = lifetime_lock(&dir)?;
        // The existing daemon's lock/socket are never removed by resume.
        for name in ["session-node.sock", "session-node.lock"] {
            match fs::symlink_metadata(dir.join(name)) {
                Ok(_) => return Err("Runtime still has a socket or lock; refusing resume".into()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        let marker = dir.join(if recover { CRASH } else { MARKER });
        let v = read_receipt(&marker)
            .map_err(|e| format!("No valid shutdown/recovery receipt; refusing resume: {e}"))?;
        if v["schema"] != 1
            || v["platforms"] != json!(platforms)
            || (if recover {
                v["recovered"] != true
            } else {
                v["clean"] != true
            })
        {
            return Err("Runtime receipt does not match requested platform root".into());
        }
        let generation = v["generation"]
            .as_u64()
            .and_then(|g| g.checked_add(1))
            .filter(|g| *g > 1)
            .ok_or("Invalid runtime generation")?;
        // Atomic single-use claim: only one concurrent resume can remove
        // the receipt. Never create a replacement until clean shutdown.
        fs::remove_file(&marker)
            .map_err(|e| format!("Unable to claim clean shutdown receipt: {e}"))?;
        let profile_generation = if recover {
            v["profile_generation"]
                .as_u64()
                .filter(|g| *g > 0 && *g < generation)
                .ok_or("Invalid recovery profile")?
        } else {
            generation
        };
        let runtime = Self {
            _owner: owner,
            dir,
            platforms,
            generation,
            profile_generation,
            recovered: recover,
        };
        if recover {
            private_dir(&runtime.profile())?;
            // DevToolsActivePort belongs to the terminated browser.
            match fs::remove_file(runtime.profile().join("DevToolsActivePort")) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        Ok(runtime)
    }
    pub fn profile(&self) -> PathBuf {
        if self.profile_generation == 1 {
            self.dir.join("chrome")
        } else {
            self.dir.join(format!("chrome-{}", self.profile_generation))
        }
    }
    pub fn mark_running(&self) -> Result<(), String> {
        write_receipt(
            &self.dir.join(RUNNING),
            &json!({"schema":1,"pid":std::process::id(),"generation":self.generation,
            "profile_generation":self.profile_generation,"platforms":self.platforms}),
        )
    }
    pub fn mark_clean(&self) -> Result<(), String> {
        // Unit tests may exercise the receipt without launching Chrome.
        match fs::remove_file(self.dir.join(RUNNING)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        write_receipt(
            &self.dir.join(MARKER),
            &json!({"schema":1,"clean":true,"generation":self.generation,"platforms":self.platforms}),
        )
    }
    #[cfg(unix)]
    fn crash_record(dir: &Path, pid: u32) -> Result<Value, String> {
        private_dir(dir)?;
        let v = read_receipt(&dir.join(RUNNING))?;
        if v["schema"] != 1 || v["pid"] != pid {
            return Err("Crash receipt does not identify supervised child".into());
        }
        Ok(v)
    }
    #[cfg(unix)]
    pub fn crash_profile(dir: &Path, pid: u32) -> Result<PathBuf, String> {
        let v = Self::crash_record(dir, pid)?;
        let g = v["profile_generation"]
            .as_u64()
            .filter(|g| *g > 0)
            .ok_or("Missing crash profile generation")?;
        Ok(if g == 1 {
            dir.join("chrome")
        } else {
            dir.join(format!("chrome-{g}"))
        })
    }
    // Only the supervisor calls this after killing its own child group
    // and proving no matching profile process remains.
    #[cfg(unix)]
    pub fn managed_crash(dir: &Path, pid: u32) -> Result<Value, String> {
        let v = Self::crash_record(dir, pid)?;
        if v["mode"] != "managed" || v["supervisor_pid"] != std::process::id() {
            return Err("Managed receipt does not belong to this supervisor".into());
        }
        Ok(v["chrome"].clone())
    }
    #[cfg(unix)]
    pub fn record_recovered(dir: &Path, pid: u32) -> Result<(), String> {
        Self::record_recovered_mode(dir, pid, false)
    }
    #[cfg(unix)]
    pub fn record_recovered_mode(dir: &Path, pid: u32, managed: bool) -> Result<(), String> {
        private_dir(dir)?;
        let _owner = lifetime_lock(dir)?;
        let mut v = Self::crash_record(dir, pid)?;
        if managed && (v["mode"] != "managed" || v["supervisor_pid"] != std::process::id()) {
            return Err("Managed recovery owner mismatch".into());
        }
        if !managed && v["mode"] == "managed" {
            return Err("Wrong recovery mode".into());
        }
        let lock = dir.join("session-node.lock");
        let socket = dir.join("session-node.sock");
        let m = fs::symlink_metadata(&lock).map_err(|e| e.to_string())?;
        if !m.is_file()
            || m.uid() != unsafe { libc::geteuid() }
            || m.mode() & 0o077 != 0
            || m.len() > 32
            || fs::read_to_string(&lock).map_err(|e| e.to_string())?.trim() != pid.to_string()
        {
            return Err("Stale IPC lock does not match supervised child".into());
        }
        let m = fs::symlink_metadata(&socket).map_err(|e| e.to_string())?;
        if !m.file_type().is_socket()
            || m.uid() != unsafe { libc::geteuid() }
            || std::os::unix::net::UnixStream::connect(&socket).is_ok()
        {
            return Err("IPC socket is not confirmed stale".into());
        }
        // Publish the recovery fence before removing the running receipt;
        // there is never a gap where a CLI can see an unfenced runtime.
        v["recovered"] = json!(true);
        write_receipt(&dir.join(CRASH), &v)?;
        fs::remove_file(&socket).map_err(|e| e.to_string())?;
        fs::remove_file(&lock).map_err(|e| e.to_string())?;
        fs::remove_file(dir.join(RUNNING)).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn clean_receipt_is_required_and_exclusive() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let scratch = Scratch(
            std::env::temp_dir().join(format!("wh-runtime-restart-{}-{nonce}", std::process::id())),
        );
        create_private(&scratch.0).unwrap();
        let dir = scratch.0.join("runtime");
        let platforms = dir.join("platforms");
        let owner = Runtime::prepare(dir.clone(), platforms.clone(), false).unwrap();
        assert!(Runtime::prepare(dir.clone(), platforms.clone(), true).is_err());
        drop(owner);
        assert!(
            Runtime::prepare(dir.clone(), platforms.clone(), true).is_err(),
            "abrupt exit without receipt cannot resume"
        );
        // Use a separate fresh directory for clean resume tests.
        let dir = scratch.0.join("clean");
        let platforms = dir.join("platforms");
        let owner = Runtime::prepare(dir.clone(), platforms.clone(), false).unwrap();
        owner.mark_clean().unwrap();
        assert!(
            Runtime::prepare(dir.clone(), platforms.clone(), true).is_err(),
            "lock held even after receipt written"
        );
        drop(owner);
        assert!(
            Runtime::prepare(dir.clone(), scratch.0.clone(), true).is_err(),
            "different platform root"
        );
        let resumed = Runtime::prepare(dir.clone(), platforms.clone(), true).unwrap();
        assert_eq!(resumed.generation, 2);
        assert_eq!(resumed.profile(), dir.join("chrome-2"));
        assert!(!dir.join(MARKER).exists());
        drop(resumed);
        assert!(
            Runtime::prepare(dir, platforms, true).is_err(),
            "receipt is single use"
        );
    }
}

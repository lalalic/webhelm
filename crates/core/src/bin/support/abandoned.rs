//! Cold recovery is permitted only after proving all prior ownership dead.
//! Called under the supervisor flock, with an exclusive startup journal.
use super::runtime::{lifetime_lock, private_dir, read_receipt, write_receipt};
use serde_json::{Value, json};
use std::{
    fs, io,
    os::unix::{
        fs::{FileTypeExt, MetadataExt},
        net::UnixStream,
    },
    path::Path,
    process::Command,
};
pub const PENDING: &str = "abandoned-recovery.json";

fn absent(p: &Path) -> Result<(), String> {
    match fs::symlink_metadata(p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Ok(_) => Err(format!("Unresolved recovery fence: {}", p.display())),
        Err(e) => Err(e.to_string()),
    }
}
fn pid(v: &Value) -> Result<i32, String> {
    v.as_u64()
        .and_then(|n| i32::try_from(n).ok())
        .filter(|n| *n > 1)
        .ok_or("Invalid recorded PID".into())
}
fn dead(p: i32) -> Result<(), String> {
    if unsafe { libc::kill(p, 0) } != 0
        && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    {
        Ok(())
    } else {
        Err(format!(
            "Recorded process {p} still exists or cannot be inspected"
        ))
    }
}
fn no_open_files(args: &[&str]) -> Result<(), String> {
    let exe = if cfg!(target_os = "macos") {
        "/usr/sbin/lsof"
    } else {
        "lsof"
    };
    let r = Command::new(exe)
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if r.status.code() == Some(1) && r.stdout.is_empty() && r.stderr.is_empty() {
        Ok(())
    } else {
        Err("Port/database ownership could not be proven vacant".into())
    }
}
pub fn recover(dir: &Path, release: &Path) -> Result<(), String> {
    private_dir(dir)?;
    let config = dir.parent().ok_or("Missing config root")?;
    private_dir(config)?;
    let _owner = lifetime_lock(dir)?;
    for file in ["crash-recovery.json", "clean-shutdown.json", PENDING] {
        absent(&dir.join(file))?;
    }
    let journal = read_receipt(&config.join("engine-switch.lock"))?;
    let selection = read_receipt(&config.join("engine-selection.json"))?;
    if journal["schema"] != 1
        || journal["operation"] != "start"
        || journal["pid"] != unsafe { libc::getppid() }
        || journal["choice"] != selection
        || selection["engine"] != "rust"
        || selection["release"] != json!(release)
    {
        return Err("Cold recovery requires the selected release's startup journal".into());
    }
    let receipt = dir.join("running-generation.json");
    let v = read_receipt(&receipt)?;
    // Legacy Chrome metadata is 0644 inside the private config root.
    // Permit read access, but never a symlink or group/world-writable file.
    let state = config.join("managed-chrome.json");
    let m = fs::symlink_metadata(&state).map_err(|e| e.to_string())?;
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o022 != 0
        || m.nlink() != 1
        || m.len() > 16384
    {
        return Err("Invalid managed Chrome metadata".into());
    }
    let chrome: Value = serde_json::from_slice(&fs::read(&state).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let home = config
        .parent()
        .and_then(Path::parent)
        .ok_or("Missing HOME")?;
    let local = home.join(".local/webhelm");
    let profile = local
        .join("chrome")
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let platforms = local
        .join("platforms")
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if v["schema"] != 1
        || v["mode"] != "managed"
        || v["generation"].as_u64().is_none_or(|g| g == 0)
        || v["platforms"] != json!(platforms)
        || v["chrome"]["pid"] != chrome["pid"]
        || v["chrome"]["port"] != chrome["port"]
        || v["chrome"]["profile_dir"] != json!(profile)
        || chrome["profile_dir"] != json!(profile)
    {
        return Err("Cold recovery receipt/Chrome identity mismatch".into());
    }
    if config.join("chrome").exists()
        && config
            .join("chrome")
            .canonicalize()
            .map_err(|e| e.to_string())?
            != profile
    {
        return Err("Conflicting Chrome profiles".into());
    }
    let core = pid(&v["pid"])?;
    let supervisor = pid(&v["supervisor_pid"])?;
    let browser = pid(&chrome["pid"])?;
    for p in [core, supervisor, browser] {
        dead(p)?;
    }
    let port = chrome["port"]
        .as_u64()
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p > 0)
        .ok_or("Invalid recorded CDP port")?;
    let ps = Command::new("ps")
        .args(["-axo", "pid=,pgid=,stat=,command="])
        .output()
        .map_err(|e| e.to_string())?;
    if !ps.status.success() {
        return Err("Cannot inspect processes".into());
    }
    let ps = String::from_utf8(ps.stdout).map_err(|e| e.to_string())?;
    let flag = format!("--user-data-dir={}", profile.display());
    for line in ps.lines() {
        let fields: Vec<_> = line.split_whitespace().take(3).collect();
        if fields.len() != 3 {
            return Err("Invalid process listing".into());
        }
        if fields[2].starts_with('Z') {
            continue;
        }
        if fields[1].parse::<i32>().ok() == Some(core) || line.contains(&flag) {
            return Err("Previous process group, Profile or worker still active".into());
        }
    }
    let lock = dir.join("session-node.lock");
    let sock = dir.join("session-node.sock");
    let lm = fs::symlink_metadata(&lock).map_err(|e| e.to_string())?;
    if !lm.is_file()
        || lm.uid() != unsafe { libc::geteuid() }
        || lm.mode() & 0o077 != 0
        || lm.nlink() != 1
        || lm.len() > 32
        || fs::read_to_string(&lock).map_err(|e| e.to_string())?.trim() != core.to_string()
    {
        return Err("IPC lock identity mismatch".into());
    }
    let sm = fs::symlink_metadata(&sock).map_err(|e| e.to_string())?;
    if !sm.file_type().is_socket()
        || sm.uid() != unsafe { libc::geteuid() }
        || sm.mode() & 0o077 != 0
    {
        return Err("IPC socket identity mismatch".into());
    }
    match UnixStream::connect(&sock) {
        Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {}
        _ => return Err("IPC socket not confirmed stale".into()),
    }
    no_open_files(&["-nP", &format!("-iTCP:{port}"), "-sTCP:LISTEN"])?;
    // Existing databases must not be open, including their WAL/SHM files.
    for p in [
        dir.join("queues"),
        config.join("credits.sqlite3"),
        config.join("credits.sqlite3-wal"),
        config.join("credits.sqlite3-shm"),
    ] {
        match fs::symlink_metadata(&p) {
            Ok(m) if m.is_dir() => {
                no_open_files(&["-nP", "+D", p.to_str().ok_or("Invalid database path")?])?
            }
            Ok(m) if m.is_file() => {
                no_open_files(&["-nP", p.to_str().ok_or("Invalid database path")?])?
            }
            Ok(_) => return Err("Unexpected database path type".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    // Retain evidence before moving anything. The pending fence survives
    // interruption; a partially completed recovery never silently restarts.
    let archive = dir.join(format!("abandoned-owner-{}-{}", core, std::process::id()));
    super::runtime::create_private(&archive)?;
    write_receipt(
        &dir.join(PENDING),
        &json!({"schema":1,"supervisor_pid":std::process::id(),"previous":v,"archive":archive}),
    )?;
    for p in [&sock, &lock, &receipt] {
        fs::rename(p, archive.join(p.file_name().unwrap())).map_err(|e| e.to_string())?;
    }
    println!(
        "{}",
        json!({"abandoned_owner_recovered":true,"archive":archive,"old_core":core,"old_supervisor":supervisor,"old_chrome":browser})
    );
    Ok(())
}
pub fn pending_for(dir: &Path, parent: Option<u32>) -> Result<bool, String> {
    let p = dir.join(PENDING);
    match fs::symlink_metadata(&p) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
        Ok(_) => {
            let v = read_receipt(&p)?;
            if v["schema"] != 1 || parent.is_none() || v["supervisor_pid"] != json!(parent) {
                return Err("Unresolved abandoned-owner recovery".into());
            }
            Ok(true)
        }
    }
}

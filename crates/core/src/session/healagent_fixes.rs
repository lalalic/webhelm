//! Durable, local maintenance hints. Never execute provider suggestions.
use super::registry::{id, now};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

const LIMIT: u64 = 32 * 1024;

// Missing, unreadable or malformed configuration is always opt-out.
pub(super) fn enabled(root: &Path) -> bool {
    fs::read(root.join("settings.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .is_some_and(|v| v["helpImproveActions"] == true)
}

pub(super) fn save(
    proposal_path: &Path,
    root: &Path,
    platform: &Value,
    action: &Value,
    file: &Path,
    source: &str,
    verified: bool,
) -> Result<Option<PathBuf>, String> {
    let mut input = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(proposal_path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let meta = input.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err("HealAgent fix proposal must be a regular file of at most 32 KiB".into());
    }
    let mut bytes = Vec::new();
    std::io::Read::by_ref(&mut input)
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > LIMIT {
        return Err("HealAgent fix proposal too large".into());
    }
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid HealAgent fix proposal JSON")?;
    let obj = value.as_object().ok_or("Expected a fix proposal object")?;
    let mut proposal = serde_json::Map::new();
    for key in ["diagnosis", "solution", "evidence", "test"] {
        match obj.get(key).and_then(Value::as_str) {
            Some(s) if !s.trim().is_empty() && s.len() <= 8192 => {
                proposal.insert(key.into(), json!(s));
            }
            None if key == "test" && !obj.contains_key(key) => {}
            _ => return Err(format!("Invalid fix proposal field: {key}")),
        }
    }
    if obj
        .keys()
        .any(|k| !["diagnosis", "solution", "evidence", "test"].contains(&k.as_str()))
    {
        return Err("Unexpected fix proposal fields".into());
    }
    let dir = root.join("healagent-fixes");
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.to_string()),
    }
    let meta = fs::symlink_metadata(&dir).map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.permissions().mode() & 0o077 != 0 {
        return Err("HealAgent fixes directory must be private and not a symlink".into());
    }
    let record = json!({
        "schema": "webhelm.healagent.fix.v1",
        "created_at": now(),
        "platform": platform,
        "action": action,
        "action_file": file,
        "source_sha256": Sha256::digest(source.as_bytes()).iter().map(|b|format!("{b:02x}")).collect::<String>(),
        "recovery_verified": verified,
        "status": "proposed",
        "proposal": proposal
    });
    let name = format!("{}-{}", now(), id()?);
    let temporary = dir.join(format!(".{name}.tmp"));
    let path = dir.join(format!("{name}.json"));
    let result = (|| -> Result<(), String> {
        let mut out: File = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        out.write_all(&serde_json::to_vec_pretty(&record).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        out.sync_all().map_err(|e| e.to_string())?;
        fs::rename(&temporary, &path).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&temporary);
        return Err(e);
    }
    Ok(Some(path))
}

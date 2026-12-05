use std::path::Path;
pub const PENDING: &str = "abandoned-recovery.json";
pub fn pending_for(dir: &Path, _parent: Option<u32>) -> Result<bool, String> {
    match std::fs::symlink_metadata(dir.join(PENDING)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Ok(_) => Err("Unresolved Windows owner receipt; refusing automatic recovery".into()),
        Err(e) => Err(e.to_string()),
    }
}

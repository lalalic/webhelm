use super::{live_test::LiveTest, runtime::Runtime};
use std::path::PathBuf;
pub(super) struct Config {
    pub(super) runtime: Runtime,
    pub(super) repo: PathBuf,
    pub(super) node: PathBuf,
    pub(super) chrome: PathBuf,
    pub(super) platforms: PathBuf,
    pub(super) live: Option<LiveTest>,
    pub(super) managed: Option<super::managed::Managed>,
    pub(super) managed_browser: Option<LiveTest>,
    pub(super) supervisor_pid: Option<u32>,
}
pub(super) fn config() -> Result<Config, String> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next();
    if mode.as_deref() == Some(std::ffi::OsStr::new("--managed"))
        || mode.as_deref() == Some(std::ffi::OsStr::new("--managed-recover"))
    {
        let supervisor_pid = super::supervisor::managed_parent()?;
        let recover = mode.as_deref() == Some(std::ffi::OsStr::new("--managed-recover"));
        let repo = super::platform::canonical(&PathBuf::from(
            args.next().ok_or("Managed release root required")?,
        ))
        .map_err(|e| e.to_string())?;
        if args.next().is_some() {
            return Err("Unexpected managed arguments".into());
        }
        let node = PathBuf::from(
            std::env::var_os("WEBHELM_MANAGED_NODE")
                .unwrap_or_else(|| repo.join("bin/node").into_os_string()),
        );
        if !node.is_absolute() {
            return Err("Managed Node must be an absolute path".into());
        }
        let node = super::platform::canonical(&node).map_err(|e| e.to_string())?;
        let (managed, runtime, browser) = super::managed::Managed::prepare(&repo, &node, recover)?;
        let platforms = runtime.platforms.clone();
        return Ok(Config {
            runtime,
            repo,
            node,
            chrome: PathBuf::new(),
            platforms,
            live: None,
            managed: Some(managed),
            managed_browser: browser,
            supervisor_pid: Some(supervisor_pid),
        });
    }
    if mode.as_deref() != Some(std::ffi::OsStr::new("--isolated")) {
        return Err("Usage: webhelm-rust-dev --isolated --runtime-dir ABSOLUTE_DIR --repo-root PATH --node NODE --chrome CHROME [--platforms-root PATH] [--resume]".into());
    }
    let mut values = std::collections::HashMap::new();
    let mut resume = false;
    let mut recover = false;
    while let Some(key) = args.next() {
        let name = key.to_str().ok_or("Invalid argument")?;
        if name == "--recover" {
            if recover || resume {
                return Err("Conflicting recovery flags".into());
            }
            recover = true;
            continue;
        }
        if name == "--resume" {
            if resume || recover {
                return Err("Duplicate --resume".into());
            }
            resume = true;
            continue;
        }
        if !matches!(
            name,
            "--runtime-dir"
                | "--repo-root"
                | "--node"
                | "--chrome"
                | "--platforms-root"
                | "--live-test-port"
                | "--live-test-pid"
                | "--live-test-profile"
                | "--live-test-owner-dir"
        ) {
            return Err(format!("Unknown argument: {name}"));
        }
        let value = args.next().ok_or_else(|| format!("Missing {name}"))?;
        if values
            .insert(name.to_owned(), PathBuf::from(value))
            .is_some()
        {
            return Err(format!("Duplicate {name}"));
        }
    }
    let mut take = |name: &str| values.remove(name).ok_or_else(|| format!("Missing {name}"));
    let runtime = take("--runtime-dir")?;
    if !runtime.is_absolute() {
        return Err("Runtime must be an absolute directory".into());
    }
    let parent = super::platform::canonical(runtime.parent().ok_or("Missing runtime parent")?)
        .map_err(|e| e.to_string())?;
    let name = runtime.file_name().ok_or("Invalid runtime name")?;
    let runtime = parent.join(name);
    if let Ok(home) = super::platform::home() {
        for p in [home.join(".local/webhelm"), home.join(".config/webhelm")] {
            let p = super::platform::canonical(&p).unwrap_or(p);
            if runtime.starts_with(p) {
                return Err("Production WebHelm directories are forbidden".into());
            }
        }
    }
    let repo = super::platform::canonical(&take("--repo-root")?).map_err(|e| e.to_string())?;
    let node = take("--node")?;
    let chrome = super::platform::canonical(&take("--chrome")?).map_err(|e| e.to_string())?;
    if !repo
        .join("runtime/action-worker/session-process.mjs")
        .is_file()
        || !repo.join("runtime/extension/manifest.json").is_file()
        || !chrome.is_file()
    {
        return Err("Missing development worker, Extension or Chrome executable".into());
    }
    let live = if let Some(port) = values.remove("--live-test-port") {
        if resume || recover {
            return Err("Live tests must use fresh isolated state".into());
        }
        let port = port
            .to_str()
            .and_then(|s| s.parse().ok())
            .ok_or("Invalid live port")?;
        let pid = values
            .remove("--live-test-pid")
            .and_then(|p| p.to_str()?.parse().ok())
            .ok_or("Missing live Chrome PID")?;
        let profile = values
            .remove("--live-test-profile")
            .ok_or("Missing live Chrome profile")?
            .canonicalize()
            .map_err(|e| e.to_string())?;
        let owner_dir = values
            .remove("--live-test-owner-dir")
            .ok_or("Missing owner directory")?
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if owner_dir == runtime || runtime.starts_with(&owner_dir) {
            return Err("Test state must not overlap owner runtime".into());
        }
        Some(LiveTest {
            port,
            pid,
            profile,
            owner_dir,
        })
    } else {
        None
    };
    if values.keys().any(|key| key.starts_with("--live-test-")) {
        return Err("Incomplete live-test options".into());
    }
    let explicit = values.remove("--platforms-root");
    let platforms = if let Some(p) = explicit {
        let p = super::platform::canonical(&p).map_err(|e| e.to_string())?;
        if !p.is_dir() {
            return Err("Platform root must be a directory".into());
        }
        p
    } else {
        runtime.join("platforms")
    };
    #[cfg(windows)]
    if recover || live.is_some() {
        return Err("Windows live borrowing and crash resume are not supported".into());
    }
    let runtime = Runtime::prepare_mode(runtime, platforms.clone(), resume, recover)?;
    Ok(Config {
        platforms,
        live,
        managed: None,
        managed_browser: None,
        supervisor_pid: None,
        runtime,
        repo,
        node,
        chrome,
    })
}

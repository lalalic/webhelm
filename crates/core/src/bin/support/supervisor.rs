//! Isolated daemon supervisor. The child is the leader of a new process
//! group, so an abrupt Core exit cannot leave its policy/Action workers
//! running while the next generation acquires the same database.
use super::runtime::Runtime;
use std::{
    ffi::OsString,
    io,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use tokio::{
    signal::unix::{SignalKind, signal},
    time::{sleep, timeout},
};

fn wait_unreaped(pid: u32) -> io::Result<()> {
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        // WNOWAIT keeps the group leader PID reserved until group teardown.
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}
fn signal_pid(pid: i32, signal: i32) -> io::Result<()> {
    if unsafe { libc::kill(pid, signal) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(error)
    }
}
fn group_quiet(pid: u32, profile: Option<&Path>) -> Result<bool, String> {
    let output = Command::new("ps")
        .args(["-axo", "pid=,pgid=,stat=,command="])
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("Cannot inspect child process group".into());
    }
    let flag = profile.map(|p| format!("--user-data-dir={}", p.display()));
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        // ps aligns columns with repeated spaces; parse the first three
        // whitespace-separated tokens, and inspect the full command separately.
        let tokens: Vec<_> = line.split_whitespace().take(3).collect();
        if tokens.len() != 3 {
            continue;
        }
        if tokens[2].starts_with('Z') {
            continue;
        }
        if tokens[1].parse::<u32>().ok() == Some(pid)
            || flag.as_ref().is_some_and(|flag| line.contains(flag))
        {
            return Ok(false);
        }
    }
    Ok(true)
}
fn runtime_path(args: &[OsString]) -> Result<PathBuf, String> {
    if args.first().and_then(|s| s.to_str()) != Some("--isolated") {
        return Err("Supervisor only supports --isolated".into());
    }
    if args.iter().any(|s| {
        s.to_str()
            .is_some_and(|s| s.starts_with("--live-test-") || s == "--recover")
    }) {
        return Err(
            "Supervisor cannot borrow production Chrome or accept a caller recovery token".into(),
        );
    }
    let path = args
        .windows(2)
        .find(|pair| pair[0] == "--runtime-dir")
        .map(|pair| PathBuf::from(&pair[1]))
        .ok_or("Missing --runtime-dir")?;
    if !path.is_absolute() {
        return Err("Runtime must be absolute".into());
    }
    let parent = path
        .parent()
        .ok_or("Missing runtime parent")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    Ok(parent.join(path.file_name().ok_or("Missing runtime name")?))
}

// A managed child must be the actual direct child of its supervisor,
// not a standalone invocation. Capture the expected PID before startup:
// getppid() after reparenting must never become a new owner identity.
pub fn managed_parent() -> Result<u32, String> {
    let expected = std::env::var("WEBHELM_MANAGED_SUPERVISOR_PID")
        .ok()
        .and_then(|p| p.parse::<u32>().ok())
        .filter(|p| *p > 1 && *p <= i32::MAX as u32)
        .ok_or("Managed Core must be launched by its supervisor")?;
    if !parent_alive(expected) {
        return Err("Managed supervisor parent identity mismatch".into());
    }
    if unsafe { libc::getpgrp() } != std::process::id() as i32 {
        return Err("Managed Core must own its dedicated process group".into());
    }
    Ok(expected)
}
pub fn parent_alive(expected: u32) -> bool {
    (unsafe { libc::getppid() }) == expected as i32
}
pub async fn wait_parent_lost(expected: Option<u32>) {
    if let Some(pid) = expected {
        while parent_alive(pid) {
            sleep(Duration::from_millis(200)).await;
        }
    } else {
        std::future::pending::<()>().await;
    }
}

pub async fn run(mut args: Vec<OsString>) -> Result<(), String> {
    let managed = args.first().is_some_and(|a| a == "--managed");
    let dir = if managed {
        if args.len() != 2 {
            return Err("Managed supervisor requires one release root".into());
        }
        let home = PathBuf::from(std::env::var_os("HOME").ok_or("HOME required")?)
            .canonicalize()
            .map_err(|e| e.to_string())?;
        home.join(".config/webhelm/runtime")
    } else {
        runtime_path(&args)?
    };
    // Own a separate, persistent supervisor flock for the entire recovery
    // window; a second supervisor cannot intervene between generations.
    let _supervisor = if managed {
        Some(super::runtime::supervisor_lock(&dir)?)
    } else {
        None
    };
    if managed && std::env::var("WEBHELM_MANAGED_COLD_RECOVERY").as_deref() == Ok("1") {
        let release = PathBuf::from(&args[1])
            .canonicalize()
            .map_err(|e| e.to_string())?;
        super::abandoned::recover(&dir, &release)?;
    }
    let mut term = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut restarted = false;
    loop {
        let mut command = Command::new(&exe);
        command.args(&args).process_group(0);
        if managed {
            command.env(
                "WEBHELM_MANAGED_SUPERVISOR_PID",
                std::process::id().to_string(),
            );
        }
        // Recovery after an approved switch must not inherit its one-time
        // activation hold. A crash DURING a switch is fenced below.
        if managed && restarted {
            command
                .env_remove("WEBHELM_MANAGED_PREPARED")
                .env_remove("WEBHELM_MANAGED_UPGRADE_EXTENSION");
        }
        let mut child = command.spawn().map_err(|e| e.to_string())?;
        let pid = child.id();
        let mut waiter = tokio::task::spawn_blocking(move || wait_unreaped(pid));
        println!(
            "{}",
            serde_json::json!({"supervisor_pid":std::process::id(),"child_pid":pid,"restarted":restarted})
        );
        let stopped = tokio::select! {
            result=&mut waiter=>{result.map_err(|e|e.to_string())?.map_err(|e|e.to_string())?;false},
            _=term.recv()=>true,
            _=interrupt.recv()=>true,
        };
        if stopped {
            signal_pid(pid as i32, libc::SIGTERM).map_err(|e| e.to_string())?;
            match timeout(Duration::from_secs(100), &mut waiter).await {
                Ok(result) => result
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?,
                Err(_) => {
                    signal_pid(-(pid as i32), libc::SIGKILL).map_err(|e| e.to_string())?;
                    waiter
                        .await
                        .map_err(|e| e.to_string())?
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        // The leader is still unreaped. Kill only this newly created group.
        if !group_quiet(pid, None)?
            && let Err(error) = signal_pid(-(pid as i32), libc::SIGKILL)
            && !group_quiet(pid, None)?
        {
            return Err(error.to_string());
        }
        // Check the process group while its leader is still unreaped.
        timeout(Duration::from_secs(10), async {
            loop {
                if group_quiet(pid, None)? {
                    return Ok::<_, String>(());
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .map_err(|_| "Old process group still alive; refusing recovery")??;
        let status = child.wait().map_err(|e| e.to_string())?;
        if status.success() {
            return Ok(());
        }
        if managed {
            if stopped || restarted {
                return Err(format!(
                    "Managed supervisor stopped with unresolved crash: {status}"
                ));
            }
            match std::fs::symlink_metadata(
                dir.parent()
                    .ok_or("Missing config root")?
                    .join("engine-switch.lock"),
            ) {
                Ok(_) => {
                    return Err(
                        "Managed crash during unresolved engine switch; refusing restart".into(),
                    );
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.to_string()),
            }
            let chrome = Runtime::managed_crash(&dir, pid)?;
            super::managed::Managed::verify_recovery_chrome(&dir, &chrome, pid)?;
            Runtime::record_recovered_mode(&dir, pid, true)?;
            println!(
                "{}",
                serde_json::json!({"managed_crash_recovered":true,"child_pid":pid,"chrome":chrome,"will_restart":true})
            );
            restarted = true;
            args[0] = "--managed-recover".into();
            continue;
        }
        let profile = Runtime::crash_profile(&dir, pid)?;
        timeout(Duration::from_secs(10), async {
            loop {
                if group_quiet(pid, Some(&profile))? {
                    return Ok::<_, String>(());
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .map_err(|_| "Child group/profile still active; refusing recovery")??;
        Runtime::record_recovered(&dir, pid)?;
        println!(
            "{}",
            serde_json::json!({"crash_recovered":true,"child_pid":pid,"profile":profile,"will_restart":!stopped&&!restarted})
        );
        if stopped || restarted {
            return Err(format!("Supervised daemon exited: {status}"));
        }
        restarted = true;
        args.retain(|s| s != "--resume");
        args.push("--recover".into());
    }
}

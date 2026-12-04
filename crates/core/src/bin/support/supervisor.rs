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

pub async fn run(mut args: Vec<OsString>) -> Result<(), String> {
    let dir = runtime_path(&args)?;
    let mut term = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut restarted = false;
    loop {
        let mut child = Command::new(&exe)
            .args(&args)
            .process_group(0)
            .spawn()
            .map_err(|e| e.to_string())?;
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
        let status = child.wait().map_err(|e| e.to_string())?;
        if status.success() {
            return Ok(());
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

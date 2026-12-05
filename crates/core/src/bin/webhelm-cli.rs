#[path = "cli/commands.rs"]
mod commands;
#[path = "cli/ipc.rs"]
mod ipc;
use serde_json::{Value, json};
use std::{
    env,
    path::PathBuf,
    process::{Command, Stdio},
};

fn bin_dir() -> Result<PathBuf, String> {
    env::current_exe()
        .map_err(|e| e.to_string())?
        .parent()
        .map(|p| p.to_owned())
        .ok_or("Invalid CLI path".into())
}
// Keep the reviewed lifecycle/installation and Action catalog policy
// adapters until their filesystem transactions are migrated separately.
fn adapter(args: &[String], capture: bool) -> Result<(i32, String), String> {
    let bin = bin_dir()?;
    let device = env::var_os("WEBHELM_DEVICE_NODE").map(PathBuf::from);
    #[cfg(windows)]
    let device = if device.is_some() {
        device
    } else {
        let receipt = ipc::config()?.join("device-node.json");
        if receipt.exists() {
            webhelm_core::windows::private_path(&receipt, false).map_err(|e| e.to_string())?;
            let v: Value =
                serde_json::from_slice(&std::fs::read(&receipt).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            if v["schema"] != 1 {
                return Err("Invalid Windows device Node receipt".into());
            }
            let p = PathBuf::from(v["node"].as_str().ok_or("Missing device Node path")?);
            if !p.is_absolute() {
                return Err("Absolute device Node path required".into());
            }
            Some(p)
        } else {
            None
        }
    };
    let node = device.unwrap_or_else(|| {
        if bin.join("node").is_file() {
            bin.join("node")
        } else {
            PathBuf::from("node")
        }
    });
    let mut cmd = Command::new(node);
    cmd.arg(bin.join("webhelm.mjs"))
        .args(args)
        .stdin(Stdio::inherit())
        .stderr(Stdio::inherit());
    if capture {
        let result = cmd.output().map_err(|e| e.to_string())?;
        Ok((
            result.status.code().unwrap_or(1),
            String::from_utf8(result.stdout).map_err(|e| e.to_string())?,
        ))
    } else {
        Ok((
            cmd.status().map_err(|e| e.to_string())?.code().unwrap_or(1),
            String::new(),
        ))
    }
}
fn compat(args: &[String]) -> Result<(), String> {
    let (code, _) = adapter(args, true)?;
    if code != 0 {
        return Err("Runtime lifecycle adapter failed".into());
    }
    Ok(())
}
fn help(args: &[String]) -> Result<i32, String> {
    let h: Value =
        serde_json::from_str(include_str!("cli/help.json")).map_err(|e| e.to_string())?;
    let mut topics: Vec<_> = args
        .iter()
        .filter(|s| !matches!(s.as_str(), "--help" | "-h" | "help"))
        .map(String::as_str)
        .collect();
    if args
        .first()
        .is_some_and(|a| matches!(a.as_str(), "--help" | "-h"))
    {
        topics.clear();
    }
    if topics.len() == 4 && topics[..2] == ["platform", "run"] {
        return adapter(args, false).map(|r| r.0);
    }
    let key = if topics.len() > 1
        && matches!(
            topics[0],
            "session" | "platform" | "pack" | "design" | "chatgpt"
        ) {
        topics[..2].join(" ")
    } else {
        topics.first().unwrap_or(&"").to_string()
    };
    println!(
        "{}",
        h[&key]
            .as_str()
            .ok_or_else(|| format!("unknown help topic: {}", topics.join(" ")))?
    );
    Ok(0)
}
async fn main_run(args: Vec<String>) -> Result<i32, String> {
    let group = args.first().map(String::as_str).unwrap_or("");
    let cmd = args.get(1).map(String::as_str).unwrap_or("");
    if group.is_empty()
        || matches!(group, "help" | "--help" | "-h")
        || args.iter().any(|a| matches!(a.as_str(), "--help" | "-h"))
        || (matches!(
            group,
            "session" | "platform" | "pack" | "design" | "demo" | "chatgpt" | "engine"
        ) && matches!(cmd, "" | "help"))
    {
        return help(&args);
    }
    if args
        .iter()
        .any(|a| a == "--workspace" || a.starts_with("--workspace="))
    {
        return Err("CLI is restricted to the WebHelm workspace; applications must provision custom workspaces through the daemon API".into());
    }
    if matches!(group, "--version" | "-V") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(0);
    }
    if group == "engine" && cmd == "status" && args.len() == 2 {
        println!("{}", ipc::selection()?);
        return Ok(0);
    }
    if matches!(group, "setup" | "upgrade" | "engine")
        || (group == "platform" && matches!(cmd, "list" | "profile" | "source" | "publish"))
    {
        return adapter(&args, false).map(|r| r.0);
    }
    let daemon = ipc::ready().await?;
    let (result, code) = commands::run(&args, daemon).await?;
    println!("{result}");
    Ok(code)
}
#[tokio::main]
async fn main() {
    let code = match main_run(env::args().skip(1).collect()).await {
        Ok(code) => code,
        Err(e) => {
            eprintln!("{}", json!({"error":e}));
            1
        }
    };
    std::process::exit(code);
}

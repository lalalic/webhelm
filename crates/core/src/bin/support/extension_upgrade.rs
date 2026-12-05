//! Exclusive, short-lived browser owner during a verified engine transaction.
//! Use the legacy Node staging implementation, but keep all CDP in Rust.
use super::{
    extension_parking::Parking,
    managed::Managed,
    runtime::{read_receipt, supervisor_lock},
};
use serde_json::json;
use std::{ffi::OsString, path::PathBuf, time::Duration};
use webhelm_core::{
    browser::{BrowserConnection, CdpError},
    ipc::IpcEndpoint,
    session::extension::{EXTENSION_ID, ExtensionRpc},
};

pub async fn run(args: Vec<OsString>) -> Result<(), String> {
    if args.len() != 3 {
        return Err("Expected owner release, target release, and original Chrome PID".into());
    }
    let owner = PathBuf::from(&args[0])
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let target = PathBuf::from(&args[1])
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let expected_pid = args[2]
        .to_str()
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|p| *p > 1)
        .ok_or("Invalid original Chrome PID")?;
    let home = PathBuf::from(std::env::var_os("HOME").ok_or("HOME required")?)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let config = home.join(".config/webhelm");
    let journal = read_receipt(&config.join("engine-switch.lock"))?;
    if !["old", "next", "extension_target", "extension_previous"]
        .iter()
        .any(|key| journal[*key]["release"] == json!(target))
        || !["old", "next", "extension_target", "extension_previous"]
            .iter()
            .any(|key| journal[*key]["release"] == json!(owner))
    {
        return Err("Extension refresh requires the declared engine switch releases".into());
    }
    let transaction = journal["pid"]
        .as_u64()
        .and_then(|p| i32::try_from(p).ok())
        .filter(|p| *p > 1)
        .ok_or("Invalid switch owner")?;
    if unsafe { libc::getppid() } != transaction || unsafe { libc::kill(transaction, 0) } != 0 {
        return Err("Engine switch owner is not alive".into());
    }
    let _supervisor = supervisor_lock(&config.join("runtime"))?;
    let node =
        PathBuf::from(std::env::var_os("WEBHELM_MANAGED_NODE").ok_or("Managed Node required")?)
            .canonicalize()
            .map_err(|e| e.to_string())?;
    let (managed, runtime, live) = Managed::prepare(&owner, &node, false)?;
    let live = live.ok_or("Extension upgrade requires the original running Chrome")?;
    if live.pid != expected_pid {
        return Err("Chrome identity changed; refusing Extension refresh".into());
    }
    let _ipc = IpcEndpoint::bind(
        &runtime.dir.join("session-node.sock"),
        &runtime.dir.join("session-node.lock"),
    )
    .map_err(|e| e.to_string())?;
    let mut connection = BrowserConnection::new(live.port);
    let browser = connection.get().await.map_err(|e| e.to_string())?;
    let extension = ExtensionRpc::new(browser.clone());
    let result=async {
        let installed=match browser.send("Extensions.getExtensions",json!({}),None).await{
            Ok(v)=>Some(v["extensions"].as_array().ok_or("Invalid extension list")?.iter().find(|e|e["id"]==EXTENSION_ID).cloned()),
            Err(CdpError::Remote{code,message,..}) if code == -32601 || message.to_lowercase().contains("method not available") =>None,
            Err(e)=>return Err(e.to_string())
        };
        // Verify existing worker before modifying its files. Never start Chrome.
        extension.wait_ready_silent().await?;
        // Preserve original inactive Tab IDs and Group IDs by parking
        // extension idle pages on a loopback-only neutral document before
        // Chrome unloads the Extension. The page must not inherit the
        // Extension origin and no browser foreground operation is allowed.
        // An interrupted prior refresh retains a private parking journal.
        // A previous failed refresh may have left parked Tabs. Restore
        // them first, then start a fresh fenced park for this transaction.
        if let Some(saved)=Parking::pending(&config,live.pid)? {
            saved.restore(&extension).await?;
            saved.complete()?;
        }
        let parking=Parking::begin(&extension,&config,live.pid).await?;
        let stage=tokio::time::timeout(Duration::from_secs(20),tokio::process::Command::new(&node)
            .args(["--input-type=module","-e","import {pathToFileURL} from 'node:url';const {stageExtension}=await import(pathToFileURL(process.argv[1]).href);console.log(JSON.stringify(stageExtension(process.argv[2])));"])
            .arg(target.join("runtime/extension-manager.mjs")).arg(managed.local.join("extension"))
            .env("WEBHELM_SOURCE_MODE","0").env_remove("WEBHELM_EXTENSION_HOME")
            .kill_on_drop(true).output()).await.map_err(|_|"Extension stage timed out")?.map_err(|e|e.to_string())?;
        if !stage.status.success(){return Err(format!("Extension stage failed: {}",String::from_utf8_lossy(&stage.stderr)));}
        let receipt:serde_json::Value=serde_json::from_slice(&stage.stdout).map_err(|e|e.to_string())?;
        let expected=receipt["version"].as_str().ok_or("Missing staged version")?;
        let dir=managed.local.join("extension").canonicalize().map_err(|e|e.to_string())?;
        if let Some(state)=installed {
            let correct=state.as_ref().is_some_and(|v|v["enabled"]==true && v["version"]==expected &&
                v["path"].as_str().and_then(|p|PathBuf::from(p).canonicalize().ok()).as_ref()==Some(&dir));
            if receipt["updated"]==true || !correct {extension.load(&dir).await?;}
        }else if receipt["updated"]==true || extension.verify_reloaded(expected).await.is_err() {extension.reload_installed().await?;}
        extension.verify_reloaded(expected).await?;
        parking.restore(&extension).await?;
        let preserved=parking.len();
        parking.complete()?;
        live.verify()?;
        println!("{}",json!({"version":expected,"chrome_pid":live.pid,"reloaded":true,"preserved_tabs":preserved}));
        Ok(())
    }.await;
    connection.close().await;
    result
}

//! Rust daemon: explicit isolated development or supervised managed mode.
use serde_json::json;
#[path = "support/abandoned.rs"]
mod abandoned;
#[path = "support/config.rs"]
mod config;
#[path = "support/extension_upgrade.rs"]
mod extension_upgrade;
#[path = "support/idle_host.rs"]
mod idle_host;
#[path = "support/managed.rs"]
mod managed;
#[path = "support/runtime.rs"]
mod runtime;
use config::{Config, config};
#[path = "support/live_design.rs"]
mod live_design;
#[path = "support/live_test.rs"]
mod live_test;
#[path = "support/supervisor.rs"]
mod supervisor;
#[path = "support/upgrade.rs"]
mod upgrade;
use std::os::unix::fs::DirBuilderExt;
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    process::{Child, Command},
    signal::unix::{SignalKind, signal},
    sync::watch,
    task::JoinSet,
    time::{sleep, timeout},
};
use webhelm_core::{
    browser::BrowserConnection,
    ipc::{IpcEndpoint, serve_connection},
    services::{self, PolicyService, ServicePaths},
    session::{extension::ExtensionRpc, lease::LeasePool, registry::SessionRegistry},
};

async fn start_chrome(config: &Config) -> Result<(Child, u16), String> {
    let profile = config.runtime.profile();
    if config.runtime.recovered {
        runtime::private_dir(&profile)?;
    } else {
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&profile)
            .map_err(|e| e.to_string())?;
    }
    let log =
        std::fs::File::create(config.runtime.dir.join("chrome.log")).map_err(|e| e.to_string())?;
    let mut child = Command::new(&config.chrome)
        .arg(format!("--user-data-dir={}", profile.display()))
        .args([
            "--headless=new",
            "--enable-features=WebMCP",
            "--disable-gpu",
            "--password-store=basic",
            "--use-mock-keychain",
            "--no-first-run",
            "--no-default-browser-check",
            "--remote-debugging-port=0",
            "about:blank",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log))
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let result = timeout(Duration::from_secs(20), async {
        loop {
            if child.try_wait().map_err(|e| e.to_string())?.is_some() {
                return Err("Isolated Chrome exited during startup".to_owned());
            }
            if let Ok(data) = std::fs::read_to_string(profile.join("DevToolsActivePort"))
                && let Some(port) = data.lines().next().and_then(|s| s.parse::<u16>().ok())
            {
                return Ok(port);
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(|_| "Isolated Chrome startup timed out".to_owned())?;
    Ok((child, result?))
}

async fn run(mut config: Config) -> Result<(), String> {
    let mut term = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let endpoint = IpcEndpoint::bind(
        &config.runtime.dir.join("session-node.sock"),
        &config.runtime.dir.join("session-node.lock"),
    )
    .map_err(|e| e.to_string())?;
    if config.managed.is_none() {
        config.runtime.mark_running()?;
    }
    let fence = match &config.live {
        Some(live) => Some(live.fence()?),
        None => None,
    };
    let abandoned_recovery = if config.managed.is_some() {
        abandoned::pending_for(&config.runtime.dir, config.supervisor_pid)?
    } else {
        false
    };
    let cold = config.managed.is_some() && config.managed_browser.is_none();
    if cold {
        let managed = config
            .managed
            .as_mut()
            .ok_or("Missing managed configuration")?;
        config.managed_browser = Some(managed.cold_start(&config.node, &config.repo).await?);
    }
    let (mut chrome, port) = match config.live.as_ref().or(config.managed_browser.as_ref()) {
        Some(live) => (None, live.port),
        None => {
            let (chrome, port) = start_chrome(&config).await?;
            (Some(chrome), port)
        }
    };
    let mut connection = BrowserConnection::new(port);
    let browser = connection.get().await.map_err(|e| e.to_string())?;
    let _idle_host = idle_host::managed(&config.repo, config.managed.is_some()).await?;
    let extension = Arc::new(ExtensionRpc::new(browser.clone()));
    if config.live.is_none() && config.managed.is_none() {
        extension
            .load(&config.repo.join("runtime/extension"))
            .await?;
    }
    if cold {
        // Modern Chrome loads the staged Extension through our single CDP
        // owner; old Chrome uses its verified startup flags.
        let m = config.managed.as_ref().unwrap();
        let v = browser
            .send("Browser.getVersion", json!({}), None)
            .await
            .map_err(|e| e.to_string())?;
        let major = v["product"]
            .as_str()
            .and_then(|v| v.split('/').nth(1))
            .and_then(|v| v.split('.').next())
            .and_then(|v| v.parse::<u64>().ok())
            .ok_or("Cannot determine cold Chrome version")?;
        if major > 138 {
            extension.load(&m.local.join("extension")).await?;
        }
    }
    if let Some(managed) = &config.managed {
        let expected_extension = managed.installed_extension_version()?;
        if std::env::var("WEBHELM_MANAGED_PREPARED").as_deref() == Ok("1") {
            extension.verify_version_silent(&expected_extension).await?;
        } else {
            extension.verify_version(&expected_extension).await?;
        }
    } else {
        extension.wait_ready().await?;
    }
    let pool = Arc::new(LeasePool::new(browser.clone(), extension));
    let pending_handoff =
        config.managed.is_some() && config.runtime.dir.join("session-handoff.json").exists();
    if (config.runtime.recovered || abandoned_recovery) && !pending_handoff {
        if config.managed.is_some() {
            pool.recover_managed_leases().await?;
        } else {
            pool.recover_isolated_leases().await?;
        }
    }
    if config.live.is_some() {
        pool.capacity("WebHelm").await?;
    } else {
        pool.ensure_default().await?;
    }
    let worker_entry = config
        .repo
        .join("runtime/action-worker/session-process.mjs");
    let registry = Arc::new(SessionRegistry::new(
        browser.clone(),
        pool.clone(),
        config.node.clone(),
        worker_entry.clone(),
    ));
    // A committed upgrade carries forward the same Session and native Tab,
    // without navigating the old page or recreating its Group.
    let handoff_path = config.runtime.dir.join("session-handoff.json");
    let handoff = if config.managed.is_some() {
        match std::fs::symlink_metadata(&handoff_path) {
            Ok(_) => Some(runtime::read_receipt(&handoff_path)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.to_string()),
        }
    } else {
        None
    };
    let restored_sessions = if let Some(record) = &handoff {
        let pid = config.managed.as_ref().unwrap().chrome["pid"]
            .as_u64()
            .ok_or("Missing Chrome PID")?;
        if record["schema"] != 1 || record["chrome_pid"] != pid {
            return Err("Session handoff Chrome identity mismatch".into());
        }
        registry
            .restore_handoff(browser.clone(), record, &config.node, &worker_entry)
            .await?
    } else {
        0
    };

    let service_root = if config.managed.is_some() {
        config.runtime.dir.clone()
    } else {
        config.runtime.dir.join("services")
    };
    let service = PolicyService::start(
        ServicePaths {
            node: &config.node,
            entry: &config.repo.join("runtime/service-worker/bridge.mjs"),
            runtime: &service_root,
            socket: &config.runtime.dir.join("session-node.sock"),
            platforms: &config.platforms,
            managed: config
                .managed
                .as_ref()
                .map(|m| (m.config.as_path(), m.local.as_path())),
        },
        registry.clone(),
    )
    .await?;
    if let Some(m) = &config.managed {
        let parent = config.supervisor_pid.ok_or("Missing managed supervisor")?;
        if !supervisor::parent_alive(parent) {
            return Err("Managed supervisor exited during startup".into());
        }
        config.runtime.mark_managed_running(&m.identity(), parent)?;
        if handoff.is_some() {
            std::fs::remove_file(&handoff_path).map_err(|e| e.to_string())?;
            eprintln!(
                "Managed Runtime reattached {restored_sessions} Sessions without Chrome navigation"
            );
        }
        if abandoned_recovery {
            std::fs::remove_file(config.runtime.dir.join(abandoned::PENDING))
                .map_err(|e| e.to_string())?;
        }
    }
    registry.attach_policy_service(&service);
    let (stop, rx) = watch::channel(false);
    let gate = webhelm_core::upgrade::UpgradeGate::new(Duration::from_secs(60));
    let (upgrade_stop, mut upgrade_rx) = watch::channel(false);
    if config.managed.is_some() && std::env::var("WEBHELM_MANAGED_PREPARED").as_deref() == Ok("1") {
        gate.hold_activation()?;
    }
    let mut scheduler = tokio::spawn(services::scheduler(
        service.clone(),
        rx.clone(),
        gate.clone(),
    ));
    let mut scheduler_result = None;
    let keepalive = if config.live.is_none() {
        Some(tokio::spawn(services::keepalive(
            service.clone(),
            rx.clone(),
            gate.clone(),
        )))
    } else {
        None
    };
    let control = if config.live.is_some() {
        tokio::spawn(live_test::heartbeat(registry.clone(), rx))
    } else {
        tokio::spawn(registry.clone().run_control_gated(rx, gate.clone()))
    };
    let implementation = if config.managed.is_some() {
        "rust-production"
    } else {
        "rust-development"
    };
    println!(
        "{}",
        json!({"ready":true,"implementation":implementation,"socket":config.runtime.dir.join("session-node.sock"),"chrome_pid":chrome.as_ref().and_then(|c|c.id()).or_else(||config.live.as_ref().or(config.managed_browser.as_ref()).map(|l|l.pid)),"borrowed_chrome":config.live.is_some(),"cdp_port":port,"generation":config.runtime.generation})
    );
    let mut handlers = JoinSet::new();
    let parent = config.supervisor_pid;
    let parent_lost = supervisor::wait_parent_lost(parent);
    tokio::pin!(parent_lost);
    let mut idle_browser_loss = false;
    let outcome = loop {
        if parent.is_some_and(|pid| !supervisor::parent_alive(pid)) {
            eprintln!("Managed supervisor exited; draining Core without stopping Chrome");
            break Ok(());
        }
        tokio::select! {
            _=&mut parent_lost=>{
                eprintln!("Managed supervisor exited; draining Core without stopping Chrome");
                break Ok(())
            },
            _=term.recv()=>break Ok(()),
            _=upgrade_rx.changed()=>break Ok(()),
            _=interrupt.recv()=>break Ok(()),
            _=browser.wait_closed()=>{
                // Only the idle, unambiguously fenced case may clear its
                // owner receipt after browser death. Active leases or an
                // in-flight claim/Action must not be silently discarded.
                if config.managed.is_some()&&gate.begin().is_ok()&&pool.held_count().await==0&&
                    registry.handle(json!({"op":"list"})).await.is_ok_and(|v|v["session_count"]==0){
                    idle_browser_loss=true;
                    break Ok(());
                }
                break Err("Chrome disconnected with unresolved runtime ownership".to_owned());
            },
            result=&mut scheduler=>{
                scheduler_result=Some(result);
                break Err("Rust queue scheduler stopped unexpectedly".into());
            },
            stream=async{match &fence{Some(f)=>f.accept().await,None=>std::future::pending().await}},if handlers.len()<64=>{
                if let Ok(stream)=stream{
                    handlers.spawn(async move{
                        let _=serve_connection(stream,|_|async{Ok(json!({"error":"WebHelm temporarily fenced for an exclusive Rust live test"}))}).await;
                    });
                }
            },
            stream=endpoint.accept(),if handlers.len()<64=>match stream{
                Ok(stream)=>{
                    let registry=registry.clone();
                    let service=service.clone();
                    let browser=browser.clone();
                    let borrowed=config.live.is_some();
                    let managed=config.managed.clone();
                    let release=config.repo.clone();
                    let gate=gate.clone();
                    let pool=pool.clone();
                    let upgrade_stop=upgrade_stop.clone();
                    let runtime_dir=config.runtime.dir.clone();
                    handlers.spawn(async move{
                        let _=serve_connection(stream,move |req|async move{
                            if parent.is_some_and(|pid|!supervisor::parent_alive(pid)){return Err("Managed supervisor exited; Core is draining".into());}
                            if !borrowed && let Some(result)=upgrade::handshake(&gate,&registry,&req,&upgrade_stop,
                                &runtime_dir,managed.as_ref().and_then(|m|m.chrome["pid"].as_u64()).unwrap_or_default() as u32).await{return result;}
                            let _admission=upgrade::admit(&gate,&req)?;
                            if req["op"]=="management-cli"{
                                return registry.management_cli(req,_admission.as_ref().ok_or("Missing admission")?).await;
                            }
                            if req["op"]=="ping"{
                                let mut v=registry.handle(req).await?;
                                v["upgrade_pending"]=json!(gate.paused());
                                v["queue_paused"]=json!(gate.paused());
                                if let Some(m)=&managed{
                                    v["implementation"]=json!("rust-production");
                                    v["release_root"]=json!(release);
                                    v["supervisor_pid"]=json!(parent);
                                    v["managed_chrome"]=m.chrome.clone();
                                    v["chrome_guard"]=m.health(&browser,&pool).await.unwrap_or_else(|error|json!({"status":"degraded","error":error}));
                                }
                                return Ok(v);
                            }
                            if req["op"]=="guard-check"&&let Some(m)=&managed{
                                return Ok(json!({"ok":true,"chrome_guard":m.health(&browser,&pool).await?}));
                            }
                            if borrowed && req["op"]=="live-test-design-probe"{
                                live_design::probe(&browser,&registry,req).await
                            }else if borrowed && req["op"]=="live-test-site-list"{
                                live_test::site_list(&browser).await
                            }else if borrowed && req["op"]=="live-test-keepalive-tick"{
                                let id=req["site_id"].as_str().ok_or("Missing test site")?;
                                let before=live_test::site_list(&browser).await?;
                                if !before.as_array().is_some_and(|a|a.iter().any(|s|s["id"]==id&&s["enabled"]==true&&s["paused"]!=true)){
                                    return Err("Site not registered or paused; no heartbeat run".into());
                                }
                                service.request("keepalive-tick",json!({"siteIds":[id]})).await
                            }else{services::handle(&service,&registry,req).await}
                        }).await;
                    });
                },
                Err(error)=>break Err(error.to_string())
            },
            result=handlers.join_next(),if !handlers.is_empty()=>{
                if let Some(Err(e))=result{eprintln!("Rust IPC handler failed: {e}");}
            }
        }
    };
    let _ = stop.send(true);
    let _ = control.await;
    while let Some(result) = handlers.join_next().await {
        if let Err(e) = result {
            eprintln!("Rust IPC handler failed: {e}");
        }
    }
    let queue_result = match scheduler_result {
        Some(r) => r,
        None => scheduler.await,
    }
    .map_err(|e| e.to_string())
    .and_then(|v| v);
    if let Some(task) = keepalive {
        let _ = task.await;
    }
    // A failed policy actor can still have issued browser callbacks.
    // Drain them before enumerating/releasing Sessions.
    let service_failed = queue_result.is_err() || service.is_closed();
    let failed_drain = if service_failed {
        Some(service.abort_and_drain().await)
    } else {
        None
    };
    // A Runtime restored through a previous handoff must be able to hand off
    // again on every subsequent upgrade. Old startup receipt is not relevant.
    let handoff_requested = *upgrade_rx.borrow()
        && config.managed.is_some()
        && config.runtime.dir.join("session-handoff.json").exists();
    let cleanup = if handoff_requested {
        match registry.handoff_stop_workers().await {
            Ok(count) => json!({"ok":true,"handoff_sessions":count}),
            Err(error) => json!({"ok":false,"error":error}),
        }
    } else {
        registry
            .handle(json!({"op":"stop-all"}))
            .await
            .unwrap_or_else(|error| json!({"ok":false,"error":error}))
    };
    let held = pool.held_count().await;
    if !handoff_requested {
        // An interrupted prepare may leave a receipt, but ordinary signal
        // shutdown returns its Tabs. Never replay such a stale handoff.
        let path = config.runtime.dir.join("session-handoff.json");
        if path.exists() {
            std::fs::remove_file(path).map_err(|e| e.to_string())?;
        }
    }
    let service_result = match failed_drain {
        Some(r) => r.and(Err("Policy service failed".into())),
        None => service.shutdown().await,
    };
    registry.detach_policy_service();
    let _ = registry.publish_heartbeat().await;
    connection.close().await;
    if let Some(chrome) = &mut chrome
        && chrome.try_wait().map_err(|e| e.to_string())?.is_none()
    {
        chrome.kill().await.map_err(|e| e.to_string())?;
    }
    drop(fence);
    println!(
        "{}",
        json!({"stopped":true,"cleanup":cleanup,"held_leases":held})
    );
    if cleanup["ok"] != true
        || (handoff_requested
            && held != cleanup["handoff_sessions"].as_u64().unwrap_or(u64::MAX) as usize)
        || (!handoff_requested && held != 0)
    {
        return Err("Isolated daemon shutdown retained unresolved leases".into());
    }
    queue_result?;
    service_result?;
    outcome?;
    if idle_browser_loss {
        let m = config.managed.as_ref().ok_or("Missing managed browser")?;
        m.confirm_browser_stopped().await?;
        // Do not clear the receipt during an unresolved engine switch.
        match std::fs::symlink_metadata(m.config.join("engine-switch.lock")) {
            Ok(_) => return Err("Chrome exited during unresolved engine switch".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        println!(
            "{}",
            json!({"idle_browser_loss":true,"clean_restart_allowed":true})
        );
    }
    if config.managed.is_some() {
        config.runtime.mark_managed_clean()?;
    }
    drop(endpoint);
    if config.managed.is_none() && config.live.is_none() {
        config.runtime.mark_clean()?;
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let result = if args.first().is_some_and(|a| a == "--supervise") {
        supervisor::run(args.into_iter().skip(1).collect()).await
    } else if args.first().is_some_and(|a| a == "--refresh-extension") {
        extension_upgrade::run(args.into_iter().skip(1).collect()).await
    } else {
        match config() {
            Ok(c) => run(c).await,
            Err(e) => Err(e),
        }
    };
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

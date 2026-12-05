//! Explicitly isolated development daemon. No production socket, profile,
//! queue directory, remote CDP endpoint or implicit fallback is supported.
use serde_json::json;
#[path = "support/runtime.rs"]
mod runtime;
use runtime::Runtime;
#[path = "support/live_design.rs"]
mod live_design;
#[path = "support/live_test.rs"]
mod live_test;
#[path = "support/supervisor.rs"]
mod supervisor;
#[path = "support/upgrade.rs"]
mod upgrade;
use live_test::LiveTest;
use std::os::unix::fs::DirBuilderExt;
use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};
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

struct Config {
    runtime: Runtime,
    repo: PathBuf,
    node: PathBuf,
    chrome: PathBuf,
    platforms: PathBuf,
    live: Option<LiveTest>,
}
fn config() -> Result<Config, String> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--isolated")) {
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
    let parent = runtime
        .parent()
        .ok_or("Missing runtime parent")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let name = runtime.file_name().ok_or("Invalid runtime name")?;
    let runtime = parent.join(name);
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        for p in [home.join(".local/webhelm"), home.join(".config/webhelm")] {
            let p = p.canonicalize().unwrap_or(p);
            if runtime.starts_with(p) {
                return Err("Production WebHelm directories are forbidden".into());
            }
        }
    }
    let repo = take("--repo-root")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let node = take("--node")?;
    let chrome = take("--chrome")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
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
        let p = p.canonicalize().map_err(|e| e.to_string())?;
        if !p.is_dir() {
            return Err("Platform root must be a directory".into());
        }
        p
    } else {
        runtime.join("platforms")
    };
    let runtime = Runtime::prepare_mode(runtime, platforms.clone(), resume, recover)?;
    Ok(Config {
        platforms,
        live,
        runtime,
        repo,
        node,
        chrome,
    })
}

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

async fn run(config: Config) -> Result<(), String> {
    let mut term = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    let mut interrupt = signal(SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let endpoint = IpcEndpoint::bind(
        &config.runtime.dir.join("session-node.sock"),
        &config.runtime.dir.join("session-node.lock"),
    )
    .map_err(|e| e.to_string())?;
    config.runtime.mark_running()?;
    let fence = match &config.live {
        Some(live) => Some(live.fence()?),
        None => None,
    };
    let (mut chrome, port) = match &config.live {
        Some(live) => (None, live.port),
        None => {
            let (chrome, port) = start_chrome(&config).await?;
            (Some(chrome), port)
        }
    };
    let mut connection = BrowserConnection::new(port);
    let browser = connection.get().await.map_err(|e| e.to_string())?;
    let extension = Arc::new(ExtensionRpc::new(browser.clone()));
    if config.live.is_none() {
        extension
            .load(&config.repo.join("runtime/extension"))
            .await?;
    }
    extension.wait_ready().await?;
    let pool = Arc::new(LeasePool::new(browser.clone(), extension));
    if config.runtime.recovered {
        pool.recover_isolated_leases().await?;
    }
    if config.live.is_some() {
        pool.capacity("WebHelm").await?;
    } else {
        pool.ensure_default().await?;
    }
    let registry = Arc::new(SessionRegistry::new(
        browser.clone(),
        pool.clone(),
        config.node.clone(),
        config
            .repo
            .join("runtime/action-worker/session-process.mjs"),
    ));
    let service_root = config.runtime.dir.join("services");
    let service = PolicyService::start(
        ServicePaths {
            node: &config.node,
            entry: &config.repo.join("runtime/service-worker/bridge.mjs"),
            runtime: &service_root,
            platforms: &config.platforms,
        },
        registry.clone(),
    )
    .await?;
    registry.attach_policy_service(&service);
    let (stop, rx) = watch::channel(false);
    let gate = webhelm_core::upgrade::UpgradeGate::new(Duration::from_secs(60));
    let (upgrade_stop, mut upgrade_rx) = watch::channel(false);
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
        tokio::spawn(registry.clone().run_control(rx))
    };
    println!(
        "{}",
        json!({"ready":true,"implementation":"rust-development","socket":config.runtime.dir.join("session-node.sock"),"chrome_pid":chrome.as_ref().and_then(|c|c.id()).or_else(||config.live.as_ref().map(|l|l.pid)),"borrowed_chrome":config.live.is_some(),"cdp_port":port,"generation":config.runtime.generation})
    );
    let mut handlers = JoinSet::new();
    let outcome = loop {
        tokio::select! {
            _=term.recv()=>break Ok(()),
            _=upgrade_rx.changed()=>break Ok(()),
            _=interrupt.recv()=>break Ok(()),
            _=browser.wait_closed()=>break Err("Isolated Chrome disconnected".to_owned()),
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
                    let gate=gate.clone();
                    let pool=pool.clone();
                    let upgrade_stop=upgrade_stop.clone();
                    handlers.spawn(async move{
                        let _=serve_connection(stream,move |req|async move{
                            if !borrowed && let Some(result)=upgrade::handshake(&gate,&registry,&pool,&req,&upgrade_stop).await{return result;}
                            let _admission=upgrade::admit(&gate,&req)?;
                            if req["op"]=="ping"{
                                let mut v=registry.handle(req).await?;
                                v["upgrade_pending"]=json!(gate.paused());
                                v["queue_paused"]=json!(gate.paused());
                                return Ok(v);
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
    let cleanup = registry
        .handle(json!({"op":"stop-all"}))
        .await
        .unwrap_or_else(|error| json!({"ok":false,"error":error}));
    let held = pool.held_count().await;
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
    if cleanup["ok"] != true || held != 0 {
        return Err("Isolated daemon shutdown retained unresolved leases".into());
    }
    queue_result?;
    service_result?;
    outcome?;
    drop(endpoint);
    if config.live.is_none() {
        config.runtime.mark_clean()?;
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let result = if args.first().is_some_and(|a| a == "--supervise") {
        supervisor::run(args.into_iter().skip(1).collect()).await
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

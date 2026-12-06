use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    process::Command,
    time::{sleep, timeout},
};
use webhelm_core::browser::{BrowserConnection, CdpClient};

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
async fn request(socket: &Path, value: Value) -> Result<Value, String> {
    let mut conn = UnixStream::connect(socket)
        .await
        .map_err(|e| e.to_string())?;
    conn.write_all(format!("{value}\n").as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(conn)
        .read_line(&mut line)
        .await
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&line).map_err(|e| e.to_string())
}
async fn call(socket: &Path, value: Value) -> Value {
    timeout(Duration::from_secs(35), request(socket, value))
        .await
        .expect("IPC timeout")
        .unwrap()
}
async fn eval(c: &CdpClient, page: &str, expression: &str) -> Value {
    let r = c
        .send(
            "Runtime.evaluate",
            json!({"expression":expression,"returnByValue":true,"awaitPromise":true}),
            Some(page),
        )
        .await
        .unwrap();
    assert!(r.get("exceptionDetails").is_none(), "{r}");
    r["result"]["value"].clone()
}
async fn ready_switch(c: &CdpClient, page: &str, wanted: bool) {
    timeout(Duration::from_secs(45),async {
        loop{
            if eval(c,page,&format!("(()=>{{const e=document.getElementById('help-improve-actions');return Boolean(e&&!e.disabled&&e.checked==={wanted});}})()")).await==true {break}
            sleep(Duration::from_millis(200)).await;
        }
    }).await.expect("Setup switch did not confirm persisted state");
}
#[tokio::test]
#[ignore = "requires local Chrome and Node; isolated profile, no external messages"]
async fn healagent_reuses_session_and_verifies_action() {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let scratch = Scratch(PathBuf::from(format!(
        "/tmp/wh-heal-{}-{nonce}",
        std::process::id()
    )));
    std::fs::create_dir(&scratch.0).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    let runtime = scratch.0.join("runtime");
    let socket = runtime.join("session-node.sock");
    let node = std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into());
    let chrome = std::env::var_os("WEBHELM_TEST_CHROME")
        .unwrap_or_else(|| "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into());
    let mut daemon = Command::new(env!("CARGO_BIN_EXE_webhelm-rust-dev"))
        .arg("--isolated")
        .arg("--runtime-dir")
        .arg(&runtime)
        .arg("--repo-root")
        .arg(&root)
        .arg("--node")
        .arg(&node)
        .arg("--chrome")
        .arg(&chrome)
        .arg("--platforms-root")
        .arg(root.join("crates/core/tests/fixtures/policy-platforms"))
        .env_remove("WEBHELM_HEALAGENT")
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    timeout(Duration::from_secs(25), async {
        loop {
            if let Ok(Ok(v)) = timeout(
                Duration::from_millis(400),
                request(&socket, json!({"op":"ping"})),
            )
            .await
            {
                assert_eq!(v["implementation"], "rust-development");
                break;
            }
            assert!(daemon.try_wait().unwrap().is_none());
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let start=call(&socket,json!({"op":"start","url":"data:text/html,<title>Heal fixture</title><body>fixture</body>","workspace":"WebHelm"})).await;
    let sid = start["session_id"].as_str().expect("session id");
    let target = &start["target_id"];
    let argv = json!([
        node.to_string_lossy(),
        root.join("crates/core/tests/fixtures/healagent-provider.mjs"),
        env!("CARGO_BIN_EXE_webhelm-cli")
    ]);
    let run = |config: Value, agent: Value| json!({"op":"platform-run","platform":"proof","action":"heal","session_id":sid,"config":config,"healagent":agent});
    let normal = call(
        &socket,
        run(
            json!({"normal":true,"message":"normal"}),
            json!(["/nonexistent/provider"]),
        ),
    )
    .await;
    assert_eq!(normal["result"]["ok"], true, "{normal}");
    assert!(normal["result"].get("healed").is_none());
    let disabled = call(&socket, run(json!({"message":"disabled"}), Value::Null)).await;
    assert_eq!(disabled["result"]["ok"], false, "{disabled}");
    assert!(
        disabled["result"]["error"]
            .as_str()
            .unwrap()
            .contains("Fixture recovery needed")
    );
    // Without opt-in recovery succeeds, but even an unsolicited proposal is discarded.
    let off = call(
        &socket,
        run(
            json!({"message":"default-off","improvement_off":true}),
            argv.clone(),
        ),
    )
    .await;
    assert_eq!(off["result"]["healed"], true, "{off}");
    assert!(!scratch.0.join("healagent-fixes").exists());
    let port: u16 = std::fs::read_to_string(runtime.join("chrome/DevToolsActivePort"))
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let c = BrowserConnection::new(port).get().await.unwrap();
    let created = c
        .send(
            "Target.createTarget",
            json!({"url":"chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/actions.html"}),
            None,
        )
        .await
        .unwrap();
    let advance_target = created["targetId"].as_str().unwrap();
    let attach = c
        .send(
            "Target.attachToTarget",
            json!({"targetId":advance_target,"flatten":true}),
            None,
        )
        .await
        .unwrap();
    let page = attach["sessionId"].as_str().unwrap();
    timeout(Duration::from_secs(15), async {
        loop {
            if eval(
                &c,
                page,
                "Boolean(document.getElementById('setup-tab')?.onclick)",
            )
            .await
                == true
            {
                break;
            }
            sleep(Duration::from_millis(150)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        eval(
            &c,
            page,
            "Array.from(document.querySelectorAll('.main-tabs [role=tab]'),e=>e.id)"
        )
        .await,
        json!(["actions-tab", "usage-tab", "setup-tab"])
    );
    eval(
        &c,
        page,
        "document.getElementById('setup-tab').click();true",
    )
    .await;
    ready_switch(&c, page, false).await;
    assert_eq!(
        eval(&c, page, "document.getElementById('setup-panel').hidden").await,
        false
    );
    assert_eq!(
        eval(&c, page, "document.querySelector('#setup-panel h1')===null").await,
        true
    );
    let config_file = scratch.0.join("settings.json");
    eval(&c,page,&format!("document.getElementById('global-healagent').value={};document.getElementById('save-healagent').click();true",json!(argv.to_string()))).await;
    ready_switch(&c, page, false).await;
    let saved: Value = serde_json::from_slice(&std::fs::read(&config_file).unwrap()).unwrap();
    assert_eq!(saved["healagent"], argv);
    let fallback = call(
        &socket,
        run(
            json!({"message":"global-provider","improvement_off":true}),
            Value::Null,
        ),
    )
    .await;
    assert_eq!(fallback["result"]["healed"], true, "{fallback}");
    assert_eq!(fallback["result"]["value"]["message"], "global-provider");
    assert!(!scratch.0.join("healagent-fixes").exists());
    // Explicit override still wins over the saved provider.
    let override_failure = call(
        &socket,
        run(json!({"message":"override"}), json!(["/no/such/healagent"])),
    )
    .await;
    assert_eq!(override_failure["result"]["ok"], false);
    assert!(
        override_failure["result"]["error"]
            .as_str()
            .unwrap()
            .contains("launch")
    );
    eval(&c,page,"document.getElementById('global-healagent').value='';document.getElementById('save-healagent').click();true").await;
    ready_switch(&c, page, false).await;
    let saved: Value = serde_json::from_slice(&std::fs::read(&config_file).unwrap()).unwrap();
    assert!(saved["healagent"].is_null());
    let cleared = call(&socket, run(json!({"message":"cleared"}), Value::Null)).await;
    assert!(
        cleared["result"]["error"]
            .as_str()
            .unwrap()
            .contains("Fixture recovery needed")
    );
    println!(
        "GLOBAL HEALAGENT PASS: UI save/readback, actual recovery, explicit override and clear"
    );
    eval(
        &c,
        page,
        "document.getElementById('help-improve-actions').click();true",
    )
    .await;
    ready_switch(&c, page, true).await;
    let config_file = scratch.0.join("settings.json");
    let config: Value = serde_json::from_slice(&std::fs::read(&config_file).unwrap()).unwrap();
    assert_eq!(config["helpImproveActions"], true);
    println!(
        "SETUP UI PASS: third/last tab, default off, switch persisted on via actual Extension RPC"
    );
    // Exercise actual native invocation flag, not just private service IPC.
    let cfg = scratch.0.join("input.json");
    std::fs::write(&cfg, json!({"message":"recovered via CLI"}).to_string()).unwrap();
    let cli = Command::new(env!("CARGO_BIN_EXE_webhelm-cli"))
        .args([
            "platform",
            "run",
            "proof",
            "heal",
            "--session-id",
            sid,
            "--config",
        ])
        .arg(&cfg)
        .arg("--healagent")
        .arg(argv.to_string())
        .env("WEBHELM_RUST_ONLY", "1")
        .env("WEBHELM_SOCKET", &socket)
        .stdin(Stdio::null())
        .output()
        .await
        .unwrap();
    assert!(
        cli.status.success(),
        "{} {}",
        String::from_utf8_lossy(&cli.stdout),
        String::from_utf8_lossy(&cli.stderr)
    );
    let healed: Value = serde_json::from_slice(&cli.stdout).unwrap();
    assert_eq!(healed["result"]["ok"], true, "{healed}");
    assert_eq!(healed["result"]["healed"], true, "{healed}");
    assert_eq!(
        healed["result"]["value"],
        json!({"status":"completed","message":"recovered via CLI"})
    );
    assert_eq!(healed["result"]["cleanup"]["caller_owned_session"], true);
    for (kind, expected) in [
        ("verify", "failed Action verify"),
        ("schema", "Unexpected Action output"),
        ("process", "exited"),
    ] {
        let failure = call(
            &socket,
            run(
                json!({"message":format!("failure-{kind}"),"fail":kind}),
                argv.clone(),
            ),
        )
        .await;
        assert_eq!(failure["result"]["ok"], false, "{failure}");
        assert!(
            failure["result"]["error"]
                .as_str()
                .unwrap()
                .contains(expected),
            "{failure}"
        );
    }
    let after = call(
        &socket,
        json!({"op":"exec","session_id":sid,"code":"await js('document.body.dataset.healed')"}),
    )
    .await;
    assert_eq!(after["ok"], true, "{after}");
    assert_eq!(&after["target_id"], target);
    assert_eq!(after["value"], "failure-schema");
    for kind in ["proposal-invalid", "proposal-missing"] {
        let result = call(
            &socket,
            run(json!({"message":kind,"fail":kind}), argv.clone()),
        )
        .await;
        assert_eq!(result["result"]["healed"], true, "{result}");
        if kind == "proposal-invalid" {
            assert!(
                result["result"]["stdout"]
                    .as_str()
                    .unwrap()
                    .contains("fix proposal was invalid")
            );
        }
    }
    let unauthorized = call(
        &socket,
        json!({"op":"exec","session_id":sid,"heal_token":"stale-token","code":"await title()"}),
    )
    .await;
    assert!(unauthorized["error"].as_str().unwrap().contains("reserved"));
    assert_eq!(
        call(&socket, json!({"op":"stop","session_id":sid})).await["returned_to_idle"],
        true
    );
    let auto=call(&socket,json!({"op":"platform-run","platform":"proof","action":"heal","auto_session":true,"url":"data:text/html,<body>auto</body>","config":{"message":"auto"},"healagent":argv})).await;
    assert_eq!(auto["result"]["healed"], true, "{auto}");
    assert_eq!(auto["result"]["cleanup"]["returned_to_idle"], true);
    assert_eq!(
        call(&socket, json!({"op":"list"})).await["session_count"],
        0
    );
    assert!(
        std::fs::read_dir(&runtime).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("healagent-")),
        "Provider context directories must be removed after both success and failure"
    );
    let fixes: Vec<Value> = std::fs::read_dir(scratch.0.join("healagent-fixes"))
        .unwrap()
        .map(|entry| {
            serde_json::from_slice(&std::fs::read(entry.unwrap().path()).unwrap()).unwrap()
        })
        .collect();
    assert_eq!(fixes.len(), 5);
    assert_eq!(
        fixes
            .iter()
            .filter(|f| f["recovery_verified"] == true)
            .count(),
        2
    );
    for fix in fixes {
        assert_eq!(fix["schema"], "webhelm.healagent.fix.v1");
        assert_eq!(fix["platform"], "proof");
        assert_eq!(fix["action"], "heal");
        assert_eq!(fix["status"], "proposed");
        assert_eq!(fix["source_sha256"].as_str().unwrap().len(), 64);
        assert!(fix["proposal"]["solution"].is_string());
        assert!(
            fix.get("input").is_none()
                && fix.get("logs").is_none()
                && fix.get("session_id").is_none()
        );
    }
    eval(
        &c,
        page,
        "document.getElementById('help-improve-actions').click();true",
    )
    .await;
    ready_switch(&c, page, false).await;
    let config: Value = serde_json::from_slice(&std::fs::read(&config_file).unwrap()).unwrap();
    assert_eq!(config["helpImproveActions"], false);
    let off=call(&socket,json!({"op":"platform-run","platform":"proof","action":"heal","auto_session":true,"url":"data:text/html,<body>off</body>","config":{"message":"opted-out","improvement_off":true},"healagent":argv})).await;
    assert_eq!(off["result"]["healed"], true, "{off}");
    assert_eq!(
        std::fs::read_dir(scratch.0.join("healagent-fixes"))
            .unwrap()
            .count(),
        5
    );
    c.send(
        "Target.closeTarget",
        json!({"targetId":advance_target}),
        None,
    )
    .await
    .unwrap();
    println!("SETUP OPT-OUT PASS: no new proposals, earlier records preserved");
    println!(
        "HEALAGENT CHROME PASS: native CLI, original Session/Tab, forbidden operations, independent verifier/schema rejection, caller and auto cleanup"
    );
    unsafe {
        libc::kill(daemon.id().unwrap() as i32, libc::SIGTERM);
    }
    assert!(
        timeout(Duration::from_secs(30), daemon.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
}

use super::ipc::{self, owned, request};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read},
    path::PathBuf,
};
fn get(args: &[String], i: usize) -> &str {
    args.get(i).map(String::as_str).unwrap_or("")
}
fn has(args: &[String], v: &str) -> bool {
    args.iter().any(|s| s == v)
}
fn option<'a>(args: &'a [String], v: &str) -> Option<&'a str> {
    args.iter()
        .position(|s| s == v)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
}
fn read_json(path: &str) -> Result<Value, String> {
    serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}
fn destination(args: &[String], required: bool) -> Result<Value, String> {
    if args.len() == 2 && !required {
        return Ok(json!({}));
    }
    if args.len() != 4 || get(args, 3).is_empty() || get(args, 3).starts_with("--") {
        return Err("Specify exactly one of --url URL or --file HTML_FILE".into());
    }
    match get(args, 2) {
        "--url" => Ok(json!({"url":args[3]})),
        "--file" => Ok(json!({"file":std::path::absolute(&args[3]).map_err(|e|e.to_string())?})),
        _ => Err("Specify exactly one of --url URL or --file HTML_FILE".into()),
    }
}
async fn session(args: &[String]) -> Result<(Value, i32), String> {
    let cmd = get(args, 1);
    let id = get(args, 2);
    if cmd == "start" {
        let mut p = destination(args, false)?;
        p["op"] = json!(if p.get("file").is_some() {
            "start-local-file"
        } else {
            "start"
        });
        p["workspace"] = json!("WebHelm");
        return Ok((request(p).await?, 0));
    }
    if cmd == "list" {
        let l = request(json!({"op":"list"})).await?;
        let sessions: Vec<_> = l["sessions"]
            .as_array()
            .ok_or("Invalid Session list")?
            .iter()
            .filter(|v| v["workspace"] == "WebHelm")
            .cloned()
            .collect();
        return Ok((
            json!({"session_count":sessions.len(),"sessions":sessions}),
            0,
        ));
    }
    if cmd == "stop" && has(args, "--all") {
        return Ok((
            request(json!({"op":"stop-workspace","workspace":"WebHelm"})).await?,
            0,
        ));
    }
    if !matches!(
        cmd,
        "heartbeat" | "stop" | "snapshot" | "tools" | "exec" | "ask-user" | "resume-user"
    ) {
        return Err(format!("unknown session command: {cmd}"));
    }
    owned(id).await?;
    if cmd == "ask-user" {
        if !matches!(args.len(), 5 | 7)
            || get(args, 3) != "--message"
            || (args.len() == 7 && get(args, 5) != "--resume-command")
        {
            return Err(
                "usage: webhelm session ask-user ID --message TEXT [--resume-command JSON_ARGV]"
                    .into(),
            );
        }
        let command: Value = if args.len() == 7 {
            serde_json::from_str(get(args, 6))
                .map_err(|_| "Resume command must be a JSON argv array")?
        } else {
            Value::Null
        };
        return Ok((
            request(
                json!({"op":cmd,"session_id":id,"message":get(args,4),"resume_command":command}),
            )
            .await?,
            0,
        ));
    }
    if cmd == "resume-user" {
        if args.len() != 5 || get(args, 3) != "--request-id" {
            return Err("usage: webhelm session resume-user ID --request-id REQUEST_ID".into());
        }
        return Ok((
            request(json!({"op":cmd,"session_id":id,"request_id":get(args,4)})).await?,
            0,
        ));
    }
    if matches!(cmd, "stop" | "heartbeat") {
        return Ok((request(json!({"op":cmd,"session_id":id})).await?, 0));
    }
    let code = match cmd {
        "snapshot" => {
            if args.len() != 3 {
                return Err("usage: webhelm session snapshot SESSION_ID".into());
            }
            "await helpers.snapshot()".into()
        }
        "tools" => {
            let ms = match args.len() {
                3 => 500,
                5 if get(args, 3) == "--discovery-ms" => get(args, 4)
                    .parse::<u32>()
                    .map_err(|_| "Invalid discovery timeout")?,
                _ => {
                    return Err(
                        "usage: webhelm session tools SESSION_ID [--discovery-ms MS]".into(),
                    );
                }
            };
            if ms > 5000 {
                return Err("--discovery-ms must be an integer from 0 to 5000".into());
            }
            format!("await helpers.webmcp.tools({})", json!({"discovery_ms":ms}))
        }
        _ => {
            if let Some(file) = option(args, "--code-file") {
                fs::read_to_string(file).map_err(|e| e.to_string())?
            } else {
                let mut s = String::new();
                io::stdin()
                    .read_to_string(&mut s)
                    .map_err(|e| e.to_string())?;
                s
            }
        }
    };
    let mut p = json!({"op":"exec","session_id":id,"code":code});
    if let Ok(token) = env::var("WEBHELM_HEALAGENT_TOKEN") {
        p["heal_token"] = json!(token);
    }
    let r = request(p).await?;
    if cmd == "exec" {
        let code = if r["ok"] == true { 0 } else { 1 };
        return Ok((r, code));
    }
    if r["ok"] != true {
        return Err(r["error"]
            .as_str()
            .unwrap_or("Session inspection failed")
            .into());
    }
    let mut result = json!({"session_id":id,"target_id":r["target_id"]});
    if cmd == "snapshot" {
        if !r["value"].is_string() {
            return Err("Session snapshot unavailable".into());
        }
        result["snapshot"] = r["value"].clone();
    } else {
        if !r["value"].is_array() {
            return Err("WebMCP discovery unavailable in this Session".into());
        }
        result["tools"] = r["value"].clone();
    }
    Ok((result, 0))
}
async fn platform(args: &[String]) -> Result<(Value, i32), String> {
    if get(args, 1) == "sync" {
        return Ok((
            request(json!({"op":"management-cli","command":"sync"})).await?,
            0,
        ));
    }
    if get(args, 1) != "run" || get(args, 2).is_empty() || get(args, 3).is_empty() {
        return Err("platform run requires PLATFORM ACTION".into());
    }
    let platform = get(args, 2);
    let action = get(args, 3);
    let config = match option(args, "--config") {
        Some(file) => read_json(file)?,
        None => json!({}),
    };
    if !config.is_object() {
        return Err("platform config must be a JSON object".into());
    }
    if has(args, "--mode") {
        return Err("--mode has been removed; use --session-id for direct execution or omit for a registered Queue".into());
    }
    let healagent_raw = option(args, "--healagent")
        .map(str::to_owned)
        .or_else(|| env::var("WEBHELM_HEALAGENT").ok());
    if has(args, "--healagent") && option(args, "--healagent").is_none() {
        return Err("--healagent requires JSON argv".into());
    }
    let healagent = healagent_raw
        .map(|raw| {
            serde_json::from_str::<Value>(&raw)
                .map_err(|_| "HealAgent command must be a JSON argv array")
        })
        .transpose()?;
    if let Some(ref argv) = healagent {
        if !argv.as_array().is_some_and(|a| {
            !a.is_empty()
                && a.len() <= 64
                && a.iter().all(|v| {
                    v.as_str()
                        .is_some_and(|s| !s.is_empty() && s.len() <= 8192 && !s.contains('\0'))
                })
        }) {
            return Err("HealAgent command must be a nonempty JSON argv array".into());
        }
    }
    let sid = option(args, "--session-id");
    let auto = has(args, "--auto-session");
    if sid.is_some() && auto {
        return Err("--session-id and --auto-session are mutually exclusive".into());
    }
    if let Some(id) = sid {
        owned(id).await?;
    }
    // Manifest interpretation/validation stays in the trusted policy service.
    let plan = request(
        json!({"op":"platform-cli-plan","platform":platform,"action":action,"config":config}),
    )
    .await?;
    if sid.is_none() && !auto {
        if healagent.is_some() {
            return Err("Per-call HealAgent requires --session-id or --auto-session; Queue uses daemon configuration".into());
        }
        let queue = plan["queue"].as_str().ok_or(
            "platform run requires --session-id; use --auto-session only for one-shot actions",
        )?;
        let mut config = config;
        if config["idempotency_key"].as_str().is_none_or(str::is_empty) {
            config["idempotency_key"] = plan["idempotency_key"].clone();
        }
        if config["mergeable"].is_null() {
            config["mergeable"] = json!(false);
        }
        let r = request(
            json!({"op":"queue-enqueue","platform":platform,"queue":queue,"config":config}),
        )
        .await?;
        if r["ok"] != true || r["queue_id"].is_null() {
            return Err("queue returned an invalid acceptance receipt".into());
        }
        return Ok((
            json!({"platform":platform,"action":action,"session_mode":"durable_queue","self_heal_capable":false,"result":{"ok":true,"status":"queued","queue_id":r["queue_id"],"group":r["group"],"state":r["state"],"queue":queue}}),
            0,
        ));
    }
    let mut p = json!({"op":"platform-run","platform":platform,"action":action,"config":config,"auto_session":auto,"workspace":"WebHelm"});
    if let Some(argv) = healagent {
        p["healagent"] = argv;
    }
    if let Some(id) = sid {
        p["session_id"] = json!(id);
    }
    if let Some(url) = option(args, "--url") {
        p["url"] = json!(url);
    }
    let mut r = request(p).await?;
    if r["result"]["ok"] == true
        && r["result"].get("value").is_some()
        && r["result"]["stdout"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
    {
        r["result"]["stdout"] = json!(r["result"]["value"].to_string());
    }
    let code = if r["result"]["ok"] == false { 1 } else { 0 };
    Ok((r, code))
}
async fn demo(args: &[String]) -> Result<Value, String> {
    let id = get(args, 1);
    let cmd = get(args, 2);
    let allowed: &[&str] = match cmd {
        "step" => &["--title"],
        "spotlight" | "annotate" => &["--ref", "--label", "--text"],
        "caption" | "say" => &["--text"],
        "cursor" | "highlight" => &["--ref", "--label"],
        "wait" => &["--ms"],
        "clear" | "pause" | "resume" | "status" => &[],
        "start_recording" => &["--output-dir", "--fps"],
        "stop_recording" => &["--output-dir", "--markcut"],
        _ => return Err(format!("unknown Demo command: {cmd}")),
    };
    let mut i = 3;
    let mut p = json!({"op":"demo","session_id":id,"command":cmd,"arguments":{},"render":!has(args,"--no-render"),"voice":!has(args,"--no-voice")});
    while i < args.len() {
        let flag = &args[i];
        if allowed.contains(&flag.as_str()) {
            i += 1;
            let v = get(args, i);
            if v.is_empty() || v.starts_with("--") {
                return Err(format!("{flag} requires a value"));
            }
            let value = if matches!(flag.as_str(), "--ms" | "--fps") {
                json!(v.parse::<f64>().map_err(|_| "Invalid numeric option")?)
            } else {
                json!(v)
            };
            match flag.as_str() {
                "--output-dir" => p["output_dir"] = value,
                "--markcut" => p["markcut"] = value,
                "--fps" => p["fps"] = value,
                _ => p["arguments"][&flag[2..]] = value,
            }
        } else if cmd != "stop_recording"
            || !matches!(flag.as_str(), "--render" | "--no-render" | "--no-voice")
        {
            return Err(format!("unsupported {cmd} option: {flag}"));
        }
        i += 1;
    }
    if has(args, "--render") && has(args, "--no-render") {
        return Err("Choose --render or --no-render, not both".into());
    }
    owned(id).await?;
    request(p).await
}
pub async fn run(args: &[String], daemon: Value) -> Result<(Value, i32), String> {
    let group = get(args, 0);
    let cmd = get(args, 1);
    let result=match group{
 "session"=>return session(args).await,
 "platform"=>return platform(args).await,
 "ensure"=>{let mut r=request(json!({"op":"guard-check"})).await?;r["implementation"]=daemon["implementation"].clone();r["daemon_pid"]=daemon["pid"].clone();r},
 "status"=>{let home=ipc::home()?;let link=home.join(".local/share/webhelm/runtime-current");let installed=read_json(&link.join("package.json").to_string_lossy()).ok().map(|v|v["version"].clone()).unwrap_or(Value::Null);
 let root=super::bin_dir()?.parent().ok_or("Missing release root")?.join("runtime");
 let platform_dir=env::var_os("WEBHELM_PLATFORM_DIR").map(PathBuf::from).unwrap_or(home.join(".local/webhelm/platforms"));
 let admin=env::var_os("WEBHELM_ADMIN_HELPER").map(PathBuf::from).unwrap_or_else(||{let p=home.join(".agents/skills/webhelm/scripts/admin.mjs");if p.exists(){p}else{root.join("admin.mjs")}});
 json!({"version":daemon["version"],"implementation":daemon["implementation"],"release_root":daemon["release_root"],"supervisor_pid":daemon["supervisor_pid"],"installed_version":installed,"auto_update_installed":home.join("Library/LaunchAgents/com.lalalic.webhelm.runtime-update.plist").exists(),"source_mode":env::var("WEBHELM_SOURCE_MODE").as_deref()==Ok("1"),"platform_dir":platform_dir,"root":root,"cli":env::current_exe().map_err(|e|e.to_string())?,"admin_helper":admin,"managed_chrome":daemon["managed_chrome"],"chrome_guard":daemon["chrome_guard"],"daemon":{"running":true,"pid":daemon["pid"],"session_count":daemon["session_count"],"queue_paused":daemon["queue_paused"],"socket":ipc::socket()?}})},
 "restart-state"=>request(json!({"op":"restart-state"})).await?,
 "capacity"=>request(json!({"op":"capacity","workspace":"WebHelm"})).await?,
 "stats"=>{if args.len()!=2||!matches!(cmd,"status"|"enable"|"disable"){return Err("stats status | enable | disable".into());}request(if cmd=="status"{json!({"op":"stats-status"})}else{json!({"op":"stats-settings","enabled":cmd=="enable"})}).await?},
 "credits"=>request(match cmd{"status"|"history"=>json!({"op":"credits-status"}),"topup"=>json!({"op":"credits-topup","cents":get(args,2).parse::<i64>().map_err(|_|"Invalid cents")?}),"refresh"=>json!({"op":"credits-refresh"}),"import"=>json!({"op":"credits-import","receipt":read_json(get(args,2))?}),_=>return Err("credits status | topup CENTS | refresh | import RECEIPT.json".into())}).await?,
 "pack"=>{let p=if has(args,"--all"){if cmd!="install"||args.len()!=3||get(args,2)!="--all"{return Err("--all is supported only by webhelm pack install --all".into());}json!({"op":"management-cli","command":"install-all"})}
 else{if !matches!(cmd,"install"|"install-public"|"rollback")||get(args,2).is_empty()||get(args,3).is_empty(){return Err("pack install/rollback requires SLUG VERSION".into());}json!({"op":"management-cli","command":cmd,"slug":args[2],"version":args[3]})};request(p).await?},
 "design"=>{let p=match cmd{"status"=>json!({"op":"design-status"}),"start"=>{let mut p=destination(args,true)?;p["op"]=json!(if p.get("file").is_some(){"design-start-local-file"}else{"design-start"});p},"attach"|"stop"=>{owned(get(args,2)).await?;json!({"op":format!("design-{cmd}"),"session_id":get(args,2)})},_=>return Err(format!("unknown design command: {cmd}"))};request(p).await?},
 "demo"=>demo(args).await?,
 "chatgpt" if cmd=="identify"=>{let id=get(args,2);if args.len()!=3||!(16..=128).contains(&id.len())||!id.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'_'|b'-')){return Err("usage: webhelm chatgpt identify MARKER (unique 16–128 characters)".into());}
 let r=request(json!({"op":"platform-run","platform":"chatgpt","action":"identify","config":{"id":id},"auto_session":true,"url":"https://chatgpt.com/","workspace":"WebHelm"})).await?;
 if r["result"]["ok"]!=true{return Err(r["result"]["error"].as_str().unwrap_or("ChatGPT identification failed").into());}
 if !r["result"]["cleanup"]["release_error"].is_null(){return Err("ChatGPT identity session release failed".into());}
 let v=r["result"]["value"].clone();let code=if v["status"]=="identified"{0}else{1};return Ok((v,code));},
 _=>return Err(format!("unknown command: {}",args.join(" ")))
 };
    Ok((result, 0))
}

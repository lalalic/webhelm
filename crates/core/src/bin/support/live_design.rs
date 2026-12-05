//! Borrowed-browser diagnostic only. Own the companion tab we create;
//! never select, navigate, or close an existing user's conversation.
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{sleep, timeout};
use webhelm_core::{browser::CdpClient, session::registry::SessionRegistry};

const EXTENSION: &str = "chrome-extension://kkkpgmhpoeceojalkpfdidffdfnlgdog/";
async fn send(
    browser: &CdpClient,
    method: &str,
    args: Value,
    attachment: Option<&str>,
) -> Result<Value, String> {
    browser
        .send(method, args, attachment)
        .await
        .map_err(|e| e.to_string())
}
// This private diagnostic is available only on a borrowed-browser test
// socket. No user Action can access the privileged Extension attachment.
pub(super) async fn extension_eval(
    browser: &CdpClient,
    expression: String,
) -> Result<Value, String> {
    let targets = send(browser, "Target.getTargets", json!({}), None).await?;
    let worker = targets["targetInfos"]
        .as_array()
        .and_then(|a| {
            a.iter().find(|t| {
                t["type"] == "service_worker"
                    && t["url"].as_str().is_some_and(|u| u.starts_with(EXTENSION))
            })
        })
        .ok_or("Extension worker unavailable")?;
    let attached = send(
        browser,
        "Target.attachToTarget",
        json!({"targetId":worker["targetId"],"flatten":true}),
        None,
    )
    .await?;
    let id = attached["sessionId"]
        .as_str()
        .ok_or("Missing diagnostic attachment")?;
    let result = send(
        browser,
        "Runtime.evaluate",
        json!({"expression":expression,"awaitPromise":true,"returnByValue":true}),
        Some(id),
    )
    .await;
    let _ = send(
        browser,
        "Target.detachFromTarget",
        json!({"sessionId":id}),
        None,
    )
    .await;
    let value = result?;
    if value.get("exceptionDetails").is_some() {
        return Err(value["exceptionDetails"]["exception"]["description"]
            .as_str()
            .unwrap_or("Extension diagnostic failed")
            .into());
    }
    Ok(value["result"]["value"].clone())
}
async fn active_companion(browser: &CdpClient, url: &str, tab: u64) -> Result<Value, String> {
    let v=extension_eval(browser,"(async()=>{const w=await chrome.windows.getLastFocused({windowTypes:['normal']});const [t]=await chrome.tabs.query({windowId:w.id,active:true});return t?{id:t.id,url:t.url,groupId:t.groupId,pinned:t.pinned,splitViewId:t.splitViewId??-1}:null})()".into()).await?;
    if v["url"] != url
        || v["id"] != tab
        || v["pinned"] != false
        || v["groupId"] != -1
        || v["splitViewId"] != -1
    {
        return Err(format!(
            "Dedicated companion not ready (matching_url={},matching_id={},group={:?},pinned={:?},split={:?}); refusing pairing",
            v["url"] == url,
            v["id"] == tab,
            v["groupId"],
            v["pinned"],
            v["splitViewId"]
        ));
    }
    Ok(v)
}
pub async fn probe(
    browser: &CdpClient,
    registry: &SessionRegistry,
    req: Value,
) -> Result<Value, String> {
    let url = req["thread_url"]
        .as_str()
        .ok_or("Missing dedicated thread URL")?;
    let thread = url
        .strip_prefix("https://chatgpt.com/c/")
        .ok_or("Expected a dedicated ChatGPT test thread")?;
    if thread.is_empty()
        || thread.len() > 128
        || !thread
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("Invalid dedicated thread URL".into());
    }
    let sid = req["session_id"]
        .as_str()
        .ok_or("Missing diagnostic Session")?;
    let targets = send(browser, "Target.getTargets", json!({}), None).await?;
    if targets["targetInfos"]
        .as_array()
        .is_some_and(|a| a.iter().any(|t| t["url"] == url))
    {
        return Err("Test thread already open; refusing to reuse a user tab".into());
    }
    // Chrome's native tabs API reliably creates a real foreground tab in
    // a normal window. CDP Target.activateTarget may not select that tab.
    let created=extension_eval(browser,format!("(async()=>{{const w=await chrome.windows.getLastFocused({{windowTypes:['normal']}});const t=await chrome.tabs.create({{windowId:w.id,url:{},active:true}});return {{id:t.id,windowId:t.windowId}}}})()",json!(url))).await?;
    let tab = created["id"].as_u64().ok_or("Missing owned test tab")?;
    let result=async{
        timeout(Duration::from_secs(20),async{
            loop{
                let info=extension_eval(browser,format!("(async()=>{{const t=await chrome.tabs.get({tab});return {{url:t.url,status:t.status}}}})()")).await?;
                if info["url"]==url&&info["status"]=="complete"{return Ok::<(),String>(());}
                sleep(Duration::from_millis(200)).await;
            }
        }).await.map_err(|_|"Dedicated thread navigation timed out")??;
        extension_eval(browser,format!("(async()=>{{const t=await chrome.tabs.get({tab});if(t.url!=={})throw Error('Test tab URL changed');if(t.groupId>=0)await chrome.tabs.ungroup([{tab}]);await chrome.tabs.update({tab},{{active:true}});await chrome.windows.update(t.windowId,{{focused:true}});return true}})()",json!(url))).await?;
        sleep(Duration::from_millis(300)).await;
        let companion=active_companion(browser,url,tab).await?;
        let split=registry.handle(json!({"op":"design-attach","session_id":sid})).await?;
        let verified=async{
            if split["split"]["chatTabId"]!=companion["id"]||split["split"]["active"]!=true{
                return Err("Native Split View paired unexpected companion".to_owned());
            }
            let status=registry.handle(json!({"op":"design-status"})).await?;
            if !status["sessions"].as_array().is_some_and(|v|v.iter().any(|x|x["session_id"]==sid)){
                return Err("Design status missing active Session".into());
            }
            let execution=registry.handle(json!({"op":"exec","session_id":sid,"code":"await wait_for_load();\nawait title()"})).await?;
            if execution["ok"]!=true||execution["value"]!="Rust Live Relative JS"{return Err("Agent execution in Split View failed".into());}
            Ok(json!({"split":split["split"],"agent_title":execution["value"]}))
        }.await;
        let stopped=registry.handle(json!({"op":"design-stop","session_id":sid})).await?;
        if stopped["session_stopped"]!=false{return Err("Design detach unexpectedly stopped caller-owned Session".into());}
        let info=extension_eval(browser,format!("(async()=>{{const t=await chrome.tabs.get({tab});return {{url:t.url,id:t.id,groupId:t.groupId,splitViewId:t.splitViewId??-1}}}})()")).await?;
        if info["url"]!=url||info["id"]!=tab||info["groupId"]!=-1||info["splitViewId"]!=-1{return Err("Design detach did not restore the dedicated companion".into());}
        verified
    }.await;
    // If attach failed after a partial Extension mutation, release through
    // the regular Session lifecycle before closing our own companion tab.
    if result.is_err() {
        let _ = registry.handle(json!({"op":"stop","session_id":sid})).await;
    }
    let closed = extension_eval(
        browser,
        format!("(async()=>{{await chrome.tabs.remove({tab});return true}})()"),
    )
    .await?;
    if closed != true {
        return Err("Could not close dedicated test companion".into());
    }
    result
}

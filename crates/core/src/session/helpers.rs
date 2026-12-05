use super::{diagnostics::Diagnostics, lease::Lease};
use crate::{
    browser::CdpClient,
    worker::{HelperBroker, HelperFuture},
};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::time::{Instant, sleep};
use webhelm_protocol::undefined;

#[derive(Clone)]
pub struct BrowserBroker {
    pub(super) browser: CdpClient,
    pub(super) lease: Lease,
    revoked: Arc<AtomicBool>,
    active: Arc<AtomicBool>,
    init_scripts: Arc<std::sync::Mutex<Vec<String>>>,
    diagnostics: Diagnostics,
    session_id: String,
    generation: Arc<std::sync::atomic::AtomicU64>,
    pub(super) webmcp_gate: Arc<tokio::sync::Mutex<()>>,
}

impl BrowserBroker {
    pub fn new(browser: CdpClient, lease: Lease, session_id: String) -> Self {
        let diagnostics =
            Diagnostics::start(&browser, lease.attachment.clone(), lease.target_id.clone());
        Self {
            browser,
            lease,
            revoked: Arc::new(AtomicBool::new(false)),
            active: Arc::new(AtomicBool::new(true)),
            init_scripts: Arc::new(std::sync::Mutex::new(Vec::new())),
            diagnostics,
            session_id,
            generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            webmcp_gate: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
    pub fn names() -> Vec<String> {
        [
            "js",
            "goto_url",
            "page_info",
            "current_url",
            "title",
            "wait_for_load",
            "wait_for_element",
            "click",
            "fill_input",
            "type_text",
            "current_tab",
            "wait",
            "sleep",
            "capture_screenshot",
            "events",
            "press_key",
            "snapshot",
            "upload_file",
            "wait_for_response",
            "add_init_script",
            "list_frames",
            "js_in_frame",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect()
    }
    pub fn revoke(&self) {
        self.revoked.store(true, Ordering::Release);
        self.diagnostics.stop();
    }
    pub(super) fn set_active(&self, active: bool) {
        self.active.store(active, Ordering::Release);
    }
    pub(super) fn check_current(&self) -> Result<(), String> {
        self.check()?;
        if self.active.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err("Session target changed".into())
        }
    }
    pub(super) fn check(&self) -> Result<(), String> {
        if self.revoked.load(Ordering::Acquire) || self.browser.is_closed() {
            Err("Session capability expired".into())
        } else {
            Ok(())
        }
    }
    pub(super) async fn cdp(&self, method: &str, params: Value) -> Result<Value, String> {
        self.check()?;
        let r = self
            .browser
            .send(method, params, Some(&self.lease.attachment))
            .await
            .map_err(|e| e.to_string())?;
        self.check()?;
        Ok(r)
    }
    pub(super) fn snapshot_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }
    pub(super) async fn evaluate(&self, expression: &str) -> Result<Value, String> {
        let r=self.cdp("Runtime.evaluate",json!({"expression":expression,"returnByValue":true,"awaitPromise":true,"userGesture":true})).await?;
        if let Some(e) = r.get("exceptionDetails") {
            return Err(e["exception"]["description"]
                .as_str()
                .or(e["text"].as_str())
                .unwrap_or("Browser evaluation failed")
                .into());
        }
        Ok(r["result"].get("value").cloned().unwrap_or_else(undefined))
    }
    async fn page_info(&self) -> Result<Value, String> {
        self.evaluate("({url:location.href,title:document.title,readyState:document.readyState})")
            .await
    }
    async fn wait_load(&self, ms: u64) -> Result<Value, String> {
        let end = Instant::now() + Duration::from_millis(ms.min(60000));
        while Instant::now() < end {
            self.check()?;
            if self
                .evaluate("document.readyState")
                .await
                .is_ok_and(|v| v == "complete")
            {
                return Ok(json!(true));
            }
            sleep(Duration::from_millis(100)).await;
        }
        Err("page load timed out".into())
    }
    async fn wait_element(
        &self,
        selector: &str,
        seconds: u64,
        visible: bool,
    ) -> Result<bool, String> {
        let end = Instant::now() + Duration::from_secs(seconds.min(60));
        let expr = format!(
            "(()=>{{const e=document.querySelector({});if(!e)return false;if(!{})return true;const r=e.getBoundingClientRect();return r.width>0&&r.height>0}})()",
            json!(selector),
            visible
        );
        while Instant::now() < end {
            self.check()?;
            if self.evaluate(&expr).await.is_ok_and(|v| v == true) {
                return Ok(true);
            }
            sleep(Duration::from_millis(100)).await;
        }
        Ok(false)
    }
    async fn invoke(&self, name: &str, args: Vec<Value>) -> Result<Value, String> {
        self.check()?;
        let a = args.first().cloned().unwrap_or_else(undefined);
        let b = args.get(1).cloned().unwrap_or_else(undefined);
        let string = |v: &Value| {
            v.as_str()
                .map(str::to_owned)
                .ok_or_else(|| "Expected string argument".to_owned())
        };
        match name {
            "js" => self.evaluate(&string(&a)?).await,
            "goto_url" => {
                let nav = self
                    .cdp("Page.navigate", json!({"url":string(&a)?}))
                    .await?;
                if let Some(error) = nav["errorText"].as_str() {
                    return Err(error.to_owned());
                }
                if b["wait"].as_bool().unwrap_or(true) {
                    self.wait_load(15000).await?;
                }
                self.page_info().await
            }
            "page_info" => self.page_info().await,
            "current_url" => Ok(self.page_info().await?["url"].clone()),
            "title" => Ok(self.page_info().await?["title"].clone()),
            "wait_for_load" => self.wait_load(a.as_u64().unwrap_or(15000)).await,
            "wait_for_element" => Ok(json!(
                self.wait_element(
                    &string(&a)?,
                    b.as_u64().or(b["timeout"].as_u64()).unwrap_or(10),
                    b["visible"].as_bool().unwrap_or(false)
                )
                .await?
            )),
            "click" | "fill_input" => {
                let selector = string(&a)?;
                if !self.wait_element(&selector, 10, false).await? {
                    return Err(format!("element not found: {selector}"));
                }
                let expr = if name == "click" {
                    format!(
                        "(()=>{{document.querySelector({}).click();return true}})()",
                        json!(selector)
                    )
                } else {
                    let text = string(&b)?;
                    format!(
                        "(()=>{{const e=document.querySelector({});const text={};const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,text);else e.textContent=text;e.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:text}}));e.dispatchEvent(new Event('change',{{bubbles:true}}));return true}})()",
                        json!(selector),
                        json!(text)
                    )
                };
                self.evaluate(&expr).await
            }
            "type_text" => {
                self.cdp("Input.insertText", json!({"text":string(&a)?}))
                    .await
            }
            "press_key" => {
                let key = string(&a)?;
                let code = match key.as_str() {
                    "Escape" => 27,
                    "ArrowLeft" => 37,
                    "ArrowUp" => 38,
                    "ArrowRight" => 39,
                    "ArrowDown" => 40,
                    "Enter" => 13,
                    "Tab" => 9,
                    "Backspace" => 8,
                    "Delete" => 46,
                    _ => return Err("unsupported key".into()),
                };
                for kind in ["keyDown", "keyUp"] {
                    self.cdp(
                        "Input.dispatchKeyEvent",
                        json!({"key":key,"code":key,"windowsVirtualKeyCode":code,"type":kind}),
                    )
                    .await?;
                }
                Ok(undefined())
            }
            "snapshot" => {
                let generation = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
                let expr = format!(
                    r#"(()=>{{let n=0;const generation={},sessionId={};const xs=[...document.querySelectorAll('button,a,input,textarea,select,[role],[tabindex]')].filter(e=>{{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width&&r.height&&s.visibility!=='hidden'&&s.display!=='none'}});return xs.map(e=>{{const id='d'+sessionId+'-'+generation+'-e'+(++n);e.setAttribute('data-ref',id);const role=e.getAttribute('role')||({{BUTTON:'button',A:'link',INPUT:'textbox',TEXTAREA:'textbox',SELECT:'combobox'}}[e.tagName]||e.tagName.toLowerCase());const name=e.getAttribute('aria-label')||e.innerText||e.value||e.placeholder||'';return '- '+role+' '+JSON.stringify(name.trim().slice(0,100))+' [ref='+id+']'}}).join('\n')}})()"#,
                    generation,
                    json!(self.session_id)
                );
                self.evaluate(&expr).await
            }
            "current_tab" => {
                let r = self
                    .browser
                    .send(
                        "Target.getTargetInfo",
                        json!({"targetId":self.lease.target_id}),
                        None,
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                self.check()?;
                Ok(r["targetInfo"].clone())
            }
            "wait" | "sleep" => {
                let n = a.as_f64().ok_or("Invalid delay")?;
                if !n.is_finite() || n < 0.0 {
                    return Err("Invalid delay".into());
                }
                sleep(Duration::from_secs_f64(
                    (if name == "wait" { n } else { n / 1000.0 }).min(60.0),
                ))
                .await;
                Ok(undefined())
            }
            "add_init_script" => self.add_init_script(&string(&a)?).await,
            "list_frames" => self.list_frames().await,
            "js_in_frame" => self.js_in_frame(&string(&a)?, &string(&b)?).await,
            "capture_screenshot" => self.screenshot(&a).await,
            "upload_file" => self.upload(args).await,
            "wait_for_response" => self.observe_response(&a).await,
            "webmcp.tools" | "webmcp.tool" => self.webmcp(name, args).await,
            _ => Err(format!("Helper not yet migrated: {name}")),
        }
    }
}
impl HelperBroker for BrowserBroker {
    fn call(&self, name: String, args: Vec<Value>) -> HelperFuture {
        let broker = self.clone();
        Box::pin(async move { broker.invoke(&name, args).await })
    }
    fn synchronous(&self, name: &str, _args: &[Value]) -> Result<Value, String> {
        self.check()?;
        match name {
            "target_id" | "targetId" => Ok(json!(self.lease.target_id)),
            "events" => self.diagnostics.take(),
            _ => Err("Unknown synchronous helper".into()),
        }
    }
}

impl BrowserBroker {
    pub(super) async fn add_init_script(&self, source: &str) -> Result<Value, String> {
        self.check()?;
        let r = self
            .browser
            .send(
                "Page.addScriptToEvaluateOnNewDocument",
                json!({"source":source}),
                Some(&self.lease.attachment),
            )
            .await
            .map_err(|e| e.to_string())?;
        let id = r["identifier"]
            .as_str()
            .ok_or("init script registration not confirmed")?;
        self.init_scripts.lock().unwrap().push(id.into());
        self.check()?;
        Ok(json!({"registered":true}))
    }
    pub(super) async fn cleanup_init_scripts(&self) -> Result<(), String> {
        loop {
            let id = self.init_scripts.lock().unwrap().last().cloned();
            let Some(id) = id else {
                return Ok(());
            };
            self.browser
                .send(
                    "Page.removeScriptToEvaluateOnNewDocument",
                    json!({"identifier":id}),
                    Some(&self.lease.attachment),
                )
                .await
                .map_err(|e| e.to_string())?;
            self.init_scripts.lock().unwrap().pop();
        }
    }
    async fn list_frames(&self) -> Result<Value, String> {
        let r = self.cdp("Page.getFrameTree", json!({})).await?;
        fn visit(tree: &Value, out: &mut Vec<Value>) {
            if let Some(frame) = tree.get("frame") {
                out.push(json!({"id":frame["id"],"url":frame["url"]}));
            }
            if let Some(children) = tree["childFrames"].as_array() {
                for child in children {
                    visit(child, out);
                }
            }
        }
        let mut frames = Vec::new();
        visit(&r["frameTree"], &mut frames);
        Ok(json!(frames))
    }
    async fn js_in_frame(&self, frame: &str, expression: &str) -> Result<Value, String> {
        if !self
            .list_frames()
            .await?
            .as_array()
            .is_some_and(|frames| frames.iter().any(|f| f["id"] == frame))
        {
            return Err("frame outside active Session target".into());
        }
        self.check_current()?;
        let world = self
            .cdp(
                "Page.createIsolatedWorld",
                json!({"frameId":frame,"worldName":"webhelm-frame"}),
            )
            .await?;
        let r=self.cdp("Runtime.evaluate",json!({"expression":expression,"contextId":world["executionContextId"],"returnByValue":true,"awaitPromise":true})).await?;
        if let Some(e) = r.get("exceptionDetails") {
            return Err(e["text"]
                .as_str()
                .unwrap_or("frame evaluation failed")
                .into());
        }
        Ok(r["result"].get("value").cloned().unwrap_or_else(undefined))
    }
}

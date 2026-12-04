//! One-shot native WebMCP on the current owned attachment.
use super::helpers::BrowserBroker;
use crate::browser::{CdpError, CdpEvent};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::{
    sync::broadcast,
    time::{Instant, timeout},
};
use webhelm_protocol::undefined;

const MAX_OUTPUT: usize = 1024 * 1024;

struct Events {
    rx: broadcast::Receiver<CdpEvent>,
    attachment: String,
    frame: String,
    tools: Vec<Value>,
    responses: HashMap<String, Value>,
    invalidated: bool,
}
impl Events {
    fn accept(&mut self, e: CdpEvent) {
        if e.session_id.as_deref() != Some(&self.attachment) {
            return;
        }
        let p = e.params;
        match e.method.as_str() {
            "Page.frameNavigated" if p["frame"]["id"] == self.frame => self.invalidated = true,
            "Page.navigatedWithinDocument" if p["frameId"] == self.frame => self.invalidated = true,
            "WebMCP.toolsAdded" => {
                if let Some(tools) = p["tools"].as_array() {
                    for t in tools {
                        if t["frameId"] != self.frame || !t["name"].is_string() {
                            continue;
                        }
                        if let Some(old) =
                            self.tools.iter_mut().find(|old| old["name"] == t["name"])
                        {
                            *old = t.clone();
                        } else if self.tools.len() < 512 {
                            self.tools.push(t.clone());
                        } else {
                            self.invalidated = true;
                            return;
                        }
                    }
                }
            }
            "WebMCP.toolsRemoved" => {
                if let Some(tools) = p["tools"].as_array() {
                    for t in tools {
                        if t["frameId"] == self.frame {
                            self.tools.retain(|old| old["name"] != t["name"]);
                        }
                    }
                }
            }
            "WebMCP.toolResponded" => {
                if self.responses.len() < 64
                    && let Some(id) = p["invocationId"].as_str()
                {
                    self.responses.insert(id.into(), p);
                }
            }
            _ => {}
        }
    }
    async fn until(
        &mut self,
        broker: &BrowserBroker,
        ms: u64,
        ready: impl Fn(&Self) -> bool,
    ) -> bool {
        let deadline = Instant::now() + Duration::from_millis(ms);
        loop {
            if self.invalidated || broker.check_current().is_err() {
                return false;
            }
            if ready(self) {
                return true;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return true;
            }
            match timeout(left.min(Duration::from_millis(50)), self.rx.recv()).await {
                Ok(Ok(e)) => self.accept(e),
                Ok(Err(_)) => return false,
                Err(_) => {}
            }
        }
    }
}
fn option_ms(options: &Value, key: &str, default: u64, min: u64, max: u64) -> Result<u64, String> {
    let n = match options.get(key) {
        None => default,
        Some(v) if *v == undefined() => default,
        Some(v) => v.as_u64().ok_or("invalid WebMCP options")?,
    };
    if !(min..=max).contains(&n) {
        return Err("invalid WebMCP options".into());
    }
    Ok(n)
}
fn bounded(v: Value) -> Value {
    if serde_json::to_vec(&v).is_ok_and(|b| b.len() <= MAX_OUTPUT) {
        v
    } else {
        Value::Null
    }
}
impl BrowserBroker {
    pub(super) async fn webmcp(&self, name: &str, args: Vec<Value>) -> Result<Value, String> {
        let list = name == "webmcp.tools";
        let options = args
            .get(if list { 0 } else { 2 })
            .cloned()
            .unwrap_or_else(|| json!({}));
        if !options.is_object() {
            return Err("invalid WebMCP options".into());
        }
        let discovery = option_ms(&options, "discovery_ms", 500, 0, 5000)?;
        let invocation_timeout = option_ms(&options, "timeout_ms", 3000, 1, 30000)?;
        let tool = if list {
            None
        } else {
            Some(
                args.first()
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .ok_or("invalid WebMCP tool name")?,
            )
        };
        let input = args.get(1).cloned().unwrap_or_else(|| json!({}));
        if !list && !input.is_object() {
            return Err("invalid WebMCP input".into());
        }
        let _lock = self.webmcp_gate.lock().await;
        if self.check_current().is_err() {
            return Ok(Value::Null);
        }
        let mut rx = self.browser.subscribe();
        let frame = match self.cdp("Page.getFrameTree", json!({})).await {
            Ok(v) => match v["frameTree"]["frame"]["id"].as_str() {
                Some(s) => s.to_owned(),
                None => return Ok(Value::Null),
            },
            Err(_) => return Ok(Value::Null),
        };
        // Subscribe before enabling the domain. Clear events from earlier requests.
        while rx.try_recv().is_ok() {}
        let mut events = Events {
            rx,
            attachment: self.lease.attachment.clone(),
            frame,
            tools: Vec::new(),
            responses: HashMap::new(),
            invalidated: false,
        };
        let enabled = self
            .browser
            .send("WebMCP.enable", json!({}), Some(&self.lease.attachment))
            .await;
        if let Err(e) = enabled {
            if matches!(e, CdpError::Remote { code: -32601, .. }) && self.check_current().is_ok() {
                return Ok(if list { json!([]) } else { Value::Null });
            }
            // An uncertain enable is cleaned up even when ownership was revoked.
            let _ = self
                .browser
                .send("WebMCP.disable", json!({}), Some(&self.lease.attachment))
                .await;
            return Ok(Value::Null);
        }
        let mut invocation = None;
        let mut settled = false;
        let result = async {
            if !events
                .until(self, discovery, |e| {
                    tool.is_some_and(|n| e.tools.iter().any(|t| t["name"] == n))
                })
                .await
            {
                return Value::Null;
            }
            let Some(tool) = tool else {
                let definitions: Vec<_> = events
                    .tools
                    .iter()
                    .map(|t| {
                        let mut d = json!({});
                        for k in ["name", "description", "inputSchema", "annotations"] {
                            if let Some(v) = t.get(k) {
                                d[k] = v.clone();
                            }
                        }
                        d
                    })
                    .collect();
                return bounded(json!(definitions));
            };
            if !events.tools.iter().any(|t| t["name"] == tool) || self.check_current().is_err() {
                return Value::Null;
            }
            let response = self
                .browser
                .send(
                    "WebMCP.invokeTool",
                    json!({"frameId":events.frame,"toolName":tool,"input":input}),
                    Some(&self.lease.attachment),
                )
                .await;
            let Ok(r) = response else {
                return Value::Null;
            };
            invocation = r["invocationId"].as_str().map(str::to_owned);
            let Some(id) = invocation.as_ref() else {
                return Value::Null;
            };
            if !events
                .until(self, invocation_timeout, |e| e.responses.contains_key(id))
                .await
            {
                return Value::Null;
            }
            let Some(r) = events.responses.get(id) else {
                return Value::Null;
            };
            settled = true;
            if r["status"] != "Completed" {
                return Value::Null;
            }
            bounded(r.get("output").cloned().unwrap_or(Value::Null))
        }
        .await;
        if !self.browser.is_closed() {
            if let Some(id) = invocation.filter(|_| !settled) {
                let _ = self
                    .browser
                    .send(
                        "WebMCP.cancelInvocation",
                        json!({"invocationId":id}),
                        Some(&self.lease.attachment),
                    )
                    .await;
            }
            let _ = self
                .browser
                .send("WebMCP.disable", json!({}), Some(&self.lease.attachment))
                .await;
        }
        Ok(if self.check_current().is_ok() {
            result
        } else {
            Value::Null
        })
    }
}

use crate::browser::{CdpClient, CdpEvent};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tokio::{sync::broadcast::error::RecvError, task::AbortHandle};

#[derive(Default)]
struct Buffer {
    events: VecDeque<Value>,
    lagged: bool,
}
#[derive(Clone)]
pub(super) struct Diagnostics {
    buffer: Arc<Mutex<Buffer>>,
    task: AbortHandle,
}

fn copy(out: &mut Value, p: &Value, key: &str) {
    if let Some(v) = p.get(key) {
        if let Some(s) = v.as_str() {
            out[key] = json!(s.chars().take(120).collect::<String>());
        } else if v.is_number() || v.is_boolean() {
            out[key] = v.clone();
        }
    }
}
fn diagnostic(e: CdpEvent, target: &str) -> Option<Value> {
    let p = e.params;
    let mut out = json!({});
    let fields: &[&str] = match e.method.as_str() {
        "Network.requestWillBeSent" => {
            copy(&mut out, &p["request"], "method");
            &["requestId", "type", "timestamp"]
        }
        "Network.responseReceived" => {
            copy(&mut out, &p["response"], "status");
            copy(&mut out, &p["response"], "mimeType");
            &["requestId", "type", "timestamp"]
        }
        "Network.loadingFailed" => &["requestId", "type", "canceled", "timestamp"],
        "Network.loadingFinished" => &["requestId", "encodedDataLength", "timestamp"],
        "Page.loadEventFired" | "Page.domContentEventFired" | "Runtime.exceptionThrown" => {
            &["timestamp"]
        }
        _ => return None,
    };
    for field in fields {
        copy(&mut out, &p, field);
    }
    Some(json!({"method":e.method,"params":out,"target_id":target}))
}

impl Diagnostics {
    pub fn start(browser: &CdpClient, attachment: String, target: String) -> Self {
        let mut rx = browser.subscribe();
        let buffer = Arc::new(Mutex::new(Buffer::default()));
        let data = buffer.clone();
        let client = browser.clone();
        let task = tokio::spawn(async move {
            loop {
                let event = tokio::select! {event=rx.recv()=>event,_=client.wait_closed()=>break};
                match event {
                    Ok(e) if e.session_id.as_deref() == Some(&attachment) => {
                        if let Some(e) = diagnostic(e, &target) {
                            let mut data = data.lock().unwrap();
                            if data.events.len() >= 500 {
                                data.events.pop_front();
                            }
                            data.events.push_back(e);
                        }
                    }
                    Ok(_) => {}
                    Err(RecvError::Lagged(_)) => {
                        data.lock().unwrap().lagged = true;
                    }
                    Err(RecvError::Closed) => break,
                }
            }
        })
        .abort_handle();
        Self { buffer, task }
    }
    pub fn take(&self) -> Result<Value, String> {
        let mut data = self.buffer.lock().unwrap();
        if std::mem::take(&mut data.lagged) {
            data.events.clear();
            return Err("Session diagnostics event stream lagged".into());
        }
        Ok(json!(data.events.drain(..).collect::<Vec<_>>()))
    }
    pub fn stop(&self) {
        self.task.abort();
    }
}

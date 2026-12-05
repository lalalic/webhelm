use super::{
    broker::{EffectGuard, HelperBroker},
    process::Channels,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io,
    sync::{Arc, atomic::AtomicUsize},
    time::Duration,
};
use tokio::{io::AsyncWriteExt, sync::mpsc};
use webhelm_protocol::{MAX_FRAME, MAX_SYNC_FRAME, encode, invalid, send, undefined};

pub enum Invocation {
    Exec {
        session_id: String,
        code: String,
    },
    Verify {
        platform: String,
        action: String,
        file: String,
        config: Value,
        candidate: Value,
        output: Value,
    },
    Action {
        platform: String,
        action: String,
        file: String,
        config: Value,
    },
}
impl Invocation {
    pub(super) fn label(&self) -> &'static str {
        match self {
            Self::Exec { .. } => "Session exec",
            Self::Action { .. } => "Platform action",
            Self::Verify { .. } => "Action verification",
        }
    }
    pub(super) fn message(self, run: u64, names: &[String], timeout: Duration) -> Value {
        match self {
            Self::Exec { session_id, code } => json!({"type":"run","run":run,"kind":"exec",
                "sessionId":session_id,"code":code,"timeout":timeout.as_millis() as u64,"names":names}),
            Self::Verify {
                platform,
                action,
                file,
                config,
                candidate,
                output,
            } => {
                json!({"type":"run","run":run,"kind":"verify","platform":platform,"action":action,"resolved":{"file":file},"config":config,"candidate":candidate,"output":output,"names":names})
            }
            Self::Action {
                platform,
                action,
                file,
                config,
            } => json!({"type":"run","run":run,"kind":"action",
                "platform":platform,"action":action,"resolved":{"file":file},"config":config,"names":names}),
        }
    }
}

#[derive(Debug)]
pub struct RemoteError {
    pub name: String,
    pub message: String,
    pub terminal: bool,
}
#[derive(Debug)]
pub struct RunReceipt {
    pub result: Result<Value, RemoteError>,
    pub stdout: Vec<String>,
    pub stderr: Vec<String>,
}
impl RunReceipt {
    pub fn terminal(&self) -> bool {
        self.result.as_ref().is_err_and(|e| e.terminal)
    }
}

fn result_value(m: &Value) -> io::Result<Result<Value, RemoteError>> {
    match m["ok"].as_bool() {
        Some(true) => Ok(Ok(m.get("value").cloned().unwrap_or_else(undefined))),
        Some(false) => {
            let e = &m["error"];
            let message = e["message"]
                .as_str()
                .ok_or_else(|| invalid("Missing Worker error message"))?;
            Ok(Err(RemoteError {
                name: e["name"].as_str().unwrap_or("Error").to_owned(),
                message: message.to_owned(),
                terminal: e["terminal"].as_bool().unwrap_or(false),
            }))
        }
        None => Err(invalid("Invalid Worker result")),
    }
}

fn sync_reply(m: &Value, run: u64, names: &HashSet<&str>, broker: &dyn HelperBroker) -> Value {
    let result = (|| {
        if m["run"].as_u64() != Some(run) {
            return Err("Action worker capability expired".into());
        }
        let name = m["name"].as_str().ok_or("Invalid synchronous capability")?;
        if !(matches!(name, "target_id" | "targetId") || name == "events" && names.contains(name)) {
            return Err("Unknown synchronous Action capability".into());
        }
        let args = m["args"]
            .as_array()
            .ok_or("Invalid Action helper arguments")?;
        broker.synchronous(name, args)
    })();
    match result {
        Ok(v) => json!({"value":v}),
        Err(e) => json!({"error":e}),
    }
}

fn helper_call(m: &Value, run: u64, names: &HashSet<&str>) -> Result<(String, Vec<Value>), String> {
    if m["run"].as_u64() != Some(run) {
        return Err("Action worker capability expired".into());
    }
    let name = m["name"].as_str().ok_or("Invalid Action capability")?;
    let args = m["args"]
        .as_array()
        .ok_or("Invalid Action helper arguments")?;
    let allowed = match name {
        "webmcp.tools" => true,
        "webmcp.tool" => args
            .first()
            .and_then(Value::as_str)
            .is_some_and(callable_webmcp_name),
        "events" => false,
        _ => names.contains(name),
    };
    if !allowed {
        return Err("Unknown Action capability".into());
    }
    Ok((name.to_owned(), args.clone()))
}

fn helper_reply(m: &Value, result: Result<Value, String>) -> Value {
    let mut reply = json!({"type":"helper-result","run":m["run"],"id":m["id"]});
    match result {
        Ok(v) => reply["value"] = v,
        Err(e) => reply["error"] = json!(e),
    }
    reply
}

fn callable_webmcp_name(name: &str) -> bool {
    !name.is_empty()
        && name.encode_utf16().count() <= 200
        && !name.starts_with("__")
        && !matches!(
            name,
            "tools"
                | "then"
                | "constructor"
                | "prototype"
                | "toString"
                | "toJSON"
                | "valueOf"
                | "inspect"
                | "hasOwnProperty"
                | "isPrototypeOf"
                | "propertyIsEnumerable"
                | "toLocaleString"
        )
}

fn queue_helper(channels: &mut Channels, reply: Value) -> io::Result<()> {
    let frame = match encode(&reply, MAX_FRAME) {
        Err(e) => {
            let fallback = json!({"type":"helper-result","run":reply["run"],"id":reply["id"],"error":e.to_string()});
            encode(&fallback, MAX_FRAME)?
        }
        Ok(frame) => frame,
    };
    channels.outgoing.push_back(frame);
    Ok(())
}

pub(super) struct DispatchContext<'a> {
    pub run: u64,
    pub names: &'a [String],
    pub broker: Arc<dyn HelperBroker>,
    pub effects: Arc<AtomicUsize>,
    pub tx: mpsc::UnboundedSender<Value>,
    pub rx: &'a mut mpsc::UnboundedReceiver<Value>,
}

pub(super) async fn dispatch(
    channels: &mut Channels,
    message: Value,
    context: DispatchContext<'_>,
) -> io::Result<RunReceipt> {
    let DispatchContext {
        run,
        names,
        broker,
        effects,
        tx,
        rx,
    } = context;
    let names: HashSet<&str> = names.iter().map(String::as_str).collect();
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    channels.outgoing.push_back(encode(&message, MAX_FRAME)?);
    loop {
        tokio::select! {
            received = channels.async_read.receive() => {
                let m = received?;
                match m["type"].as_str() {
                    Some("helper") => match helper_call(&m, run, &names) {
                        Err(e) => queue_helper(channels, helper_reply(&m, Err(e)))?,
                        Ok((name, args)) => {
                            let broker = broker.clone();
                            let tx = tx.clone();
                            let effect = EffectGuard::new(effects.clone(), &name);
                            // Do not abort already-dispatched effects when a run
                            // times out. They settle independently of the worker.
                            tokio::spawn(async move {
                                let result = broker.call(name, args).await;
                                drop(effect);
                                let _ = tx.send(helper_reply(&m, result));
                            });
                        }
                    },
                    _ if m["run"].as_u64() != Some(run) => {},
                    Some("log") => {
                        if let Some(line) = m["line"].as_str() {
                            if m["stream"] == "stderr" { stderr.push(line.to_owned()); }
                            else { stdout.push(line.to_owned()); }
                        }
                    }
                    Some("result") => return Ok(RunReceipt { result: result_value(&m)?, stdout, stderr }),
                    _ => return Err(invalid("Unexpected Worker message")),
                }
            }
            received = channels.sync_read.receive() => {
                let reply = sync_reply(&received?, run, &names, broker.as_ref());
                if let Err(error) = send(&mut channels.sync_write, &reply, MAX_SYNC_FRAME).await {
                    if error.kind() != io::ErrorKind::InvalidData { return Err(error); }
                    send(&mut channels.sync_write, &json!({"error":error.to_string()}), MAX_SYNC_FRAME).await?;
                }
            }
            Some(mut reply) = rx.recv() => {
                if reply["run"].as_u64() != Some(run) {
                    reply.as_object_mut().unwrap().remove("value");
                    reply["error"] = json!("Action worker capability expired");
                }
                queue_helper(channels, reply)?;
            }
            written = async {
                match channels.outgoing.front() {
                    Some(frame) => channels.async_write.write(&frame[channels.offset..]).await,
                    None => std::future::pending().await,
                }
            } => {
                let n = written?;
                if n == 0 { return Err(io::Error::new(io::ErrorKind::WriteZero, "Worker channel closed")); }
                channels.offset += n;
                if channels.offset == channels.outgoing.front().unwrap().len() {
                    channels.outgoing.pop_front();
                    channels.offset = 0;
                }
            },
        }
    }
}

use super::{ServicePaths, callback};
use crate::session::registry::SessionRegistry;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdout, Command},
    sync::{Mutex, mpsc, oneshot, watch},
    task::JoinSet,
    time::timeout,
};

const LIMIT: usize = 8_000_000;
type Reply = oneshot::Sender<Result<Value, String>>;
enum CommandMessage {
    Request { message: Value, reply: Reply },
    Callback(Value),
}
pub struct PolicyService {
    tx: mpsc::Sender<CommandMessage>,
    child: Mutex<Child>,
    next: AtomicU64,
    closed: watch::Receiver<bool>,
    drained: watch::Receiver<bool>,
}
async fn read_frame(reader: &mut BufReader<ChildStdout>) -> Result<Value, String> {
    let mut data = Vec::new();
    let n = reader
        .take(LIMIT as u64 + 1)
        .read_until(b'\n', &mut data)
        .await
        .map_err(|e| e.to_string())?;
    if n == 0 || n > LIMIT || data.last() != Some(&b'\n') {
        return Err("Policy service disconnected or invalid frame".into());
    }
    let value: Value = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
    if !value.is_object() {
        return Err("Invalid policy frame".into());
    }
    Ok(value)
}
impl PolicyService {
    pub async fn start(
        paths: ServicePaths<'_>,
        registry: Arc<SessionRegistry>,
    ) -> Result<Arc<Self>, String> {
        let mut cmd = Command::new(paths.node);
        cmd.arg(paths.entry)
            .env("WEBHELM_SERVICE_ROOT", paths.runtime)
            .env("WEBHELM_SERVICE_SOCKET", paths.socket)
            .env("WEBHELM_PLATFORM_DIR", paths.platforms);
        if let Some((config, local)) = paths.managed {
            cmd.env_remove("WEBHELM_SERVICE_ISOLATED")
                .env("WEBHELM_SERVICE_MANAGED", "1")
                .env("WEBHELM_CONFIG_ROOT", config)
                .env("WEBHELM_LOCAL_ROOT", local)
                .env("WEBHELM_ACTIONS_HOME", local)
                .env("WEBHELM_PACKS_HOME", local.join("registry-packs"));
        } else {
            cmd.env_remove("WEBHELM_SERVICE_MANAGED")
                .env_remove("WEBHELM_PACKS_HOME")
                .env("WEBHELM_ACTIONS_HOME", paths.runtime.join("local"))
                .env("WEBHELM_SERVICE_ISOLATED", "1")
                .env("WEBHELM_STATS_DISABLED", "1")
                .env("WEBHELM_CONFIG_ROOT", paths.runtime.join("config"))
                .env("WEBHELM_LOCAL_ROOT", paths.runtime.join("local"));
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(child.stdout.take().ok_or("Missing service stdout")?);
        let ready = timeout(Duration::from_secs(15), read_frame(&mut reader))
            .await
            .map_err(|_| "Policy service startup timeout")??;
        if ready["type"] != "ready" {
            return Err("Missing policy ready".into());
        }
        let writer = child.stdin.take().ok_or("Missing service stdin")?;
        let (tx, rx) = mpsc::channel(128);
        let (closed, closed_rx) = watch::channel(false);
        let (drained, drained_rx) = watch::channel(false);
        let actor_tx = tx.clone();
        tokio::spawn(async move {
            actor(reader, writer, rx, actor_tx, registry, closed).await;
            let _ = drained.send(true);
        });
        Ok(Arc::new(Self {
            tx,
            child: Mutex::new(child),
            next: AtomicU64::new(1),
            closed: closed_rx,
            drained: drained_rx,
        }))
    }
    pub async fn request(&self, op: &str, args: Value) -> Result<Value, String> {
        if *self.closed.borrow() {
            return Err("Policy service unavailable".into());
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        if id > 9_007_199_254_740_991 {
            return Err("Policy service request IDs exhausted".into());
        }
        let (reply, rx) = oneshot::channel();
        let duration = if matches!(
            op,
            "platform-run"
                | "queue-process"
                | "keepalive-tick"
                | "demo"
                | "demo-dispose"
                | "management-control"
                | "management-cli"
                | "official-tick"
                | "credits-refresh"
                | "credits-topup"
        ) {
            Duration::from_secs(660)
        } else {
            Duration::from_secs(15)
        };
        let result = timeout(duration, async {
            self.tx
                .send(CommandMessage::Request {
                    message: json!({"type":"request","id":id,"op":op,"args":args}),
                    reply,
                })
                .await
                .map_err(|_| "Policy service unavailable".to_owned())?;
            rx.await.map_err(|_| {
                "Policy service disconnected; operation outcome uncertain".to_owned()
            })?
        })
        .await;
        match result {
            Ok(v) => v,
            Err(_) => {
                // A hung policy cannot be retried or left claiming jobs.
                // Kill the sole service; its DB retains uncertain receipts.
                let _ = self.kill().await;
                Err("Policy service deadline exceeded; operation outcome uncertain".into())
            }
        }
    }
    async fn kill(&self) -> Result<(), String> {
        let mut child = self.child.lock().await;
        if child.try_wait().map_err(|e| e.to_string())?.is_none() {
            child.kill().await.map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }
    pub async fn abort_and_drain(&self) -> Result<(), String> {
        self.kill().await?;
        // The service may disappear while a callback is in flight. Do
        // not destroy the Session registry until those callbacks settle.
        let mut drained = self.drained.clone();
        while !*drained.borrow() {
            drained
                .changed()
                .await
                .map_err(|_| "Policy callback drain failed")?;
        }
        Ok(())
    }
    pub async fn shutdown(&self) -> Result<(), String> {
        let result = self.request("shutdown", json!({})).await;
        self.abort_and_drain().await?;
        result.map(|_| ())
    }
}
async fn actor(
    mut reader: BufReader<ChildStdout>,
    writer: tokio::process::ChildStdin,
    mut rx: mpsc::Receiver<CommandMessage>,
    tx: mpsc::Sender<CommandMessage>,
    registry: Arc<SessionRegistry>,
    closed: watch::Sender<bool>,
) {
    let (out, mut queue) = mpsc::channel::<Vec<u8>>(128);
    let mut writer = writer;
    let mut write_task = tokio::spawn(async move {
        while let Some(bytes) = queue.recv().await {
            writer.write_all(&bytes).await?;
        }
        Ok::<_, std::io::Error>(())
    });
    let (input, mut frames) = mpsc::channel(128);
    let read_task = tokio::spawn(async move {
        loop {
            let frame = read_frame(&mut reader).await;
            let failed = frame.is_err();
            if input.send(frame).await.is_err() || failed {
                break;
            }
        }
    });
    let mut pending: HashMap<u64, Reply> = HashMap::new();
    let mut callbacks = JoinSet::new();
    let reason = loop {
        tokio::select! {
            _=&mut write_task=>break "Policy service write failed",
            result=callbacks.join_next(),if !callbacks.is_empty()=>{
                if result.is_some_and(|r|r.is_err()){break "Policy callback failed";}
            },
            frame=frames.recv()=>{
                let Some(Ok(message))=frame else{break "Policy service disconnected";};
                let Some(id)=message["id"].as_u64()else{break "Invalid policy service id";};
                match message["type"].as_str(){
                    Some("response")=>{
                        if let Some(reply)=pending.remove(&id){
                            let r=match message["error"].as_str(){Some(e)=>Err(e.into()),None=>Ok(message["value"].clone())};
                            let _=reply.send(r);
                        }
                    }
                    Some("callback")=>{
                        if callbacks.len()>=256{break "Policy callback capacity exhausted";}
                        let registry=registry.clone();let tx=tx.clone();
                        callbacks.spawn(async move{
                            let result=callback(&registry,message["op"].as_str().unwrap_or(""),message["args"].clone()).await;
                            let answer=match result{Ok(value)=>json!({"type":"callback-result","id":id,"value":value}),
                                Err(error)=>json!({"type":"callback-result","id":id,"error":error})};
                            let _=tx.send(CommandMessage::Callback(answer)).await;
                        });
                    }
                    _=>break "Invalid policy service message",
                }
            }
            command=rx.recv()=>{
                let Some(command)=command else{break "Policy service owner dropped";};
                let message=match command{
                    CommandMessage::Request{message,reply}=>{
                        if pending.len()>=256{let _=reply.send(Err("Policy service request capacity exhausted".into()));continue;}
                        pending.insert(message["id"].as_u64().unwrap(),reply);message
                    }
                    CommandMessage::Callback(v)=>v,
                };
                let Ok(mut bytes)=serde_json::to_vec(&message)else{break "Policy service serialization failed";};
                if bytes.len()>=LIMIT{break "Policy service frame too large";}
                bytes.push(b'\n');
                if out.try_send(bytes).is_err(){break "Policy service write capacity exhausted";}
            }
        }
    };
    let _ = closed.send(true);
    for (_, reply) in pending {
        let _ = reply.send(Err(reason.into()));
    }
    write_task.abort();
    read_task.abort();
    drop(rx);
    // No detached callbacks survive the bridge. Already dispatched
    // effects must finish even if the Node policy process dies.
    while callbacks.join_next().await.is_some() {}
}

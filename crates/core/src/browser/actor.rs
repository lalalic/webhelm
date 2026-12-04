use super::{CdpError, CdpEvent, Command, MAX_PENDING, Reply, request_json};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::net::TcpStream;
use tokio::{
    sync::{broadcast, mpsc, watch},
    time::{Instant, interval, timeout},
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message};

struct Pending {
    reply: Reply,
    session_id: Option<String>,
    deadline: Instant,
    method: String,
}
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn route(
    message: Value,
    pending: &mut HashMap<u64, Pending>,
    events: &broadcast::Sender<CdpEvent>,
) {
    if let Some(id) = message["id"].as_u64() {
        let Some(item) = pending.remove(&id) else {
            return;
        };
        if message.get("sessionId").and_then(Value::as_str) != item.session_id.as_deref() {
            let _ = item.reply.send(Err(CdpError::Invalid(
                "CDP response Session mismatch".into(),
            )));
            return;
        }
        let result = if let Some(error) = message.get("error") {
            Err(CdpError::Remote {
                code: error["code"].as_i64().unwrap_or(-1),
                message: error["message"].as_str().unwrap_or("CDP error").into(),
                data: error.get("data").cloned(),
            })
        } else {
            Ok(message.get("result").cloned().unwrap_or_else(|| json!({})))
        };
        let _ = item.reply.send(result);
    } else if let Some(method) = message["method"].as_str() {
        let _ = events.send(CdpEvent {
            method: method.into(),
            params: message.get("params").cloned().unwrap_or_else(|| json!({})),
            session_id: message["sessionId"].as_str().map(str::to_owned),
        });
    }
}

pub(super) async fn serve(
    mut socket: Socket,
    mut rx: mpsc::Receiver<Command>,
    events: broadcast::Sender<CdpEvent>,
    closed: watch::Sender<bool>,
) {
    let mut pending: HashMap<u64, Pending> = HashMap::new();
    let mut next_id = 1u64;
    let mut tick = interval(Duration::from_millis(50));
    let reason = loop {
        tokio::select! {
            cmd=rx.recv()=>match cmd{
                Some(Command::Request{method,params,session_id,deadline,reply})=>{
                    if reply.is_closed(){continue;}
                    if Instant::now()>=deadline{let _=reply.send(Err(CdpError::Timeout(method)));continue;}
                    if pending.len()>=MAX_PENDING || next_id>9_007_199_254_740_991{
                        let _=reply.send(Err(CdpError::Invalid("CDP pending capacity exhausted".into())));continue;
                    }
                    let id=next_id;next_id+=1;
                    let msg=request_json(id,&method,params,session_id.as_deref());
                    pending.insert(id,Pending{reply,session_id,deadline,method});
                    match timeout(deadline.saturating_duration_since(Instant::now()),socket.send(Message::Text(msg.to_string().into()))).await{
                        Ok(Ok(()))=>{},
                        Ok(Err(e))=>break e.to_string(),
                        Err(_)=>break "CDP write timed out; delivery uncertain".into(),
                    }
                }
                Some(Command::RejectSession{session_id,reason})=>{
                    pending.retain(|_,item|{
                        // retain cannot consume sender; remove in a separate pass below.
                        !item.reply.is_closed()
                    });
                    let ids:Vec<_>=pending.iter().filter(|(_,p)|p.session_id.as_deref()==Some(&session_id)).map(|(id,_)|*id).collect();
                    for id in ids{if let Some(item)=pending.remove(&id){let _=item.reply.send(Err(CdpError::Disconnected(reason.clone())));}}
                }
                Some(Command::Close(done))=>{
                    let _=timeout(Duration::from_secs(2),socket.close(None)).await;
                    let _=done.send(());break "CDP connection closed".into();
                }
                None=>break "CDP owner dropped".into(),
            },
            msg=socket.next()=>match msg{
                Some(Ok(Message::Text(text)))=>{
                    match serde_json::from_str(&text){
                        Ok(value)=>route(value,&mut pending,&events),
                        Err(e)=>break format!("Invalid CDP JSON: {e}"),
                    }
                }
                Some(Ok(Message::Ping(_)))=>{
                    if !matches!(timeout(Duration::from_secs(2),socket.flush()).await,Ok(Ok(()))){break "CDP pong failed".into();}
                }
                Some(Ok(Message::Close(_)))|None=>break "CDP WebSocket disconnected".into(),
                Some(Err(e))=>break e.to_string(),
                _=>{},
            },
            _=tick.tick()=>{
                let now=Instant::now();
                let expired:Vec<_>=pending.iter().filter(|(_,p)|p.reply.is_closed()||p.deadline<=now).map(|(id,_)|*id).collect();
                for id in expired{if let Some(item)=pending.remove(&id){let _=item.reply.send(Err(CdpError::Timeout(format!("CDP timeout: {}; verify external side effects before retrying",item.method))));}}
            }
        }
    };
    for (_, item) in pending {
        let _ = item.reply.send(Err(CdpError::Disconnected(reason.clone())));
    }
    let _ = closed.send(true);
}

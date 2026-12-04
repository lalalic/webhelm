//! One shared browser-level CDP transport; no Session owns its own socket.
mod actor;
mod discovery;
pub use discovery::discover;
use serde_json::{Value, json};
use std::{io, time::Duration};
use tokio::{
    sync::{broadcast, mpsc, oneshot, watch},
    time::{Instant, timeout},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{http::Uri, protocol::WebSocketConfig},
};

const MAX_PENDING: usize = 512;
const MAX_MESSAGE: usize = 64 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct CdpEvent {
    pub method: String,
    pub params: Value,
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CdpError {
    Disconnected(String),
    Timeout(String),
    Remote {
        code: i64,
        message: String,
        data: Option<Value>,
    },
    Invalid(String),
}
impl std::fmt::Display for CdpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Disconnected(m) | Self::Timeout(m) | Self::Invalid(m) => f.write_str(m),
            Self::Remote { code, message, .. } => write!(f, "CDP {code}: {message}"),
        }
    }
}
impl std::error::Error for CdpError {}

pub(super) type Reply = oneshot::Sender<Result<Value, CdpError>>;
pub(super) enum Command {
    Request {
        method: String,
        params: Value,
        session_id: Option<String>,
        deadline: Instant,
        reply: Reply,
    },
    RejectSession {
        session_id: String,
        reason: String,
    },
    Close(oneshot::Sender<()>),
}

#[derive(Clone)]
pub struct CdpClient {
    tx: mpsc::Sender<Command>,
    events: broadcast::Sender<CdpEvent>,
    disconnected: watch::Receiver<bool>,
}

fn validate_url(url: &str) -> Result<(), CdpError> {
    let uri: Uri = url
        .parse()
        .map_err(|_| CdpError::Invalid("Invalid Chrome WebSocket URL".into()))?;
    if uri.scheme_str() != Some("ws")
        || !matches!(uri.host(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || !uri.path().starts_with("/devtools/browser/")
    {
        return Err(CdpError::Invalid(
            "CDP must use a loopback browser-level WebSocket".into(),
        ));
    }
    Ok(())
}

impl CdpClient {
    pub async fn connect(url: &str) -> Result<Self, CdpError> {
        validate_url(url)?;
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let (socket, _) = timeout(
            CONNECT_TIMEOUT,
            connect_async_with_config(url, Some(config), false),
        )
        .await
        .map_err(|_| CdpError::Timeout("CDP connect timed out".into()))?
        .map_err(|e| CdpError::Disconnected(e.to_string()))?;
        let (tx, rx) = mpsc::channel(MAX_PENDING);
        let (events, _) = broadcast::channel(1024);
        let (closed, disconnected) = watch::channel(false);
        tokio::spawn(actor::serve(socket, rx, events.clone(), closed));
        Ok(Self {
            tx,
            events,
            disconnected,
        })
    }

    pub async fn from_port(port: u16) -> Result<Self, CdpError> {
        let url = discover(port)
            .await
            .map_err(|e| CdpError::Disconnected(e.to_string()))?;
        Self::connect(&url).await
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CdpEvent> {
        self.events.subscribe()
    }
    pub fn is_closed(&self) -> bool {
        *self.disconnected.borrow()
    }
    pub async fn wait_closed(&self) {
        let mut closed = self.disconnected.clone();
        while !*closed.borrow() && closed.changed().await.is_ok() {}
    }

    pub async fn send(
        &self,
        method: &str,
        params: Value,
        session_id: Option<&str>,
    ) -> Result<Value, CdpError> {
        let duration = Duration::from_secs(
            if matches!(method, "Runtime.evaluate" | "Page.captureScreenshot") {
                60
            } else {
                15
            },
        );
        self.send_with_timeout(method, params, session_id, duration)
            .await
    }

    pub async fn send_with_timeout(
        &self,
        method: &str,
        params: Value,
        session_id: Option<&str>,
        duration: Duration,
    ) -> Result<Value, CdpError> {
        if method.is_empty() || !params.is_object() || duration.is_zero() {
            return Err(CdpError::Invalid("Invalid CDP request".into()));
        }
        let deadline = Instant::now() + duration;
        let (reply, rx) = oneshot::channel();
        let cmd = Command::Request {
            method: method.into(),
            params,
            session_id: session_id.map(str::to_owned),
            deadline,
            reply,
        };
        timeout(duration, async {
            self.tx
                .send(cmd)
                .await
                .map_err(|_| CdpError::Disconnected("CDP WebSocket disconnected".into()))?;
            rx.await
                .map_err(|_| CdpError::Disconnected("CDP WebSocket disconnected".into()))?
        })
        .await
        .map_err(|_| {
            CdpError::Timeout(format!(
                "CDP timeout after {}ms: {method}; verify external side effects before retrying",
                duration.as_millis()
            ))
        })?
    }

    pub async fn reject_session(&self, session_id: &str, reason: &str) -> Result<(), CdpError> {
        self.tx
            .send(Command::RejectSession {
                session_id: session_id.into(),
                reason: reason.into(),
            })
            .await
            .map_err(|_| CdpError::Disconnected("CDP WebSocket disconnected".into()))
    }

    pub async fn close(&self) {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Command::Close(tx)).await.is_ok() {
            let _ = rx.await;
        }
        self.wait_closed().await;
    }
}

/// Explicit reconnect; old in-flight calls fail, never replayed. Callers must
/// reattach owned targets and reconcile Session state before resuming.
pub struct BrowserConnection {
    port: u16,
    client: Option<CdpClient>,
}
impl BrowserConnection {
    pub fn new(port: u16) -> Self {
        Self { port, client: None }
    }
    pub async fn get(&mut self) -> Result<CdpClient, CdpError> {
        if let Some(client) = &self.client
            && !client.is_closed()
        {
            return Ok(client.clone());
        }
        let client = CdpClient::from_port(self.port).await?;
        self.client = Some(client.clone());
        Ok(client)
    }
    pub async fn close(&mut self) {
        if let Some(client) = self.client.take() {
            client.close().await;
        }
    }
}

pub(super) fn request_json(
    id: u64,
    method: &str,
    params: Value,
    session_id: Option<&str>,
) -> Value {
    let mut value = json!({"id":id,"method":method,"params":params});
    if let Some(s) = session_id {
        value["sessionId"] = json!(s);
    }
    value
}

pub(super) fn transport_error(e: impl std::fmt::Display) -> io::Error {
    io::Error::other(e.to_string())
}

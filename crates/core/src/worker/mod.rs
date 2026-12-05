//! Reusable Session worker lifecycle for the future Rust daemon.
mod broker;
mod process;
mod run;

pub use broker::{HelperBroker, HelperFuture};
use process::Channels;
pub use run::{Invocation, RemoteError, RunReceipt};
use serde_json::{Value, json};
use std::{
    io,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{process::Child, sync::mpsc, time::timeout};

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);

pub struct SessionWorker {
    child: Child,
    channels: Channels,
    poisoned: bool,
    pending_effects: Arc<AtomicUsize>,
    replies_tx: mpsc::UnboundedSender<Value>,
    replies_rx: mpsc::UnboundedReceiver<Value>,
}

fn deadline(label: &str, duration: Duration) -> io::Error {
    io::Error::new(
        io::ErrorKind::TimedOut,
        format!("{label} exceeded {}ms deadline", duration.as_millis()),
    )
}

impl SessionWorker {
    pub async fn spawn(node: &Path, entry: &Path, startup: Duration) -> io::Result<Self> {
        let (mut child, mut channels) = process::spawn(node, entry).await?;
        let ready = timeout(startup, channels.async_read.receive())
            .await
            .map_err(|_| deadline("Session worker startup", startup))
            .and_then(|result| result);
        match ready {
            Ok(message) if message == json!({"type":"ready"}) => {
                let (replies_tx, replies_rx) = mpsc::unbounded_channel();
                Ok(Self {
                    child,
                    channels,
                    poisoned: false,
                    pending_effects: Arc::new(AtomicUsize::new(0)),
                    replies_tx,
                    replies_rx,
                })
            }
            result => {
                let _ = child.kill().await;
                Err(result
                    .err()
                    .unwrap_or_else(|| webhelm_protocol::invalid("Missing Worker ready handshake")))
            }
        }
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.id()
    }
    pub fn poisoned(&self) -> bool {
        self.poisoned
    }
    pub fn pending_effects(&self) -> usize {
        self.pending_effects.load(Ordering::Acquire)
    }

    pub async fn stop(&mut self) -> io::Result<()> {
        self.poisoned = true;
        if self.child.try_wait()?.is_none() {
            self.child.kill().await?;
        }
        Ok(())
    }

    /// The mutable borrow serializes runs for a Session, not across Sessions.
    /// No automatic retry is performed on uncertain side effects.
    pub async fn run(
        &mut self,
        invocation: Invocation,
        names: &[String],
        broker: Arc<dyn HelperBroker>,
        duration: Duration,
    ) -> io::Result<RunReceipt> {
        if self.poisoned || self.child.try_wait()?.is_some() {
            self.poisoned = true;
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Session worker unavailable",
            ));
        }
        let run = NEXT_RUN.fetch_add(1, Ordering::Relaxed);
        if run > 9_007_199_254_740_991
            || duration.as_millis() == 0
            || duration.as_millis() > 9_007_199_254_740_991
        {
            return Err(webhelm_protocol::invalid("Invalid run id or deadline"));
        }
        let label = invocation.label();
        let message: Value = invocation.message(run, names, duration);
        // A dropped/cancelled Rust future must revoke and kill the worker.
        let mut guard = RunGuard {
            child: &mut self.child,
            poisoned: &mut self.poisoned,
            healthy: false,
        };
        let result = timeout(
            duration,
            run::dispatch(
                &mut self.channels,
                message,
                run::DispatchContext {
                    run,
                    names,
                    broker,
                    effects: self.pending_effects.clone(),
                    tx: self.replies_tx.clone(),
                    rx: &mut self.replies_rx,
                },
            ),
        )
        .await
        .map_err(|_| deadline(label, duration))
        .and_then(|result| result);
        guard.healthy = result.as_ref().is_ok_and(|r| !r.terminal());
        let healthy = guard.healthy;
        drop(guard);
        if !healthy {
            let _ = self.stop().await;
        }
        result
    }
}

struct RunGuard<'a> {
    child: &'a mut Child,
    poisoned: &'a mut bool,
    healthy: bool,
}
impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        if !self.healthy {
            *self.poisoned = true;
            let _ = self.child.start_kill();
        }
    }
}

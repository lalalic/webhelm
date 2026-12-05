use super::registry::{Entry, SessionRegistry, required};
use serde_json::{Value, json};

impl SessionRegistry {
    pub async fn demo_transport(&self, op: &str, args: Value) -> Result<Value, String> {
        let e = self.get(required(&args, "session_id")?).await?;
        if e.session.lease.workspace != "WebHelm" {
            return Err("Demo Engine supports WebHelm CLI-owned Sessions only".into());
        }
        // Cleanup is allowed after begin_close. All other operations have
        // regular Session admission and cannot target an unrelated tab.
        if op == "demo-capture-stop" {
            return e.session.broker.demo_transport(op, args).await;
        }
        let _activity = e.enter()?;
        e.session.broker.demo_transport(op, args).await
    }
    pub(super) async fn close_demo(&self, id: &str, e: &Entry) -> Result<(), String> {
        // Stop FFmpeg and its poller before releasing the physical tab.
        if let Some(service) = self.policy_service() {
            service
                .request("demo-dispose", json!({"session_id":id}))
                .await?;
        }
        e.session.broker.stop_capture().await
    }
}

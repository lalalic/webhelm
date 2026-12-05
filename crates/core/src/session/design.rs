//! Existing native Split View RPC. The companion stays owned by the user;
//! a failed design start rolls back only the new agent Session.
use super::registry::{SessionRegistry, now, required};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::http::Uri;

#[derive(Default)]
pub(super) struct DesignState {
    owned: bool,
    enabled: bool,
    url: Option<String>,
}
impl DesignState {
    pub(super) fn active(&self) -> bool {
        self.owned || self.enabled
    }
}
fn url(input: &str) -> Result<String, String> {
    let uri: Uri = input
        .parse()
        .map_err(|_| "Design Mode requires a valid site URL")?;
    let host = uri.host().ok_or("Design Mode requires a valid site URL")?;
    if uri.authority().is_some_and(|a| a.as_str().contains('@'))
        || !(uri.scheme_str() == Some("https")
            || uri.scheme_str() == Some("http")
                && matches!(host, "localhost" | "127.0.0.1" | "[::1]"))
    {
        return Err("Design Mode requires HTTPS (or local HTTP)".into());
    }
    Ok(uri.to_string())
}
impl SessionRegistry {
    async fn enable_design(&self, id: &str) -> Result<Value, String> {
        let _gate = self.design_gate.lock().await;
        let entry = self.get(id).await?;
        if entry.session.lease.workspace != "WebHelm" || !entry.session.available() {
            return Err(format!("No active WebHelm Session: {id}"));
        }
        let _activity = entry.enter()?;
        self.publish_heartbeat().await?;
        let split = self
            .pool
            .control("workspace.control.design.enable", json!({"sessionId":id}))
            .await?;
        entry.design.lock().await.enabled = true;
        Ok(split)
    }
    pub(super) async fn close_design_record(&self, id: &str) -> Result<(), String> {
        let _gate = self.design_gate.lock().await;
        let records = self
            .pool
            .control("workspace.control.design.records", json!({}))
            .await?;
        if records
            .as_array()
            .is_some_and(|records| records.iter().any(|v| v == id))
        {
            self.pool
                .control(
                    "workspace.control.design.closeSession",
                    json!({"sessionId":id}),
                )
                .await?;
        }
        Ok(())
    }
    pub(super) async fn design_start(&self, req: Value) -> Result<Value, String> {
        let mut started = if req["file"].is_string() {
            self.start_local_file(json!({"file":req["file"],"workspace":"WebHelm"}))
                .await?
        } else {
            let url = url(required(&req, "url")?)?;
            self.start(json!({"op":"start","workspace":"WebHelm","url":url}))
                .await?
        };
        let url = required(&started, "url")?.to_owned();
        let id = started["session_id"]
            .as_str()
            .ok_or("Missing Session id")?
            .to_owned();
        {
            let entry = self.get(&id).await?;
            *entry.design.lock().await = DesignState {
                owned: true,
                enabled: false,
                url: Some(url.clone()),
            };
        }
        match self.enable_design(&id).await {
            Ok(split) => {
                started["design_mode"] = json!(true);
                started["split"] = split;
                started["site"] = json!(url);
                Ok(started)
            }
            Err(error) => {
                let cleanup = self.stop(&id).await;
                Err(match cleanup {
                    Ok(_) => error,
                    Err(e) => format!("{error}; Session rollback failed: {e}"),
                })
            }
        }
    }
    pub(super) async fn design_attach(&self, id: &str) -> Result<Value, String> {
        let split = self.enable_design(id).await?;
        Ok(json!({"session_id":id,"design_mode":true,"attached":true,"split":split}))
    }
    pub(super) async fn design_stop(&self, id: &str) -> Result<Value, String> {
        let entry = self.get(id).await?;
        let _activity = entry.enter()?;
        if entry.session.lease.workspace != "WebHelm" {
            return Err("No active WebHelm Session".into());
        }
        let (split, owned) = {
            let _gate = self.design_gate.lock().await;
            let split = self
                .pool
                .control("workspace.control.design.disable", json!({"sessionId":id}))
                .await?;
            let mut state = entry.design.lock().await;
            state.enabled = false;
            if state.owned {
                entry.session.begin_close();
            }
            (split, state.owned)
        };
        if !owned {
            return Ok(
                json!({"session_id":id,"design_mode":false,"session_stopped":false,"split":split}),
            );
        }
        let stopped = self.stop(id).await?;
        Ok(
            json!({"session_id":id,"design_mode":false,"session_stopped":true,"split":split,"stopped":stopped}),
        )
    }
    pub(super) async fn design_status(&self) -> Result<Value, String> {
        let _gate = self.design_gate.lock().await;
        let ids = self
            .pool
            .control("workspace.control.design.sessions", json!({}))
            .await?;
        let ids = ids.as_array().ok_or("Invalid Design Mode status")?;
        let entries: Vec<_> = self.sessions.lock().await.values().cloned().collect();
        let mut sessions = Vec::new();
        for e in entries {
            if e.session.lease.workspace == "WebHelm" && ids.iter().any(|v| v == &e.session.id) {
                let state = e.design.lock().await;
                let last = now();
                let _ = e.heartbeat();
                sessions.push(json!({"session_id":e.session.id,"url":state.url,"created_by_design":state.owned,"last_used_at":last}));
            }
        }
        Ok(json!({"sessions":sessions}))
    }
    pub(super) async fn ended_design_sessions(&self) -> Result<Vec<String>, String> {
        let _gate = self.design_gate.lock().await;
        let ids = self
            .pool
            .control("workspace.control.design.sessions", json!({}))
            .await?;
        let ids = ids.as_array().ok_or("Invalid Design Mode status")?;
        let entries: Vec<_> = self.sessions.lock().await.values().cloned().collect();
        let mut ended = Vec::new();
        for e in entries {
            if ids.iter().any(|v| v == &e.session.id) {
                if e.session.available() {
                    let _ = e.heartbeat();
                }
            } else {
                let state = e.design.lock().await;
                if state.owned && state.enabled && e.session.available() {
                    e.session.begin_close();
                    ended.push(e.session.id.clone());
                }
            }
        }
        Ok(ended)
    }
}

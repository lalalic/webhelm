//! Nonblocking notification attached to a live Session, never a GC exemption.
use super::registry::{Entry, SessionRegistry, now, required};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};

#[derive(Clone)]
pub(super) struct UserAction {
    id: String,
    message: String,
    requested_at: u64,
    command: Option<Vec<String>>,
}

impl Entry {
    pub(super) fn user_action_view(&self) -> Value {
        self.user_action
            .lock()
            .unwrap()
            .as_ref()
            .map_or(Value::Null, |a| {
                json!({"request_id":a.id,"message":a.message,"requested_at":a.requested_at,
                "has_resume_command":a.command.is_some()})
            })
    }
}

fn parse_command(value: &Value) -> Result<Option<Vec<String>>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let args: Vec<String> = serde_json::from_value(value.clone())
        .map_err(|_| "Resume command must be a JSON argv array")?;
    if args.is_empty()
        || args.len() > 64
        || args.iter().any(|s| s.contains('\0') || s.len() > 8192)
        || !Path::new(&args[0]).is_absolute()
        || !Path::new(&args[0]).is_file()
    {
        return Err(
            "Resume command requires an absolute executable path and bounded arguments".into(),
        );
    }
    Ok(Some(args))
}

impl SessionRegistry {
    pub(super) async fn ask_user(&self, req: &Value) -> Result<Value, String> {
        let entry = self.get(required(req, "session_id")?).await?;
        let _activity = entry.enter()?;
        let _gate = entry
            .resume_gate
            .try_lock()
            .map_err(|_| "Resume already running")?;
        let message = required(req, "message")?.trim();
        if message.is_empty() || message.len() > 2048 {
            return Err("Message must contain 1–2048 bytes".into());
        }
        let command = parse_command(&req["resume_command"])?;
        // Normal activity refresh, not a new expiry policy.
        entry.heartbeat()?;
        let mut action = entry.user_action.lock().unwrap();
        if action.is_some() {
            return Err("Session already has a pending user action".into());
        }
        let id = super::registry::id()?;
        *action = Some(UserAction {
            id: id.clone(),
            message: message.into(),
            requested_at: now(),
            command,
        });
        Ok(json!({"ok":true,"session_id":entry.session.id,"status":"waiting_user","request_id":id}))
    }

    pub(super) async fn resume_user(&self, req: &Value) -> Result<Value, String> {
        let entry = self.get(required(req, "session_id")?).await?;
        let _activity = entry.enter()?;
        let _gate = entry
            .resume_gate
            .try_lock()
            .map_err(|_| "Resume already running")?;
        let request_id = required(req, "request_id")?;
        let action = entry
            .user_action
            .lock()
            .unwrap()
            .clone()
            .filter(|a| a.id == request_id)
            .ok_or("User action no longer pending")?;
        // The user's explicit Resume is ordinary Session activity.
        entry.heartbeat()?;
        if let Some(args) = action.command {
            let mut child = tokio::process::Command::new(&args[0])
                .args(&args[1..])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|e| format!("Resume command failed to start: {e}"))?;
            let result = tokio::time::timeout(Duration::from_secs(15), child.wait())
                .await
                .map_err(|_| "Resume command timed out; delivery uncertain, verify before retry")?
                .map_err(|e| format!("Resume command failed: {e}"))?;
            if !result.success() {
                return Err(format!(
                    "Resume command exited {result}; verify before retry"
                ));
            }
        }
        *entry.user_action.lock().unwrap() = None;
        Ok(
            json!({"ok":true,"session_id":entry.session.id,"request_id":request_id,"state":"resumed"}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn commands_require_explicit_argv() {
        assert!(parse_command(&json!("echo hi")).is_err());
        assert!(parse_command(&json!(["echo", "hi"])).is_err());
        assert!(parse_command(&json!(["/missing", "hi"])).is_err());
        assert!(parse_command(&Value::Null).unwrap().is_none());
        assert_eq!(
            parse_command(&json!(["/bin/echo", "hello; world"]))
                .unwrap()
                .unwrap()[1],
            "hello; world"
        );
    }
}

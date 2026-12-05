//! Trusted media service only. No public IPC or Action helper can obtain
//! an attachment ID or send arbitrary CDP commands through this interface.
use super::*;
use tokio::{sync::Mutex as AsyncMutex, task::JoinHandle};
pub(super) struct Capture {
    target: String,
    attachment: String,
    _pin: Pin,
    latest: Arc<Mutex<Option<Value>>>,
    task: JoinHandle<()>,
}
impl Drop for Capture {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl SessionBroker {
    pub(in crate::session) async fn demo_transport(
        &self,
        op: &str,
        args: Value,
    ) -> Result<Value, String> {
        match op {
            "demo-info" => {
                let p = self.pin(None)?;
                let viewport = p
                    .broker
                    .evaluate(
                        "({width:innerWidth,height:innerHeight,devicePixelRatio:devicePixelRatio})",
                    )
                    .await?;
                Ok(
                    json!({"target_id":p.broker.lease.target_id,"viewport":viewport,
                    "snapshot_generation":p.broker.snapshot_generation()}),
                )
            }
            "demo-evaluate" => {
                let target = args["target_id"].as_str().ok_or("Missing demo target")?;
                if self.current().as_deref() != Some(target) {
                    return Err("Demo target is no longer current".into());
                }
                let p = self.pin(Some(target))?;
                p.broker
                    .evaluate(
                        args["expression"]
                            .as_str()
                            .filter(|s| s.len() <= 65536)
                            .ok_or("Invalid demo expression")?,
                    )
                    .await
            }
            "demo-capture-start" => {
                self.start_capture(args["target_id"].as_str().ok_or("Missing capture target")?)
                    .await
            }
            "demo-capture-frame" => {
                let capture = self.capture.lock().await;
                let c = capture.as_ref().ok_or("No active demo capture")?;
                if args["target_id"] != c.target {
                    return Err("Demo capture target mismatch".into());
                }
                if c.task.is_finished() {
                    return Err("Browser screencast ended".into());
                }
                let v = c.latest.lock().unwrap().clone();
                Ok(v.unwrap_or(Value::Null))
            }
            "demo-capture-stop" => {
                self.stop_capture().await?;
                Ok(json!({"ok":true}))
            }
            _ => Err("Unknown demo transport operation".into()),
        }
    }
    async fn start_capture(&self, target: &str) -> Result<Value, String> {
        let _lifecycle = self.lifecycle.lock().await;
        let mut capture = self.capture.lock().await;
        if capture.is_some() {
            return Err("Demo recording already active".into());
        }
        if self.current().as_deref() != Some(target) {
            return Err("Demo target is no longer current".into());
        }
        let pin = self.pin(Some(target))?;
        let browser = self.browser.clone();
        let attachment = pin.broker.lease.attachment.clone();
        let mut events = browser.subscribe();
        let latest = Arc::new(Mutex::new(None));
        let frames = latest.clone();
        let task_client = browser.clone();
        let owner = attachment.clone();
        let task = tokio::spawn(async move {
            let mut seq = 0u64;
            loop {
                match tokio::select! {e=events.recv()=>e,_=task_client.wait_closed()=>break} {
                    Ok(e)
                        if e.method == "Page.screencastFrame"
                            && e.session_id.as_deref() == Some(&owner) =>
                    {
                        let p = e.params;
                        if task_client
                            .send(
                                "Page.screencastFrameAck",
                                json!({"sessionId":p["sessionId"]}),
                                Some(&owner),
                            )
                            .await
                            .is_err()
                        {
                            break;
                        }
                        if let Some(data) = p["data"]
                            .as_str()
                            .filter(|s| !s.is_empty() && s.len() < 6_000_000)
                        {
                            seq += 1;
                            *frames.lock().unwrap() = Some(
                                json!({"seq":seq,"data":data,"width":p["metadata"]["deviceWidth"],"height":p["metadata"]["deviceHeight"]}),
                            );
                        }
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => break,
                    Err(_) => break,
                }
            }
        });
        let c = Capture {
            target: target.into(),
            attachment: attachment.clone(),
            _pin: pin,
            latest,
            task,
        };
        let result = async {
            browser
                .send("Target.activateTarget", json!({"targetId":target}), None)
                .await
                .map_err(|e| e.to_string())?;
            browser
                .send("Page.bringToFront", json!({}), Some(&attachment))
                .await
                .map_err(|e| e.to_string())?;
            browser
                .send(
                    "Page.startScreencast",
                    json!({"format":"jpeg","everyNthFrame":1,"maxWidth":1280,"maxHeight":720}),
                    Some(&attachment),
                )
                .await
                .map_err(|e| e.to_string())?;
            browser
                .send(
                    "Page.captureScreenshot",
                    json!({"format":"jpeg","quality":80}),
                    Some(&attachment),
                )
                .await
                .map_err(|e| e.to_string())?;
            Ok::<_, String>(())
        }
        .await;
        if let Err(e) = result {
            if browser
                .send("Page.stopScreencast", json!({}), Some(&attachment))
                .await
                .is_err()
            {
                *capture = Some(c);
                return Err(format!("{e}; capture ownership retained"));
            }
            return Err(e);
        }
        *capture = Some(c);
        Ok(json!({"ok":true,"target_id":target}))
    }
    pub(in crate::session) async fn stop_capture(&self) -> Result<(), String> {
        let mut capture = self.capture.lock().await;
        if let Some(c) = capture.as_ref() {
            self.browser
                .send("Page.stopScreencast", json!({}), Some(&c.attachment))
                .await
                .map_err(|e| e.to_string())?;
        }
        capture.take();
        Ok(())
    }
    pub(super) async fn recording(&self) -> bool {
        self.capture.lock().await.is_some()
    }
}
pub(super) fn new_capture() -> Arc<AsyncMutex<Option<Capture>>> {
    Arc::new(AsyncMutex::new(None))
}

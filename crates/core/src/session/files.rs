use super::helpers::BrowserBroker;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{io::Read, path::PathBuf};
use webhelm_protocol::undefined;

fn path(value: &Value) -> Result<PathBuf, String> {
    let path = PathBuf::from(value.as_str().ok_or("Expected file path")?);
    if path.is_absolute() {
        Ok(path)
    } else {
        Ok(std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(path))
    }
}
impl BrowserBroker {
    pub(super) async fn screenshot(&self, output: &Value) -> Result<Value, String> {
        let r = self
            .cdp("Page.captureScreenshot", json!({"format":"png"}))
            .await?;
        let data = r["data"].as_str().ok_or("Missing screenshot data")?;
        if output != &undefined() && !output.is_null() {
            let filename = path(output)?;
            let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
            self.check()?;
            tokio::task::spawn_blocking(move || std::fs::write(filename, bytes))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
        }
        Ok(json!(data))
    }
    pub(super) async fn upload(&self, args: Vec<Value>) -> Result<Value, String> {
        let selector = args
            .first()
            .and_then(Value::as_str)
            .ok_or("Expected upload selector")?
            .to_owned();
        let value = args.get(1).ok_or("Missing upload files")?;
        let values = if let Some(list) = value.as_array() {
            list.clone()
        } else {
            vec![value.clone()]
        };
        let files = values.iter().map(path).collect::<Result<Vec<_>, _>>()?;
        let options = args.get(2).cloned().unwrap_or_else(|| json!({}));
        let deep = options["deep"].as_bool().unwrap_or(false);
        let hash = options.get("sha256").cloned().filter(|v| *v != undefined());
        let files = tokio::task::spawn_blocking(move || {
            if files.is_empty() || files.iter().any(|f| !f.is_file()) {
                return Err("invalid upload files".to_owned());
            }
            if let Some(h) = hash {
                let h = h.as_str().ok_or("invalid upload hash")?;
                if files.len() != 1 || h.len() != 64 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err("invalid upload hash".into());
                }
                let mut file = std::fs::File::open(&files[0]).map_err(|e| e.to_string())?;
                let mut digest = Sha256::new();
                let mut buf = [0u8; 65536];
                loop {
                    let n = file.read(&mut buf).map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    digest.update(&buf[..n]);
                }
                if digest
                    .finalize()
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>()
                    != h.to_ascii_lowercase()
                {
                    return Err("upload_media_hash_mismatch".into());
                }
            }
            Ok(files)
        })
        .await
        .map_err(|e| e.to_string())??;
        self.check()?;
        let root = self.cdp("DOM.getDocument", json!({"depth":-1})).await?;
        let found = self
            .cdp(
                "DOM.querySelector",
                json!({"nodeId":root["root"]["nodeId"],"selector":selector}),
            )
            .await?;
        let mut node = found["nodeId"].as_u64().unwrap_or(0);
        let mut search = None;
        let result = async {
            if node == 0 && deep {
                let s = self
                    .cdp("DOM.performSearch", json!({"query":selector}))
                    .await?;
                search = s["searchId"].as_str().map(str::to_owned);
                if s["resultCount"] != 1 {
                    return Err("file input search must match exactly one element".into());
                }
                let found = self
                    .cdp(
                        "DOM.getSearchResults",
                        json!({"searchId":search,"fromIndex":0,"toIndex":1}),
                    )
                    .await?;
                node = found["nodeIds"][0].as_u64().unwrap_or(0);
            }
            if node == 0 {
                return Err(format!("upload input not found: {selector}"));
            }
            self.cdp(
                "DOM.setFileInputFiles",
                json!({"nodeId":node,"files":files}),
            )
            .await?;
            Ok(json!({"uploaded":true}))
        }
        .await;
        if let Some(id) = search {
            let _ = self
                .browser
                .send(
                    "DOM.discardSearchResults",
                    json!({"searchId":id}),
                    Some(&self.lease.attachment),
                )
                .await;
        }
        result
    }
}

//! One-shot owned-frame JSON response observation. Never expose cookies,
//! headers, request bodies or other targets' traffic to Action workers.
use super::helpers::BrowserBroker;
use crate::browser::CdpEvent;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::time::{Instant, sleep, timeout};
use tokio_tungstenite::tungstenite::http::Uri;

const MAX_BYTES: u64 = 8 * 1024 * 1024;
struct WebUrl {
    uri: Uri,
    origin: (String, String, u16),
}
impl WebUrl {
    fn parse(s: &str) -> Result<Self, String> {
        // Deliberately reject ambiguous noncanonical inputs rather than
        // broaden a response match. CDP navigation uses this same URI.
        if s.contains('#')
            || s.contains('\\')
            || s.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("wait_for_response requires HTTPS or loopback HTTP URLs".into());
        }
        let uri: Uri = s.parse().map_err(|_| "invalid response URL")?;
        let scheme = uri.scheme_str().ok_or("Missing URL scheme")?;
        let host = uri.host().ok_or("Missing URL host")?.to_ascii_lowercase();
        let authority = uri.authority().ok_or("Missing URL authority")?;
        if authority.as_str().contains('@')
            || !(scheme == "https"
                || scheme == "http" && matches!(host.as_str(), "localhost" | "127.0.0.1" | "[::1]"))
        {
            return Err("wait_for_response requires HTTPS or loopback HTTP URLs".into());
        }
        let port = uri
            .port_u16()
            .unwrap_or(if scheme == "https" { 443 } else { 80 });
        let origin = (scheme.to_owned(), host, port);
        Ok(Self { uri, origin })
    }
    fn matches(&self, s: &str) -> bool {
        Self::parse(s).is_ok_and(|u| {
            u.origin == self.origin
                && u.uri.path() == self.uri.path()
                && self.uri.query().is_none_or(|q| u.uri.query() == Some(q))
        })
    }
}
struct Options {
    expected: WebUrl,
    page: WebUrl,
    timeout_ms: u64,
    max_bytes: u64,
}
fn options(v: &Value) -> Result<Options, String> {
    let expected = WebUrl::parse(v["url"].as_str().ok_or("Missing response URL")?)?;
    let page = WebUrl::parse(v["navigate"].as_str().ok_or("Missing navigation URL")?)?;
    if expected.origin != page.origin {
        return Err("response and navigation must share an origin".into());
    }
    let number = |key: &str, default: u64, max: u64| -> Result<u64, String> {
        let n = match v.get(key) {
            None => default,
            Some(v) => v.as_u64().ok_or("invalid response timeout or size limit")?,
        };
        if n == 0 || n > max {
            Err("invalid response timeout or size limit".into())
        } else {
            Ok(n)
        }
    };
    Ok(Options {
        expected,
        page,
        timeout_ms: number("timeout_ms", 15000, 30000)?,
        max_bytes: number("max_bytes", MAX_BYTES, MAX_BYTES)?,
    })
}
#[derive(Default)]
struct Request {
    loader: String,
    frame: String,
    url: Option<String>,
    bytes: Option<u64>,
}
fn json_mime(s: &str) -> bool {
    let s = s
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    s == "application/json"
        || s.strip_prefix("application/")
            .is_some_and(|m| m.ends_with("+json"))
}
fn observe(e: CdpEvent, attachment: &str, opts: &Options, requests: &mut HashMap<String, Request>) {
    if e.session_id.as_deref() != Some(attachment) {
        return;
    }
    let p = e.params;

    let Some(id) = p["requestId"].as_str() else {
        return;
    };
    match e.method.as_str() {
        "Network.requestWillBeSent" => {
            requests.remove(id);
            if requests.len() < 32
                && p["request"]["method"] == "GET"
                && p["request"]["url"]
                    .as_str()
                    .is_some_and(|u| opts.expected.matches(u))
                && let (Some(loader), Some(frame)) = (p["loaderId"].as_str(), p["frameId"].as_str())
            {
                requests.insert(
                    id.into(),
                    Request {
                        loader: loader.into(),
                        frame: frame.into(),
                        ..Default::default()
                    },
                );
            }
        }
        "Network.responseReceived" => {
            let r = &p["response"];
            if let Some(req) = requests.get_mut(id) {
                if r["status"] == 200
                    && r["mimeType"].as_str().is_some_and(json_mime)
                    && r["url"].as_str().is_some_and(|u| opts.expected.matches(u))
                {
                    req.url = r["url"].as_str().map(str::to_owned);
                } else {
                    requests.remove(id);
                }
            }
        }
        "Network.loadingFailed" => {
            requests.remove(id);
        }
        "Network.loadingFinished" => {
            if let Some(req) = requests.get_mut(id) {
                if req.url.is_some() {
                    req.bytes = p["encodedDataLength"]
                        .as_f64()
                        .filter(|v| v.is_finite() && *v >= 0.0)
                        .map(|v| v.ceil() as u64);
                } else {
                    requests.remove(id);
                }
            }
        }
        _ => {}
    }
}

impl BrowserBroker {
    pub(super) async fn observe_response(&self, options_value: &Value) -> Result<Value, String> {
        let opts = options(options_value)?;
        self.check_current()?;
        let mut rx = self.browser.subscribe();
        let mut requests: HashMap<String, Request> = HashMap::new();
        let mut navigation = None;
        let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms);
        // Register before navigation, and continue draining events while
        // awaiting navigation so a fast response can't be missed.
        let nav = async {
            self.check_current()
                .map_err(crate::browser::CdpError::Invalid)?;
            self.browser
                .send(
                    "Page.navigate",
                    json!({"url":opts.page.uri.to_string()}),
                    Some(&self.lease.attachment),
                )
                .await
        };
        tokio::pin!(nav);
        let answer = loop {
            if self.check_current().is_err() || Instant::now() >= deadline {
                break None;
            }
            if let Some((loader, frame)) = &navigation
                && let Some((id, req)) = requests.iter().find(|(_, r)| {
                    &r.loader == loader && &r.frame == frame && r.url.is_some() && r.bytes.is_some()
                })
            {
                if req.bytes.unwrap() > opts.max_bytes {
                    break None;
                }
                break Some((id.clone(), req.url.clone().unwrap()));
            }
            tokio::select! {
                r=&mut nav,if navigation.is_none()=>{
                    let Ok(v)=r else{return Ok(Value::Null);};
                    if v.get("errorText").is_some(){return Ok(Value::Null);}
                    let (Some(loader),Some(frame))=(v["loaderId"].as_str(),v["frameId"].as_str())else{return Ok(Value::Null);};
                    navigation=Some((loader.to_owned(),frame.to_owned()));
                }
                event=rx.recv()=>match event{
                    Ok(e)=>observe(e,&self.lease.attachment,&opts,&mut requests),
                    Err(_)=>break None,
                },
                _=sleep(Duration::from_millis(25))=>{},
            }
        };
        // The already-issued navigation remains an effect until CDP
        // acknowledges it. Don't release the lease on observer expiry alone.
        if navigation.is_none() {
            let _ = nav.await;
        }
        let Some((id, url)) = answer else {
            return Ok(Value::Null);
        };
        if self.check_current().is_err() {
            return Ok(Value::Null);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(Value::Null);
        }
        let result = timeout(
            left,
            self.cdp("Network.getResponseBody", json!({"requestId":id})),
        )
        .await;
        let Ok(Ok(v)) = result else {
            return Ok(Value::Null);
        };
        let Some(body) = v["body"].as_str() else {
            return Ok(Value::Null);
        };
        let bytes = if v["base64Encoded"] == true {
            if body.len() as u64 > opts.max_bytes.div_ceil(3) * 4 {
                return Ok(Value::Null);
            }
            match STANDARD.decode(body) {
                Ok(v) => v,
                Err(_) => return Ok(Value::Null),
            }
        } else {
            body.as_bytes().to_vec()
        };
        if bytes.len() as u64 > opts.max_bytes || self.check_current().is_err() {
            return Ok(Value::Null);
        }
        let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
            return Ok(Value::Null);
        };
        Ok(json!({"status":200,"url":url,"json":value}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_response_url_matching() {
        let u = WebUrl::parse("https://Example.com:443/api?a=1").unwrap();
        assert!(u.matches("https://example.com/api?a=1"));
        assert!(!u.matches("https://example.com/api?a=2"));
        assert!(!u.matches("https://other.com/api?a=1"));
        assert!(WebUrl::parse("http://example.com/api").is_err());
        assert!(WebUrl::parse("https://u:p@example.com/api").is_err());
        assert!(WebUrl::parse("https://example.com/api#x").is_err());
        assert!(
            options(&json!({"url":"https://example.com/api","navigate":"https://other.com"}))
                .is_err()
        );
        assert!(options(&json!({"url":"https://example.com/api","navigate":"https://example.com","max_bytes":0})).is_err());
    }
}

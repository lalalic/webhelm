//! Stable loopback origin for persistent Chrome Workspace Idle/Lease pages.
//! Serves a strict read-only allowlist; no cookies, writes or browser controls.
use std::path::{Path, PathBuf};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
const MAX_REQUEST: usize = 4096;
fn content(route: &str) -> Option<(&str, &'static str)> {
    let mime = if route.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if route.ends_with(".mjs") {
        "text/javascript; charset=utf-8"
    } else if route.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if route.ends_with(".svg") {
        "image/svg+xml"
    } else {
        return None;
    };
    match route {
        "/helm.html"
        | "/workspace.html"
        | "/workspace-page.mjs"
        | "/i18n.mjs"
        | "/idle-commerce.mjs"
        | "/idle-bridge.mjs"
        | "/commerce-config.mjs"
        | "/ad-creative.mjs"
        | "/ad-placeholder.svg"
        | "/ad-placeholder-zh.svg"
        | "/_locales/en/messages.json"
        | "/_locales/zh_CN/messages.json" => Some((&route[1..], mime)),
        _ => None,
    }
}
async fn respond(mut stream: TcpStream, root: &Path, port: u16) -> Result<(), String> {
    let mut req = [0u8; MAX_REQUEST];
    let mut used = 0;
    while used < MAX_REQUEST {
        let size = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            stream.read(&mut req[used..]),
        )
        .await
        .map_err(|_| "Request timeout")?
        .map_err(|e| e.to_string())?;
        if size == 0 {
            break;
        }
        used += size;
        if req[..used].windows(4).any(|bytes| bytes == b"\r\n\r\n") {
            break;
        }
    }
    let request = std::str::from_utf8(&req[..used]).map_err(|e| e.to_string())?;
    let first = request.lines().next().unwrap_or("");
    let mut fields = first.split_whitespace();
    let method = fields.next().unwrap_or("");
    let path = fields.next().unwrap_or("").split('?').next().unwrap_or("");
    let host = request
        .lines()
        .any(|line| line.eq_ignore_ascii_case(&format!("Host: 127.0.0.1:{port}")));
    let permitted = matches!(method, "GET" | "HEAD") && host;
    let (status, mime, body) = if permitted {
        if path == "/health" {
            (
                "200 OK",
                "text/plain; charset=utf-8",
                b"webhelm-idle-v1".to_vec(),
            )
        } else if let Some((file, mime)) = content(path) {
            match std::fs::read(root.join(file)) {
                Ok(bytes) => ("200 OK", mime, bytes),
                Err(_) => ("404 Not Found", "text/plain", b"Not found".to_vec()),
            }
        } else {
            ("404 Not Found", "text/plain", b"Not found".to_vec())
        }
    } else {
        ("403 Forbidden", "text/plain", b"Forbidden".to_vec())
    };
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nCross-Origin-Resource-Policy: same-origin\r\nContent-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://webhelm-commerce-v2-staging.lalalic-48f.workers.dev; img-src 'self' https: blob: data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(headers.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    if method != "HEAD" {
        stream.write_all(&body).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}
async fn start(repo: &Path, port: u16) -> Result<(u16, tokio::task::JoinHandle<()>), String> {
    let root = repo.join("runtime/extension");
    if !root.join("helm.html").is_file() {
        return Err("Missing Idle HTML in Runtime release".into());
    }
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("Idle host bind 127.0.0.1:{port}: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    Ok((
        port,
        tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        let root: PathBuf = root.clone();
                        tokio::spawn(async move {
                            let _ = respond(stream, &root, port).await;
                        });
                    }
                    Err(e) => {
                        eprintln!("Idle host accept: {e}");
                        break;
                    }
                }
            }
        }),
    ))
}

async fn setting(
    node: &Path,
    repo: &Path,
    config: &Path,
    operation: &str,
    value: &str,
) -> Result<u16, String> {
    let output = tokio::process::Command::new(node)
        .arg(repo.join("runtime/idle-config.mjs"))
        .arg(operation)
        .arg(config)
        .arg(value)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!(
            "Idle configuration: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<u16>()
        .map_err(|e| e.to_string())
}

async fn configured_host(
    repo: &Path,
    node: &Path,
    config: &Path,
    extension: &webhelm_core::session::extension::ExtensionRpc,
) -> Result<tokio::task::JoinHandle<()>, String> {
    let state = extension.upgrade_eval("(async()=>{const r=await globalThis.browserWorkspaceManagerRpc({method:'workspace.idle.status',args:{}});if(r?.ok&&r.result?.dynamic===true)return r.result;const d=await chrome.storage.local.get('webhelm.idle-origin.v1');return {dynamic:false,origin:d['webhelm.idle-origin.v1']??null};})()").await?;
    let requested = setting(node, repo, config, "select", &state.to_string()).await?;
    let (port, task) = start(repo, requested).await?;
    let result = async {
        if setting(node, repo, config, "remember", &port.to_string()).await? != port {
            return Err("Idle port persistence mismatch".into());
        }
        if state["dynamic"] == true && state["origin"].is_null() {
            let expression = format!("globalThis.browserWorkspaceManagerRpc({{method:'workspace.idle.configure',args:{{origin:'http://127.0.0.1:{port}'}}}})");
            let result = extension.upgrade_eval(&expression).await?;
            if result["ok"] != true || result["result"]["origin"] != format!("http://127.0.0.1:{port}") {
                return Err("Idle origin configuration failed".into());
            }
        }
        Ok(())
    }.await;
    if let Err(error) = result {
        task.abort();
        return Err(error);
    }
    Ok(task)
}
pub(super) async fn managed(
    config: &super::config::Config,
    extension: &webhelm_core::session::extension::ExtensionRpc,
) -> Result<Option<tokio::task::JoinHandle<()>>, String> {
    match &config.managed {
        Some(m) => Ok(Some(
            configured_host(&config.repo, &config.node, &m.config, extension).await?,
        )),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::{content, start};
    #[tokio::test]
    async fn independent_ports_and_stable_rebind() {
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let (a, first) = start(&repo, 0).await.unwrap();
        let (b, second) = start(&repo, 0).await.unwrap();
        assert_ne!(a, b);
        first.abort();
        let _ = first.await;
        let (rebound, third) = start(&repo, a).await.unwrap();
        assert_eq!(a, rebound);
        second.abort();
        third.abort();
    }
    #[test]
    fn only_public_assets() {
        assert!(content("/helm.html").is_some());
        assert!(content("/workspace-page.mjs").is_some());
        assert!(content("/_locales/zh_CN/messages.json").is_some());
        for denied in [
            "/manifest.json",
            "/service-worker.mjs",
            "/../Cargo.toml",
            "/favicon.ico",
            "/helm.html/other",
        ] {
            assert!(content(denied).is_none(), "{denied}");
        }
    }
}

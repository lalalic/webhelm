//! Stable loopback origin for persistent Chrome Workspace Idle/Lease pages.
//! Serves a strict read-only allowlist; no cookies, writes or browser controls.
use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
pub const PORT: u16 = 19481;
pub const ORIGIN: &str = "http://127.0.0.1:19481";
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
async fn respond(mut stream: TcpStream, root: &Path) -> Result<(), String> {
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
        .any(|line| line.eq_ignore_ascii_case(&format!("Host: 127.0.0.1:{PORT}")));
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
pub async fn start(repo: &Path) -> Result<tokio::task::JoinHandle<()>, String> {
    let root = repo.join("runtime/extension");
    if !root.join("helm.html").is_file() {
        return Err("Missing Idle HTML in Runtime release".into());
    }
    let addr: SocketAddr = ORIGIN
        .trim_start_matches("http://")
        .parse()
        .map_err(|e: std::net::AddrParseError| e.to_string())?;
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Idle host bind {addr}: {e}"))?;
    Ok(tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let root: PathBuf = root.clone();
                    tokio::spawn(async move {
                        let _ = respond(stream, &root).await;
                    });
                }
                Err(e) => {
                    eprintln!("Idle host accept: {e}");
                    break;
                }
            }
        }
    }))
}
#[cfg(test)]
mod tests {
    use super::content;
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

pub async fn managed(
    repo: &Path,
    enabled: bool,
) -> Result<Option<tokio::task::JoinHandle<()>>, String> {
    if enabled {
        Ok(Some(start(repo).await?))
    } else {
        Ok(None)
    }
}

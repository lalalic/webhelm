use super::{CONNECT_TIMEOUT, transport_error, validate_url};
use serde_json::Value;
use std::io;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

const LIMIT: usize = 1024 * 1024;

// Chrome's local /json/version uses Content-Length; do not wait for a
// keep-alive connection to close. No redirects, proxies or remote endpoint.
async fn response(socket: &mut TcpStream) -> io::Result<Value> {
    let mut data = Vec::new();
    let mut buf = [0; 8192];
    let (body, length) = loop {
        if let Some(split) = data.windows(4).position(|b| b == b"\r\n\r\n") {
            let header = std::str::from_utf8(&data[..split]).map_err(transport_error)?;
            let mut lines = header.lines();
            if !lines
                .next()
                .is_some_and(|l| l.starts_with("HTTP/1.1 200 ") || l.starts_with("HTTP/1.0 200 "))
            {
                return Err(io::Error::other("CDP discovery HTTP request failed"));
            }
            let mut length = None;
            for line in lines {
                if let Some((key, value)) = line.split_once(':') {
                    if key.eq_ignore_ascii_case("transfer-encoding") {
                        return Err(io::Error::other(
                            "Unsupported CDP discovery transfer encoding",
                        ));
                    }
                    if key.eq_ignore_ascii_case("content-length") {
                        if length.is_some() {
                            return Err(io::Error::other("Duplicate Content-Length"));
                        }
                        length = Some(value.trim().parse::<usize>().map_err(transport_error)?);
                    }
                }
            }
            let n = length.ok_or_else(|| io::Error::other("Missing CDP Content-Length"))?;
            if n > LIMIT.saturating_sub(split + 4) {
                return Err(io::Error::other("CDP discovery response too large"));
            }
            break (split + 4, n);
        }
        let n = socket.read(&mut buf).await?;
        if n == 0 || n > LIMIT.saturating_sub(data.len()) {
            return Err(io::Error::other("Invalid CDP HTTP response"));
        }
        data.extend_from_slice(&buf[..n]);
    };
    while data.len() < body + length {
        let n = socket.read(&mut buf).await?;
        if n == 0 || n > LIMIT.saturating_sub(data.len()) {
            return Err(io::Error::other("Truncated CDP discovery response"));
        }
        data.extend_from_slice(&buf[..n]);
    }
    serde_json::from_slice(&data[body..body + length]).map_err(transport_error)
}

pub async fn discover(port: u16) -> io::Result<String> {
    timeout(CONNECT_TIMEOUT, async {
        let mut socket = TcpStream::connect(("127.0.0.1", port)).await?;
        socket.write_all(format!("GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").as_bytes()).await?;
        let json=response(&mut socket).await?;
        let url=json["webSocketDebuggerUrl"].as_str().ok_or_else(||io::Error::other("Missing browser WebSocket URL"))?;
        validate_url(url).map_err(transport_error)?;
        let uri:tokio_tungstenite::tungstenite::http::Uri=url.parse().map_err(transport_error)?;
        if uri.port_u16()!=Some(port){return Err(io::Error::other("CDP discovery port mismatch"));}
        Ok(url.to_owned())
    }).await.map_err(|_|io::Error::new(io::ErrorKind::TimedOut,"CDP discovery timed out"))?
}

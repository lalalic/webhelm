//! Versioned worker transport. Values are JSON wire values, including $wh tags.
//! Core code does not deserialize them into JS-specific object types.
use serde_json::{Value, json};
use std::io;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};

pub const VERSION: u64 = 1;
pub const ASYNC_FD: i32 = 3;
pub const SYNC_FD: i32 = 4;
pub const MAX_FRAME: usize = 64 * 1024 * 1024;
pub const MAX_SYNC_FRAME: usize = 2 * 1024 * 1024;

pub fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

pub fn undefined() -> Value {
    json!({"$wh": "undefined"})
}

pub fn encode(message: &Value, limit: usize) -> io::Result<Vec<u8>> {
    if !message.is_object() {
        return Err(invalid("Worker message must be an object"));
    }
    let mut bytes = serde_json::to_vec(&json!({"v": VERSION, "message": message}))
        .map_err(|e| invalid(e.to_string()))?;
    if bytes.len() >= limit {
        return Err(invalid("Worker frame too large"));
    }
    bytes.push(b'\n');
    Ok(bytes)
}

pub fn decode(frame: &[u8], limit: usize) -> io::Result<Value> {
    if frame.len() > limit {
        return Err(invalid("Worker frame too large"));
    }
    let bytes = frame
        .strip_suffix(b"\n")
        .ok_or_else(|| invalid("Unterminated Worker frame"))?;
    let mut envelope: Value = serde_json::from_slice(bytes).map_err(|e| invalid(e.to_string()))?;
    if envelope["v"].as_u64() != Some(VERSION) || !envelope["message"].is_object() {
        return Err(invalid("Unsupported Worker protocol version or envelope"));
    }
    Ok(envelope["message"].take())
}

/// A bounded, cancellation-safe reader for LF-delimited JSON. Partial frame
/// bytes stay in the reader when select! chooses another channel.
pub struct FrameReader<R> {
    inner: R,
    partial: Vec<u8>,
    limit: usize,
}

impl<R: AsyncBufRead + Unpin> FrameReader<R> {
    pub fn new(inner: R, limit: usize) -> Self {
        Self {
            inner,
            partial: Vec::new(),
            limit,
        }
    }

    pub async fn receive(&mut self) -> io::Result<Value> {
        loop {
            let available = self.inner.fill_buf().await?;
            if available.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Worker channel disconnected",
                ));
            }
            let end = available.iter().position(|&b| b == b'\n');
            let n = end.map_or(available.len(), |i| i + 1);
            if n > self.limit.saturating_sub(self.partial.len()) {
                return Err(invalid("Worker frame too large"));
            }
            self.partial.extend_from_slice(&available[..n]);
            self.inner.consume(n);
            if end.is_some() {
                let value = decode(&self.partial, self.limit);
                self.partial.clear();
                return value;
            }
        }
    }
}

pub async fn send<W: AsyncWrite + Unpin>(
    writer: &mut W,
    message: &Value,
    limit: usize,
) -> io::Result<()> {
    writer.write_all(&encode(message, limit)?).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{BufReader, duplex};

    #[test]
    fn wire_roundtrip_and_limits() {
        let m = json!({"text":"中文😀","value":undefined(),"literal":{"$wh":"object","value":{"$wh":"undefined"}}});
        let frame = encode(&m, MAX_FRAME).unwrap();
        assert_eq!(decode(&frame, MAX_FRAME).unwrap(), m);
        assert!(encode(&m, frame.len() - 1).is_err());
        assert!(decode(&frame, frame.len() - 1).is_err());
        assert!(decode(b"{\"v\":2,\"message\":{}}\n", MAX_FRAME).is_err());
        assert!(decode(b"{\"v\":1,\"message\":[]}\n", MAX_FRAME).is_err());
        assert!(decode(b"\xff\n", MAX_FRAME).is_err());
        assert!(decode(b"{}", MAX_FRAME).is_err());
    }

    #[tokio::test]
    async fn partial_read_survives_cancellation_and_multiple_frames() {
        let (mut writer, reader) = duplex(128);
        let mut reader = FrameReader::new(BufReader::new(reader), 128);
        let frame = encode(&json!({"text":"中文😀"}), 128).unwrap();
        let split = frame.iter().position(|&b| b >= 128).unwrap() + 1;
        writer.write_all(&frame[..split]).await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(10), reader.receive())
                .await
                .is_err()
        );
        writer.write_all(&frame[split..]).await.unwrap();
        writer.write_all(&frame).await.unwrap();
        assert_eq!(reader.receive().await.unwrap(), json!({"text":"中文😀"}));
        assert_eq!(reader.receive().await.unwrap(), json!({"text":"中文😀"}));
    }

    #[tokio::test]
    async fn oversized_unterminated_frame_fails_before_eof() {
        let (mut writer, reader) = duplex(128);
        let mut reader = FrameReader::new(BufReader::new(reader), 8);
        writer.write_all(b"123456789").await.unwrap();
        assert_eq!(
            reader.receive().await.unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}

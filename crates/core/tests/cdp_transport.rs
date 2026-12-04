use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};
use tokio_tungstenite::{accept_async, tungstenite::Message};
use webhelm_core::browser::{CdpClient, CdpError};

#[tokio::test]
async fn correlates_out_of_order_responses_and_routes_events() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "ws://{}/devtools/browser/fixture",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();
        let a: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        let b: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        for msg in [b, a] {
            ws.send(Message::Text(json!({"id":msg["id"],"sessionId":msg["sessionId"],"result":{"method":msg["method"]}}).to_string().into())).await.unwrap();
        }
        ws.send(Message::Text(
            json!({"method":"Page.loadEventFired","params":{"timestamp":1},"sessionId":"a"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let _ = ws.next().await;
    });
    let c = CdpClient::connect(&url).await.unwrap();
    let mut events = c.subscribe();
    let (a, b) = tokio::join!(
        c.send("fixture.a", json!({}), Some("a")),
        c.send("fixture.b", json!({}), Some("b"))
    );
    assert_eq!(a.unwrap()["method"], "fixture.a");
    assert_eq!(b.unwrap()["method"], "fixture.b");
    let event = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event.method, "Page.loadEventFired");
    assert_eq!(event.session_id.as_deref(), Some("a"));
    c.close().await;
    server.await.unwrap();
}

#[tokio::test]
async fn timeout_late_reply_and_disconnect_never_replay() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "ws://{}/devtools/browser/fixture",
        listener.local_addr().unwrap()
    );
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();
        let first: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        sleep(Duration::from_millis(120)).await;
        ws.send(Message::Text(
            json!({"id":first["id"],"result":{"late":true}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let second: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_ne!(first["id"], second["id"]);
        ws.send(Message::Text(
            json!({"id":second["id"],"result":{"ok":true}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let third: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(third["method"], "fixture.disconnect");
        drop(ws);
    });
    let c = CdpClient::connect(&url).await.unwrap();
    assert!(matches!(
        c.send_with_timeout("fixture.slow", json!({}), None, Duration::from_millis(30))
            .await,
        Err(CdpError::Timeout(_))
    ));
    assert_eq!(
        c.send("fixture.next", json!({}), None).await.unwrap()["ok"],
        true
    );
    assert!(matches!(
        c.send("fixture.disconnect", json!({}), None).await,
        Err(CdpError::Disconnected(_))
    ));
    c.wait_closed().await;
    assert!(c.is_closed());
    assert!(c.send("fixture.never", json!({}), None).await.is_err());
    server.await.unwrap();
}

#[tokio::test]
async fn reject_one_attachment_without_disrupting_other() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "ws://{}/devtools/browser/fixture",
        listener.local_addr().unwrap()
    );
    let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(stream).await.unwrap();
        let a: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        seen_tx.send(()).unwrap();
        let b: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(a["sessionId"], "a");
        assert_eq!(b["sessionId"], "b");
        ws.send(Message::Text(
            json!({"id":b["id"],"sessionId":"b","result":{"ok":true}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let _ = ws.next().await;
    });
    let c = CdpClient::connect(&url).await.unwrap();
    let a = tokio::spawn({
        let c = c.clone();
        async move { c.send("fixture.a", json!({}), Some("a")).await }
    });
    seen_rx.await.unwrap();
    c.reject_session("a", "target destroyed; delivery uncertain")
        .await
        .unwrap();
    assert!(matches!(a.await.unwrap(), Err(CdpError::Disconnected(_))));
    assert_eq!(
        c.send("fixture.b", json!({}), Some("b")).await.unwrap()["ok"],
        true
    );
    c.close().await;
    server.await.unwrap();
}

// Real browser regression for the R3 helpers, using no authenticated site.
#[path = "support/chrome.rs"]
mod support;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use support::chrome;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use webhelm_core::{
    browser::BrowserConnection,
    session::{ManagedSession, extension::ExtensionRpc, lease::LeasePool},
};

const DEADLINE: Duration = Duration::from_secs(15);
const PAGE: &str = r#"<!doctype html><title>Helper fixture</title><button>Test button</button><input id="file" type="file">
<script>
document.modelContext.registerTool({
 name:'get_state',description:'Read state',inputSchema:{type:'object',properties:{}},
 annotations:{readOnlyHint:true},execute:()=>({content:[{type:'text',text:'fixture state'}]})
});
document.modelContext.registerTool({
 name:'set_state',description:'Change button',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']},
 execute:({text})=>{document.querySelector('button').textContent=text;return {content:[{type:'text',text:'updated'}]};}
});
fetch('/api?test=1').then(r=>r.json());
</script>"#;
async fn serve(mut stream: TcpStream) {
    let mut request = Vec::new();
    let mut buf = [0; 4096];
    while !request.windows(4).any(|b| b == b"\r\n\r\n") && request.len() < 16384 {
        let Ok(n) = stream.read(&mut buf).await else {
            return;
        };
        if n == 0 {
            return;
        }
        request.extend_from_slice(&buf[..n]);
    }
    let raw = String::from_utf8_lossy(&request);
    let path = raw.split_whitespace().nth(1).unwrap_or("");
    let (mime, body) = if path.starts_with("/api?") {
        ("application/json", r#"{"ok":true,"text":"中文"}"#)
    } else if path == "/empty" {
        ("text/html", "<title>Empty fixture</title>")
    } else {
        ("text/html", PAGE)
    };
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
}
async fn value(session: &ManagedSession, code: &str) -> Value {
    session.exec(code, DEADLINE).await.unwrap().result.unwrap()["value"].clone()
}

#[tokio::test]
#[ignore = "requires real Chrome with WebMCP support and Node; isolated profile"]
async fn native_webmcp_json_observation_and_verified_file_upload() {
    let (chrome, port) = chrome().await;
    let mut connection = BrowserConnection::new(port);
    let c = connection.get().await.unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let extension = Arc::new(ExtensionRpc::new(c.clone()));
    extension
        .load(&root.join("runtime/extension"))
        .await
        .unwrap();
    let pool = Arc::new(LeasePool::new(c.clone(), extension));
    let workspace = pool.ensure_default().await.unwrap();
    let node =
        PathBuf::from(std::env::var_os("WEBHELM_TEST_NODE_BIN").unwrap_or_else(|| "node".into()));
    let entry = root.join("runtime/action-worker/session-process.mjs");
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = server.accept().await {
            tokio::spawn(serve(stream));
        }
    });
    let session = ManagedSession::start(
        c.clone(),
        pool.clone(),
        "helpers".into(),
        &workspace,
        &format!("{origin}/page"),
        &node,
        &entry,
    )
    .await
    .unwrap();
    assert_eq!(value(&session, "await wait_for_load()").await, true);
    let tools = value(&session, "await webmcp.tools({discovery_ms:500})").await;
    assert_eq!(
        tools.as_array().expect("tool definitions").len(),
        2,
        "{tools}"
    );
    assert!(
        tools
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "get_state" && t["annotations"]["readOnly"] == true)
    );
    assert_eq!(
        value(&session, "await webmcp.get_state({})").await,
        json!({"content":[{"type":"text","text":"fixture state"}]})
    );
    assert_eq!(
        value(
            &session,
            "await webmcp.set_state({text:'Native write verified'})"
        )
        .await,
        json!({"content":[{"type":"text","text":"updated"}]})
    );
    assert_eq!(
        value(
            &session,
            r#"await js("document.querySelector('button').textContent")"#
        )
        .await,
        "Native write verified"
    );
    assert_eq!(
        value(&session, "await webmcp.missing({}, {discovery_ms:50})").await,
        Value::Null
    );

    let opts = json!({"url":format!("{origin}/api?test=1"),"navigate":format!("{origin}/page"),"timeout_ms":5000});
    assert_eq!(
        value(&session, &format!("await wait_for_response({opts})")).await,
        json!({"status":200,"url":format!("{origin}/api?test=1"),"json":{"ok":true,"text":"中文"}})
    );
    let too_small = json!({"max_bytes":1,"timeout_ms":3000,"url":format!("{origin}/api?test=1"),"navigate":format!("{origin}/page")});
    assert_eq!(
        value(&session, &format!("await wait_for_response({too_small})")).await,
        Value::Null
    );
    let wrong_query = json!({"timeout_ms":300,"url":format!("{origin}/api?test=2"),"navigate":format!("{origin}/page")});
    assert_eq!(
        value(&session, &format!("await wait_for_response({wrong_query})")).await,
        Value::Null
    );
    assert_eq!(value(&session, "await wait_for_load()").await, true);
    let file = chrome.profile.join("upload-proof.txt");
    let bytes = b"Rust upload proof";
    std::fs::write(&file, bytes).unwrap();
    let hash = Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let invalid = session
        .exec(
            &format!(
                "await upload_file('#file',{},{{sha256:'{}'}})",
                json!(file),
                "0".repeat(64)
            ),
            DEADLINE,
        )
        .await
        .unwrap()
        .result
        .unwrap_err();
    assert!(invalid.message.contains("upload_media_hash_mismatch"));
    assert_eq!(
        value(
            &session,
            &format!(
                "await upload_file('#file',{},{{sha256:{}}})",
                json!(file),
                json!(hash)
            )
        )
        .await,
        json!({"uploaded":true})
    );
    assert_eq!(
        value(
            &session,
            r#"await js("document.querySelector('#file').files[0].name")"#
        )
        .await,
        "upload-proof.txt"
    );
    let shot = chrome.profile.join("proof.png");
    assert!(
        value(
            &session,
            &format!("await capture_screenshot({})", json!(shot))
        )
        .await
        .as_str()
        .unwrap()
        .starts_with("iVBOR")
    );
    assert!(
        std::fs::read(shot)
            .unwrap()
            .starts_with(b"\x89PNG\r\n\x1a\n")
    );
    session.stop(DEADLINE).await.unwrap();
    assert_eq!(pool.held_count().await, 0);
    connection.close().await;
    server.abort();
    println!(
        "RUST HELPERS CHROME PASS: native WebMCP list/read/write/missing, exact JSON network response and size/query rejection, file hash rejection and actual DOM upload, PNG file"
    );
}

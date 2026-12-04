// A Rust controller for the actual production Node worker, without a Node
// daemon or Node-specific IPC. This is an interop probe, not a Rust Core.
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Write},
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::{net::UnixStream, process::CommandExt},
    },
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::Duration,
};

const VERSION: u64 = 1;
const LIMIT: u64 = 64 * 1024 * 1024;

fn receive(reader: &mut BufReader<UnixStream>) -> Value {
    let mut line = String::new();
    use std::io::Read;
    let n = reader
        .take(LIMIT + 1)
        .read_line(&mut line)
        .expect("read wire frame");
    assert!(n > 0 && n as u64 <= LIMIT && line.ends_with('\n'));
    let frame: Value = serde_json::from_str(&line).expect("JSON frame");
    assert_eq!(frame["v"], VERSION);
    frame["message"].clone()
}

fn send(stream: &mut UnixStream, message: Value) {
    let line = serde_json::to_vec(&json!({"v": VERSION, "message": message})).unwrap();
    assert!((line.len() as u64) < LIMIT);
    stream.write_all(&line).unwrap();
    stream.write_all(b"\n").unwrap();
}

fn duplicate(fd: i32) -> OwnedFd {
    // Reserve descriptors above the destination range, preventing dup2
    // aliasing when the child socket descriptors happen to be 3 or 4.
    let new = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10) };
    assert!(new >= 10, "duplicate inherited descriptor");
    unsafe { OwnedFd::from_raw_fd(new) }
}

struct OwnedChild(Child);
impl Drop for OwnedChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn run_request(stream: &mut UnixStream, reader: &mut BufReader<UnixStream>, msg: Value) -> Value {
    let run = msg["run"].clone();
    send(stream, msg);
    loop {
        let m = receive(reader);
        assert_eq!(m["run"], run);
        match m["type"].as_str().unwrap() {
            "helper" => {
                let value = match m["name"].as_str().unwrap() {
                    "probe" => {
                        assert_eq!(m["args"], json!([{"$wh":"undefined"}, "中文😀"]));
                        json!({"from":"rust","text":"中文😀"})
                    }
                    "webmcp.tools" => json!(["fixture-tool"]),
                    _ => panic!("unexpected helper: {m}"),
                };
                send(
                    stream,
                    json!({"type":"helper-result","run":run,"id":m["id"],"value":value}),
                );
            }
            "log" => println!("Worker log: {}", m["line"]),
            "result" => {
                assert_eq!(m["ok"], true, "Worker result: {m}");
                return m["value"].clone();
            }
            _ => panic!("unexpected message: {m}"),
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    assert_eq!(args.len(), 3, "usage: probe NODE WORKER");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixture.mjs");
    let (mut channel, child_async) = UnixStream::pair().unwrap();
    let (mut sync, child_sync) = UnixStream::pair().unwrap();
    for socket in [&channel, &sync] {
        socket
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        socket
            .set_write_timeout(Some(Duration::from_secs(10)))
            .unwrap();
    }
    let a = duplicate(child_async.as_raw_fd());
    let b = duplicate(child_sync.as_raw_fd());
    let mut command = Command::new(&args[1]);
    command
        .arg(&args[2])
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    unsafe {
        command.pre_exec(move || {
            if libc::dup2(a.as_raw_fd(), 3) < 0 || libc::dup2(b.as_raw_fd(), 4) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = OwnedChild(command.spawn().expect("spawn actual Node worker"));
    drop(command);
    drop(child_async);
    drop(child_sync);
    let sync_thread = thread::spawn(move || {
        let mut reader = BufReader::new(sync.try_clone().unwrap());
        for (name, value) in [
            ("target_id", json!("rust-owned-tab")),
            ("events", json!([{"method":"rust-event"}])),
        ] {
            let message = receive(&mut reader);
            assert_eq!(message["run"], 3);
            assert_eq!(message["name"], name);
            send(&mut sync, json!({"value":value}));
        }
    });
    let mut reader = BufReader::new(channel.try_clone().unwrap());
    assert_eq!(receive(&mut reader), json!({"type":"ready"}));
    let first = run_request(
        &mut channel,
        &mut reader,
        json!({
            "type":"run","run":1,"kind":"exec","sessionId":"rust-session",
            "code":"let count = 40","timeout":3000,"names":["events","probe"]
        }),
    );
    assert_eq!(first, json!({"value":40}));
    let second = run_request(
        &mut channel,
        &mut reader,
        json!({
            "type":"run","run":2,"kind":"exec","sessionId":"rust-session",
            "code":"count + 2","timeout":3000,"names":["events","probe"]
        }),
    );
    assert_eq!(second, json!({"value":42}));
    let action = run_request(
        &mut channel,
        &mut reader,
        json!({
            "type":"run","run":3,"kind":"action","platform":"fixture","action":"probe",
            "resolved":{"file":fixture},"config":{"input":"中文😀"},"names":["events","probe"]
        }),
    );
    assert_eq!(
        action,
        json!({"target":"rust-owned-tab","events":[{"method":"rust-event"}],
        "answer":{"from":"rust","text":"中文😀"},"tools":["fixture-tool"],"native":"native"})
    );
    sync_thread.join().unwrap();
    child.0.kill().unwrap();
    child.0.wait().unwrap();
    println!(
        "RUST INTEROP PASS: real Node worker, persistent VM, sync/async capabilities, UTF-8, undefined, WebMCP, native Node import"
    );
}

use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::{sleep, timeout};
pub struct Chrome {
    child: Child,
    pub profile: PathBuf,
}
impl Drop for Chrome {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        for _ in 0..20 {
            if std::fs::remove_dir_all(&self.profile).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
pub async fn chrome() -> (Chrome, u16) {
    let chrome = std::env::var_os("WEBHELM_TEST_CHROME")
        .unwrap_or_else(|| "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into());
    assert!(Path::new(&chrome).is_file(), "Set WEBHELM_TEST_CHROME");
    static SERIAL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let serial = SERIAL.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let profile = std::env::temp_dir().join(format!(
        "webhelm-rust-cdp-{}-{nonce}-{serial}",
        std::process::id()
    ));
    std::fs::create_dir(&profile).unwrap();
    let child = Command::new(chrome)
        .arg(format!("--user-data-dir={}", profile.display()))
        .args([
            "--headless=new",
            "--enable-features=WebMCP",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--remote-debugging-port=0",
            "about:blank",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let instance = Chrome { child, profile };
    let port = timeout(Duration::from_secs(20), async {
        loop {
            if let Ok(data) = std::fs::read_to_string(instance.profile.join("DevToolsActivePort"))
                && let Some(port) = data.lines().next().and_then(|s| s.parse::<u16>().ok())
            {
                break port;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    (instance, port)
}

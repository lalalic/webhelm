#[cfg(unix)]
#[path = "process_unix.rs"]
mod implementation;
#[cfg(windows)]
#[path = "process_windows.rs"]
mod implementation;
pub(super) use implementation::{Channels, spawn};

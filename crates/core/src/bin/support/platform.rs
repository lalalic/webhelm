use std::{
    io,
    path::{Path, PathBuf},
};
pub fn home() -> Result<PathBuf, String> {
    #[cfg(unix)]
    {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or("HOME required".into())
    }
    #[cfg(windows)]
    {
        webhelm_core::windows::home()
    }
}
pub fn canonical(path: &Path) -> io::Result<PathBuf> {
    #[cfg(unix)]
    {
        path.canonicalize()
    }
    #[cfg(windows)]
    {
        webhelm_core::windows::canonical(path)
    }
}
pub fn pid_alive(pid: u32) -> io::Result<bool> {
    #[cfg(unix)]
    {
        if unsafe { libc::kill(pid as i32, 0) } == 0 {
            Ok(true)
        } else {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(libc::ESRCH) {
                Ok(false)
            } else {
                Err(e)
            }
        }
    }
    #[cfg(windows)]
    {
        webhelm_core::windows::pid_alive(pid)
    }
}

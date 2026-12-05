//! Windows-native local transport. Restrict every named pipe to this user
//! and SYSTEM; reject remote connections and reserve the first instance.
use std::{io, mem, os::windows::io::AsRawHandle, path::Path, ptr};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, LocalFree},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        },
        GetTokenInformation, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    System::{
        JobObjects::*,
        Pipes::GetNamedPipeClientProcessId,
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
};
pub fn sid() -> io::Result<String> {
    unsafe {
        let mut token: HANDLE = ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let result = (|| {
            let mut size = 0;
            GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut size);
            if size == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut storage = vec![0usize; (size as usize).div_ceil(mem::size_of::<usize>())];
            if GetTokenInformation(
                token,
                TokenUser,
                storage.as_mut_ptr().cast(),
                size,
                &mut size,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let user = &*(storage.as_ptr().cast::<TOKEN_USER>());
            let mut text = ptr::null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut n = 0;
            while *text.add(n) != 0 {
                n += 1;
            }
            let result = String::from_utf16_lossy(std::slice::from_raw_parts(text, n));
            LocalFree(text.cast());
            Ok(result)
        })();
        CloseHandle(token);
        result
    }
}
pub fn nonce() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
pub fn pipe_name(nonce: &str) -> io::Result<String> {
    if nonce.len() != 32
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(io::Error::other("Invalid Windows IPC nonce"));
    }
    Ok(format!(r"\\.\pipe\webhelm-{nonce}"))
}
pub fn server_pid(client: &tokio::net::windows::named_pipe::NamedPipeClient) -> io::Result<u32> {
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
    let mut pid = 0;
    if unsafe { GetNamedPipeServerProcessId(client.as_raw_handle().cast(), &mut pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}
pub fn pipe(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    let descriptor = format!("D:P(A;;GA;;;{})(A;;GA;;;SY)", sid()?);
    let wide: Vec<u16> = descriptor.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let mut sd = ptr::null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(),
            1,
            &mut sd,
            ptr::null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let result = ServerOptions::new()
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                name,
                (&mut attrs as *mut SECURITY_ATTRIBUTES).cast(),
            );
        LocalFree(sd);
        result
    }
}
pub fn client_pid(server: &NamedPipeServer) -> io::Result<u32> {
    let mut pid = 0;
    if unsafe { GetNamedPipeClientProcessId(server.as_raw_handle().cast(), &mut pid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}
// Attach the Core to a kill-on-close job only AFTER the independent managed
// Chrome is positively verified, before spawning any worker or policy child.
// Windows keeps the job handle until the Core exits; child jobs cannot outlive it.
pub fn own_worker_tree() -> io::Result<()> {
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            mem::size_of_val(&limits) as u32,
        ) == 0
            || AssignProcessToJobObject(job, GetCurrentProcess()) == 0
        {
            let err = io::Error::last_os_error();
            CloseHandle(job);
            return Err(err);
        }
        // Intentionally not closed until OS process teardown.
        Ok(())
    }
}

pub fn home() -> Result<std::path::PathBuf, String> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .ok_or("USERPROFILE required".into())
}
pub fn canonical(path: &Path) -> io::Result<std::path::PathBuf> {
    let p = path.canonicalize()?;
    let text = p
        .to_str()
        .ok_or_else(|| io::Error::other("Non-Unicode Windows path"))?;
    let text = text.strip_prefix(r"\\?\").unwrap_or(text);
    if text.starts_with(r"\") || text.as_bytes().get(1) != Some(&b':') {
        return Err(io::Error::other("WebHelm requires a local Windows drive"));
    }
    Ok(std::path::PathBuf::from(text))
}
pub fn private_path(path: &Path, dir: bool) -> io::Result<()> {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::{
        Security::{Authorization::*, *},
        Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
    };
    let m = std::fs::symlink_metadata(path)?;
    if (if dir { !m.is_dir() } else { !m.is_file() })
        || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(io::Error::other("Invalid private path type"));
    }
    let user = sid()?;
    let wide: Vec<u16> = path
        .as_os_str()
        .to_string_lossy()
        .encode_utf16()
        .chain(Some(0))
        .collect();
    unsafe {
        let mut owner = ptr::null_mut();
        let mut dacl = ptr::null_mut();
        let mut sd = ptr::null_mut();
        let err = GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut sd,
        );
        if err != 0 {
            return Err(io::Error::from_raw_os_error(err as i32));
        }
        let result = (|| {
            let allowed = |id: &str| id == user || id == "S-1-5-18" || id == "S-1-5-32-544";
            let text = |sid: PSID| -> io::Result<String> {
                let mut out = ptr::null_mut();
                if sid.is_null() || ConvertSidToStringSidW(sid, &mut out) == 0 {
                    return Err(io::Error::last_os_error());
                }
                let mut n = 0;
                while *out.add(n) != 0 {
                    n += 1;
                }
                let s = String::from_utf16_lossy(std::slice::from_raw_parts(out, n));
                LocalFree(out.cast());
                Ok(s)
            };
            if owner.is_null() || dacl.is_null() || !allowed(&text(owner)?) {
                return Err(io::Error::other("Private path owner/DACL mismatch"));
            }
            let mut current = false;
            for i in 0..u32::from((*dacl).AceCount) {
                let mut ace = ptr::null_mut();
                if GetAce(dacl, i, &mut ace) == 0 {
                    return Err(io::Error::last_os_error());
                }
                let header = &*(ace.cast::<ACE_HEADER>());
                // Only standard allow/deny ACEs. Unknown object/callback ACEs fail closed.
                if header.AceType == 1 {
                    continue;
                }
                if header.AceType != 0 {
                    return Err(io::Error::other("Unsupported private path ACL entry"));
                }
                let a = &*(ace.cast::<ACCESS_ALLOWED_ACE>());
                let id = text((&a.SidStart as *const u32).cast_mut().cast())?;
                if !allowed(&id) {
                    return Err(io::Error::other(
                        "Private path grants another account access",
                    ));
                }
                if id == user {
                    current = true;
                }
            }
            if !current {
                return Err(io::Error::other("Private path lacks current user access"));
            }
            Ok(())
        })();
        LocalFree(sd);
        result
    }
}
pub fn pid_alive(pid: u32) -> io::Result<bool> {
    use windows_sys::Win32::{
        Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            WaitForSingleObject,
        },
    };
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if handle.is_null() {
            let e = io::Error::last_os_error();
            return if e.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                Ok(false)
            } else {
                Err(e)
            };
        }
        let wait = WaitForSingleObject(handle, 0);
        CloseHandle(handle);
        match wait {
            WAIT_TIMEOUT => Ok(true),
            WAIT_OBJECT_0 => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }
}
pub fn parent_pid() -> io::Result<u32> {
    use windows_sys::Win32::{Foundation::INVALID_HANDLE_VALUE, System::Diagnostics::ToolHelp::*};
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let mut row: PROCESSENTRY32W = mem::zeroed();
        row.dwSize = mem::size_of_val(&row) as u32;
        let mut ok = Process32FirstW(snap, &mut row);
        let mut parent = None;
        while ok != 0 {
            if row.th32ProcessID == std::process::id() {
                parent = Some(row.th32ParentProcessID);
                break;
            }
            ok = Process32NextW(snap, &mut row);
        }
        CloseHandle(snap);
        parent.ok_or_else(|| io::Error::other("Parent process unavailable"))
    }
}
pub fn same_parent(expected: u32) -> bool {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    if parent_pid().ok() != Some(expected) || pid_alive(expected).ok() != Some(true) {
        return false;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, expected);
        if h.is_null() {
            return false;
        }
        let started = |handle: HANDLE| -> Option<u64> {
            let (mut c, mut e, mut k, mut u): (FILETIME, FILETIME, FILETIME, FILETIME) =
                mem::zeroed();
            (GetProcessTimes(handle, &mut c, &mut e, &mut k, &mut u) != 0)
                .then_some((u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
        };
        let result = matches!((started(h),started(GetCurrentProcess())),(Some(a),Some(b)) if a<=b);
        CloseHandle(h);
        result
    }
}
// Query the Windows process table and CDP listener owner independently.
// PowerShell receives arguments through environment variables, not code.
fn powershell(script: &str, vars: &[(&str, &str)]) -> io::Result<String> {
    let root =
        std::env::var_os("SystemRoot").ok_or_else(|| io::Error::other("SystemRoot missing"))?;
    let exe = Path::new(&root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    use std::os::windows::process::CommandExt;
    let result = std::process::Command::new(exe)
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .envs(vars.iter().copied())
        .env_remove("PSModulePath")
        .creation_flags(0x08000000)
        .output()?;
    if !result.status.success() {
        return Err(io::Error::other(format!(
            "Windows process inspection failed: {}",
            String::from_utf8_lossy(&result.stderr)
        )));
    }
    Ok(String::from_utf8_lossy(&result.stdout).trim().to_owned())
}
fn argv(command: &str) -> io::Result<Vec<String>> {
    use windows_sys::Win32::UI::Shell::CommandLineToArgvW;
    let wide: Vec<u16> = command.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let mut count = 0;
        let raw = CommandLineToArgvW(wide.as_ptr(), &mut count);
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut out = Vec::new();
        for p in std::slice::from_raw_parts(raw, count as usize) {
            let mut n = 0;
            while *p.add(n) != 0 {
                n += 1;
            }
            out.push(String::from_utf16_lossy(std::slice::from_raw_parts(*p, n)));
        }
        LocalFree(raw.cast());
        Ok(out)
    }
}
pub fn verify_chrome(pid: u32, port: u16, profile: &Path) -> io::Result<()> {
    let raw = powershell(
        r#"$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$env:WH_PID);if(!$p -or !$p.CommandLine -or $p.Name -ne 'chrome.exe'){throw 'Chrome identity missing'};$listeners=@(Get-NetTCPConnection -LocalPort ([int]$env:WH_PORT) -State Listen -ErrorAction Stop);if($listeners.Count -ne 1 -or $listeners[0].OwningProcess -ne [int]$env:WH_PID -or $listeners[0].LocalAddress -ne '127.0.0.1'){throw 'CDP port owner mismatch'};$p.CommandLine"#,
        &[("WH_PID", &pid.to_string()), ("WH_PORT", &port.to_string())],
    )?;
    let a = argv(&raw)?;
    let recorded = a
        .iter()
        .find_map(|s| s.strip_prefix("--user-data-dir="))
        .ok_or_else(|| io::Error::other("Chrome profile missing"))?;
    if canonical(Path::new(recorded))? != canonical(profile)?
        || !a.contains(&format!("--remote-debugging-port={port}"))
        || a.iter().any(|s| s.starts_with("--type="))
    {
        return Err(io::Error::other("Chrome PID/profile/port mismatch"));
    }
    Ok(())
}
pub fn assert_profile_stopped(profile: &Path) -> io::Result<()> {
    let raw = powershell(
        r#"$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ForEach-Object {if(!$_.CommandLine){throw 'Cannot inspect Chrome process'};$_.CommandLine}) -Compress"#,
        &[],
    )?;
    let commands: Vec<String> = serde_json::from_str(&raw).map_err(io::Error::other)?;
    let expected = canonical(profile)?;
    for command in commands {
        for arg in argv(&command)? {
            if let Some(p) = arg.strip_prefix("--user-data-dir=") {
                if canonical(Path::new(p)).is_ok_and(|p| p == expected) {
                    return Err(io::Error::other(
                        "Managed Chrome Profile still has a live process",
                    ));
                }
            }
        }
    }
    Ok(())
}

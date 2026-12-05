# Windows usage

Use native Windows PowerShell, not WSL or a Unix shell. Require the device's
Node.js with working node:sqlite, Google Chrome, Git and tar.exe. The published
release must match the device architecture. The current Windows release
workflow targets x64; report a missing asset rather than attempting a build.

From the discovered Skill directory:

```powershell
& .\scripts\install.ps1
```

If local script execution policy prevents running the installer, use the
same standalone bootstrap without changing that policy:

```powershell
node .\scripts\setup.mjs
& "$env:USERPROFILE\.local\bin\webhelm.cmd" status
```

Use that absolute CLI path if it is not on PATH. Installation does not require
administrator privileges or change machine-wide environment variables.
Inspect the setup result: the per-user health task may be unavailable on
some devices even when Chrome is healthy. Do not claim task registration
succeeded unless the receipt says active.

For a browser Session, use PowerShell try/finally rather than a shell trap:

```powershell
$cli = "$env:USERPROFILE\.local\bin\webhelm.cmd"
$session = (& $cli session start --url https://example.com | ConvertFrom-Json)
if ($LASTEXITCODE -ne 0 -or !$session.session_id) { throw "Session start failed" }
try {
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    'console.log(await page_info()); console.log(await snapshot());' |
        & $cli session exec $session.session_id
    if ($LASTEXITCODE -ne 0) { throw "Session exec failed" }
} finally {
    & $cli session stop $session.session_id
}
```

Existing Windows ownership records after an unexpected shutdown are fenced.
Do not delete those records or terminate an unknown Chrome process. Windows
cross-version upgrades are deferred until native rollback is verified.

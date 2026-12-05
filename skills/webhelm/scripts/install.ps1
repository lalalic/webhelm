# Native Windows agent bootstrap. Run as the current interactive user, never
# as Administrator. The official release index must include win32/x64.
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
& $node -e 'new (require("node:sqlite").DatabaseSync)(":memory:").close()'
if ($LASTEXITCODE -ne 0) { throw 'Device Node.js with working node:sqlite is required' }
Get-Command tar.exe -CommandType Application -ErrorAction Stop | Out-Null
& $node (Join-Path $PSScriptRoot 'setup.mjs')
if ($LASTEXITCODE -ne 0) { throw 'WebHelm verified Core setup failed' }
$cli = Join-Path $env:USERPROFILE '.local\bin\webhelm.cmd'
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'WebHelm global CLI was not installed' }
& $cli status
if ($LASTEXITCODE -ne 0) { throw 'WebHelm health verification failed' }
Write-Host "WebHelm CLI: $cli"

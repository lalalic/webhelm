param([Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
if (Test-Path -LiteralPath $Output) { throw 'Output must not exist' }
$Output=[IO.Path]::GetFullPath($Output)
$arch=(& node -p 'process.arch').Trim()
if ($LASTEXITCODE -ne 0 -or $arch -notin @('x64','arm64')) { throw 'Unsupported Windows architecture' }
$stage=Join-Path (Split-Path -Parent $Output) ('.webhelm-bundle-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path (Join-Path $stage 'bin') -Force | Out-Null
try {
 foreach($f in @('package.json','package-lock.json','README.md','PRIVACY.md')){Copy-Item (Join-Path $root $f) $stage}
 Copy-Item (Join-Path $root 'runtime') (Join-Path $stage 'runtime') -Recurse
 Copy-Item (Join-Path $root 'bin/webhelm.mjs') (Join-Path $stage 'bin/webhelm.mjs')
 Push-Location $stage
 try{& npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund;if($LASTEXITCODE -ne 0){throw 'npm ci failed'}}finally{Pop-Location}
 $shim=Join-Path $stage 'node_modules/.bin'
 if(Test-Path $shim){Remove-Item $shim -Recurse -Force}
 Push-Location $root
 try{& cargo build --release --locked --bin webhelm-rust-dev --bin webhelm-cli;if($LASTEXITCODE -ne 0){throw 'Native Rust build failed'}}finally{Pop-Location}
 $target=if($env:CARGO_TARGET_DIR){$env:CARGO_TARGET_DIR}else{Join-Path $root 'target'}
 foreach($exe in @('webhelm-rust-dev.exe','webhelm-cli.exe')){Copy-Item (Join-Path $target "release/$exe") (Join-Path $stage "bin/$exe")}
 $manifest=@{implementation='rust-development';node='device';node_mode='device';platform='win32';arch=$arch}|ConvertTo-Json -Compress
 [IO.File]::WriteAllText((Join-Path $stage 'bundle-manifest.json'),$manifest+[Environment]::NewLine,[Text.UTF8Encoding]::new($false))
 & node (Join-Path $root 'scripts/rust-release.mjs') seal $stage
 if($LASTEXITCODE -ne 0){throw 'Release seal failed'}
 Move-Item $stage $Output
 Write-Output $Output
} finally {if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Recurse -Force}}

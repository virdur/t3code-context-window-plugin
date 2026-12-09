$ErrorActionPreference = 'Stop'

Write-Host ''
Write-Host '=== T3 Code Context Window Plugin Installer ===' -ForegroundColor Cyan

# 1. Check Node.js >= 22.5
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host 'Node.js 22.5+ is required, but "node" was not found in PATH.' -ForegroundColor Red
  Write-Host 'Download Node.js from: https://nodejs.org/' -ForegroundColor Yellow
  exit 1
}

$nodeVersionRaw = (& node -v).Trim()
if ($nodeVersionRaw -match '^v(\d+)\.(\d+)\.') {
  $major = [int]$Matches[1]
  $minor = [int]$Matches[2]
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 5)) {
    Write-Host "Node.js $nodeVersionRaw found, but 22.5+ is required (for built-in node:sqlite)." -ForegroundColor Red
    Write-Host 'Download Node.js 22.5+ from: https://nodejs.org/' -ForegroundColor Yellow
    exit 1
  }
}

# 2. Download or update plugin into ~/.t3code-context-window-plugin (or T3CTX_HOME)
$targetDir = if ($env:T3CTX_HOME) {
  $env:T3CTX_HOME
} else {
  Join-Path $env:USERPROFILE '.t3code-context-window-plugin'
}

$repoUrl = 'https://github.com/virdur/t3code-context-window-plugin.git'
$zipUrl = 'https://github.com/virdur/t3code-context-window-plugin/archive/refs/heads/main.zip'
$gitCmd = Get-Command git -ErrorAction SilentlyContinue

if ((Test-Path (Join-Path $targetDir '.git')) -and $gitCmd) {
  Write-Host "Updating existing plugin checkout at $targetDir..." -ForegroundColor Cyan
  & git -C $targetDir pull --ff-only
  if ($LASTEXITCODE -ne 0) {
    throw "git pull failed with exit code $LASTEXITCODE"
  }
} elseif ((-not (Test-Path $targetDir)) -and $gitCmd) {
  Write-Host "Cloning plugin into $targetDir..." -ForegroundColor Cyan
  & git clone $repoUrl $targetDir
  if ($LASTEXITCODE -ne 0) {
    throw "git clone failed with exit code $LASTEXITCODE"
  }
} else {
  Write-Host "Downloading plugin archive into $targetDir..." -ForegroundColor Cyan
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ("t3ctx-bootstrap-" + [Guid]::NewGuid().ToString('N'))
  $zipPath = Join-Path $tmpRoot 'repo.zip'
  $extractDir = Join-Path $tmpRoot 'extract'
  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
  try {
    Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $inner = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
    if (-not $inner) {
      throw 'Downloaded archive did not contain a root folder.'
    }
    if (-not (Test-Path $targetDir)) {
      New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $inner.FullName '*') -Destination $targetDir -Recurse -Force
  } finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# 3. Register global t3ctx command in User PATH (use -ExecutionPolicy Bypass so it works under Restricted policy)
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $targetDir 'scripts\register-cli.ps1') -RepoRoot $targetDir
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

# Make t3ctx available in the current PowerShell session immediately
$cliDir = Join-Path $env:LOCALAPPDATA 't3ctx'
if ($env:Path -notlike "*$cliDir*") {
  $env:Path = "$cliDir;$env:Path"
}

# 4. Install or reapply into T3 Code
if ($env:T3CTX_SKIP_INSTALL -ne '1') {
  Write-Host 'Patching T3 Code (closing running instance if needed)...' -ForegroundColor Cyan
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $targetDir 'reapply.ps1') -StopT3
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
}

Write-Host ''
Write-Host 'Done! Reopen T3 Code to see the Context Window indicator.' -ForegroundColor Green
Write-Host 'Global commands now work from ANY terminal (no cd needed):' -ForegroundColor Cyan
Write-Host '  t3ctx status      - check plugin status'
Write-Host '  t3ctx reapply     - re-apply after a T3 Code update'
Write-Host '  t3ctx update      - update plugin from GitHub & re-apply'
Write-Host '  t3ctx uninstall   - cleanly restore T3 Code'
Write-Host ''

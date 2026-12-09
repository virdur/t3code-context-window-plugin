param(
  [Parameter(Position = 0)]
  [string]$Command = 'help',
  [switch]$NoStop,
  [switch]$Force,
  [switch]$RemoveCli,
  [string]$AsarPath
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

function Show-Usage() {
  Write-Host ''
  Write-Host 'T3 Code Context Window Plugin CLI (t3ctx)' -ForegroundColor Cyan
  Write-Host "Plugin folder: $repoRoot"
  Write-Host ''
  Write-Host 'Commands (work from any folder):'
  Write-Host '  t3ctx status      Check installation status'
  Write-Host '  t3ctx install     Close T3 Code and install the plugin'
  Write-Host '  t3ctx reapply     Close T3 Code and re-apply after a T3 Code update'
  Write-Host '  t3ctx update      Pull latest plugin updates and re-apply'
  Write-Host '  t3ctx uninstall   Close T3 Code and cleanly restore original server.asar'
  Write-Host '  t3ctx dry-run     Run safe verification on a temp copy (no changes)'
  Write-Host '  t3ctx path        Print the plugin folder path'
  Write-Host ''
  Write-Host 'Options:'
  Write-Host '  -NoStop           Do not automatically close T3 Code'
  Write-Host '  -RemoveCli        (with uninstall) Also remove global t3ctx from PATH'
  Write-Host ''
}

function Update-PluginRepo([string]$TargetDir) {
  $gitDir = Join-Path $TargetDir '.git'
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if ((Test-Path $gitDir) -and $gitCmd) {
    Write-Host 'Updating plugin via git pull...' -ForegroundColor Cyan
    & git -C $TargetDir pull --ff-only
    if ($LASTEXITCODE -ne 0) {
      throw "git pull failed with exit code $LASTEXITCODE"
    }
    return
  }

  Write-Host 'Downloading latest plugin archive from GitHub...' -ForegroundColor Cyan
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ("t3ctx-update-" + [Guid]::NewGuid().ToString('N'))
  $zipPath = Join-Path $tmpRoot 'repo.zip'
  $extractDir = Join-Path $tmpRoot 'extract'
  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
  try {
    Invoke-WebRequest -Uri 'https://github.com/virdur/t3code-context-window-plugin/archive/refs/heads/main.zip' -OutFile $zipPath -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $inner = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
    if (-not $inner) {
      throw 'Downloaded archive did not contain a root folder.'
    }
    Copy-Item -Path (Join-Path $inner.FullName '*') -Destination $TargetDir -Recurse -Force
  } finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$cmd = $Command.Trim().ToLowerInvariant()

switch ($cmd) {
  'status' {
    $params = @{}
    if ($AsarPath) { $params.AsarPath = $AsarPath }
    & (Join-Path $repoRoot 'status.ps1') @params
    exit $LASTEXITCODE
  }
  'install' {
    $params = @{}
    if (-not $NoStop) { $params.StopT3 = $true }
    if ($Force) { $params.Force = $true }
    if ($AsarPath) { $params.AsarPath = $AsarPath }
    & (Join-Path $repoRoot 'install.ps1') @params
    exit $LASTEXITCODE
  }
  'reapply' {
    $params = @{}
    if (-not $NoStop) { $params.StopT3 = $true }
    if ($AsarPath) { $params.AsarPath = $AsarPath }
    & (Join-Path $repoRoot 'reapply.ps1') @params
    exit $LASTEXITCODE
  }
  'update' {
    Update-PluginRepo -TargetDir $repoRoot
    $params = @{}
    if (-not $NoStop) { $params.StopT3 = $true }
    if ($AsarPath) { $params.AsarPath = $AsarPath }
    & (Join-Path $repoRoot 'reapply.ps1') @params
    exit $LASTEXITCODE
  }
  'uninstall' {
    $params = @{}
    if (-not $NoStop) { $params.StopT3 = $true }
    if ($AsarPath) { $params.AsarPath = $AsarPath }
    & (Join-Path $repoRoot 'uninstall.ps1') @params
    $code = $LASTEXITCODE
    if ($code -eq 0 -and $RemoveCli) {
      & (Join-Path $repoRoot 'scripts\register-cli.ps1') -Unregister
    }
    exit $code
  }
  'dry-run' {
    & node (Join-Path $repoRoot 'scripts\patcher.mjs') 'dry-run'
    exit $LASTEXITCODE
  }
  'path' {
    Write-Output $repoRoot
    exit 0
  }
  'help' {
    Show-Usage
    exit 0
  }
  '-h' {
    Show-Usage
    exit 0
  }
  '--help' {
    Show-Usage
    exit 0
  }
  default {
    Write-Host "Unknown command: $Command" -ForegroundColor Red
    Show-Usage
    exit 1
  }
}

param(
  [switch]$StopT3,
  [switch]$Force,
  [string]$AsarPath
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($StopT3) {
  $procs = Get-Process -Name 'T3 Code (Beta)' -ErrorAction SilentlyContinue
  if ($procs) {
    Write-Host 'Stopping T3 Code (Beta)...' -ForegroundColor Yellow
    $procs | Stop-Process -Force
    Start-Sleep -Seconds 2
  }
}

$cliArgs = @("$repoRoot\scripts\patcher.mjs", 'install', '--plugin-root', $repoRoot)
if ($Force) { $cliArgs += '--force' }
if ($AsarPath) { $cliArgs += @('--asar', $AsarPath) }

& node @cliArgs
exit $LASTEXITCODE

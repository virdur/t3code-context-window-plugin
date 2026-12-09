param(
  [switch]$StopT3,
  [switch]$Force,
  [switch]$NoRegisterCli,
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
$code = $LASTEXITCODE

if ($code -eq 0 -and -not $NoRegisterCli -and -not $AsarPath) {
  & (Join-Path $repoRoot 'scripts\register-cli.ps1') -RepoRoot $repoRoot
}

exit $code

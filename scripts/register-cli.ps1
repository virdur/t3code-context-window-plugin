param(
  [string]$RepoRoot,
  [switch]$Unregister
)

$ErrorActionPreference = 'Stop'

if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}

$cliDir = Join-Path $env:LOCALAPPDATA 't3ctx'
$shimPath = Join-Path $cliDir 't3ctx.cmd'

function Normalize-PathEntry([string]$entry) {
  if ([string]::IsNullOrWhiteSpace($entry)) { return '' }
  return $entry.Trim().TrimEnd('\').ToLowerInvariant()
}

function Get-UserPathEntries() {
  $raw = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ([string]::IsNullOrWhiteSpace($raw)) { return @() }
  return @($raw.Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}

$targetNorm = Normalize-PathEntry $cliDir

if ($Unregister) {
  if (Test-Path $cliDir) {
    Remove-Item -LiteralPath $cliDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  $entries = Get-UserPathEntries
  $filtered = @($entries | Where-Object { (Normalize-PathEntry $_) -ne $targetNorm })
  if ($filtered.Count -ne $entries.Count) {
    [Environment]::SetEnvironmentVariable('Path', ($filtered -join ';'), 'User')
  }
  Write-Host 'Removed global t3ctx command from User PATH.' -ForegroundColor Yellow
  exit 0
}

if (-not (Test-Path $cliDir)) {
  New-Item -ItemType Directory -Path $cliDir -Force | Out-Null
}

$t3ctxScript = Join-Path $RepoRoot 'scripts\t3ctx.ps1'
$shimContent = "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"$t3ctxScript`" %*`r`nexit /b %ERRORLEVEL%`r`n"
Set-Content -LiteralPath $shimPath -Value $shimContent -Encoding Ascii -NoNewline

$entries = Get-UserPathEntries
$hasEntry = $false
foreach ($item in $entries) {
  if ((Normalize-PathEntry $item) -eq $targetNorm) {
    $hasEntry = $true
    break
  }
}

if (-not $hasEntry) {
  $updated = @($entries + $cliDir) -join ';'
  [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
}

$sessionEntries = @()
if ($env:Path) {
  $sessionEntries = @($env:Path.Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
}
$hasSessionEntry = $false
foreach ($item in $sessionEntries) {
  if ((Normalize-PathEntry $item) -eq $targetNorm) {
    $hasSessionEntry = $true
    break
  }
}
if (-not $hasSessionEntry) {
  $env:Path = "$cliDir;$env:Path"
}

Write-Host "Global 't3ctx' command ready (points to: $RepoRoot)." -ForegroundColor Green

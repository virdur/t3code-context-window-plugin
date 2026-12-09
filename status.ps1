param(
  [string]$AsarPath
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

$cliArgs = @("$repoRoot\scripts\patcher.mjs", 'status', '--plugin-root', $repoRoot)
if ($AsarPath) { $cliArgs += @('--asar', $AsarPath) }

& node @cliArgs
exit $LASTEXITCODE

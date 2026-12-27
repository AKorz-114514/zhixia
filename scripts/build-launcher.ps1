# Builds the native Windows launcher (launcher\<Chinese name>.exe, see -OutputPath) with the
# .NET Framework compiler that ships with Windows. No extra SDK is required.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-launcher.ps1
#
# Optional switches are for tests only:
#   -ForceFallbackBuild   builds with LAUNCHER_TEST_FORCE_FALLBACK, used to exercise the
#                         compatibility fallback path without breaking the sandbox.
#   -OutputPath <file>    writes somewhere other than the default launcher exe (for tests).
#   -BuildDir <dir>       source directory containing ZhixiaLauncher.cs (default: scripts\launcher).

param(
  [string]$BuildDir = (Join-Path $PSScriptRoot 'launcher'),
  [string]$OutputPath = '',
  [switch]$ForceFallbackBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $BuildDir 'ZhixiaLauncher.cs'
$icon = Join-Path $repoRoot 'build\icon.ico'

if (-not $OutputPath) {
  # U+542F U+52A8 U+77E5 U+5323 = the Chinese launcher name. Built from code points so this
  # script works in Windows PowerShell 5.1 even when saved without a BOM.
  $launcherName = -join @([char]0x542F, [char]0x52A8, [char]0x77E5, [char]0x5323) + '.exe'
  $OutputPath = Join-Path (Split-Path -Parent $PSScriptRoot) ('launcher\' + $launcherName)
}
if (-not (Test-Path -LiteralPath $source)) { throw "Launcher source not found: $source" }

$cscCandidates = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) {
  throw 'csc.exe (.NET Framework 4.x) was not found. This launcher build requires a standard Windows 10/11 installation with .NET Framework 4.x.'
}

$arguments = @(
  '/nologo',
  '/target:winexe',
  '/optimize+',
  '/platform:anycpu',
  '/codepage:65001',
  ('/out:' + $OutputPath)
)
if (Test-Path -LiteralPath $icon) { $arguments += ('/win32icon:' + $icon) }
if ($ForceFallbackBuild) { $arguments += '/define:LAUNCHER_TEST_FORCE_FALLBACK' }
$arguments += $source

$outDir = Split-Path -Parent $OutputPath
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}
if (Test-Path -LiteralPath $OutputPath) { Remove-Item -LiteralPath $OutputPath -Force }

& $csc @arguments
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $OutputPath)) {
  throw "csc failed with exit code $LASTEXITCODE"
}

$file = Get-Item -LiteralPath $OutputPath
$hash = (Get-FileHash -LiteralPath $OutputPath -Algorithm SHA256).Hash
Write-Host "Built launcher: $($file.FullName) ($($file.Length) bytes)"
Write-Host "SHA256: $hash"
if ($ForceFallbackBuild) { Write-Host 'NOTE: test build with forced fallback enabled.' }

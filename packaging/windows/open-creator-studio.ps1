# SPDX-License-Identifier: MIT
# Windows 11 Self-Contained Launcher for Human Creativity Studio
param(
  [int]$Port = 5185,
  [switch]$NoBrowser,
  [string]$CubiUrl = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RuntimeDir = Join-Path $ScriptDir "runtime"
$NodeExe = Join-Path $RuntimeDir "node.exe"
if (-not (Test-Path $NodeExe)) {
  $NodeExe = Join-Path $RuntimeDir "bin\node.exe"
}
$ServerEntry = Join-Path $RuntimeDir "build\index.js"

if (-not (Test-Path $NodeExe)) {
  $NodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
}
if (-not $NodeExe) {
  Write-Error "Portable node.exe not found in $RuntimeDir\bin and node.exe is not in PATH."
  exit 1
}

$AppDataDir = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE "AppData\Local" }
$DataDir = Join-Path $AppDataDir "Open Creator Studio\data"
$MediaDir = Join-Path $env:USERPROFILE "Media\open-creator-studio"
$EnvFile = Join-Path $AppDataDir "Open Creator Studio\env"

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $MediaDir | Out-Null

if (Test-Path -LiteralPath $EnvFile -PathType Leaf) {
  Get-Content -LiteralPath $EnvFile -Encoding UTF8 | ForEach-Object {
    if ($_ -match '^([A-Za-z0-9_]+)="?([^"]*)"?$') {
      [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], "Process")
    }
  }
}

if ($CubiUrl -ne "") {
  $env:OPEN_CREATOR_STUDIO_CUBI_URL = $CubiUrl
}

$env:HOST = "127.0.0.1"
$env:PORT = "$Port"
$env:ORIGIN = "http://127.0.0.1:$Port"
$env:OPEN_CREATOR_DATA_DIR = $DataDir
$env:OPEN_CREATOR_MEDIA_ROOT = $MediaDir
$env:OPEN_CREATOR_RUNTIME_ROOT = $RuntimeDir
$env:NODE_ENV = "production"

Write-Host "Starting Human Creativity Studio on http://127.0.0.1:$Port ..." -ForegroundColor Cyan

if (-not $NoBrowser) {
  Start-Job -ScriptBlock {
    param($TargetPort)
    for ($i = 0; $i -lt 40; $i++) {
      try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$TargetPort/api/health" -TimeoutSec 2
        if ($resp.StatusCode -eq 200) {
          Start-Process "http://127.0.0.1:$TargetPort"
          break
        }
      } catch {
        Start-Sleep -Milliseconds 250
      }
    }
  } -ArgumentList $Port | Out-Null
}

& $NodeExe $ServerEntry

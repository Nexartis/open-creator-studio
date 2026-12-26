#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Package a self-contained Windows 11 ZIP bundle for Human Creativity Studio
// (includes portable node.exe, StudioRuntime, PowerShell launcher, and user-level install.ps1).

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stagePortableNode } from './stage-portable-node.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
const version = pkg.version || '0.5.0';
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const bundleName = `open-creator-studio-${version}-win32-${arch}`;
const outDir = join(REPO, 'dist', 'windows');
const stageRoot = join(outDir, 'stage', bundleName);
const runtimeSrc = join(REPO, 'desktop', 'package', 'runtime');

function run(cmd, args, opts = {}) {
	const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: REPO, ...opts });
	if (res.error) throw res.error;
	if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with code ${res.status}`);
}

function sha256File(filePath) {
	const hash = createHash('sha256');
	hash.update(readFileSync(filePath));
	return hash.digest('hex');
}

console.log(`=== Packaging Human Creativity Studio v${version} for Windows 11 (${arch}) ===`);

// 0. Enforce MIT open-source license & hygiene gates
run(process.execPath, [join(REPO, 'scripts', 'audit-open-source.mjs')]);

// 1. Build & verify self-contained StudioRuntime (stages portable node.exe on Windows)
run(process.execPath, [join(REPO, 'scripts', 'desktop-runtime.mjs'), '--verify']);

// 2. Assemble clean Windows stage folder
rmSync(stageRoot, { recursive: true, force: true });
mkdirSync(stageRoot, { recursive: true });
cpSync(runtimeSrc, join(stageRoot, 'runtime'), { recursive: true });
if (process.platform === 'win32' || process.env.OPEN_CREATOR_PORTABLE_NODE_BIN) {
	await stagePortableNode(join(stageRoot, 'runtime', 'node.exe'));
}
copyFileSync(
	join(REPO, 'packaging', 'windows', 'open-creator-studio.ps1'),
	join(stageRoot, 'open-creator-studio.ps1')
);
copyFileSync(join(REPO, 'LICENSE'), join(stageRoot, 'LICENSE'));
copyFileSync(join(REPO, 'NOTICE'), join(stageRoot, 'NOTICE'));
copyFileSync(join(REPO, 'README.md'), join(stageRoot, 'README.md'));

// Convenience double-click .cmd wrapper
writeFileSync(
	join(stageRoot, 'Open-Creator-Studio.cmd'),
	'@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0open-creator-studio.ps1" %*\r\n',
	'utf8'
);

// Keep existing shortcut filenames so upgrade and uninstall address the same links.
// Per-user Windows installer script (installs into %LOCALAPPDATA%\Programs\Open Creator Studio)
writeFileSync(
	join(stageRoot, 'install.ps1'),
	`# SPDX-License-Identifier: MIT
param(
  [string]$CubiUrl = "",
  [switch]$DesktopShortcut
)
$ErrorActionPreference = "Stop"
$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\\Open Creator Studio"
$ConfigDir = Join-Path $env:LOCALAPPDATA "Open Creator Studio"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

Copy-Item -Path (Join-Path $SrcDir "*") -Destination $InstallDir -Recurse -Force

if ($CubiUrl -ne "") {
  $validCubi = ($CubiUrl -match '^https://[^\\s"\`$;]+$') -or ($CubiUrl -match '^http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:[0-9]+)?(/[^\\s"\`$;]*)?$')
  if (-not $validCubi) {
    Write-Error "CubiUrl must be an https:// origin or loopback http://127.0.0.1 URL without whitespace or shell characters"
    exit 1
  }
  Set-Content -Path (Join-Path $ConfigDir "env") -Value "OPEN_CREATOR_STUDIO_CUBI_URL=\`"$CubiUrl\`"" -Encoding UTF8
}

$WshShell = New-Object -ComObject WScript.Shell
$StartMenuDir = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs"
New-Item -ItemType Directory -Force -Path $StartMenuDir | Out-Null
$StartShortcut = $WshShell.CreateShortcut((Join-Path $StartMenuDir "Open Creator Studio.lnk"))
$StartShortcut.TargetPath = "powershell.exe"
$StartShortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"$InstallDir\\open-creator-studio.ps1\`""
$StartShortcut.WorkingDirectory = $InstallDir
$StartShortcut.Description = "Human Creativity Studio"
$StartShortcut.Save()

if ($DesktopShortcut) {
  $DesktopDir = [Environment]::GetFolderPath("Desktop")
  $DesktopLink = $WshShell.CreateShortcut((Join-Path $DesktopDir "Open Creator Studio.lnk"))
  $DesktopLink.TargetPath = "powershell.exe"
  $DesktopLink.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"$InstallDir\\open-creator-studio.ps1\`""
  $DesktopLink.WorkingDirectory = $InstallDir
  $DesktopLink.Description = "Human Creativity Studio"
  $DesktopLink.Save()
}

Write-Host "Installed Human Creativity Studio to $InstallDir" -ForegroundColor Green
Write-Host "Choose Open Creator Studio from the Start menu or run: & \`"$InstallDir\\Open-Creator-Studio.cmd\`"" -ForegroundColor Cyan
`,
	'utf8'
);

// Per-user Windows uninstaller script (preserves user media & SQLite data unless -PurgeConfig is given)
writeFileSync(
	join(stageRoot, 'uninstall.ps1'),
	`# SPDX-License-Identifier: MIT
param(
  [switch]$PurgeConfig
)
$ErrorActionPreference = "Stop"
$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\\Open Creator Studio"
$ConfigDir = Join-Path $env:LOCALAPPDATA "Open Creator Studio"
$StartLink = Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs\\Open Creator Studio.lnk"
$DesktopLink = Join-Path ([Environment]::GetFolderPath("Desktop")) "Open Creator Studio.lnk"

if (Test-Path $InstallDir) {
  Remove-Item -Path $InstallDir -Recurse -Force
  Write-Host "Removed $InstallDir" -ForegroundColor Yellow
}
if (Test-Path $StartLink) {
  Remove-Item -Path $StartLink -Force
}
if (Test-Path $DesktopLink) {
  Remove-Item -Path $DesktopLink -Force
}
if ($PurgeConfig) {
  $EnvFile = Join-Path $ConfigDir "env"
  if (Test-Path $EnvFile) {
    Remove-Item -Path $EnvFile -Force
    Write-Host "Removed $EnvFile" -ForegroundColor Yellow
  }
}

Write-Host "Uninstalled Human Creativity Studio. Local projects and media were preserved." -ForegroundColor Green
`,
	'utf8'
);

// 3. Zip into versioned + stable unversioned archives
const versionedZip = join(outDir, `${bundleName}.zip`);
const stableZip = join(outDir, `open-creator-studio-win32-${arch}.zip`);
rmSync(versionedZip, { force: true });
rmSync(stableZip, { force: true });

if (process.platform === 'win32') {
	run('powershell.exe', [
		'-NoProfile',
		'-NonInteractive',
		'-Command',
		`Compress-Archive -Path '${stageRoot.replace(/'/gu, "''")}' -DestinationPath '${versionedZip.replace(/'/gu, "''")}' -Force`
	]);
} else {
	run('zip', ['-qr', versionedZip, bundleName], { cwd: join(outDir, 'stage') });
}

copyFileSync(versionedZip, stableZip);

for (const archive of [versionedZip, stableZip]) {
	const digest = sha256File(archive);
	const name = archive.split(/[/\\]/u).pop();
	writeFileSync(`${archive}.sha256`, `${digest}  ${name}\n`, 'utf8');
	console.log(`✓ ${name} (sha256: ${digest.slice(0, 16)}…)`);
}

rmSync(join(outDir, 'stage'), { recursive: true, force: true });

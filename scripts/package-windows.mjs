#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Package a self-contained Windows 11 ZIP bundle for Open Creator Studio
// (includes portable node.exe, StudioRuntime, PowerShell launcher, and user-level install.ps1).

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	copyFileSync,
	cpSync,
	existsSync,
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
const version = pkg.version || '0.1.0';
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

console.log(`=== Packaging Open Creator Studio v${version} for Windows 11 (${arch}) ===`);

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
copyFileSync(join(REPO, 'README.md'), join(stageRoot, 'README.md'));

// Convenience double-click .cmd wrapper
writeFileSync(
	join(stageRoot, 'Open-Creator-Studio.cmd'),
	'@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0open-creator-studio.ps1" %*\r\n',
	'utf8'
);

// Per-user Windows installer script (installs into %LOCALAPPDATA%\Programs\Open Creator Studio)
writeFileSync(
	join(stageRoot, 'install.ps1'),
	`# SPDX-License-Identifier: MIT
param(
  [string]$CubiUrl = ""
)
$ErrorActionPreference = "Stop"
$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\\Open Creator Studio"
$ConfigDir = Join-Path $env:LOCALAPPDATA "Open Creator Studio"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

Copy-Item -Path (Join-Path $SrcDir "*") -Destination $InstallDir -Recurse -Force

if ($CubiUrl -ne "") {
  if ($CubiUrl -notmatch '^https://|^http://(127\\.0\\.0\\.1|localhost)') {
    Write-Error "CubiUrl must start with https:// or loopback http://127.0.0.1"
    exit 1
  }
  Set-Content -Path (Join-Path $ConfigDir "env") -Value "OPEN_CREATOR_STUDIO_CUBI_URL=\`"$CubiUrl\`"" -Encoding UTF8
}

Write-Host "Installed Open Creator Studio to $InstallDir" -ForegroundColor Green
Write-Host "Launch with: & \`"$InstallDir\\Open-Creator-Studio.cmd\`"" -ForegroundColor Cyan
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

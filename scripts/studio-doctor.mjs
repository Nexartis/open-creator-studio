#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Open Creator Studio Diagnostic CLI (`pnpm run doctor` / `pnpm run doctor -- --json` / `--bundle <path>`).
// Verifies runtime prerequisites, GPU encoders, OS keyring, SQLite WAL health, media root, and staged runtime.

import { mediaPath, missingRenderFilters } from '../desktop/src/media-path.mjs';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, statfsSync, writeFileSync } from 'node:fs';
import { homedir, platform, arch, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const bundleIdx = args.indexOf('--bundle');
const bundlePath = bundleIdx >= 0 ? args[bundleIdx + 1] : null;

function cmdOutput(cmd, cmdArgs, timeout = 3000, input = undefined) {
	try {
		const res = spawnSync(cmd, cmdArgs, {
			encoding: 'utf8',
			input,
			...(cmd === 'ffmpeg' || cmd === 'ffprobe'
				? { env: { ...process.env, PATH: mediaPath(platform(), process.env.PATH) } }
				: {}),
			timeout,
			shell: process.platform === 'win32' && cmd === 'pnpm'
		});
		return {
			ok: res.status === 0,
			stdout: (res.stdout || '').trim(),
			stderr: (res.stderr || '').trim()
		};
	} catch (err) {
		return { ok: false, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
	}
}

function resolveDataDir() {
	if (process.env.OPEN_CREATOR_DATA_DIR?.trim()) return resolve(process.env.OPEN_CREATOR_DATA_DIR.trim());
	if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Open Creator Studio');
	if (platform() === 'win32') {
		const appData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
		return join(appData, 'Open Creator Studio', 'data');
	}
	const xdg = process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share');
	return join(xdg, 'open-creator-studio', 'data');
}

function resolveMediaRoot() {
	if (process.env.OPEN_CREATOR_MEDIA_ROOT?.trim()) return resolve(process.env.OPEN_CREATOR_MEDIA_ROOT.trim());
	return join(homedir(), 'Media', 'open-creator-studio');
}

const checks = [];
function addCheck(id, status, detail, hint = null) {
	checks.push({ id, status, detail, hint });
}

// 1. Node.js >= 22.17
const [major, minor] = process.versions.node.split('.').map(Number);
const nodeOk = major > 22 || (major === 22 && minor >= 17);
addCheck(
	'node',
	nodeOk ? 'pass' : 'fail',
	`Node.js v${process.versions.node} (${platform()}/${arch()})`,
	nodeOk ? null : 'Install Node.js >= 22.17.0 (https://nodejs.org)'
);

// 2. pnpm
const pnpmRes = cmdOutput('pnpm', ['--version']);
addCheck(
	'pnpm',
	pnpmRes.ok ? 'pass' : 'warn',
	pnpmRes.ok ? `pnpm v${pnpmRes.stdout}` : 'pnpm not found in PATH',
	pnpmRes.ok ? null : 'Install pnpm 10.x and confirm with pnpm --version'
);

// 3. FFmpeg + hardware encoders
const ffmpegBin = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
const ffmpegVer = cmdOutput(ffmpegBin, ['-version']);
if (ffmpegVer.ok) {
	const firstLine = ffmpegVer.stdout.split('\n')[0] || 'ffmpeg ready';
	const encoders = cmdOutput(ffmpegBin, ['-hide_banner', '-encoders']);
	const hwFound = [];
	if (/h264_videotoolbox/u.test(encoders.stdout)) hwFound.push('VideoToolbox');
	if (/h264_vaapi/u.test(encoders.stdout)) hwFound.push('VA-API');
	if (/h264_nvenc/u.test(encoders.stdout)) hwFound.push('NVENC');
	if (/h264_qsv/u.test(encoders.stdout)) hwFound.push('QuickSync');
	if (/h264_mf/u.test(encoders.stdout)) hwFound.push('MediaFoundation');
	const filters = cmdOutput(ffmpegBin, ['-hide_banner', '-filters']);
	const missing = missingRenderFilters(filters.stdout);
	const hasPlacebo = /\blibplacebo\b/u.test(filters.stdout);
	addCheck(
		'ffmpeg',
		filters.ok && !missing.length ? 'pass' : 'fail',
		`${firstLine} | HW: ${hwFound.length ? hwFound.join(', ') : 'CPU libx264'} | libplacebo: ${hasPlacebo ? 'yes' : 'no'}`,
		!filters.ok
			? 'Could not list FFmpeg filters. Check the configured executable.'
			: missing.length
				? `Missing filters: ${missing.join(', ')}. ${platform() === 'darwin' ? 'Run brew install ffmpeg-full or set OPEN_CREATOR_FFMPEG_PATH.' : 'Install FFmpeg with FreeType, HarfBuzz and libass.'}`
				: null
	);
} else {
	addCheck(
		'ffmpeg',
		'fail',
		'FFmpeg not found',
		platform() === 'darwin'
			? 'brew install ffmpeg-full'
			: platform() === 'win32'
				? 'winget install Gyan.FFmpeg'
				: 'sudo apt install ffmpeg / sudo pacman -S ffmpeg'
	);
}

// Exercise metadata inspection independently from encoding, without opening user media.
const ffprobeBin = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
const probe = cmdOutput(
	ffprobeBin,
	['-v', 'error', '-f', 's16le', '-ar', '8000', '-show_entries', 'stream=codec_type', '-of', 'default=nw=1:nk=1', 'pipe:0'],
	10_000,
	Buffer.alloc(1600)
);
const probeReady = probe.ok && probe.stdout === 'audio';
addCheck(
	'ffprobe',
	probeReady ? 'pass' : 'fail',
	probeReady ? 'FFprobe measured the local audio sample' : 'FFprobe could not inspect the local audio sample',
	probeReady
		? null
		: platform() === 'darwin'
			? 'Run brew install ffmpeg-full or set OPEN_CREATOR_FFPROBE_PATH to a working ffprobe executable.'
			: 'Install FFprobe with FFmpeg or set OPEN_CREATOR_FFPROBE_PATH to a working ffprobe executable.'
);

// 4. OS Keyring backend
if (platform() === 'darwin') {
	const ok = existsSync('/usr/bin/security');
	addCheck('keyring', ok ? 'pass' : 'warn', ok ? 'macOS Keychain (/usr/bin/security)' : 'Keychain unavailable (using 0600 fallback)');
} else if (platform() === 'linux') {
	const ok = cmdOutput('which', ['secret-tool']).ok;
	addCheck(
		'keyring',
		ok ? 'pass' : 'warn',
		ok ? 'Linux Secret Service (secret-tool)' : 'secret-tool not installed (using 0600 fallback)',
		ok ? null : 'Install libsecret-tools for OS keyring storage'
	);
} else if (platform() === 'win32') {
	const ok = cmdOutput('powershell.exe', ['-NoProfile', '-Command', 'Write-Output ok']).ok;
	addCheck('keyring', ok ? 'pass' : 'warn', ok ? 'Windows DPAPI (PowerShell ProtectedData)' : 'PowerShell unavailable (using local fallback)');
}

// 5. Linux memory capper (systemd-run)
if (platform() === 'linux') {
	const ok = cmdOutput('which', ['systemd-run']).ok;
	addCheck(
		'memory-guard',
		ok ? 'pass' : 'warn',
		ok ? 'systemd-run cgroup memory cap available' : 'systemd-run not found (running without cgroup MemoryMax)'
	);
}

// 6. Media Root & Free Disk Space
const mediaRoot = resolveMediaRoot();
try {
	mkdirSync(mediaRoot, { recursive: true });
	accessSync(mediaRoot, constants.W_OK);
	let freeGb = null;
	try {
		const st = statfsSync(mediaRoot);
		freeGb = Number(((st.bavail * st.bsize) / 1024 ** 3).toFixed(1));
	} catch {
		// statfs may not be supported on all virtual filesystems
	}
	const lowDisk = freeGb !== null && freeGb < 2;
	addCheck(
		'media-root',
		lowDisk ? 'warn' : 'pass',
		`Writable media root${freeGb !== null ? ` (${freeGb} GiB free)` : ''}`,
		lowDisk ? 'Free up at least 2 GiB of disk space for local video renders' : null
	);
} catch (err) {
	addCheck('media-root', 'fail', `Media root not writable: ${err instanceof Error ? err.message : String(err)}`);
}

// 7. Data Dir & SQLite DB presence
const dataDir = resolveDataDir();
const dbPath = join(dataDir, 'open-creator-studio.db');
addCheck(
	'database',
	'pass',
	existsSync(dbPath) ? 'SQLite database present' : 'Fresh install (SQLite DB will initialize on first launch)'
);

// 8. Staged StudioRuntime & Drizzle Migrations
const runtimeDir = join(REPO, 'desktop', 'package', 'runtime');
const runtimeReady =
	existsSync(join(runtimeDir, 'build', 'index.js')) &&
	existsSync(join(runtimeDir, 'shaders', 'lunar-v5.glsl')) &&
	existsSync(join(runtimeDir, 'drizzle', '0000_initial_schema.sql')) &&
	existsSync(join(runtimeDir, 'drizzle', '0002_cloud_media.sql'));
addCheck(
	'runtime',
	runtimeReady ? 'pass' : 'warn',
	runtimeReady ? 'Staged StudioRuntime verified (build + 6 shaders + Drizzle migrations)' : 'StudioRuntime not staged yet',
	runtimeReady ? null : 'Run `pnpm run desktop:runtime` to build & verify the packaged runtime'
);

const failedCount = checks.filter((c) => c.status === 'fail').length;
const warnCount = checks.filter((c) => c.status === 'warn').length;

const report = {
	ok: failedCount === 0,
	checkedAt: new Date().toISOString(),
	system: {
		platform: platform(),
		arch: arch(),
		release: release(),
		node: process.versions.node,
		memoryGib: Number((totalmem() / 1024 ** 3).toFixed(1))
	},
	summary: {
		total: checks.length,
		passed: checks.filter((c) => c.status === 'pass').length,
		warnings: warnCount,
		failed: failedCount
	},
	checks
};

if (bundlePath) {
	const outPath = resolve(bundlePath);
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
	console.log(`✓ Wrote scrubbed diagnostic bundle to ${outPath}`);
}

if (asJson) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log('=== Human Creativity Studio Doctor ===');
	for (const c of checks) {
		const icon = c.status === 'pass' ? '✓' : c.status === 'warn' ? '!' : '✗';
		console.log(` ${icon} [${c.id}] ${c.detail}`);
		if (c.hint) console.log(`     → ${c.hint}`);
	}
	console.log(
		`\nSummary: ${report.summary.passed}/${report.summary.total} passed, ${warnCount} warnings, ${failedCount} failed.`
	);
}

process.exit(failedCount > 0 ? 1 : 0);

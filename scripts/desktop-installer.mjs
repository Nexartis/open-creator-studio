// SPDX-License-Identifier: MIT
// Cross-platform Desktop Installer for Open Creator Studio (Linux Omarchy ARM64/x86_64 + macOS Apple Silicon).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirnamePath(import.meta.url), '..');
function dirnamePath(url) {
	return resolve(fileURLToPath(new URL('.', url)));
}

function run(cmd, args, options = {}) {
	const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: REPO, ...options });
	if (res.error) throw res.error;
	if (res.status !== 0) throw new Error(`${cmd} exited with code ${res.status}`);
}

const action = (process.argv[2] || 'install').toLowerCase();
const currentPlatform = platform();

if (currentPlatform === 'darwin') {
	console.log('[open-creator-installer] macOS detected: run `pnpm run package:macos` to build Open Creator Studio.app / .dmg, or `pnpm run dev` for local dev.');
	process.exit(0);
}

if (currentPlatform !== 'linux') {
	console.log(`[open-creator-installer] Platform ${currentPlatform}: run 'pnpm run dev' or 'pnpm run build'.`);
	process.exit(0);
}

const installRoot = join(homedir(), '.local/share/open-creator-studio');
const appsDir = join(homedir(), '.local/share/applications');
const desktopFile = join(appsDir, 'open-creator-studio.desktop');
const binDir = join(homedir(), '.local/bin');
const launcherBin = join(binDir, 'open-creator-studio');
const destBinary = join(installRoot, 'bin/Open-Creator-Studio');

if (action === 'install') {
	console.log('=== Installing Open Creator Studio (Linux / Omarchy) ===');
	run('node', [join(REPO, 'scripts/desktop-runtime.mjs'), '--verify']);

	const pageSize = Number((spawnSync('getconf', ['PAGESIZE'], { encoding: 'utf8' }).stdout || '').trim()) || 4096;
	const engineArgs = process.arch === 'arm64' && pageSize > 4096 ? ['--engine', 'quickjs'] : [];
	if (engineArgs.length) {
		console.log(`[open-creator-installer] Detected ${pageSize}-byte ARM64 pages; building Deno Desktop with --engine quickjs`);
	}

	const hasDeno = spawnSync('which', ['deno'], { encoding: 'utf8' }).status === 0;
	mkdirSync(installRoot, { recursive: true });
	mkdirSync(binDir, { recursive: true });
	mkdirSync(appsDir, { recursive: true });

	if (hasDeno) {
		rmSync(join(REPO, 'desktop/Open-Creator-Studio'), { recursive: true, force: true });
		run(
			'deno',
			[
				'desktop',
				'--backend',
				'webview',
				...engineArgs,
				'--no-check',
				'-o',
				'Open-Creator-Studio',
				'--allow-net',
				'--allow-read',
				'--allow-write',
				'--allow-env',
				'--allow-run',
				'main.ts'
			],
			{ cwd: join(REPO, 'desktop') }
		);
		const compiledOut = join(REPO, 'desktop/Open-Creator-Studio');
		rmSync(join(installRoot, 'bin'), { recursive: true, force: true });
		if (statSync(compiledOut).isDirectory()) {
			run('cp', ['-a', compiledOut, join(installRoot, 'bin')]);
		} else {
			mkdirSync(join(installRoot, 'bin'), { recursive: true });
			run('cp', [compiledOut, destBinary]);
		}
		run('chmod', ['+x', destBinary]);
	}

	const runtimeDest = join(installRoot, 'StudioRuntime');
	rmSync(runtimeDest, { recursive: true, force: true });
	run('cp', ['-a', join(REPO, 'desktop/package/runtime'), runtimeDest]);
	run('node', [join(REPO, 'scripts/stage-portable-node.mjs'), join(runtimeDest, 'node')]);

	const launcherScript = `#!/usr/bin/env bash
set -euo pipefail
export OPEN_CREATOR_RUNTIME_ROOT="${runtimeDest}"
export OPEN_CREATOR_MEDIA_ROOT="\${OPEN_CREATOR_MEDIA_ROOT:-$HOME/Media/open-creator-studio}"
export GDK_BACKEND="\${GDK_BACKEND:-wayland,x11}"
SHELL_MODE="\${OPEN_CREATOR_SHELL:-auto}"

# On Linux/Omarchy, prefer a dedicated standalone Chromium App Window (--app= with
# isolated profile & StartupWMClass=Open-Creator-Studio) for native Wayland GPU
# acceleration, PipeWire WebAudio, and built-in H.264/AAC <video> playback.
if [[ "$SHELL_MODE" != "webkit" ]] && [[ -f "$OPEN_CREATOR_RUNTIME_ROOT/studio-linux-shell.mjs" ]]; then
  if command -v chromium >/dev/null 2>&1 || command -v google-chrome-stable >/dev/null 2>&1 || command -v google-chrome >/dev/null 2>&1 || command -v brave >/dev/null 2>&1; then
    NODE_BIN="$OPEN_CREATOR_RUNTIME_ROOT/node"
    [[ -x "$NODE_BIN" ]] || NODE_BIN="$(command -v node)"
    exec "$NODE_BIN" "$OPEN_CREATOR_RUNTIME_ROOT/studio-linux-shell.mjs" "$@"
  fi
fi

# WebKitGTK fallback (prevents blank grey WebKitGTK windows on Wayland / Apple Silicon GPUs)
export WEBKIT_DISABLE_DMABUF_RENDERER="\${WEBKIT_DISABLE_DMABUF_RENDERER:-1}"
export WEBKIT_DISABLE_COMPOSITING_MODE="\${WEBKIT_DISABLE_COMPOSITING_MODE:-1}"
if [[ -x "${destBinary}" ]]; then
  exec "${destBinary}" "$@"
fi
exec node "$OPEN_CREATOR_RUNTIME_ROOT/build/index.js" "$@"
`;
	writeFileSync(launcherBin, launcherScript, { mode: 0o755 });

	const iconDir = join(homedir(), '.local/share/icons/hicolor/scalable/apps');
	const iconSrc = join(REPO, 'static/brand/open-creator-mark.svg');
	const iconDest = join(iconDir, 'open-creator-studio.svg');
	if (existsSync(iconSrc)) {
		mkdirSync(iconDir, { recursive: true });
		run('cp', [iconSrc, iconDest]);
	}

	const desktopContent = `[Desktop Entry]
Name=Open Creator Studio
GenericName=Open-Source Media Studio
Comment=Open-model media creation, multitrack BT.709 timeline, 10,000-bps splits, and native OCME / CubiCube publishing
Exec=${launcherBin} %u
Icon=${existsSync(iconDest) ? iconDest : 'audio-x-generic'}
Terminal=false
Type=Application
Categories=AudioVideo;Audio;Video;Music;
StartupWMClass=Open-Creator-Studio
`;
	const tmp = `${desktopFile}.${process.pid}.tmp`;
	writeFileSync(tmp, desktopContent, 'utf8');
	renameSync(tmp, desktopFile);
	spawnSync('update-desktop-database', [appsDir]);

	console.log(`✓ Open Creator Studio installed to: ${installRoot}`);
	console.log(`✓ Launcher: ${launcherBin}`);
	console.log(`✓ Desktop entry: ${desktopFile}`);
} else if (action === 'status') {
	console.log('Install Root:', existsSync(installRoot) ? installRoot : 'Not installed');
	console.log('Bundled Runtime:', existsSync(join(installRoot, 'StudioRuntime/build/index.js')) ? 'Present' : 'Absent');
	console.log('Launcher:', existsSync(launcherBin) ? launcherBin : 'Absent');
	console.log('Desktop Entry:', existsSync(desktopFile) ? desktopFile : 'Absent');
} else if (action === 'uninstall') {
	rmSync(desktopFile, { force: true });
	rmSync(launcherBin, { force: true });
	rmSync(join(installRoot, 'bin'), { recursive: true, force: true });
	rmSync(join(installRoot, 'StudioRuntime'), { recursive: true, force: true });
	console.log('✓ Open Creator Studio uninstalled (data preserved).');
}

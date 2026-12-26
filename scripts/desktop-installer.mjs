// SPDX-License-Identifier: MIT
// Cross-platform Desktop Installer for Human Creativity Studio (Linux Omarchy ARM64/x86_64 + macOS Apple Silicon).
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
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

function parseCubiUrlArg(argv) {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--cubi-url') {
			const next = argv[i + 1];
			if (!next) throw new Error('--cubi-url requires a URL argument');
			return next;
		}
		if (arg.startsWith('--cubi-url=')) {
			return arg.slice('--cubi-url='.length);
		}
	}
	return null;
}

function validateCubiUrl(url) {
	const httpsRe = /^https:\/\/[^\s"'`\\$;]+$/u;
	const loopbackRe = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(\/[^\s"'`\\$;]*)?$/u;
	if (!httpsRe.test(url) && !loopbackRe.test(url)) {
		throw new Error('--cubi-url must start with https:// or be a loopback http://127.0.0.1 / http://localhost URL');
	}
	return url;
}

function saveCubiUrlEnv(url) {
	const configHome = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
	const configDir = join(configHome, 'open-creator-studio');
	const envFile = join(configDir, 'env');
	mkdirSync(configDir, { recursive: true, mode: 0o700 });
	chmodSync(configDir, 0o700);
	let existingLines = [];
	if (existsSync(envFile)) {
		const st = lstatSync(envFile);
		if (st.isFile() && !st.isSymbolicLink()) {
			existingLines = readFileSync(envFile, 'utf8')
				.split('\n')
				.filter((line) => line.trim().length > 0 && !line.startsWith('OPEN_CREATOR_STUDIO_CUBI_URL='));
		}
	}
	existingLines.push(`OPEN_CREATOR_STUDIO_CUBI_URL="${url}"`);
	const tmpEnv = `${envFile}.${process.pid}.tmp`;
	writeFileSync(tmpEnv, `${existingLines.join('\n')}\n`, { mode: 0o600 });
	chmodSync(tmpEnv, 0o600);
	renameSync(tmpEnv, envFile);
	console.log(`✓ Saved Creator Cubi v2 URL to ${envFile} (chmod 600)`);
}

const rawArgs = process.argv.slice(2);
const action = (rawArgs.find((a) => !a.startsWith('-')) || 'install').toLowerCase();
const cubiUrlArg = parseCubiUrlArg(rawArgs);
const currentPlatform = platform();

if (currentPlatform === 'darwin') {
	console.log('[open-creator-installer] macOS detected: run `pnpm run package:macos` to package Human Creativity Studio as Open Creator Studio.app in a DMG, or `pnpm run dev` for local dev.');
	process.exit(0);
}

if (currentPlatform === 'win32') {
	console.log('=== Installing Human Creativity Studio (Windows 11) ===');
	if (cubiUrlArg) {
		const validUrl = validateCubiUrl(cubiUrlArg);
		const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
		const cfgDir = join(localAppData, 'Open Creator Studio');
		mkdirSync(cfgDir, { recursive: true });
		writeFileSync(join(cfgDir, 'env'), `OPEN_CREATOR_STUDIO_CUBI_URL="${validUrl}"\n`, 'utf8');
		console.log(`✓ Saved Creator Cubi v2 URL to ${join(cfgDir, 'env')}`);
	}
	run(process.execPath, [join(REPO, 'scripts/desktop-runtime.mjs'), '--verify']);
	const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
	const winInstallDir = join(localAppData, 'Programs', 'Open Creator Studio');
	mkdirSync(winInstallDir, { recursive: true });
	console.log(`✓ Staged Windows StudioRuntime. Run 'pnpm run package:windows' or launch packaging/windows/open-creator-studio.ps1`);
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
	console.log('=== Installing Human Creativity Studio (Linux / Omarchy) ===');
	if (cubiUrlArg) {
		saveCubiUrlEnv(validateCubiUrl(cubiUrlArg));
	}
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
				'--allow-sys=uid',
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
# SPDX-License-Identifier: MIT
set -euo pipefail

CONFIG_HOME="\${XDG_CONFIG_HOME:-$HOME/.config}"
ENV_FILE="\${CONFIG_HOME}/open-creator-studio/env"
if [[ -f "\${ENV_FILE}" && ! -L "\${ENV_FILE}" && -O "\${ENV_FILE}" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \\#* ]] && continue
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="\${BASH_REMATCH[1]}"
      val="\${BASH_REMATCH[2]}"
      if [[ "$val" =~ ^\\"(.*)\\"$ ]]; then
        val="\${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\\'(.*)\\'$ ]]; then
        val="\${BASH_REMATCH[1]}"
      fi
      if [[ -z "\${!key+x}" ]]; then
        export "\${key}=\${val}"
      fi
    fi
  done < "\${ENV_FILE}"
fi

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

# Source installs can use the Deno WebKit window. Without the binary, run the local server.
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
Name=Human Creativity Studio
Keywords=Open Creator Studio;Video;Audio;OCME;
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

	console.log(`✓ Human Creativity Studio installed to: ${installRoot}`);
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
	console.log('✓ Human Creativity Studio uninstalled (data preserved).');
}

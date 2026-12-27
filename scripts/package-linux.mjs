#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Self-Contained Linux / Omarchy Binary Bundle Packager for Human Creativity Studio.
// Produces a relocatable .tar.gz containing StudioRuntime + portable Node.js binary +
// offline install.sh / uninstall.sh + icon + plain-English instructions.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	copyFileSync,
	createReadStream,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_LINUX = join(REPO, 'dist', 'linux');

function run(cmd, args, options = {}) {
	const res = spawnSync(cmd, args, { cwd: REPO, stdio: 'inherit', ...options });
	if (res.error) throw res.error;
	if (res.status !== 0) {
		throw new Error(`${cmd} ${args.join(' ')} exited with code ${res.status}`);
	}
	return res;
}

function sha256File(filePath) {
	return new Promise((res, rej) => {
		const hash = createHash('sha256');
		const stream = createReadStream(filePath);
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('error', rej);
		stream.on('end', () => res(hash.digest('hex')));
	});
}

function targetArch() {
	if (process.arch === 'arm64') return 'arm64';
	if (process.arch === 'x64') return 'x64';
	throw new Error(`Unsupported Linux architecture for bundle packaging: ${process.arch}`);
}

function buildInstallScript(version, arch) {
	return `#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Offline 1-command installer for Human Creativity Studio v${version} (Linux / Omarchy ${arch}).
set -euo pipefail

BUNDLE_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
DATA_HOME="\${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG_HOME="\${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_ROOT="\${DATA_HOME}/open-creator-studio"
RUNTIME_DEST="\${INSTALL_ROOT}/StudioRuntime"
CONFIG_DIR="\${CONFIG_HOME}/open-creator-studio"
ENV_FILE="\${CONFIG_DIR}/env"
BIN_DIR="$HOME/.local/bin"
LAUNCHER_BIN="\${BIN_DIR}/open-creator-studio"
APPS_DIR="\${DATA_HOME}/applications"
DESKTOP_FILE="\${APPS_DIR}/open-creator-studio.desktop"
ICON_DIR="\${DATA_HOME}/icons/hicolor/scalable/apps"
ICON_DEST="\${ICON_DIR}/open-creator-studio.svg"

CUBI_URL=""

usage() {
  cat <<'USAGE'
Human Creativity Studio — Offline Linux / Omarchy Installer

Usage:
  ./install.sh [--cubi-url <https://your-cubi.example>]

Options:
  --cubi-url <url>   Pre-pair Human Creativity Studio with your Creator Cubi v2 URL
                     (saved to ~/.config/open-creator-studio/env with chmod 600).
  -h, --help         Show this help message.
USAGE
}

validate_cubi_url() {
  local url="$1"
  local https_re='^https://[^[:space:]"'\\''\`\\$;]+$'
  local loopback_re='^http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:[0-9]+)?(/[^[:space:]"'\\''\`\\$;]*)?$'
  if [[ "$url" =~ $https_re ]] || [[ "$url" =~ $loopback_re ]]; then
    return 0
  fi
  echo "Error: --cubi-url must be a valid https:// URL (or loopback http://127.0.0.1 / http://localhost URL)." >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cubi-url)
      if [[ $# -lt 2 ]]; then
        echo "Error: --cubi-url requires a URL argument." >&2
        exit 2
      fi
      CUBI_URL="$2"
      shift 2
      ;;
    --cubi-url=*)
      CUBI_URL="\${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'. Run './install.sh --help' for usage." >&2
      exit 2
      ;;
  esac
done

if [[ -n "$CUBI_URL" ]]; then
  validate_cubi_url "$CUBI_URL"
fi

if [[ ! -x "\${BUNDLE_DIR}/StudioRuntime/node" ]] || [[ ! -f "\${BUNDLE_DIR}/StudioRuntime/build/index.js" ]]; then
  echo "Error: StudioRuntime is incomplete in \${BUNDLE_DIR}. Re-extract the release archive and try again." >&2
  exit 1
fi

echo "=== Installing Human Creativity Studio v${version} (Linux / Omarchy ${arch}) ==="

mkdir -p "\${INSTALL_ROOT}" "\${BIN_DIR}" "\${APPS_DIR}" "\${ICON_DIR}"

if [[ -n "$CUBI_URL" ]]; then
  "$BUNDLE_DIR/StudioRuntime/node" "$BUNDLE_DIR/studio-site-config.mjs" "$CONFIG_DIR" "$CUBI_URL"
  echo "✓ Saved Creator Cubi v2 URL to \${ENV_FILE}"
fi

STAGE_DEST="\${RUNTIME_DEST}.new.$$"
rm -rf "\${STAGE_DEST}"
cp -a "\${BUNDLE_DIR}/StudioRuntime" "\${STAGE_DEST}"
rm -rf "\${RUNTIME_DEST}"
mv "\${STAGE_DEST}" "\${RUNTIME_DEST}"
chmod 755 "\${RUNTIME_DEST}/node"

if [[ -f "\${BUNDLE_DIR}/icon/open-creator-studio.svg" ]]; then
  cp "\${BUNDLE_DIR}/icon/open-creator-studio.svg" "\${ICON_DEST}"
fi

cat > "\${LAUNCHER_BIN}" <<'LAUNCHER'
#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail

DATA_HOME="\${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG_HOME="\${XDG_CONFIG_HOME:-$HOME/.config}"
ENV_FILE="\${CONFIG_HOME}/open-creator-studio/env"

if [[ -f "\${ENV_FILE}" && ! -L "\${ENV_FILE}" && -O "\${ENV_FILE}" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="\${line#$'\\xEF\\xBB\\xBF'}"
    line="\${line%$'\\r'}"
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

RUNTIME_ROOT="\${DATA_HOME}/open-creator-studio/StudioRuntime"
export OPEN_CREATOR_RUNTIME_ROOT="\${RUNTIME_ROOT}"
export OPEN_CREATOR_MEDIA_ROOT="\${OPEN_CREATOR_MEDIA_ROOT:-$HOME/Media/open-creator-studio}"
export GDK_BACKEND="\${GDK_BACKEND:-wayland,x11}"

NODE_BIN="\${RUNTIME_ROOT}/node"
if [[ ! -x "\${NODE_BIN}" ]]; then
  NODE_BIN="$(command -v node)"
fi

SHELL_MODE="\${OPEN_CREATOR_SHELL:-auto}"
if [[ "\${SHELL_MODE}" != "webkit" ]] && [[ -f "\${RUNTIME_ROOT}/studio-linux-shell.mjs" ]]; then
  if command -v chromium >/dev/null 2>&1 || command -v google-chrome-stable >/dev/null 2>&1 || command -v google-chrome >/dev/null 2>&1 || command -v brave >/dev/null 2>&1; then
    exec "\${NODE_BIN}" "\${RUNTIME_ROOT}/studio-linux-shell.mjs" "$@"
  fi
fi

export HOST="\${HOST:-127.0.0.1}"
export PORT="\${PORT:-5185}"
export ORIGIN="\${ORIGIN:-http://\${HOST}:\${PORT}}"
echo "Human Creativity Studio running at \${ORIGIN} (install chromium for a standalone desktop app window)"
exec "\${NODE_BIN}" "\${RUNTIME_ROOT}/build/index.js" "$@"
LAUNCHER
chmod 755 "\${LAUNCHER_BIN}"

tmp_desktop="\${DESKTOP_FILE}.$$.tmp"
cat > "\${tmp_desktop}" <<DESKTOP
[Desktop Entry]
Name=Human Creativity Studio
Keywords=Open Creator Studio;Video;Audio;OCME;Co-Drive;Approvals;
GenericName=Open-Source Media Studio
Comment=Open-model media creation, multitrack BT.709 timeline, 10,000-bps splits, and native OCME / CubiCube publishing
Exec=\${LAUNCHER_BIN} %u
Icon=\${ICON_DEST}
Terminal=false
Type=Application
Categories=AudioVideo;Audio;Video;Music;
StartupWMClass=Open-Creator-Studio
Actions=Approvals;

[Desktop Action Approvals]
Name=Review Co-Drive approvals
Exec=\${LAUNCHER_BIN} --approvals
DESKTOP
mv "\${tmp_desktop}" "\${DESKTOP_FILE}"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "\${APPS_DIR}" >/dev/null 2>&1 || true
fi

echo ""
echo "✓ Human Creativity Studio installed!"
echo "  Runtime:       \${RUNTIME_DEST}"
echo "  Launcher:      \${LAUNCHER_BIN}"
echo "  Desktop Entry: \${DESKTOP_FILE}"
echo "  Icon:          \${ICON_DEST}"
echo ""
echo "Next steps:"
echo "  1. Open 'Human Creativity Studio' from your Omarchy / Linux app launcher,"
echo "     or run: \${LAUNCHER_BIN}"
if [[ ":\${PATH}:" != *":\${BIN_DIR}:"* ]]; then
  echo "  2. Optional: add ~/.local/bin to your PATH so 'open-creator-studio' works from any terminal:"
  echo "     export PATH=\\"\\$HOME/.local/bin:\\$PATH\\""
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "  • Tip: install 'ffmpeg' (e.g. sudo pacman -S ffmpeg  or  sudo apt install ffmpeg) for local video/audio mastering."
fi
if ! command -v chromium >/dev/null 2>&1 && ! command -v google-chrome-stable >/dev/null 2>&1 && ! command -v google-chrome >/dev/null 2>&1 && ! command -v brave >/dev/null 2>&1; then
  echo "  • Tip: install 'chromium' for a dedicated standalone desktop window."
fi
`;
}

function buildUninstallScript() {
	return `#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Clean uninstaller for Human Creativity Studio (Linux / Omarchy).
set -euo pipefail

DATA_HOME="\${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG_HOME="\${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_ROOT="\${DATA_HOME}/open-creator-studio"
CONFIG_DIR="\${CONFIG_HOME}/open-creator-studio"
LAUNCHER_BIN="$HOME/.local/bin/open-creator-studio"
APPS_DIR="\${DATA_HOME}/applications"
DESKTOP_FILE="\${APPS_DIR}/open-creator-studio.desktop"
ICON_DEST="\${DATA_HOME}/icons/hicolor/scalable/apps/open-creator-studio.svg"

PURGE_CONFIG=0
if [[ "\${1:-}" == "--purge-config" ]]; then
  PURGE_CONFIG=1
fi

rm -rf "\${INSTALL_ROOT}/StudioRuntime"
rm -f "\${LAUNCHER_BIN}" "\${DESKTOP_FILE}" "\${ICON_DEST}"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "\${APPS_DIR}" >/dev/null 2>&1 || true
fi

if [[ "\${PURGE_CONFIG}" == "1" ]]; then
  rm -rf "\${CONFIG_DIR}"
  echo "✓ Removed Human Creativity Studio runtime, launcher, desktop entry, icon, and config."
else
  echo "✓ Removed Human Creativity Studio runtime, launcher, desktop entry, and icon."
  echo "  Your projects, media (~/Media/open-creator-studio), and config (\${CONFIG_DIR}) were preserved."
  echo "  Pass '--purge-config' to also remove \${CONFIG_DIR}."
fi
`;
}

function buildReadmeInstall(version, arch) {
	return `Human Creativity Studio v${version} — Linux / Omarchy (${arch})
============================================================
License: MIT (SPDX-License-Identifier: MIT)

No Node.js, pnpm, or build tools required! This bundle includes its own
self-contained StudioRuntime and portable Node.js binary.

Quick 3-Step Install
--------------------
1. Extract this archive (if you have not already):
     tar -xzf open-creator-studio-linux-${arch}.tar.gz
     cd open-creator-studio-${version}-linux-${arch}

2. Run the offline 1-command installer:
     ./install.sh

   Want to pre-pair with your Creator Cubi v2 website? Pass --cubi-url:
     ./install.sh --cubi-url https://your-cubi-domain.example

3. Launch Human Creativity Studio:
   - Press your Omarchy / Linux app launcher hotkey and open "Human Creativity Studio"
   - Or run from a terminal: ~/.local/bin/open-creator-studio

Without a supported Chromium browser, or with OPEN_CREATOR_SHELL=webkit,
this archive starts the local server only. Run the launcher in a terminal
and open the printed address in your browser. Keep the terminal open.

Optional System Packages (Recommended)
--------------------------------------
- ffmpeg    Enables local BT.709 video rendering & EBU R128 loudness mastering
- chromium  Opens Human Creativity Studio in a dedicated standalone desktop window

Uninstall
---------
Run:
  ./uninstall.sh
(Your media in ~/Media/open-creator-studio and projects are preserved.)

Full source code & documentation:
  https://github.com/Nexartis/open-creator-studio
`;
}

async function main() {
	if (process.platform !== 'linux') {
		console.error('Error: scripts/package-linux.mjs must be run on Linux.');
		process.exit(1);
	}

	const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
	const version = String(pkg.version || '').trim();
	if (!version) {
		throw new Error('package.json is missing a valid version');
	}
	const arch = targetArch();

	console.log('== 1. Running Open-Source License & Hygiene Audit ==');
	run(process.execPath, [join(REPO, 'scripts', 'audit-open-source.mjs')]);

	console.log('== 2. Building & verifying self-contained StudioRuntime ==');
	run(process.execPath, [join(REPO, 'scripts', 'desktop-runtime.mjs'), '--verify']);

	console.log('== 3. Staging portable standalone Node.js binary ==');
	const runtimeSrc = join(REPO, 'desktop', 'package', 'runtime');
	run(process.execPath, [join(REPO, 'scripts', 'stage-portable-node.mjs'), join(runtimeSrc, 'node')]);

	const bundleName = `open-creator-studio-${version}-linux-${arch}`;
	const stageParent = join(DIST_LINUX, '.stage');
	const bundleDir = join(stageParent, bundleName);
	const versionedTar = join(DIST_LINUX, `${bundleName}.tar.gz`);
	const stableTar = join(DIST_LINUX, `open-creator-studio-linux-${arch}.tar.gz`);

	console.log(`== 4. Staging self-contained Linux bundle -> ${bundleName}/ ==`);
	rmSync(stageParent, { recursive: true, force: true });
	mkdirSync(join(bundleDir, 'icon'), { recursive: true });

	run('cp', ['-a', runtimeSrc, join(bundleDir, 'StudioRuntime')]);

	const iconSrc = join(REPO, 'static', 'brand', 'open-creator-mark.svg');
	if (!existsSync(iconSrc)) {
		throw new Error(`Missing brand icon SVG: ${iconSrc}`);
	}
	copyFileSync(iconSrc, join(bundleDir, 'icon', 'open-creator-studio.svg'));
	copyFileSync(join(REPO, 'scripts', 'studio-site-config.mjs'), join(bundleDir, 'studio-site-config.mjs'));
	copyFileSync(join(REPO, 'LICENSE'), join(bundleDir, 'LICENSE'));
	copyFileSync(join(REPO, 'NOTICE'), join(bundleDir, 'NOTICE'));

	const installPath = join(bundleDir, 'install.sh');
	writeFileSync(installPath, buildInstallScript(version, arch), 'utf8');
	chmodSync(installPath, 0o755);

	const uninstallPath = join(bundleDir, 'uninstall.sh');
	writeFileSync(uninstallPath, buildUninstallScript(), 'utf8');
	chmodSync(uninstallPath, 0o755);

	writeFileSync(join(bundleDir, 'README-INSTALL.txt'), buildReadmeInstall(version, arch), 'utf8');

	// Verify syntax of generated shell scripts before packaging
	run('bash', ['-n', installPath]);
	run('bash', ['-n', uninstallPath]);

	console.log(`== 5. Archiving ${basename(versionedTar)} ==`);
	rmSync(versionedTar, { force: true });
	rmSync(stableTar, { force: true });
	run('tar', ['-czf', versionedTar, '-C', stageParent, bundleName]);
	rmSync(stageParent, { recursive: true, force: true });

	console.log('== 6. Verifying archive contents & writing SHA-256 checksums ==');
	const listRes = spawnSync('tar', ['-tzf', versionedTar], { encoding: 'utf8' });
	if (listRes.status !== 0) {
		throw new Error(`tar verification failed: ${listRes.stderr || listRes.stdout}`);
	}
	const entries = new Set(
		listRes.stdout
			.split('\n')
			.map((l) => l.trim())
			.filter(Boolean)
	);
	const expected = [
		`${bundleName}/StudioRuntime/node`,
		`${bundleName}/StudioRuntime/build/index.js`,
		`${bundleName}/StudioRuntime/studio-linux-shell.mjs`,
		`${bundleName}/icon/open-creator-studio.svg`,
		`${bundleName}/install.sh`,
		`${bundleName}/studio-site-config.mjs`,
		`${bundleName}/uninstall.sh`,
		`${bundleName}/LICENSE`,
		`${bundleName}/NOTICE`,
		`${bundleName}/README-INSTALL.txt`
	];
	const missing = expected.filter((item) => !entries.has(item));
	if (missing.length > 0) {
		throw new Error(`Linux bundle archive missing expected entries: ${missing.join(', ')}`);
	}

	copyFileSync(versionedTar, stableTar);
	const digest = await sha256File(versionedTar);
	writeFileSync(`${versionedTar}.sha256`, `${digest}  ${basename(versionedTar)}\n`, 'utf8');
	writeFileSync(`${stableTar}.sha256`, `${digest}  ${basename(stableTar)}\n`, 'utf8');

	const sizeMb = (lstatSync(versionedTar).size / (1024 * 1024)).toFixed(2);
	console.log(`✓ Linux bundle verified (${entries.size} entries, ${sizeMb} MiB)`);
	console.log(`  Versioned: ${versionedTar}`);
	console.log(`  Stable:    ${stableTar}`);
	console.log(`  SHA-256:   ${digest}`);
}

main().catch((err) => {
	console.error(`❌ package-linux failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});

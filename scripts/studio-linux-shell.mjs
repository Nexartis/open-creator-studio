// SPDX-License-Identifier: MIT
// Standalone Linux Desktop Shell for Open Creator Studio.
// Boots the bundled StudioRuntime Node server on a free loopback port, waits
// for /api/health, opens a dedicated Chromium/Chrome desktop window (--app=
// with isolated profile & StartupWMClass=Open-Creator-Studio) for full
// H.264/AAC <video>, PipeWire WebAudio, and GPU-accelerated <canvas>, and
// shuts down the server cleanly when the window closes.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const RUNTIME_ROOT = resolve(
	process.env.OPEN_CREATOR_RUNTIME_ROOT || dirname(fileURLToPath(import.meta.url))
);
const SERVER_ENTRY = join(RUNTIME_ROOT, 'build', 'index.js');
const STATE_DIR = join(
	process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
	'open-creator-studio'
);
const PROFILE_DIR = join(STATE_DIR, 'shell-profile');
const RUNTIME_JSON = join(STATE_DIR, 'runtime.json');

function tryPort(port) {
	return new Promise((res, rej) => {
		const srv = createServer();
		srv.listen(port, '127.0.0.1', () => {
			const addr = srv.address();
			srv.close(() => res(addr.port));
		});
		srv.on('error', rej);
	});
}

async function pickFreePort() {
	if (process.env.OPEN_CREATOR_PORT) {
		return Number(process.env.OPEN_CREATOR_PORT);
	}
	// Prefer canonical 127.0.0.1:5185 so 1-click Creator Cubi v2 pairing and Stdio MCP
	// forwarding hit the running packaged Studio directly without manual port overrides.
	for (const candidate of [5185, 0]) {
		try {
			return await tryPort(candidate);
		} catch {
			// Port busy; fall back cleanly to an ephemeral loopback port
		}
	}
	return tryPort(0);
}

function findChromiumBinary() {
	const candidates = [
		process.env.OPEN_CREATOR_BROWSER,
		'/usr/bin/chromium',
		'/usr/bin/google-chrome-stable',
		'/usr/bin/google-chrome',
		'/usr/bin/brave',
		'chromium',
		'google-chrome-stable',
		'google-chrome'
	].filter(Boolean);

	for (const candidate of candidates) {
		if (candidate.startsWith('/')) {
			if (existsSync(candidate)) return candidate;
		} else {
			const which = spawnSync('which', [candidate], { encoding: 'utf8' });
			if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
		}
	}
	return null;
}

async function waitForHealth(origin, serverChild, timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (serverChild.exitCode !== null) {
			throw new Error(`Bundled StudioRuntime exited early with code ${serverChild.exitCode}`);
		}
		try {
			const res = await fetch(`${origin}/api/health`);
			if (res.ok) return await res.json();
		} catch {
			// Still starting up
		}
		await setTimeout(150);
	}
	throw new Error(`Bundled StudioRuntime did not pass /api/health within ${timeoutMs}ms`);
}

function removeRuntimeState() {
	try {
		rmSync(RUNTIME_JSON, { force: true });
	} catch {
		// ignore
	}
}

async function main() {
	if (!existsSync(SERVER_ENTRY)) {
		console.error(`[open-creator-shell] Missing bundled runtime entry: ${SERVER_ENTRY}`);
		process.exit(1);
	}

	const browserBin = findChromiumBinary();
	if (!browserBin) {
		console.error(
			'[open-creator-shell] No Chromium/Chrome binary found. Set OPEN_CREATOR_SHELL=webkit to use WebKitGTK fallback.'
		);
		process.exit(2);
	}

	mkdirSync(PROFILE_DIR, { recursive: true });
	const port = await pickFreePort();
	const origin = `http://127.0.0.1:${port}`;
	const startUrl = process.env.OPEN_CREATOR_START_URL || `${origin}/`;

	const serverChild = spawn(process.execPath, [SERVER_ENTRY], {
		cwd: RUNTIME_ROOT,
		env: {
			...process.env,
			HOST: '127.0.0.1',
			PORT: String(port),
			ORIGIN: origin
		},
		stdio: 'inherit'
	});

	let browserChild = null;
	let shuttingDown = false;

	function shutdown(exitCode = 0) {
		if (shuttingDown) return;
		shuttingDown = true;
		removeRuntimeState();
		if (browserChild && browserChild.exitCode === null) {
			try {
				browserChild.kill('SIGTERM');
			} catch {
				// ignore
			}
		}
		if (serverChild.exitCode === null) {
			try {
				serverChild.kill('SIGTERM');
			} catch {
				// ignore
			}
			globalThis.setTimeout(() => {
				if (serverChild.exitCode === null) {
					try {
						serverChild.kill('SIGKILL');
					} catch {
						// ignore
					}
				}
				process.exit(exitCode);
			}, 1500).unref();
		} else {
			process.exit(exitCode);
		}
	}

	process.on('SIGINT', () => shutdown(0));
	process.on('SIGTERM', () => shutdown(0));

	const health = await waitForHealth(origin, serverChild);
	console.log(
		`[open-creator-shell] Runtime healthy at ${origin} (${health.platform}/${health.arch} · ${health.hardwareAcceleration})`
	);

	const browserArgs = [
		`--app=${startUrl}`,
		'--class=Open-Creator-Studio',
		`--user-data-dir=${PROFILE_DIR}`,
		'--ozone-platform-hint=auto',
		'--no-first-run',
		'--no-default-browser-check',
		'--disable-extensions',
		'--disable-sync',
		'--disable-features=Translate',
		'--window-size=1440,920',
		...process.argv.slice(2)
	];

	console.log(`[open-creator-shell] Launching native standalone window via ${browserBin}`);
	browserChild = spawn(browserBin, browserArgs, {
		cwd: homedir(),
		env: process.env,
		stdio: 'inherit'
	});

	writeFileSync(
		RUNTIME_JSON,
		JSON.stringify(
			{
				shell: 'chromium-app',
				browserBin,
				launcherPid: process.pid,
				serverPid: serverChild.pid,
				windowPid: browserChild.pid,
				port,
				url: startUrl,
				startedAt: new Date().toISOString()
			},
			null,
			2
		)
	);

	browserChild.on('exit', (code, signal) => {
		console.log(`[open-creator-shell] Window closed (code=${code}, signal=${signal})`);
		shutdown(code ?? 0);
	});

	serverChild.on('exit', (code, signal) => {
		if (!shuttingDown) {
			console.error(`[open-creator-shell] Runtime server exited unexpectedly (code=${code}, signal=${signal})`);
			shutdown(code ?? 1);
		}
	});
}

main().catch((err) => {
	console.error('[open-creator-shell] Fatal startup error:', err);
	removeRuntimeState();
	process.exit(1);
});

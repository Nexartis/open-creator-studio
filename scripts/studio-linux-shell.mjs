// SPDX-License-Identifier: MIT
// Standalone Linux Desktop Shell for Human Creativity Studio.
// Boots the bundled StudioRuntime Node server on a free loopback port, waits
// for /api/health, opens a dedicated Chromium/Chrome desktop window (--app=
// with isolated profile & StartupWMClass=Open-Creator-Studio) for full
// H.264/AAC <video>, PipeWire WebAudio, and GPU-accelerated <canvas>, and
// shuts down the server cleanly when the window closes.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Only the public home page can be selected at launch. Pair inside the app.
const requestedPage = process.env.OPEN_CREATOR_START_URL;
delete process.env.OPEN_CREATOR_START_URL;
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
		return tryPort(Number(process.env.OPEN_CREATOR_PORT));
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

async function waitForHealth(origin, stopping) {
	const signal = AbortSignal.any([stopping, AbortSignal.timeout(15000)]);
	while (!signal.aborted) {
		let res;
		try {
			res = await fetch(`${origin}/api/health`, { signal, redirect: 'error' });
		} catch {
			await setTimeout(150, undefined, { signal });
			continue;
		}
		const health = res.ok && (await res.json());
		if (health?.ok !== true || health.service !== 'open-creator-studio') {
			throw new Error('Unexpected local service.');
		}
		return health;
	}
	throw new Error('Bundled StudioRuntime did not pass /api/health within 15000ms');
}

// Linux abstract sockets disappear with the process. This is only a lock, never a command channel.
async function acquireProfile() {
	const key = createHash('sha256').update(realpathSync(PROFILE_DIR)).digest('hex');
	const lock = createServer((client) => client.destroy());
	lock.listen(`\0open-creator-studio-${process.getuid()}-${key}`);
	try {
		await once(lock, 'listening');
		// Children keep this process alive until shutdown, including when a second launch races it.
		lock.unref();
		return true;
	} catch (error) {
		if (error.code === 'EADDRINUSE') return false;
		throw error;
	}
}

// Older launchers have no socket. Their record can only veto a launch. Never connect to
// an address, execute a command or signal a process named by this file.
function previousLauncherActive() {
	let fd;
	try {
		fd = openSync(RUNTIME_JSON, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = fstatSync(fd);
		if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o022 || info.size > 4096)
			return false;
		const data = Buffer.alloc(info.size);
		if (readSync(fd, data) !== data.length) return false;
		const record = JSON.parse(data.toString());
		return (
			record.shell === 'chromium-app' &&
			record.launcherPid !== record.serverPid &&
			[record.launcherPid, record.serverPid].every(
				(pid) =>
					Number.isSafeInteger(pid) &&
					pid > 1 &&
					pid !== process.pid &&
					statSync(`/proc/${pid}`, { throwIfNoEntry: false })?.uid === process.getuid()
			)
		);
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function notify(message) {
	console.warn(`[open-creator-shell] ${message}`);
	const show = (command, args, timeout) =>
		spawnSync(command, args, { timeout, killSignal: 'SIGKILL', stdio: 'ignore' }).status === 0;
	if (process.env.DBUS_SESSION_BUS_ADDRESS && show('notify-send', ['Human Creativity Studio', message], 1000))
		return true;
	if (process.env.WAYLAND_DISPLAY) {
		return show('swaynag', ['--config', '/dev/null', '--type', 'warning', '--message', message], 6000);
	}
	return Boolean(process.env.DISPLAY && show('zenity', ['--info', '--no-markup', '--text', message], 6000));
}

function publishState(state) {
	// Install one complete private file, without following an existing symlink.
	const tmp = `${RUNTIME_JSON}.${randomUUID()}`;
	const fd = openSync(tmp, 'wx', 0o600);
	try {
		writeFileSync(fd, JSON.stringify(state, null, 2));
		renameSync(tmp, RUNTIME_JSON);
		return fstatSync(fd, { bigint: true });
	} finally {
		closeSync(fd);
		rmSync(tmp, { force: true });
	}
}

async function main() {
	if (requestedPage && requestedPage !== '/' && !/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(requestedPage)) {
		throw new Error('Invalid local start page.');
	}
	if (!existsSync(SERVER_ENTRY)) {
		console.error(`[open-creator-shell] Missing bundled runtime entry: ${SERVER_ENTRY}`);
		process.exit(1);
	}

	const browserBin = findChromiumBinary();
	if (!browserBin) {
		console.error(
			'[open-creator-shell] No Chromium browser found. Run the launcher from a terminal with OPEN_CREATOR_SHELL=webkit. The Linux archive prints a local address to open in your browser.'
		);
		process.exit(2);
	}

	mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
	const acquired = (await acquireProfile()) && !previousLauncherActive();
	// File-manager arguments are never Chromium switches or implicit import consent.
	if (process.argv.length > 2) {
		const shown = notify(
			'File not opened or imported. Choose Import files or select a cut in Sponsor brief and choose “I have a finished master”.'
		);
		if (!acquired && !shown) process.exitCode = 1;
	} else if (!acquired) {
		notify('Human Creativity Studio is already open. Switch to the existing window.');
	}
	if (!acquired) return;
	const port = await pickFreePort();
	const origin = `http://127.0.0.1:${port}`;
	const startUrl = `${origin}/`;
	if (requestedPage && !['/', origin, startUrl].includes(requestedPage)) {
		throw new Error('The Studio start page must be on this local runtime.');
	}
	const stopping = new AbortController();
	let browserChild;
	let runtimeFile;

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

	function shutdown(exitCode) {
		if (stopping.signal.aborted) return;
		stopping.abort();
		process.exitCode = exitCode;
		for (const child of [browserChild, serverChild]) {
			if (!child?.pid || child.exitCode !== null || child.signalCode !== null) continue;
			child.kill('SIGTERM');
			globalThis
				.setTimeout(() => {
					if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
				}, 1500)
				.unref();
		}
		if (!runtimeFile) return;
		const current = lstatSync(RUNTIME_JSON, { bigint: true, throwIfNoEntry: false });
		if (
			current?.dev === runtimeFile.dev &&
			current.ino === runtimeFile.ino &&
			current.ctimeNs === runtimeFile.ctimeNs
		) {
			rmSync(RUNTIME_JSON, { force: true });
		}
	}

	process.on('SIGINT', () => shutdown(0));
	process.on('SIGTERM', () => shutdown(0));
	serverChild.on('error', () => shutdown(1));
	serverChild.on('exit', (code) => shutdown(code || 1));

	try {
		const health = await waitForHealth(origin, stopping.signal);
		if (stopping.signal.aborted) return;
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
			'--window-size=1440,920'
		];

		browserChild = spawn(browserBin, browserArgs, {
			cwd: homedir(),
			env: process.env,
			stdio: 'inherit'
		});
		browserChild.on('error', () => shutdown(1));
		browserChild.on('exit', (code) => shutdown(code ?? 0));
		await once(browserChild, 'spawn');
		if (stopping.signal.aborted) return;
		runtimeFile = publishState({
			shell: 'chromium-app',
			browserBin,
			launcherPid: process.pid,
			serverPid: serverChild.pid,
			windowPid: browserChild.pid,
			port,
			url: startUrl,
			startedAt: new Date().toISOString()
		});
		console.log('[open-creator-shell] Studio window started.');
	} catch (err) {
		if (!stopping.signal.aborted) {
			shutdown(1);
			throw err;
		}
	}
}

main().catch(() => {
	console.error('[open-creator-shell] Could not start the local Studio runtime.');
	process.exitCode = 1;
});

// SPDX-License-Identifier: MIT
// Standalone Linux Desktop Shell for Human Creativity Studio.
// Boots the bundled StudioRuntime Node server on a free loopback port, waits
// for /api/health, opens a dedicated Chromium/Chrome desktop window (--app=
// with isolated profile & StartupWMClass=Open-Creator-Studio) for full
// H.264/AAC <video>, PipeWire WebAudio, and GPU-accelerated <canvas>, and
// shuts down the server cleanly when the window closes.
import { execFile, spawn, spawnSync } from 'node:child_process';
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
	readdirSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Only the public home page can be supplied by the environment. Pair inside the app.
const requestedPage = process.env.OPEN_CREATOR_START_URL;
delete process.env.OPEN_CREATOR_START_URL;
delete process.env.OPEN_CREATOR_DESKTOP_SHELL;
const APPROVALS = '--approvals';
const openApprovals = process.argv.length === 3 ? parseApprovals(process.argv[2]) : null;
const execFileAsync = promisify(execFile);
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

// A tray activation can select a pending item. Never accept an ID, URL or decision.
function parseApprovals(action) {
	if (action === APPROVALS) return { type: 'studio:approvals' };
	const ref = /^--approvals=([a-f0-9]{32})$/.exec(action)?.[1];
	return ref ? { type: 'studio:approvals', ref } : null;
}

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

// Abstract sockets have no per-user access control. Keep activation separate, inside
// an owner-only directory, even when an older Studio created its state directory 0755.
function activationEndpoint(owner) {
	const directory = join(STATE_DIR, 'launcher');
	if (owner) mkdirSync(directory, { recursive: true, mode: 0o700 });
	const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		const info = fstatSync(fd);
		if (info.uid !== process.getuid() || info.mode & 0o077) throw new Error('Unsafe launcher directory.');
		// Pin the checked directory and stay below Linux's socket path limit on long XDG paths.
		const path = `/proc/self/fd/${fd}/activate.sock`;
		const entry = lstatSync(path, { throwIfNoEntry: false });
		if (entry && (!entry.isSocket() || entry.uid !== process.getuid())) throw new Error('Unsafe socket.');
		// Only the abstract lock holder can recover a stale socket after an unclean exit.
		if (owner && entry) rmSync(path);
		return { path, fd };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function boundLifetime(socket) {
	const timer = globalThis.setTimeout(() => socket.destroy(), 2000);
	socket.on('error', () => socket.destroy());
	socket.once('close', () => clearTimeout(timer));
}

async function requestActivation() {
	// A simultaneous launch may observe the lock before the owner binds the
	// socket. Retry only if no connection was made. Never send a click twice.
	for (const delay of [0, 40, 100, 240]) {
		if (delay) await setTimeout(delay);
		const result = await tryActivation();
		if (result !== null) return result;
	}
	return false;
}

async function tryActivation() {
	let endpoint;
	let connected = false;
	try {
		endpoint = activationEndpoint(false);
		const socket = createConnection(endpoint.path);
		boundLifetime(socket);
		const action = openApprovals?.ref ? `${APPROVALS}=${openApprovals.ref}` : APPROVALS;
		socket.once('connect', () => {
			connected = true;
			socket.end(openApprovals ? action : '');
		});
		return await new Promise((resolve) => {
			socket.once('data', (reply) => {
				socket.destroy();
				resolve(reply.equals(Buffer.from('1')));
			});
			socket.once('close', () => resolve(connected ? false : null));
		});
	} catch (error) {
		return error.code === 'ENOENT' ? null : false;
	} finally {
		if (endpoint) closeSync(endpoint.fd);
	}
}

// The desktop integration is opt-in and navigation-only. Neither the browser
// nor MCP can query this channel. A missing prerequisite keeps it offline.
const inboxQuery = Buffer.from('--approval-inbox\n');
function voyagerBinary() {
	if (process.env.OPEN_CREATOR_REVIEW_CONTEXT !== 'work') return null;
	try {
		const uid = process.getuid();
		const shield = `/run/user/${uid}/omarchy/privacy-shield.d`;
		const dir = lstatSync(shield);
		if (
			!dir.isDirectory() ||
			dir.uid !== uid ||
			(dir.mode & 0o777) !== 0o700 ||
			realpathSync(shield) !== shield ||
			readdirSync(shield).length !== 0
		)
			return null;
		for (const file of [join(homedir(), '.local/bin/voyager-approvals'), '/usr/bin/voyager-approvals']) {
			const parent = lstatSync(dirname(file), { throwIfNoEntry: false });
			if (!parent?.isDirectory() || ![uid, 0].includes(parent.uid) || parent.mode & 0o022) continue;
			const info = lstatSync(file, { throwIfNoEntry: false });
			if (
				info?.isFile() &&
				[uid, 0].includes(info.uid) &&
				!(info.mode & 0o022) &&
				info.mode & 0o111 &&
				realpathSync(file) === file
			)
				return file;
		}
	} catch {
		// No disclosure or launch if privacy or the installed host cannot be established.
	}
	return null;
}

// Node's net.Socket lacks SO_PEERCRED. Pass only the accepted socket on fd 3
// to the isolated system interpreter, without a shell or inherited user settings.
async function isVoyagerPeer(socket, file) {
	const check = `
import os, socket, struct, sys
sock = socket.socket(fileno=3)
pid, uid, _ = struct.unpack('iII', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
if pid < 2 or uid != os.getuid() or os.readlink(f'/proc/{pid}/exe') != sys.argv[1]:
    sys.exit(1)
`;
	try {
		const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', check, file], {
			timeout: 500,
			killSignal: 'SIGKILL',
			env: {},
			stdio: ['ignore', 'ignore', 'ignore', socket]
		});
		const [code] = await once(child, 'close');
		return code === 0;
	} catch {
		return false;
	}
}

async function sendInbox(socket, server) {
	const file = voyagerBinary();
	if (!file || !(await isVoyagerPeer(socket, file)) || socket.destroyed || !server.connected) {
		return socket.destroy();
	}
	const requestId = randomUUID();
	const reply = (message) => {
		if (message?.type !== 'studio:inbox' || message.requestId !== requestId) return;
		server.off('message', reply);
		const s = message.summary;
		if (
			s?.schema !== 'studio.approval-inbox/v1' ||
			s.context !== 'work' ||
			!Array.isArray(s.items) ||
			s.items.length > 256 ||
			s.items.length !== s.pendingCount ||
			s.items.some((item) => typeof item?.ref !== 'string' || !/^[0-9a-f]{32}$/.test(item.ref)) ||
			socket.destroyed ||
			voyagerBinary() !== file
		)
			return socket.destroy();
		// Reconstruct an explicit allowlist, never forward the runtime's object.
		socket.end(
			`${JSON.stringify({
				schema: s.schema,
				context: s.context,
				pendingCount: s.items.length,
				items: s.items.map(({ ref }) => ({ ref }))
			})}\n`
		);
	};
	server.on('message', reply);
	socket.once('close', () => server.off('message', reply));
	server.send({ type: 'studio:inbox', requestId }, (error) => {
		if (error) socket.destroy();
	});
}

async function openVoyager() {
	const file = voyagerBinary();
	if (!file) return false;
	const env = {};
	for (const name of [
		'HOME',
		'LANG',
		'WAYLAND_DISPLAY',
		'DISPLAY',
		'XDG_RUNTIME_DIR',
		'XDG_DATA_HOME',
		'XDG_CONFIG_HOME',
		'XDG_STATE_HOME',
		'HYPRLAND_INSTANCE_SIGNATURE',
		'DBUS_SESSION_BUS_ADDRESS'
	]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	try {
		const viewer = spawn(file, [], { detached: true, env, stdio: 'ignore', cwd: homedir() });
		await once(viewer, 'spawn');
		viewer.unref();
		return true;
	} catch {
		return false;
	}
}

async function listenForActivation(server, activate) {
	let endpoint;
	try {
		endpoint = activationEndpoint(true);
		const listener = createServer({ allowHalfOpen: true }, (socket) => {
			boundLifetime(socket);
			// One empty request for focus, or one fixed approvals action followed by EOF.
			let data = Buffer.alloc(0);
			let reading = false;
			socket.on('data', (chunk) => {
				if (data.length + chunk.length > APPROVALS.length + 1 + 32) return socket.destroy();
				if (reading) return socket.destroy();
				data = Buffer.concat([data, chunk]);
				if (data.equals(inboxQuery)) {
					reading = true;
					void sendInbox(socket, server).catch(() => socket.destroy());
				}
			});
			socket.once('end', async () => {
				if (reading) return;
				const action = parseApprovals(data.toString());
				if (socket.destroyed || (data.length && !action)) return socket.destroy();
				socket.end((await activate(action)) ? '1' : '0');
			});
		});
		listener.maxConnections = 8;
		// Bind with owner-only read/write permissions from the first instant.
		// libuv binds Unix paths synchronously in this single-process launcher.
		const oldMask = process.umask(0o177);
		try {
			listener.listen(endpoint.path);
		} finally {
			process.umask(oldMask);
		}
		await once(listener, 'listening');
		listener.unref();
		return () => listener.close(() => closeSync(endpoint.fd));
	} catch {
		if (endpoint) closeSync(endpoint.fd);
		return undefined;
	}
}

async function focusWindow(child, signal) {
	if (!process.env.HYPRLAND_INSTANCE_SIGNATURE || !Number.isSafeInteger(child?.pid) || child.pid <= 1) {
		return false;
	}
	const selector = `pid:${child.pid}`;
	// Omarchy's Lua dispatcher, followed by the legacy Hyprland syntax.
	for (const args of [[`hl.dsp.focus({ window = "${selector}" })`], ['focuswindow', selector]]) {
		if (signal.aborted || child.killed || child.exitCode !== null || child.signalCode !== null) return false;
		try {
			await execFileAsync('hyprctl', ['dispatch', ...args], {
				signal,
				timeout: 600,
				killSignal: 'SIGKILL',
				maxBuffer: 4096
			});
			return true;
		} catch {
			// An unavailable compositor must never start a second window.
		}
	}
	return false;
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
	const locked = await acquireProfile();
	const acquired = locked && !previousLauncherActive();
	// File-manager arguments are never Chromium switches or implicit import consent.
	if (process.argv.length > 2 && !openApprovals) {
		const shown = notify(
			'File not opened or imported. Choose Import files or select a cut in Sponsor brief and choose “I have a finished master”.'
		);
		if (!acquired && !shown) process.exitCode = 1;
	} else if (!acquired && (locked || !(await requestActivation()))) {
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
	let stopActivation;
	let initialReview = openApprovals;
	let runtimeFile;

	const serverChild = spawn(process.execPath, [SERVER_ENTRY], {
		cwd: RUNTIME_ROOT,
		env: {
			...process.env,
			OPEN_CREATOR_DESKTOP_SHELL: '1',
			OPEN_CREATOR_VOYAGER_READY: voyagerBinary() ? '1' : '0',
			HOST: '127.0.0.1',
			PORT: String(port),
			ORIGIN: origin
		},
		stdio: ['inherit', 'inherit', 'inherit', 'ipc']
	});

	function shutdown(exitCode) {
		if (stopping.signal.aborted) return;
		stopping.abort();
		stopActivation?.();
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
	serverChild.on('message', (message) => {
		if (message?.type === 'studio:open-voyager' && typeof message.requestId === 'string') {
			void openVoyager().then((opened) => {
				if (serverChild.connected)
					serverChild.send(
						{
							type: 'studio:open-voyager',
							requestId: message.requestId,
							opened
						},
						() => {}
					);
			});
			return;
		}
		if (message?.type === 'studio:focus' && Object.keys(message).length === 1) {
			void focusWindow(browserChild, stopping.signal);
		}
	});

	try {
		stopActivation = await listenForActivation(serverChild, async (approvals) => {
			if (stopping.signal.aborted) return false;
			if (!browserChild) {
				if (approvals) initialReview = approvals;
				return true;
			}
			if (approvals && serverChild.connected) {
				serverChild.send(approvals, () => {});
			}
			return focusWindow(browserChild, stopping.signal);
		});
		const health = await waitForHealth(origin, stopping.signal);
		if (stopping.signal.aborted) return;
		console.log(
			`[open-creator-shell] Runtime healthy at ${origin} (${health.platform}/${health.arch} · ${health.hardwareAcceleration})`
		);
		// The health check loads the runtime's review listener. A targeted
		// activation must stay isolated, even before the browser has connected.
		if (initialReview?.ref && serverChild.connected) {
			serverChild.send(initialReview, () => {});
		}
		const browserArgs = [
			`--app=${startUrl}${initialReview && !initialReview.ref ? '?codrive=1' : ''}`,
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

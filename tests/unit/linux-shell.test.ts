// SPDX-License-Identifier: MIT
import { spawn } from 'node:child_process';
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, expect, it, vi } from 'vitest';

const launcher = resolve('scripts/studio-linux-shell.mjs');
const ref = '0123456789abcdef'.repeat(2);

async function invalidActivation(directory: string, data: string) {
	const fd = openSync(directory, 'r');
	try {
		await new Promise<void>((done, reject) => {
			const socket = createConnection(`/proc/self/fd/${fd}/activate.sock`);
			socket.once('data', () => reject(new Error('Unexpected activation reply.')));
			socket.once('error', (error: NodeJS.ErrnoException) => {
				if (error.code !== 'ECONNRESET') reject(error);
			});
			socket.once('close', () => done());
			socket.end(data);
		});
	} finally {
		closeSync(fd);
	}
}

function fixture() {
	const dir = process.env.OPEN_CREATOR_DATA_DIR!;
	mkdirSync(dir, { recursive: true });
	const home = mkdtempSync(join(dir, 'linux-shell-'));
	const state = join(home, 'state');
	const app = join(state, 'open-creator-studio');
	const metadata = join(app, 'runtime.json');
	const directory = join(app, 'launcher');
	const desktop = { PATH: home, HYPRLAND_INSTANCE_SIGNATURE: 'test' };
	const events = (file: string) => {
		const path = join(home, file);
		return existsSync(path)
			? readFileSync(path, 'utf8')
					.trim()
					.split('\n')
					.map((line) => JSON.parse(line))
			: [];
	};
	const browser = join(home, 'browser');
	const server = join(home, 'build', 'index.js');
	mkdirSync(app, { recursive: true });
	mkdirSync(join(home, 'build'));
	writeFileSync(
		server,
		`
		if ('OPEN_CREATOR_START_URL' in process.env) process.exit(31);
		if (process.env.OPEN_CREATOR_DESKTOP_SHELL !== '1' || !process.send) process.exit(34);
		process.on('message', message => {
			require('node:fs').appendFileSync('messages', JSON.stringify(message) + '\\n');
			if (process.env.TEST_CLICK) {
				process.send({ type: 'studio:focus', pid: 1 });
				process.send({ type: 'other' });
				process.send({ type: 'studio:focus' });
			}
		});
		const body = JSON.stringify({ok: !process.env.FAIL_HEALTH, service:process.env.SERVICE || 'open-creator-studio'});
		require('node:http').createServer((_req, res) => {
			if (!process.env.HOLD_HEALTH) return res.end(body);
			const fs = require('node:fs');
			fs.writeFileSync('waiting', '');
			const timer = setInterval(() => {
				if (!fs.existsSync('continue')) return;
				clearInterval(timer);
				res.end(body);
			}, 20);
		}).listen(Number(process.env.PORT), process.env.HOST);
	`
	);
	writeFileSync(
		browser,
		`#!${process.execPath}
		if ('OPEN_CREATOR_START_URL' in process.env) process.exit(32);
		if ('OPEN_CREATOR_DESKTOP_SHELL' in process.env || process.send) process.exit(35);
		console.log('test-window ' + JSON.stringify(process.argv.slice(2)));
		if (process.env.EXIT_BROWSER) process.exit(0);
		setInterval(() => {}, 60000);
	`,
		{ mode: 0o700 }
	);
	writeFileSync(
		join(home, 'hyprctl'),
		`#!${process.execPath}
		require('node:fs').appendFileSync('focus', JSON.stringify(process.argv.slice(2)) + '\\n');
		if (process.env.LEGACY && process.argv[3] !== 'focuswindow') process.exit(1);
		`,
		{ mode: 0o700 }
	);

	function start(args: string[] = [], extra: Record<string, string> = {}) {
		const child = spawn(process.execPath, [launcher, ...args], {
			cwd: home,
			env: {
				HOME: home,
				XDG_STATE_HOME: state,
				OPEN_CREATOR_PORT: '0',
				OPEN_CREATOR_RUNTIME_ROOT: home,
				OPEN_CREATOR_BROWSER: browser,
				OPEN_CREATOR_DISABLE_OS_KEYRING: '1',
				...extra
			},
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 10000
		});
		let errors = '';
		child.stderr.on('data', (data) => {
			errors += String(data);
		});
		const exit = new Promise<number | null>((done) => child.once('close', done));
		const ready = new Promise<string[]>((done) => {
			const lines = createInterface({ input: child.stdout });
			let flags: string[] | undefined;
			let published = false;
			lines.on('line', (line) => {
				if (line.startsWith('test-window ')) flags = JSON.parse(line.slice('test-window '.length));
				if (line === '[open-creator-shell] Studio window started.') published = true;
				if (published && flags) done(flags);
			});
			child.once('close', () => done([]));
		});
		return { child, ready, exit, errors: () => errors };
	}

	return { home, state, metadata, browser, start, desktop, events, directory };
}

describe.runIf(process.platform === 'linux')('standalone Linux shell', () => {
	it('focuses only the owned window and relays exact inbox actions without trusting metadata', async () => {
		const { start, metadata, desktop, events, directory } = fixture();
		const owner = start([], desktop);
		try {
			expect(await owner.ready).toContain('--class=Open-Creator-Studio');
			expect(statSync(directory).mode & 0o777).toBe(0o700);
			expect(statSync(join(directory, 'activate.sock')).mode & 0o777).toBe(0o600);
			await invalidActivation(directory, '--approval-inbox\n');
			const record = JSON.parse(readFileSync(metadata, 'utf8'));
			const replacement = JSON.stringify({ ...record, windowPid: 1, url: 'https://example.invalid/' });
			writeFileSync(metadata, replacement);
			for (const args of [[], ['--approvals'], [`--approvals=${ref}`]]) {
				const again = start(args);
				expect(await again.exit).toBe(0);
				expect(again.errors()).toBe('');
			}
			const dispatch = ['dispatch', `hl.dsp.focus({ window = "pid:${record.windowPid}" })`];
			expect(events('focus')).toEqual([dispatch, dispatch, dispatch]);
			// The focus command can exit before the server records the second IPC message.
			await vi.waitFor(() => {
				expect(events('messages')).toEqual([{ type: 'studio:approvals' }, { type: 'studio:approvals', ref }]);
			});
			expect(readFileSync(metadata, 'utf8')).toBe(replacement);
		} finally {
			owner.child.kill();
			await owner.exit;
		}
		expect(existsSync(join(directory, 'activate.sock'))).toBe(false);
	});

	it('only accepts a bare focus event from the server and supports legacy Hyprland', async () => {
		const { start, desktop, metadata, events } = fixture();
		const owner = start([], { ...desktop, TEST_CLICK: '1', LEGACY: '1' });
		try {
			await owner.ready;
			const { windowPid } = JSON.parse(readFileSync(metadata, 'utf8'));
			expect(await start(['--approvals']).exit).toBe(0);
			// A warm launch and the simulated notification click should each focus once.
			await vi.waitFor(() => expect(events('focus')).toHaveLength(4));
			const calls = events('focus');
			expect(calls.filter((args) => args[1] === 'focuswindow')).toEqual(
				Array(2).fill(['dispatch', 'focuswindow', `pid:${windowPid}`])
			);
		} finally {
			owner.child.kill();
			await owner.exit;
		}
	});

	it('keeps cold approval launches on the local inbox and out of the server URL and logs', async () => {
		const { start, metadata, events } = fixture();
		for (const arg of ['--approvals', `--approvals=${ref}`]) {
			const owner = start([arg], { OPEN_CREATOR_DESKTOP_SHELL: 'inherited' });
			try {
				const flags = await owner.ready;
				const record = readFileSync(metadata, 'utf8');
				const { port } = JSON.parse(record);
				const targeted = arg !== '--approvals';
				expect(flags).toContain(`--app=http://127.0.0.1:${port}/${targeted ? '' : '?codrive=1'}`);
				if (targeted) {
					await vi.waitFor(() => expect(events('messages')).toEqual([{ type: 'studio:approvals', ref }]));
				} else expect(events('messages')).toEqual([]);
				expect([record, ...flags, owner.errors()].join('')).not.toContain(ref);
			} finally {
				owner.child.kill();
				await owner.exit;
			}
		}
	});

	it('keeps a notification target when activation arrives during startup', async () => {
		const { home, start, metadata, events } = fixture();
		const owner = start(['--approvals'], { HOLD_HEALTH: '1' });
		try {
			await vi.waitFor(() => expect(existsSync(join(home, 'waiting'))).toBe(true), { timeout: 3000 });
			expect(await start([`--approvals=${ref}`]).exit).toBe(0);
			writeFileSync(join(home, 'continue'), '');
			const flags = await owner.ready;
			const record = JSON.parse(readFileSync(metadata, 'utf8'));
			expect(flags).toContain(`--app=${record.url}`);
			await vi.waitFor(() => expect(events('messages')).toEqual([{ type: 'studio:approvals', ref }]));
		} finally {
			owner.child.kill();
			await owner.exit;
		}
	});

	it('rejects extra arguments and malformed actions at both boundaries', async () => {
		const { start, desktop, directory, events } = fixture();
		const owner = start([], desktop);
		try {
			expect(await owner.ready).toContain('--class=Open-Creator-Studio');
			for (const bad of [
				'--approvals=',
				`--approvals=${ref.toUpperCase()}`,
				`--approvals=${ref}x`,
				'--approvals\n',
				'http://example.invalid/',
				'{"type":"studio:focus","pid":1}'
			]) {
				await invalidActivation(directory, bad);
				const duplicate = start([bad]);
				expect(await duplicate.exit).toBe(1);
				expect(duplicate.errors()).not.toContain(bad);
			}
			expect(await start(['--approvals', 'file']).exit).toBe(1);
			expect(events('focus')).toEqual([]);
			expect(events('messages')).toEqual([]);
		} finally {
			owner.child.kill();
			await owner.exit;
		}
	});

	it('retains the single-instance lock when the activation directory is unsafe', async () => {
		const { start, desktop, directory, events } = fixture();
		mkdirSync(directory);
		chmodSync(directory, 0o755);
		const owner = start([], desktop);
		try {
			expect(await owner.ready).toContain('--class=Open-Creator-Studio');
			const duplicate = start(['--approvals']);
			expect(await duplicate.exit).toBe(0);
			expect(duplicate.errors()).toContain('already open');
			expect(existsSync(join(directory, 'activate.sock'))).toBe(false);
			expect(events('focus')).toEqual([]);
			expect(events('messages')).toEqual([]);
		} finally {
			owner.child.kill();
			await owner.exit;
		}
	});

	it('leaves an unrelated socket-path symlink and its target untouched', async () => {
		const { start, desktop, directory, home, events } = fixture();
		mkdirSync(directory, { mode: 0o700 });
		const target = join(home, 'foreign');
		const link = join(directory, 'activate.sock');
		writeFileSync(target, 'untouched');
		symlinkSync(target, link);
		const owner = start([], desktop);
		try {
			expect(await owner.ready).toContain('--class=Open-Creator-Studio');
			const duplicate = start();
			expect(await duplicate.exit).toBe(0);
			expect(duplicate.errors()).toContain('already open');
			expect(events('focus')).toEqual([]);
		} finally {
			owner.child.kill();
			await owner.exit;
		}
		expect(readFileSync(link, 'utf8')).toBe('untouched');
	});

	it('keeps a single window and state through simultaneous opens and a warm file request', async () => {
		const { home, start, metadata, state } = fixture();
		const alias = join(home, 'other-spelling');
		symlinkSync(state, alias);
		const input = ['a local file.mp4', '--extra-browser-option', 'https://example.invalid/'];
		const args = { OPEN_CREATOR_START_URL: '/' };
		const first = start(input, args);
		const second = start(input, { ...args, XDG_STATE_HOME: alias });
		try {
			const [a, b] = await Promise.all([first.ready, second.ready]);
			expect([a, b].filter((list) => list.length)).toHaveLength(1);
			const owner = a.length ? first : second;
			expect(await (a.length ? second : first).exit).toBe(1);
			const current = readFileSync(metadata, 'utf8');
			const record = JSON.parse(current);
			expect(record.launcherPid).toBe(owner.child.pid);
			expect(statSync(metadata).mode & 0o777).toBe(0o600);
			expect(record.url).toBe(`http://127.0.0.1:${record.port}/`);
			const flags = [...a, ...b];
			expect(flags).toContain(`--app=${record.url}`);
			for (const item of input) expect(flags).not.toContain(item);
			const warm = start(input);
			expect(await warm.exit).toBe(1);
			expect(warm.errors()).toContain('File not opened or imported.');
			const noCompositor = start();
			expect(await noCompositor.exit).toBe(0);
			expect(noCompositor.errors()).toContain('already open');
			const helper = join(home, 'swaynag');
			writeFileSync(
				helper,
				`#!${process.execPath}
				if ('OPEN_CREATOR_START_URL' in process.env) process.exit(33);
				require('node:fs').writeFileSync('notice', JSON.stringify(process.argv.slice(2)));
			`,
				{ mode: 0o700 }
			);
			const fallback = start(input, {
				...args,
				PATH: home,
				WAYLAND_DISPLAY: 'fixture',
				DBUS_SESSION_BUS_ADDRESS: 'fixture'
			});
			expect(await fallback.exit).toBe(0);
			const notice = readFileSync(join(home, 'notice'), 'utf8');
			expect(notice).toContain('File not opened or imported.');
			for (const item of input) expect(notice).not.toContain(item);
			expect(warm.errors()).toContain('I have a finished master');
			expect(warm.errors()).not.toContain('a local file');
			expect(readFileSync(metadata, 'utf8')).toBe(current);
		} finally {
			first.child.kill();
			second.child.kill();
			await Promise.all([first.exit, second.exit]);
		}
		expect(existsSync(metadata)).toBe(false);
		const reopened = start();
		try {
			expect(await reopened.ready).toContain('--class=Open-Creator-Studio');
		} finally {
			reopened.child.kill();
			await reopened.exit;
		}
		expect(existsSync(metadata)).toBe(false);
	}, 15000);

	it('respects a live older launcher and cleans up after an immediate browser exit', async () => {
		const { start, metadata } = fixture();
		const legacy = spawn(process.execPath, ['-e', 'setInterval(() => {},60000)'], {
			stdio: 'ignore',
			timeout: 8000,
			env: {}
		});
		const stopped = new Promise<void>((done) => legacy.once('close', () => done()));
		const prior = JSON.stringify({ shell: 'chromium-app', launcherPid: process.pid, serverPid: legacy.pid });
		writeFileSync(metadata, prior, { mode: 0o600 });
		try {
			const duplicate = start([], { EXIT_BROWSER: '1' });
			expect(await duplicate.exit).toBe(0);
			expect(duplicate.errors()).toContain('already open');
			expect(readFileSync(metadata, 'utf8')).toBe(prior);
		} finally {
			legacy.kill();
			await stopped;
		}
		const actual = start([], { EXIT_BROWSER: '1' });
		expect(await actual.exit).toBe(0);
		expect(existsSync(metadata)).toBe(false);
	}, 15000);

	it('preserves foreign state on failed startup and when the record is replaced', async () => {
		const { start, browser, metadata } = fixture();
		const previous = 'metadata from another process';
		writeFileSync(metadata, previous);
		for (const page of [
			'https://example.invalid/',
			'/?codrive=1',
			'/?pair=local-test',
			'/#site=local-test',
			'/private/local-test'
		]) {
			const external = start([], { OPEN_CREATOR_START_URL: page });
			expect(await external.exit).toBe(1);
			expect(external.errors()).not.toContain('local-test');
		}
		expect(await start([], { FAIL_HEALTH: '1' }).exit).toBe(1);
		expect(await start([], { SERVICE: 'other' }).exit).toBe(1);
		expect(readFileSync(metadata, 'utf8')).toBe(previous);
		chmodSync(browser, 0o600);
		const failed = start();
		expect(await failed.exit).toBe(1);
		expect(readFileSync(metadata, 'utf8')).toBe(previous);
		chmodSync(browser, 0o700);
		const active = start();
		try {
			expect((await active.ready).length).toBeGreaterThan(0);
			writeFileSync(`${metadata}.replacement`, previous);
			renameSync(`${metadata}.replacement`, metadata);
		} finally {
			active.child.kill();
			await active.exit;
		}
		expect(readFileSync(metadata, 'utf8')).toBe(previous);
	}, 15000);
});

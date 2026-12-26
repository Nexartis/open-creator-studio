// SPDX-License-Identifier: MIT
import { spawn } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';

const launcher = resolve('scripts/studio-linux-shell.mjs');

function fixture() {
	const dir = process.env.OPEN_CREATOR_DATA_DIR!;
	mkdirSync(dir, { recursive: true });
	const home = mkdtempSync(join(dir, 'linux-shell-'));
	const state = join(home, 'state');
	const app = join(state, 'open-creator-studio');
	const metadata = join(app, 'runtime.json');
	const browser = join(home, 'browser');
	const server = join(home, 'build', 'index.js');
	mkdirSync(app, { recursive: true });
	mkdirSync(join(home, 'build'));
	writeFileSync(
		server,
		`
		if ('OPEN_CREATOR_START_URL' in process.env) process.exit(31);
		const body = JSON.stringify({ok: !process.env.FAIL_HEALTH, service:process.env.SERVICE || 'open-creator-studio'});
		require('node:http').createServer((_req, res) => res.end(body)).listen(Number(process.env.PORT), process.env.HOST);
	`
	);
	writeFileSync(
		browser,
		`#!${process.execPath}
		if ('OPEN_CREATOR_START_URL' in process.env) process.exit(32);
		console.log('test-window ' + JSON.stringify(process.argv.slice(2)));
		if (process.env.EXIT_BROWSER) process.exit(0);
		setInterval(() => {}, 60000);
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

	return { home, state, metadata, browser, start };
}

describe.runIf(process.platform === 'linux')('standalone Linux shell', () => {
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
			expect(await start().exit).toBe(0);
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

// SPDX-License-Identifier: MIT
// Native Desktop Window QA for Open Creator Studio on Linux/Omarchy (Hyprland).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const LAUNCHER = join(homedir(), '.local', 'bin', 'open-creator-studio');
const STATE_FILE = join(
	process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
	'open-creator-studio',
	'runtime.json'
);

if (!existsSync(LAUNCHER)) {
	console.error(`[qa-native] Missing installed launcher at ${LAUNCHER}. Run 'pnpm run desktop:install' first.`);
	process.exit(1);
}

const child = spawn(LAUNCHER, [], { stdio: 'inherit', detached: true });
let passed = false;

try {
	for (let i = 0; i < 40; i++) {
		if (existsSync(STATE_FILE)) {
			const state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
			const res = await fetch(`http://127.0.0.1:${state.port}/api/health`);
			if (res.ok) {
				const health = await res.json();
				console.log(`[qa-native] ✓ PASS: Open Creator Studio native runtime healthy on :${state.port} (${health.platform}/${health.arch})`);
				passed = true;
				break;
			}
		}
		await setTimeout(250);
	}
	if (!passed) {
		throw new Error('Timed out waiting for native desktop runtime health');
	}
} finally {
	if (!process.argv.includes('--keep-open')) {
		try {
			process.kill(-child.pid, 'SIGTERM');
		} catch {
			if (existsSync(STATE_FILE)) {
				try {
					const st = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
					if (typeof st.pid === 'number' && st.pid > 1) {
						process.kill(st.pid, 'SIGTERM');
					}
				} catch {
					// already exited
				}
			}
		}
	}
}

#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Stdio MCP launcher: ensures SvelteKit generated aliases ($app, .svelte-kit) exist
// before launching `tsx mcp/server.ts`, routing any sync output to stderr so stdout
// remains clean for JSON-RPC MCP frames.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const svelteKitEntry = join(repoRoot, 'node_modules', '@sveltejs', 'kit', 'svelte-kit.js');
const tsxEntry = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const hasAppDir = existsSync(join(repoRoot, 'node_modules', '$app'));
const hasAppTsconfig = existsSync(join(repoRoot, 'node_modules', '$app', 'tsconfig.json'));
const hasKitArtifacts =
	existsSync(join(repoRoot, '.svelte-kit', 'tsconfig.json')) ||
	existsSync(join(repoRoot, '.svelte-kit', 'types'));

if (!hasAppDir || !hasAppTsconfig || !hasKitArtifacts) {
	if (!existsSync(svelteKitEntry)) {
		console.error(`[run-mcp] Missing svelte-kit entrypoint at ${svelteKitEntry}. Run pnpm install first.`);
		process.exit(1);
	}
	const syncRes = spawnSync(process.execPath, [svelteKitEntry, 'sync'], {
		cwd: repoRoot,
		stdio: ['ignore', 2, 2]
	});
	if (syncRes.error) {
		console.error(`[run-mcp] Failed to run svelte-kit sync: ${syncRes.error.message}`);
		process.exit(1);
	}
	if (syncRes.status !== 0) {
		console.error(`[run-mcp] svelte-kit sync exited with code ${syncRes.status ?? 1}`);
		process.exit(syncRes.status ?? 1);
	}
}

if (!existsSync(tsxEntry)) {
	console.error(`[run-mcp] Missing tsx entrypoint at ${tsxEntry}. Run pnpm install first.`);
	process.exit(1);
}

const child = spawn(
	process.execPath,
	[tsxEntry, join(repoRoot, 'mcp', 'server.ts'), ...process.argv.slice(2)],
	{
		cwd: repoRoot,
		stdio: 'inherit'
	}
);

for (const sig of ['SIGINT', 'SIGTERM']) {
	process.on(sig, () => {
		if (!child.killed) {
			child.kill(sig);
		}
	});
}

child.on('error', (err) => {
	console.error(`[run-mcp] Failed to start mcp/server.ts: ${err.message}`);
	process.exit(1);
});

child.on('exit', (code, signal) => {
	if (signal) {
		process.kill(process.pid, signal);
		return;
	}
	process.exit(code ?? 1);
});

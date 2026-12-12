// SPDX-License-Identifier: MIT
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runDeclarativeEnginePlugin } from '$lib/server/provider-runner';
import { listMcpToolDefinitions } from '$lib/server/agent-os/studio-actions';

const tmpDirs: string[] = [];

afterEach(() => {
	while (tmpDirs.length > 0) {
		const d = tmpDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
	delete process.env.OPEN_CREATOR_ENGINES_DIRS;
});

describe('Sprint A4 Executable Engine Plugin Runner & Master Pack QC', () => {
	it('executes a declarative oneshot-cli plugin safely with parameter interpolation', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-plugin-exec-'));
		tmpDirs.push(dir);
		writeFileSync(
			join(dir, 'echo-plugin.json'),
			JSON.stringify({
				schemaVersion: 'ocs.engine.v1',
				id: 'test-echo-engine',
				displayName: 'Test Echo Engine',
				category: 'test',
				capabilities: ['echo'],
				transport: {
					type: 'oneshot-cli',
					program: process.execPath,
					// biome-ignore lint/suspicious/noTemplateCurlyInString: engine manifest template argument
					args: ['-e', 'console.log("hello:" + process.argv[1])', '${greeting}']
				},
				resources: { accelerator: 'cpu', exclusiveGpu: false },
				models: [],
				parameters: [{ id: 'greeting', kind: 'text', required: true }]
			}),
			'utf8'
		);
		process.env.OPEN_CREATOR_ENGINES_DIRS = dir;

		const res = await runDeclarativeEnginePlugin({
			engineId: 'test-echo-engine',
			params: { greeting: 'open-creator-studio' }
		});
		expect(res.ok).toBe(true);
		expect(res.stdout?.trim()).toBe('hello:open-creator-studio');

		await expect(
			runDeclarativeEnginePlugin({ engineId: 'test-echo-engine', params: {} })
		).rejects.toThrow('engine_plugin_missing_param');
	});

	it('registers studio_run_engine_plugin and studio_verify_master_pack MCP tools', () => {
		const tools = listMcpToolDefinitions();
		const names = tools.map((t) => t.name);
		expect(names).toContain('studio_run_engine_plugin');
		expect(names).toContain('studio_verify_master_pack');
	});
});

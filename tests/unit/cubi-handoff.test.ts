// SPDX-License-Identifier: MIT
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preflight, preflightInput } from '$lib/server/cubi-toolchain';
import { describe, it, expect, vi } from 'vitest';
import { selectScopedToolsForTurn } from '$lib/server/agent-os/agent-backend';
import { createHash, randomUUID } from 'node:crypto';
import {
	registerHandoff,
	checkTools,
	toolVersion,
	versionCommand,
	handoffNames
} from '@open-creator-studio/addon-cubicube-manager/handoff';
import type { PluginActionSpec, PluginHostContext } from '@open-creator-studio/plugin-sdk';
import { CUBICUBE_MANAGER_MANIFEST } from '@open-creator-studio/addon-cubicube-manager';

import { isIndividualConfirmationForced } from '$lib/server/agent-os/studio-actions';
import { cubiApproval, requiresAgentSession } from '$lib/studio/cubi-approval';
describe('local planning session', () => {
	it('shows exact local targets and approval decisions without forwarding other fields', () => {
		const path = '/workspace/' + 'a'.repeat(140);
		expect(cubiApproval('cubi_code_preflight', { workspaceDir: path, target: 'core' })).toContain(path);
		const args = {
			controlPlaneUrl: 'https://dev.cubicube.com',
			requestId: 'one',
			decision: 'needs_review',
			unrelated: 'omit'
		};
		const copy = cubiApproval('cubicube_report_handoff', args);
		expect(copy).toContain(args.controlPlaneUrl);
		expect(copy).toContain('one');
		expect(copy).toContain('needs_review');
		expect(copy.split('\n')).toHaveLength(3);
		expect(copy).not.toContain('omit');
		expect(handoffNames.every(requiresAgentSession)).toBe(true);
		expect(requiresAgentSession('cubi_code_preflight')).toBe(false);
		const tools = [...handoffNames, 'cubi_code_preflight'].map((name) => ({
			name,
			description: name,
			category: 'cubicubes' as const,
			mutates: true
		}));
		expect(selectScopedToolsForTurn('CubiCube', tools).map((tool) => tool.name)).toEqual([
			'cubi_code_preflight'
		]);
	});
	it('recognizes platform-specific CLI versions and the fixed Windows shim', () => {
		expect(toolVersion('git', 'git version 2.50.1 (Apple Git-155)')).toBe('2.50.1');
		expect(toolVersion('git', 'git version 2.48.0.windows.1')).toBe('2.48.0');
		expect(toolVersion('node', 'v22.18.0')).toBe('22.18.0');
		expect(toolVersion('pnpm', 'missing')).toBeNull();
		expect(versionCommand('pnpm', true, 'Windows').args).toEqual(['/d', '/s', '/c', 'pnpm.cmd --version']);
	});
	const origin = 'https://dev.cubicube.com';
	const setup = () => {
		const actions: PluginActionSpec[] = [];
		const host = { registerAction: (a: PluginActionSpec) => actions.push(a) } as unknown as PluginHostContext;
		const call = vi.fn();
		const probe = vi.fn(() =>
			checkTools('core', async (name) => ({ git: '2.51.0', node: '22.17.0', pnpm: null })[name])
		);
		registerHandoff(host, call, probe);
		const args = { controlPlaneUrl: origin };
		const receipt = { ok: true, phase: 'waiting', requestId: randomUUID(), expires: Date.now() + 550000 };
		const match = { ...args, requestId: receipt.requestId };
		const agent = { agentId: 'one' };
		const delivered = {
			...receipt,
			phase: 'delivered',
			authority: 'planning_only',
			schema: 'cubicube.workspace-handoff/v1',
			purpose: 'core',
			site: null,
			context: null
		};
		return { actions, args, match, agent, call, receipt, probe, delivered };
	};
	it('requires a closed destination, human confirmation and same session', async () => {
		const { actions, args, match, agent, call, receipt, probe, delivered } = setup();
		for (const [i, a] of actions.entries()) {
			expect(isIndividualConfirmationForced(a.name, {})).toBe(true);
			expect(a).toMatchObject({
				name: handoffNames[i],
				alwaysConfirm: true,
				mutates: true,
				authorityTier: 'operator_confirm'
			});
			expect(CUBICUBE_MANAGER_MANIFEST.contributes?.mcpTools).toContain(a.name);
			expect(a.schema.safeParse({ ...match, controlPlaneUrl: 'https://tenant.example' }).success).toBe(false);
			expect(a.schema.safeParse({ ...match, proof: randomUUID() }).success).toBe(false);
		}
		const [start, get, report] = actions;
		await expect(start.run(args)).rejects.toThrow();
		call.mockResolvedValueOnce(receipt);
		const first = await start.run(args, agent);
		expect(first).toEqual({ ...receipt, matchCode: receipt.requestId.slice(-8).toUpperCase() });
		await expect(get.run(match, { agentId: 'other' })).rejects.toThrow();
		await expect(get.run({ ...match, controlPlaneUrl: 'https://cubicube.com' }, agent)).rejects.toThrow();
		expect(call).toHaveBeenCalledTimes(1);
		call.mockResolvedValueOnce(receipt);
		await expect(get.run(match, agent)).resolves.toEqual(receipt);
		expect(probe).not.toHaveBeenCalled();
		call.mockResolvedValueOnce(delivered);
		const result = await get.run(match, agent);
		expect(result).toMatchObject({ environment: { missing: ['pnpm 10+'] } });
		const proof = call.mock.calls[2][1].proof;
		expect(createHash('sha256').update(proof).digest('hex')).toEqual(call.mock.calls[0][1].challenge);
		expect(JSON.stringify(result)).not.toContain(proof);
		await expect(get.run(match, agent)).rejects.toThrow();
		call.mockResolvedValueOnce({ ok: true });
		await report.run({ ...match, decision: 'report_checks' }, agent);
		expect(call).toHaveBeenLastCalledWith(origin, {
			action: 'report',
			proof,
			requestId: match.requestId,
			outcome: 'missing_tools'
		});
		await expect(report.run({ ...match, decision: 'report_checks' }, agent)).rejects.toThrow();
	});
	it('rejects expanded authority, unrecognized fields and swapped ids', async () => {
		const {
			actions: [start, get],
			args,
			match,
			agent,
			call,
			receipt,
			probe,
			delivered
		} = setup();
		call.mockResolvedValueOnce(receipt);
		await start.run(args, agent);
		for (const extra of [
			{ authority: 'publish' },
			{ brief: 'text', context: { revision: 1, digest: 'f'.repeat(64), summary: 'idea' } },
			{ path: '/fixture' },
			{ requestId: randomUUID() }
		]) {
			call.mockResolvedValueOnce({ ...delivered, ...extra });
			await expect(get.run(match, agent)).rejects.toThrow();
		}
		expect(probe).not.toHaveBeenCalled();
	});
	it('checks installed versions and returns only the local baseline', async () => {
		const env = await checkTools(
			'cube',
			async (name) => ({ git: '2.50.1', node: '22.21.0', pnpm: '10.28.1' })[name]
		);
		expect(env.node).toBe('22.21.0');
		expect(env.missing).toEqual([]);
		for (const node of [null, '18.0.0', '22.16.0']) {
			const tools = await checkTools(
				'core',
				async (name) => ({ git: '2.50.1', node, pnpm: '10.28.1' })[name]
			);
			expect(tools.missing).toEqual(['Node 22.17+ on 22.x or Node 24+']);
		}
		expect(env.next).toContain('Cube manifest');
		expect((await checkTools('universal_app', async () => null)).missing).toHaveLength(3);
	});
});

describe('approved local project preflight', () => {
	it('requires a local tree digest and guide, and flags fallback deployments for review', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'cubi-managed-'));
		try {
			const run = () => preflight({ target: 'managed_pages', workspaceDir: dir });
			const meta = {
				schema: 'cubi-local-sync/v1',
				domainId: 'test',
				domainName: 'example.test',
				controlPlaneUrl: 'https://dev.cubicube.com',
				mode: 'managed_core_cubi',
				source: 'active_release',
				releaseId: 'rel',
				previewId: 'prev',
				lastPulledAt: 'now',
				baseCommitSha: 'a'.repeat(40),
				r2Assets: []
			};
			const save = (extra: object) =>
				writeFileSync(join(dir, '.cubi-sync.json'), JSON.stringify({ ...meta, ...extra }));
			save({});
			expect((await run()).missing).toHaveLength(2);
			const treeSha = 'b'.repeat(64);
			save({ treeSha });
			expect((await run()).missing).toEqual(['Workspace guide']);
			mkdirSync(join(dir, '_context'));
			writeFileSync(join(dir, '_context', 'CUBI_AGENT_GUIDE.md'), 'Guide');
			expect((await run()).ok).toBe(true);
			save({ treeSha, source: 'github_branch', releaseId: null, previewId: null });
			expect(await run()).toMatchObject({ ok: false, review: [expect.stringContaining('pinned commit')] });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('checks project requirements without executing scripts or emitting package contents', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'cubi-check-'));
		try {
			const project = {
				packageManager: 'pnpm@10.28.1',
				engines: { node: '>=22.17.0' },
				scripts: { build: 'private fixture', test: 'private fixture', validate: 'private fixture' },
				devDependencies: { typescript: 'fixture', wrangler: 'fixture' }
			};
			writeFileSync(join(dir, 'package.json'), JSON.stringify(project));
			writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
			const core = await preflight({ target: 'core', workspaceDir: dir });
			expect(core.ok).toBe(false);
			expect(core.missing).toContain('Core Cubi manifest');
			expect(core.missing).toContain('Local vite');
			expect(JSON.stringify(core)).not.toContain('private fixture');
			expect(JSON.stringify(core)).not.toContain(dir);
			expect(preflightInput.safeParse({ target: 'cube', workspaceDir: dir, cubeSlug: '../x' }).success).toBe(
				false
			);
			const cube = { target: 'cube' as const, workspaceDir: dir, cubeSlug: 'example' };
			expect((await preflight(cube)).missing).toContain('Cube manifest');
			mkdirSync(join(dir, 'cubes', 'example'), { recursive: true });
			writeFileSync(join(dir, 'cubes', 'example', 'cube.jsonc'), '{}');
			expect((await preflight(cube)).missing).not.toContain('Cube manifest');
			expect((await preflight({ target: 'managed_pages', workspaceDir: dir })).ok).toBe(false);
			expect((await preflight({ target: 'universal_app', workspaceDir: dir })).missing).toContain(
				'Local tsc'
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('does not follow linked package manifests', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'cubi-check-'));
		try {
			writeFileSync(join(dir, 'original.json'), '{}');
			symlinkSync(join(dir, 'original.json'), join(dir, 'package.json'));
			expect((await preflight({ target: 'core', workspaceDir: dir })).missing).toContain(
				'Readable package.json'
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

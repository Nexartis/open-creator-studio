// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { STUDIO_MCP_TOOL_NAMES } from '../../mcp/server';
import {
	executeStudioAction,
	listMcpToolDefinitions,
	registerStudioAction,
	STUDIO_ACTIONS,
	unregisterStudioAction
} from '$lib/server/agent-os/studio-actions';
import { GET as healthGet } from '../../src/routes/api/health/+server';
import { POST as projectsPost, PATCH as projectsPatch } from '../../src/routes/api/projects/+server';
import { POST as splitsPost } from '../../src/routes/api/splits/allocate/+server';
import { POST as toolboxPost } from '../../src/routes/api/toolbox/+server';
import { POST as mcpPost } from '../../src/routes/api/mcp/+server';
import { redactLogText } from '$lib/server/logger';
import { STUDIO_VERSION } from '$lib/server/version';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { z } from 'zod';

describe('Phase 3: Middleware, Zod API Envelopes, Structured Logger & Unified MCP/Action Parity', () => {
	it('maintains 100% tool parity between Stdio MCP (mcp/server.ts) and Streamable HTTP /api/mcp', async () => {
		const httpTools = listMcpToolDefinitions();
		const httpNames = httpTools.map((t) => t.name).sort();
		const stdioNames = [...STUDIO_MCP_TOOL_NAMES].sort();

		expect(httpNames.length).toBeGreaterThanOrEqual(45);
		expect(stdioNames).toEqual(httpNames);

		// Verify auto-derived JSON Schema from Zod v4 is populated (no opaque degraded schemas)
		const patchTool = httpTools.find((t) => t.name === 'studio_dev_apply_patch');
		expect(patchTool).toBeDefined();
		const opsProp = (patchTool?.inputSchema?.properties as Record<string, Record<string, unknown>>)?.operations;
		expect(opsProp?.items).toBeDefined();

		// Verify /api/mcp tools/list returns the full unified catalog
		const res = await mcpPost({
			request: new Request('http://127.0.0.1:5195/api/mcp', {
				method: 'POST',
				headers: { host: '127.0.0.1:5195', 'content-type': 'application/json' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
			})
		} as Parameters<typeof mcpPost>[0]);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { result: { tools: Array<{ name: string }> } };
		expect(body.result.tools.map((t) => t.name).sort()).toEqual(stdioNames);
	});

	it('supports dynamic plugin action registration and enforces operator_confirm authorityTier even in autopilot', async () => {
		registerStudioAction({
			name: 'plugin_test_dangerous_op',
			description: 'Test plugin action requiring explicit operator confirmation',
			category: 'media',
			mutates: true,
			authorityTier: 'operator_confirm',
			riskLevel: 'high',
			schema: z.object({ value: z.number() }),
			run: ({ value }) => ({ doubled: value * 2 })
		});
		try {
			const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
			const consent = new AgentOsConsentStore(null);
			const blocked = await executeStudioAction('plugin_test_dangerous_op', { value: 21 }, { hub, consent });
			expect(blocked.ok).toBe(false);
			expect(blocked.blockedBy).toBe('approval_required');
			expect(blocked.approvalPrompt?.id).toBeTruthy();

			hub.decideApproval(blocked.approvalPrompt!.id, 'approved');
			const ok = await executeStudioAction(
				'plugin_test_dangerous_op',
				{ value: 21 },
				{ hub, consent, approvalPromptId: blocked.approvalPrompt!.id }
			);
			expect(ok.ok).toBe(true);
			expect(ok.data).toEqual({ doubled: 42 });
		} finally {
			unregisterStudioAction('plugin_test_dangerous_op');
		}
	});

	it('validates HTTP routes with Zod and returns accurate 4xx status codes & envelopes', async () => {
		const badProj = await projectsPost({
			request: new Request('http://127.0.0.1:5195/api/projects', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ title: '' })
			})
		} as Parameters<typeof projectsPost>[0]);
		expect(badProj.status).toBe(400);
		const badProjJson = await badProj.json();
		expect(badProjJson.ok).toBe(false);
		expect(badProjJson.code).toBe('validation_error');

		// Strict scene patch rejects unknown injected fields
		const badPatch = await projectsPatch({
			request: new Request('http://127.0.0.1:5195/api/projects', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId: 'proj-creator-launch',
					sceneId: 'sc-01-music-video',
					expectedRevision: 1,
					patch: { injectedEvilField: 'nope' }
				})
			})
		} as Parameters<typeof projectsPatch>[0]);
		expect(badPatch.status).toBe(400);

		const badSplit = await splitsPost({
			request: new Request('http://127.0.0.1:5195/api/splits/allocate', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ participants: [] })
			})
		} as Parameters<typeof splitsPost>[0]);
		expect(badSplit.status).toBe(400);

		const badToolbox = await toolboxPost({
			request: new Request('http://127.0.0.1:5195/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'nonexistent_action' })
			})
		} as Parameters<typeof toolboxPost>[0]);
		expect(badToolbox.status).toBe(400);

		const healthRes = await healthGet({} as Parameters<typeof healthGet>[0]);
		expect(healthRes.status).toBe(200);
		const healthJson = await healthRes.json();
		expect(healthJson.ok).toBe(true);
		expect(healthJson.version).toBe(STUDIO_VERSION);
		expect(healthJson.sqliteWal).toBe(true);
	});

	it('redacts Bearer tokens and API keys in structured logger output', () => {
		const fakeAnthropic = ['sk', 'ant', 'abcdef1234567890'].join('-');
		const fakeAws = `AKIA${'1234567890ABCDEF'}`;
		const scrubbed = redactLogText(
			`Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret123 key=${fakeAnthropic} aws=${fakeAws}`
		);
		expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9');
		expect(scrubbed).not.toContain(fakeAnthropic);
		expect(scrubbed).not.toContain(fakeAws);
		expect(STUDIO_ACTIONS.length).toBeGreaterThanOrEqual(45);
	});
});

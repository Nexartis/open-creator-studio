// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOL_NAMES } from '../../mcp/server';
import {
	executeStudioAction,
	computeStudioToolSurfaceFingerprint,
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
	const client = new Client({ name: 'studio-parity', version: '1' });

	const post = (method: string, params: object = {}, session?: string) =>
		mcpPost({
			request: new Request('http://127.0.0.1:5195/api/mcp', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5195',
					'content-type': 'application/json',
					...(session ? { 'mcp-session-id': session } : {})
				},
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
			})
		} as Parameters<typeof mcpPost>[0]);

	beforeAll(async () => {
		const [caller, transport] = InMemoryTransport.createLinkedPair();
		await STUDIO_MCP_SERVER.connect(transport);
		await client.connect(caller);
	});

	afterAll(async () => {
		await client.close();
		await STUDIO_MCP_SERVER.close();
	});

	it('serves identical descriptions, schemas, annotations and fingerprints over the SDK and HTTP', async () => {
		const res = await post('tools/list');
		expect(res.status).toBe(200);
		const { result } = await res.json();
		const stdio = await client.listTools();
		expect(stdio.tools.length).toBeGreaterThanOrEqual(45);
		expect(stdio.tools.map((tool) => tool.name)).toEqual(STUDIO_MCP_TOOL_NAMES);
		expect(stdio.tools).toEqual(listMcpToolDefinitions());
		expect(stdio.tools).toEqual(result.tools);
		expect(stdio._meta?.fingerprint).toEqual(computeStudioToolSurfaceFingerprint());
		expect(stdio._meta?.fingerprint).toEqual(result._meta.fingerprint);

		const schema = (name: string) => stdio.tools.find((tool) => tool.name === name)?.inputSchema;
		expect(schema('studio_dev_apply_patch')?.properties?.operations).toHaveProperty('items');
		expect(schema('studio_inspect_playlist_handoff')?.additionalProperties).toBe(false);
		expect(schema('cubicube_review_domain_renewal')).toMatchObject({
			additionalProperties: false,
			required: ['controlPlaneUrl', 'domainId'],
			properties: {
				controlPlaneUrl: { enum: ['https://cubicube.com', 'https://dev.cubicube.com'] },
				domainId: { type: 'string' }
			}
		});
		expect(schema('cubicube_deploy_stack')).toMatchObject({
			additionalProperties: false,
			properties: {
				incremental: { const: true },
				clientOperationId: { type: 'string' },
				aiPrompt: { maxLength: 4000 },
				_approvalPromptId: { type: 'string' },
				_approvalScopeId: { type: 'string' }
			}
		});
	});

	it('serves the same resource descriptors, prompt arguments and rendered prompts over both transports', async () => {
		const http = async (method: string, params?: object) => (await post(method, params)).json();
		const { result } = await http('initialize');
		const capabilities = client.getServerCapabilities();
		expect(capabilities?.resources).toEqual(result.capabilities.resources);
		expect(capabilities?.prompts).toEqual(result.capabilities.prompts);

		const { resources } = await client.listResources();
		expect(resources).toEqual((await http('resources/list')).result.resources);
		expect(resources.map(({ uri }) => uri)).toEqual([
			'studio://codrive/state',
			'studio://codrive/receipts',
			'studio://plugins/skills',
			'studio://cubicubes/fleet'
		]);

		const { prompts } = await client.listPrompts();
		expect(prompts).toEqual((await http('prompts/list')).result.prompts);
		expect(prompts.map(({ name }) => name)).toEqual([
			'plan_music_video',
			'master_and_qc',
			'publish_to_cubi',
			'inspect_cubicube_fleet'
		]);
		for (const prompt of prompts) {
			const args = Object.fromEntries((prompt.arguments ?? []).map(({ name }) => [name, `  ${name}-value  `]));
			for (const params of [{ name: prompt.name }, { name: prompt.name, arguments: args }]) {
				const rendered = await client.getPrompt(params);
				expect(rendered).toEqual((await http('prompts/get', params)).result);
				expect(rendered.messages[0]).toMatchObject({ role: 'user', content: { type: 'text' } });
				for (const value of Object.values(params.arguments ?? {})) {
					expect(rendered.messages[0].content).toMatchObject({ text: expect.stringContaining(value.trim()) });
				}
			}
		}
		const missing = { name: 'not_a_studio_prompt' };
		const { error } = await http('prompts/get', missing);
		expect(error.code).toBe(-32602);
		await expect(client.getPrompt(missing)).rejects.toMatchObject({
			code: error.code,
			message: expect.stringContaining(error.message)
		});
	});

	it('rejects malformed and read-only approval arguments consistently before dispatch', async () => {
		const init = await post('initialize', {});
		const session = init.headers.get('mcp-session-id');
		expect(session).toBeTruthy();
		const { result } = await init.json();
		expect(result.capabilities.tools).toEqual({ listChanged: false });
		expect(client.getServerCapabilities()?.tools).toEqual(result.capabilities.tools);

		const forward = vi.fn();
		vi.stubGlobal('fetch', forward);
		try {
			for (const params of [
				{ name: 'studio_search_tools', arguments: { _approvalPromptId: 'fixture' } },
				{ name: 'studio_search_tools', arguments: { _approvalScopeId: 'fixture' } },
				{ name: 'studio_update_scene', arguments: { _approvalPromptId: null } },
				{ name: 'studio_update_scene', arguments: { _approvalScopeId: 1 } },
				{ name: 'studio_update_scene', arguments: { _approvalScopeId: '  ' } }
			]) {
				const stdio = await client.callTool(params);
				const http = await post('tools/call', params, session!);
				expect(stdio).toMatchObject({
					isError: true,
					content: [{ type: 'text', text: expect.stringContaining('Invalid approval metadata') }]
				});
				expect((await http.json()).result).toEqual(stdio);
			}
			expect(forward).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('uses the current plugin schema for discovery, validation and dispatch after startup', async () => {
		const name = 'plugin_test_live_schema';
		const run = vi.fn(({ count }: { count: number }) => ({ count }));
		const listed = async () => (await client.listTools()).tools.some((tool) => tool.name === name);
		registerStudioAction({
			name,
			description: 'Test live registration',
			category: 'plugin',
			mutates: false,
			riskLevel: 'low',
			schema: z.strictObject({ count: z.number() }).refine(({ count }) => count > 0),
			run
		});
		try {
			vi.stubEnv('OPEN_CREATOR_MCP_FORCE_EMBEDDED', '1');
			expect(await listed()).toBe(true);
			for (const args of [{ count: 1, extra: true }, { count: 0 }]) {
				expect(await client.callTool({ name, arguments: args })).toMatchObject({ isError: true });
			}
			expect(run).not.toHaveBeenCalled();
			expect(await client.callTool({ name, arguments: { count: 1 } })).toMatchObject({ isError: false });
			expect(run).toHaveBeenCalledOnce();

			// Replacing an action must immediately change both its schema and validation.
			registerStudioAction({
				name,
				description: 'Test updated registration',
				category: 'plugin',
				mutates: false,
				riskLevel: 'low',
				schema: z.object({ count: z.number().default(5) }),
				run
			});
			expect((await client.listTools()).tools.find((tool) => tool.name === name)?.inputSchema)
				.toMatchObject({ properties: { count: { default: 5 } } });
			expect(await client.callTool({ name, arguments: { extra: true } })).toMatchObject({ isError: false });
			expect(run.mock.calls.at(-1)?.[0]).toEqual({ count: 5 });
		} finally {
			unregisterStudioAction(name);
			vi.unstubAllEnvs();
		}
		expect(await listed()).toBe(false);
		expect(await client.callTool({ name, arguments: { count: 1 } })).toMatchObject({ isError: true });
		expect(run).toHaveBeenCalledTimes(2);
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

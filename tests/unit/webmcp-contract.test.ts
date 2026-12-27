// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	type BrowserModelContext,
	hasWebMcpFleetTool,
	registerStudioWebMcpTools,
	WEBMCP_CURATED_TOOLS
} from '$lib/webmcp/register';

type BrowserTool = Parameters<BrowserModelContext['registerTool']>[0];

function browserRegistry() {
	const tools = new Map<string, BrowserTool>();
	const registerTool = vi.fn<BrowserModelContext['registerTool']>(async (tool, { signal }) => {
		signal.throwIfAborted();
		if (tools.has(tool.name)) throw new Error('duplicate registration');
		tools.set(tool.name, tool);
		signal.addEventListener('abort', () => tools.delete(tool.name), { once: true });
	});
	return { tools, modelContext: { registerTool } };
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('WebMCP browser boundary', () => {
	it('does nothing during SSR or when the document has no WebMCP API', () => {
		const fetchImpl = vi.fn();
		for (const doc of [undefined, {}, { modelContext: {} }]) {
			vi.stubGlobal('document', doc);
			registerStudioWebMcpTools({ fetchImpl })();
		}
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('registers fleet listing only while the bundled manager supplies it', async () => {
		const plugin = {
			id: 'cubicube-manager',
			source: 'bundled',
			enabled: true,
			status: 'active',
			activeMcpTools: ['cubicube_list_fleet', 'cubicube_deploy_stack']
		};
		const { modelContext, tools } = browserRegistry();
		vi.stubGlobal('document', { modelContext });
		const fetchImpl = vi.fn();
		const cleanup = registerStudioWebMcpTools({ fetchImpl });
		expect(tools.size).toBe(9);
		expect(tools.has('cubicube_list_fleet')).toBe(false);
		const core = tools.get('studio_health');
		expect(hasWebMcpFleetTool([plugin])).toBe(true);
		const disableFleet = registerStudioWebMcpTools({ fetchImpl, scope: 'fleet' });
		expect(tools.size).toBe(10);
		const fleet = tools.get('cubicube_list_fleet');
		expect(fleet).toBeDefined();
		expect(tools.has('cubicube_deploy_stack')).toBe(false);
		disableFleet();
		expect(tools.size).toBe(9);
		expect(tools.has('cubicube_list_fleet')).toBe(false);
		expect(tools.get('studio_health')).toBe(core);
		await expect(fleet!.execute({})).rejects.toThrow('webmcp_tool_unregistered');
		for (const plugins of [
			undefined,
			[],
			[{ ...plugin, enabled: false }],
			[{ ...plugin, source: 'user' }],
			[{ ...plugin, status: 'error' }],
			[{ ...plugin, activeMcpTools: [] }]
		]) {
			expect(hasWebMcpFleetTool(plugins)).toBe(false);
		}
		cleanup();
		expect(tools.size).toBe(0);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it.each(['throw', 'reject'])('rolls back partial registration on %s', async (failure) => {
		const { modelContext, tools } = browserRegistry();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		modelContext.registerTool.mockImplementationOnce(() => {
			const error = new Error('registration failed');
			if (failure === 'throw') throw error;
			return Promise.reject(error);
		});
		const cleanup = registerStudioWebMcpTools({ modelContext });
		expect(tools.size).toBeGreaterThan(0);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(tools.size).toBe(0);
		expect(warn).toHaveBeenCalledOnce();
		expect(modelContext.registerTool.mock.calls.every(([, { signal }]) => signal.aborted)).toBe(true);
		cleanup();
	});

	it.each(['resolve', 'reject'])('isolates a late %s after the add-on was unmounted', async (outcome) => {
		const { modelContext, tools } = browserRegistry();
		const pending = Promise.withResolvers<void>();
		modelContext.registerTool.mockImplementationOnce(() => pending.promise);
		const remove = registerStudioWebMcpTools({ modelContext, scope: 'fleet' });
		const [old, options] = modelContext.registerTool.mock.calls[0];
		remove();
		expect(options.signal.aborted).toBe(true);
		const cleanup = registerStudioWebMcpTools({ modelContext, scope: 'fleet' });
		if (outcome === 'resolve') pending.resolve();
		else pending.reject(new Error('late failure'));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(tools.get('cubicube_list_fleet')).toBe(modelContext.registerTool.mock.calls[1][0]);
		await expect(old.execute({})).rejects.toThrow('webmcp_tool_unregistered');
		cleanup();
		expect(tools.size).toBe(0);
	});

	it('forwards execution cancellation independently from the registration signal', async () => {
		const { modelContext, tools } = browserRegistry();
		const execution = new AbortController();
		const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
			expect(init?.signal).toBe(execution.signal);
			execution.abort();
			return Response.json({ result: { structuredContent: {} } });
		});
		const cleanup = registerStudioWebMcpTools({ modelContext, fetchImpl });
		const health = tools.get('studio_health')!;
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(health.execute({}, { signal: execution.signal })).rejects.toMatchObject({
				name: 'AbortError'
			});
		}
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(tools.size).toBe(9);
		cleanup();
	});

	it('rejects unreviewed actions before registering any member of a batch', () => {
		const registerTool = vi.fn();
		const allowed = WEBMCP_CURATED_TOOLS[0];
		for (const name of [
			'studio_decide_approval',
			'studio_codrive_request_scope',
			'studio_import_ocme_asset',
			'cubicube_deploy_stack',
			'studio_navigate_station',
			'plugin_read_only'
		]) {
			expect(() =>
				registerStudioWebMcpTools({
					modelContext: { registerTool },
					tools: [allowed, { ...allowed, name }]
				})
			).toThrow(/forbidden_webmcp_tool/);
		}
		expect(registerTool).not.toHaveBeenCalled();
	});

	it('blocks undeclared fields before dispatch, including nested and approval arguments', async () => {
		const fetchImpl = vi.fn();
		const { modelContext, tools } = browserRegistry();
		const cleanup = registerStudioWebMcpTools({ modelContext, fetchImpl });
		const disableFleet = registerStudioWebMcpTools({ modelContext, fetchImpl, scope: 'fleet' });
		expect(tools.size).toBe(WEBMCP_CURATED_TOOLS.length);
		for (const tool of tools.values()) {
			for (const key of [
				'_approvalPromptId',
				'_approvalScopeId',
				'token',
				'apiKey',
				'password',
				'constructor'
			]) {
				await expect(tool.execute({ [key]: 'blocked' }), tool.name).rejects.toThrow(
					'forbidden_webmcp_argument'
				);
			}
		}
		await expect(
			tools.get('studio_allocate_splits')!.execute({
				participants: [{ id: 'one', weight: 1, authorization: 'blocked' }]
			})
		).rejects.toThrow('forbidden_webmcp_argument');
		await expect(
			tools.get('studio_search_ocme_catalog')!.execute({ sites: [{ token: 'blocked' }] })
		).rejects.toThrow('forbidden_webmcp_argument');
		expect(fetchImpl).not.toHaveBeenCalled();
		disableFleet();
		cleanup();
		expect(tools.size).toBe(0);
	});

	it('uses only the reviewed schema for a selected tool and forwards all catalog filters', async () => {
		const catalog = WEBMCP_CURATED_TOOLS.find(({ name }) => name === 'studio_search_ocme_catalog')!;
		const selected = { ...catalog, inputSchema: { properties: { token: { type: 'string' } } } };
		const { modelContext, tools } = browserRegistry();
		const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
			Response.json({ result: { content: [{ text: '{"items":[]}' }] } })
		);
		const cleanup = registerStudioWebMcpTools({
			tools: [selected],
			modelContext,
			fetchImpl
		});
		expect(tools.size).toBe(1);
		const tool = tools.get(catalog.name)!;
		expect(tool.inputSchema).toEqual(catalog.inputSchema);
		selected.name = 'cubicube_deploy_stack';
		tool.inputSchema.properties = selected.inputSchema.properties;
		await expect(tool.execute({ token: 'blocked' })).rejects.toThrow('forbidden_webmcp_argument');
		const filters = {
			query: 'loops',
			cubiSiteUrl: 'https://artist.example',
			sites: ['https://catalog.example'],
			mediaType: 'audio',
			purpose: 'dj_set_derivative',
			genre: 'house',
			bpmMin: 110,
			bpmMax: 135,
			musicalKey: 'A',
			revShareMode: 'equal_split',
			limit: 30
		};
		await expect(tool.execute(filters)).resolves.toEqual({ items: [] });
		expect(fetchImpl).toHaveBeenCalledOnce();
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe('/api/mcp');
		expect(JSON.parse(String(init?.body))).toMatchObject({
			method: 'tools/call',
			params: { name: catalog.name, arguments: filters }
		});
		cleanup();
		expect(tools.size).toBe(0);
	});
});

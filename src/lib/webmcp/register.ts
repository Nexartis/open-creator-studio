// SPDX-License-Identifier: MIT
// Browser WebMCP (`navigator.modelContext`) registration for Human Creativity Studio.
// Mirrors Creator Cubi v2's curated WebMCP surface, backed by local loopback POST /api/mcp
// with strict anti-self-approval blocking.

const MCP_PROTOCOL_VERSION = '2025-06-18';

export const FORBIDDEN_WEBMCP_TOOL_RE =
	/(?:decide_approval|decide_scope|approve_scope|revoke_scope|grant_scope|decide_delegated|door_decide|revoke_grant|revoke_delegation|decide_playlist_review|playlist_review_decide|set_privacy_tier|mint_grant|(?:commit|approve)_proposal)/i;

export interface WebMcpToolSpec {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
}

export interface BrowserModelContextTool extends WebMcpToolSpec {
	execute: (input: Record<string, unknown>) => Promise<unknown>;
}

export interface BrowserModelContext {
	registerTool?: (tool: BrowserModelContextTool) => { unregister?: () => void } | (() => void) | undefined;
	unregisterTool?: (name: string) => void;
	provideContext?: (context: { tools: BrowserModelContextTool[] }) => void;
	clearContext?: () => void;
}

export const WEBMCP_CURATED_TOOLS: readonly WebMcpToolSpec[] = [
	{
		name: 'studio_health',
		description: 'Check Human Creativity Studio local runtime health, media root, and Cubi auth status.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'studio_list_projects',
		description: 'List local Human Creativity Studio projects, scenes, and revisions.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'studio_get_project',
		description: 'Get full project details including scenes, splits, and timeline summary.',
		inputSchema: {
			type: 'object',
			properties: {
				projectId: { type: 'string', description: 'Studio project ID' }
			},
			required: ['projectId']
		},
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'studio_codrive_get_state',
		description: 'Inspect live OAEI 2.0 Co-Drive state: autonomy mode, wheel lock, active project, and pending approvals.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'studio_model_registry',
		description: 'Inspect the local Declarative Model & Engine Registry and readiness status.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'studio_list_director_presets',
		description: 'List all 10 multi-genre Video Director Presets with shaders, HUD palettes, and mastering targets.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'studio_search_ocme_catalog',
		description: 'Search federated OCME remix catalogs for remix-cleared stems, tracks, and clips.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string' },
				mediaType: { type: 'string', enum: ['all', 'audio', 'video'] },
				purpose: {
					type: 'string',
					enum: ['any', 'dj_set_derivative', 'music_video_sync', 'ocme_broadcast', 'lossless_download']
				},
				limit: { type: 'number' }
			}
		},
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
	},
	{
		name: 'studio_allocate_splits',
		description: 'Compute exact 10,000 basis-point Hamilton split-sheet allocations with zero rounding drift.',
		inputSchema: {
			type: 'object',
			properties: {
				participants: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							id: { type: 'string' },
							label: { type: 'string' },
							did: { type: 'string' },
							weight: { type: 'number' }
						},
						required: ['id', 'weight']
					}
				}
			},
			required: ['participants']
		},
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'cubicube_list_fleet',
		description: 'List hydrated CubiCube full-stack sites, stack roles, readiness, and pending human-approval proposals.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
	},
	{
		name: 'studio_search_tools',
		description: 'Search registered core and add-on Human Creativity Studio tools and Copilot skills.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string' },
				category: { type: 'string' }
			}
		},
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	}
];

export function assertSafeWebMcpToolName(name: string): void {
	if (FORBIDDEN_WEBMCP_TOOL_RE.test(name)) {
		throw new Error(`forbidden_webmcp_tool:${name}`);
	}
}

async function callLocalStudioMcpTool(
	toolName: string,
	args: Record<string, unknown>,
	endpoint: string,
	fetchImpl: typeof fetch
): Promise<unknown> {
	assertSafeWebMcpToolName(toolName);
	const res = await fetchImpl(endpoint, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: `webmcp_${Date.now()}`,
			method: 'tools/call',
			params: {
				name: toolName,
				arguments: args && typeof args === 'object' ? args : {}
			}
		})
	});
	const body = (await res.json().catch(() => null)) as {
		error?: { code?: number; message?: string };
		result?: { structuredContent?: unknown; content?: Array<{ text?: string }>; isError?: boolean };
	} | null;
	if (!res.ok || !body || body.error) {
		throw new Error(body?.error?.message || `studio_mcp_http_${res.status}`);
	}
	if (body.result?.structuredContent !== undefined) {
		return body.result.structuredContent;
	}
	const text = body.result?.content?.find((c) => typeof c.text === 'string')?.text;
	if (text) {
		try {
			return JSON.parse(text);
		} catch {
			return text;
		}
	}
	return body.result ?? null;
}

export function registerStudioWebMcpTools(options?: {
	modelContext?: BrowserModelContext | null;
	endpoint?: string;
	fetchImpl?: typeof fetch;
	tools?: readonly WebMcpToolSpec[];
}): () => void {
	const modelContext =
		options?.modelContext !== undefined
			? options.modelContext
			: typeof navigator !== 'undefined'
				? ((navigator as unknown as { modelContext?: BrowserModelContext }).modelContext ?? null)
				: null;

	if (!modelContext) {
		return () => {};
	}

	const endpoint = options?.endpoint ?? '/api/mcp';
	const fetchImpl = options?.fetchImpl ?? fetch;
	const specs = options?.tools ?? WEBMCP_CURATED_TOOLS;

	const safeTools: BrowserModelContextTool[] = [];
	for (const spec of specs) {
		assertSafeWebMcpToolName(spec.name);
		safeTools.push({
			...spec,
			execute: (input) => callLocalStudioMcpTool(spec.name, input, endpoint, fetchImpl)
		});
	}

	const cleanups: Array<() => void> = [];

	if (typeof modelContext.registerTool === 'function') {
		for (const tool of safeTools) {
			const handle = modelContext.registerTool(tool);
			if (typeof handle === 'function') {
				cleanups.push(handle);
			} else if (handle && typeof handle.unregister === 'function') {
				cleanups.push(() => handle.unregister?.());
			} else if (typeof modelContext.unregisterTool === 'function') {
				cleanups.push(() => modelContext.unregisterTool?.(tool.name));
			}
		}
	} else if (typeof modelContext.provideContext === 'function') {
		modelContext.provideContext({ tools: safeTools });
		if (typeof modelContext.clearContext === 'function') {
			cleanups.push(() => modelContext.clearContext?.());
		}
	}

	return () => {
		for (const fn of cleanups) {
			try {
				fn();
			} catch {
				// Best-effort unregister on teardown
			}
		}
	};
}

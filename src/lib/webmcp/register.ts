// SPDX-License-Identifier: MIT
// Browser WebMCP (`document.modelContext`) registration for Human Creativity Studio.
// Mirrors Creator Cubi v2's curated WebMCP surface, backed by local loopback POST /api/mcp
// with strict anti-self-approval blocking.

const MCP_PROTOCOL_VERSION = '2025-06-18';
const FLEET_TOOL = 'cubicube_list_fleet';

const FORBIDDEN_WEBMCP_TOOL_RE =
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

interface BrowserModelContextTool extends WebMcpToolSpec {
	execute: (input: Record<string, unknown>, context?: { signal: AbortSignal }) => Promise<unknown>;
}

export interface BrowserModelContext {
	registerTool: (tool: BrowserModelContextTool, options: { signal: AbortSignal }) => Promise<void>;
}

export interface WebMcpPlugin {
	id: string;
	source: string;
	enabled: boolean;
	status: string;
	activeMcpTools: string[];
}

export function hasWebMcpFleetTool(plugins?: readonly WebMcpPlugin[]): boolean {
	return (
		Array.isArray(plugins) &&
		plugins.some(
			(plugin) =>
				plugin?.id === 'cubicube-manager' &&
				plugin.source === 'bundled' &&
				plugin.enabled === true &&
				plugin.status === 'active' &&
				Array.isArray(plugin.activeMcpTools) &&
				plugin.activeMcpTools.includes(FLEET_TOOL)
		)
	);
}

// Keep browser metadata independent of server modules. The cross-repo
// parity test compares this reviewed subset with the bootstrapped MCP tools/list.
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
				projectId: { type: 'string', minLength: 1 }
			},
			required: ['projectId']
		},
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	},
	{
		name: 'studio_codrive_get_state',
		description:
			'Inspect live OAEI 2.0 Co-Drive state: autonomy mode, wheel lock, active project, and pending approvals.',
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
		description:
			'List all 10 multi-genre Video Director Presets with shaders, HUD palettes, and mastering targets.',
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
				cubiSiteUrl: { type: 'string' },
				sites: { type: 'array', items: { type: 'string' } },
				mediaType: { type: 'string', enum: ['all', 'audio', 'video'] },
				purpose: {
					type: 'string',
					enum: [
						'any',
						'dj_set_derivative',
						'music_video_sync',
						'ocme_broadcast',
						'lossless_download',
						'dj_set',
						'music_video',
						'broadcast'
					]
				},
				genre: { type: 'string' },
				bpmMin: { type: 'number', minimum: 20, maximum: 300 },
				bpmMax: { type: 'number', minimum: 20, maximum: 300 },
				musicalKey: { type: 'string' },
				revShareMode: {
					type: 'string',
					enum: ['any', 'pro_rata_audible', 'fixed_pool_bps', 'equal_split', 'negotiated']
				},
				limit: { type: 'number', minimum: 1, maximum: 100 }
			}
		},
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
	},
	{
		name: 'studio_allocate_splits',
		description:
			'Compute exact 10,000 basis-point Hamilton split-sheet allocations with zero rounding drift.',
		inputSchema: {
			type: 'object',
			properties: {
				participants: {
					type: 'array',
					minItems: 1,
					items: {
						type: 'object',
						properties: {
							id: { type: 'string', minLength: 1 },
							label: { type: 'string' },
							did: { type: 'string' },
							weight: { type: 'number', minimum: 0 }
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
		name: FLEET_TOOL,
		description:
			'List hydrated CubiCube full-stack sites, stack roles, readiness, and pending human-approval proposals.',
		inputSchema: { type: 'object', properties: {} },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
	},
	{
		name: 'studio_search_tools',
		description: 'Search registered core and add-on Human Creativity Studio tools and Copilot skills.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', maxLength: 120 },
				category: { type: 'string', maxLength: 40 }
			}
		},
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
	}
];

// Registration hooks may select a subset but cannot introduce a tool or widen
// its fields. Keep the policy separate from metadata exposed to the browser.
const curatedByName = new Map(WEBMCP_CURATED_TOOLS.map((spec) => [spec.name, structuredClone(spec)]));

export function assertSafeWebMcpToolName(name: string): void {
	if (FORBIDDEN_WEBMCP_TOOL_RE.test(name) || !curatedByName.has(name)) {
		throw new Error(`forbidden_webmcp_tool:${name}`);
	}
}

// Only declared fields may leave the browser, including inside split participants.
// Studio's action registry remains responsible for validating argument values.
function assertDeclaredFields(value: unknown, schema: Record<string, unknown>): void {
	if (value === null || typeof value !== 'object') return;
	if (Array.isArray(value)) {
		if (schema.type !== 'array') throw new Error('forbidden_webmcp_argument');
		for (const item of value) assertDeclaredFields(item, schema.items as Record<string, unknown>);
		return;
	}
	if (schema.type !== 'object') throw new Error('forbidden_webmcp_argument');
	const fields = schema.properties as Record<string, Record<string, unknown>>;
	for (const [key, child] of Object.entries(value)) {
		if (!Object.hasOwn(fields, key)) throw new Error('forbidden_webmcp_argument');
		assertDeclaredFields(child, fields[key]);
	}
}

async function callLocalStudioMcpTool(
	tool: WebMcpToolSpec,
	args: Record<string, unknown>,
	endpoint: string,
	fetchImpl: typeof fetch,
	signal?: AbortSignal
): Promise<unknown> {
	signal?.throwIfAborted();
	const input = structuredClone(args && typeof args === 'object' ? args : {});
	assertDeclaredFields(input, tool.inputSchema);
	const res = await fetchImpl(endpoint, {
		method: 'POST',
		signal,
		headers: {
			'content-type': 'application/json',
			'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: `webmcp_${Date.now()}`,
			method: 'tools/call',
			params: {
				name: tool.name,
				arguments: input
			}
		})
	});
	const body = (await res.json().catch(() => null)) as {
		error?: { code?: number; message?: string };
		result?: { structuredContent?: unknown; content?: Array<{ text?: string }>; isError?: boolean };
	} | null;
	signal?.throwIfAborted();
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
	scope?: 'core' | 'fleet';
}): () => void {
	const modelContext =
		options?.modelContext !== undefined
			? options.modelContext
			: typeof document !== 'undefined'
				? (document as Document & { modelContext?: BrowserModelContext }).modelContext
				: null;

	if (typeof modelContext?.registerTool !== 'function') {
		return () => {};
	}

	const endpoint = options?.endpoint ?? '/api/mcp';
	const fetchImpl = options?.fetchImpl ?? fetch;
	const specs = options?.tools ?? WEBMCP_CURATED_TOOLS;

	const controller = new AbortController();
	const { signal } = controller;
	const safeTools: BrowserModelContextTool[] = [];
	for (const { name } of specs) {
		assertSafeWebMcpToolName(name);
		if ((name === FLEET_TOOL) !== (options?.scope === 'fleet')) continue;
		const spec = curatedByName.get(name)!;
		safeTools.push({
			...structuredClone(spec),
			execute: async (input, context) => {
				if (signal.aborted) throw new Error('webmcp_tool_unregistered');
				return callLocalStudioMcpTool(spec, input, endpoint, fetchImpl, context?.signal);
			}
		});
	}

	// Each mount owns its registrations, even while Chrome is resolving them.
	// Capture both synchronous exceptions and promise rejections in the batch.
	void Promise.all(safeTools.map(async (tool) => modelContext.registerTool(tool, { signal }))).catch(() => {
		if (signal.aborted) return;
		controller.abort();
		console.warn('Studio could not register the requested WebMCP tools.');
	});
	return () => controller.abort();
}

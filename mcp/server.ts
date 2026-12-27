#!/usr/bin/env tsx
// SPDX-License-Identifier: MIT
// Stdio MCP server for Human Creativity Studio (`open-creator-studio`).
// Dynamically mounts the EXACT same unified StudioActionRegistry as Streamable HTTP `/api/mcp`.
// When the local Human Creativity Studio HTTP daemon (`127.0.0.1:5185`) is running, forwards `tools/call`
// over Streamable HTTP so Stdio agents share live Co-Drive UI approvals (zero approval deadlocks!),
// Human Priority Law state, SQLite OAEI receipts, and GPU/FFmpeg job semaphores.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
	CallToolRequestSchema,
	ErrorCode,
	GetPromptRequestSchema,
	ListPromptsRequestSchema,
	ListToolsRequestSchema,
	McpError
} from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
	AgentOsConsentStore,
	AgentOsSessionHub,
	STUDIO_AGENT_IDENTITY
} from '@open-creator-studio/agent-os';
import {
	assertNoForbiddenMcpTools,
	computeStudioToolSurfaceFingerprint,
	executeStudioAction,
	getStudioAction,
	listMcpToolDefinitions,
	parseMcpToolArguments,
	STUDIO_MCP_TOOL_CAPABILITIES
} from '../src/lib/server/agent-os/studio-actions';
import {
	getMcpPrompt,
	listMcpPrompts,
	MCP_CATALOG_CAPABILITIES,
	MCP_RESOURCES
} from '../src/lib/server/agent-os/mcp-catalog';
import { collectStudioLiveContext } from '../src/lib/server/agent-os/context-builder';
import {
	ensurePluginsBootstrapped,
	listActiveCopilotSkills,
	listInstalledPlugins
} from '../src/lib/server/plugins/manager';
import { STUDIO_VERSION } from '../src/lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';

const MCP_INSTRUCTIONS = [
	`${STUDIO_AGENT_IDENTITY.fullName} (OAEI 2.0, agent ID: ${STUDIO_AGENT_IDENTITY.id}) local-first media production & CubiCube full-stack MCP server.`,
	'Use `studio_codrive_get_state` or read `studio://codrive/state` to inspect active station, project, mode, pending approvals, and active scope grants.',
	'Use `studio_search_tools` to discover core and add-on tools (including CubiCube full-stack manager tools when activated).',
	'Respect Human Priority Law: if `wheelHeldByOperator` is true, wait via `studio_codrive_wait_signal` until the operator resumes.',
	'For multi-step workflows, prefer `studio_codrive_request_scope` with an explicit domain/project target instead of prompting step-by-step. Whenever any call returns `blockedBy: "approval_required"` (or after requesting a scope), immediately block on `studio_codrive_wait_signal({ types: ["APPROVAL_DECIDED", "APPROVAL_SCOPE_UPDATED"], timeoutMs: 120000 })` until the operator approves in Vela (Studio Co-Drive), then auto-retry immediately with the exact same arguments plus `_approvalPromptId` (or approved scope).'
].join(' ');

const server = new McpServer(
	{
		name: STUDIO_AGENT_IDENTITY.mcpServerName,
		version: STUDIO_VERSION
	},
	{
		instructions: MCP_INSTRUCTIONS
	}
);

const STDIO_SESSION_ID = `ocs_stdio_${randomUUID().slice(0, 12)}`;
const daemonSessionByOrigin = new Map<string, string>();
const inflightInitByOrigin = new Map<string, Promise<string | null>>();

async function ensureDaemonMcpSessionId(
	baseUrl: string,
	fetchFn: typeof fetch,
	timeoutMs: number
): Promise<string | null> {
	const cached = daemonSessionByOrigin.get(baseUrl);
	if (cached) return cached;
	const existing = inflightInitByOrigin.get(baseUrl);
	if (existing) return existing;

	const initPromise = (async (): Promise<string | null> => {
		try {
			const res = await fetchFn(`${baseUrl}/api/mcp`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					origin: baseUrl,
					'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: `stdio_init_${Date.now()}`,
					method: 'initialize',
					params: {
						protocolVersion: MCP_PROTOCOL_VERSION,
						clientInfo: { name: 'ocs-stdio-bridge', version: STUDIO_VERSION }
					}
				}),
				signal: AbortSignal.timeout(Math.min(10_000, timeoutMs))
			});
			if (!res.ok) return null;
			const issued = res.headers.get('mcp-session-id')?.trim();
			if (issued) {
				daemonSessionByOrigin.set(baseUrl, issued);
				return issued;
			}
			return null;
		} finally {
			inflightInitByOrigin.delete(baseUrl);
		}
	})();
	inflightInitByOrigin.set(baseUrl, initPromise);
	return initPromise;
}

// Fail-closed embedded hub when the Studio desktop daemon (`127.0.0.1:5185`) is not running.
// NEVER falls back to `autopilot` or grants `safe_local_writes`: read-only `observe` mode only.
const stdioHub = new AgentOsSessionHub({
	agentName: STUDIO_AGENT_IDENTITY.fullName,
	initialMode: 'observe'
});
const stdioConsent = new AgentOsConsentStore(null);
stdioConsent.setConsent('safe_local_writes', false);
let warnedEmbeddedFallback = false;

export function resolveLoopbackStudioBaseUrl(rawOverride?: string): string | null {
	if (rawOverride === undefined && process.env.OPEN_CREATOR_MCP_FORCE_EMBEDDED === '1') return null;
	const raw = (rawOverride ?? process.env.OPEN_CREATOR_STUDIO_URL ?? 'http://127.0.0.1:5185').trim();
	try {
		const parsed = new URL(raw);
		const normalizedHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
		if (
			parsed.protocol === 'http:' &&
			!parsed.username &&
			!parsed.password &&
			(normalizedHost === '127.0.0.1' || normalizedHost === 'localhost' || normalizedHost === '::1')
		) {
			return parsed.origin;
		}
	} catch {
		// ignore malformed override
	}
	return null;
}

function isConnectionUnavailableError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const msg = `${err.message} ${String((err as { cause?: { code?: string; message?: string } }).cause?.code ?? '')} ${String((err as { cause?: { message?: string } }).cause?.message ?? '')}`;
	return /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed/i.test(msg);
}

export async function forwardStdioCallToDaemon(
	toolName: string,
	args: Record<string, unknown>,
	options?: { baseUrl?: string | null; fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal }
): Promise<{
	forwarded: boolean;
	isError?: boolean;
	text?: string;
	structuredContent?: Record<string, unknown>;
}> {
	const baseUrl = options?.baseUrl !== undefined ? options.baseUrl : resolveLoopbackStudioBaseUrl();
	if (!baseUrl) return { forwarded: false };
	const fetchFn = options?.fetchImpl ?? fetch;
	const timeoutMs = options?.timeoutMs ?? 180_000;
	const preview = toolName === 'cubi_code_push_preview';
	let previewSent = false;

	try {
		options?.signal?.throwIfAborted();
		const isCustomFetch = Boolean(options?.fetchImpl);
		let sessionIdHeader = daemonSessionByOrigin.get(baseUrl) ?? (isCustomFetch ? STDIO_SESSION_ID : undefined);
		if (!isCustomFetch && !sessionIdHeader) {
			sessionIdHeader = (await ensureDaemonMcpSessionId(baseUrl, fetchFn, timeoutMs)) ?? undefined;
		}
		const sendCall = (sid?: string) => {
			// Initialization is shared. A caller cancelled while waiting must not submit its preview.
			options?.signal?.throwIfAborted();
			const timeout = AbortSignal.timeout(timeoutMs);
			previewSent = preview;
			return fetchFn(`${baseUrl}/api/mcp`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					origin: baseUrl,
					'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION,
					...(sid ? { 'mcp-session-id': sid } : {})
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: `stdio_${Date.now()}`,
					method: 'tools/call',
					params: { name: toolName, arguments: args }
				}),
				signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout
			});
		};

		let res = await sendCall(sessionIdHeader);
		let json = (await res.json().catch(() => null)) as {
			error?: { code?: number; message?: string; data?: { code?: string } };
			result?: {
				isError?: boolean;
				content?: Array<{ type: string; text?: string }>;
				structuredContent?: unknown;
			};
		} | null;

		options?.signal?.throwIfAborted();
		const shouldReinit =
			!isCustomFetch &&
			(!preview || json?.error?.data?.code === 'mcp_session_required') &&
			(res.status === 400 ||
				res.status === 404 ||
				res.status === 410 ||
				json?.error?.data?.code === 'mcp_session_required');
		// Re-initialize transparently once if the Studio HTTP daemon restarted cleanly
		if (shouldReinit) {
			daemonSessionByOrigin.delete(baseUrl);
			const refreshed = await ensureDaemonMcpSessionId(baseUrl, fetchFn, timeoutMs);
			if (refreshed) {
				res = await sendCall(refreshed);
				json = (await res.json().catch(() => null)) as typeof json;
			}
		}

		options?.signal?.throwIfAborted();
		if (preview && res.ok && !json?.result && !json?.error) {
			throw new Error('Preview response missing. Check cubi_code_status before retrying.');
		}
		if (!res.ok) {
			const detail = await res.text().catch(() => '');
			return {
				forwarded: true,
				isError: true,
				text: JSON.stringify(
					{
						ok: false,
						error: `studio_daemon_http_${res.status}`,
						detail: detail.slice(0, 400)
					},
					null,
					2
				)
			};
		}
		if (!json) return { forwarded: false };
		if (json.error) {
			return {
				forwarded: true,
				isError: true,
				text: JSON.stringify({ ok: false, error: json.error.message || 'rpc_error', code: json.error.code }, null, 2)
			};
		}
		if (!json.result) return { forwarded: false };
		const firstText = json.result.content?.find((c) => typeof c.text === 'string')?.text;
		const structuredContent =
			json.result.structuredContent &&
			typeof json.result.structuredContent === 'object' &&
			!Array.isArray(json.result.structuredContent)
				? (json.result.structuredContent as Record<string, unknown>)
				: undefined;
		return {
			forwarded: true,
			isError: Boolean(json.result.isError),
			text: firstText ?? JSON.stringify(structuredContent ?? json.result, null, 2),
			...(structuredContent ? { structuredContent } : {})
		};
	} catch (err) {
		// Only fall back to embedded hub when the loopback daemon is genuinely unreachable.
		// Never double-execute a mutating tool on timeout after the daemon already accepted it!
		if (!previewSent && !options?.signal?.aborted && isConnectionUnavailableError(err)) {
			return { forwarded: false };
		}
		return {
			forwarded: true,
			isError: true,
			text: JSON.stringify(
				{
					ok: false,
					error: err instanceof Error ? err.message : String(err),
					hint: 'Studio daemon call timed out or aborted; check the running Human Creativity Studio UI before retrying mutating actions.'
				},
				null,
				2
			)
		};
	}
}

async function readStdioResourceText(uri: string): Promise<string> {
	const baseUrl = resolveLoopbackStudioBaseUrl();
	if (baseUrl) {
		try {
			let sessionId =
				daemonSessionByOrigin.get(baseUrl) ??
				(await ensureDaemonMcpSessionId(baseUrl, fetch, 10_000));
			const sendRead = (sid: string | null) =>
				fetch(`${baseUrl}/api/mcp`, {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						origin: baseUrl,
						'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION,
						...(sid ? { 'mcp-session-id': sid } : {})
					},
					body: JSON.stringify({
						jsonrpc: '2.0',
						id: `stdio_res_${Date.now()}`,
						method: 'resources/read',
						params: { uri }
					}),
					signal: AbortSignal.timeout(10_000)
				});
			let res = await sendRead(sessionId);
			if (res.status === 400 || res.status === 404 || res.status === 410) {
				daemonSessionByOrigin.delete(baseUrl);
				sessionId = await ensureDaemonMcpSessionId(baseUrl, fetch, 10_000);
				res = await sendRead(sessionId);
			}
			if (res.ok) {
				const body = (await res.json().catch(() => null)) as {
					result?: { contents?: Array<{ text?: string }> };
				} | null;
				const text = body?.result?.contents?.[0]?.text;
				if (typeof text === 'string') return text;
			}
		} catch {
			// Fall back to embedded hub when daemon is not running
		}
	}

	if (uri === 'studio://codrive/state') {
		return JSON.stringify(collectStudioLiveContext(stdioHub), null, 2);
	}
	if (uri === 'studio://codrive/receipts') {
		const snap = stdioHub.getSnapshot();
		return JSON.stringify(
			{
				sessionId: snap.sessionId,
				receiptDepth: snap.receiptDepth,
				count: snap.recentReceipts.length,
				receipts: snap.recentReceipts
			},
			null,
			2
		);
	}
	if (uri === 'studio://plugins/skills') {
		return JSON.stringify(
			{
				plugins: listInstalledPlugins().map((p) => ({
					id: p.id,
					name: p.name,
					version: p.version,
					enabled: p.enabled,
					status: p.status,
					activeMcpTools: p.activeMcpTools,
					activeSkills: p.activeSkills
				})),
				skills: listActiveCopilotSkills()
			},
			null,
			2
		);
	}
	if (uri === 'studio://cubicubes/fleet') {
		const listRes = await executeStudioAction(
			'cubicube_list_fleet',
			{},
			{ hub: stdioHub, consent: stdioConsent, approvalSource: 'mcp' }
		);
		return JSON.stringify(
			listRes.ok ? listRes.data : { active: false, message: listRes.error ?? 'cubicube_addon_not_active' },
			null,
			2
		);
	}
	return JSON.stringify({ ok: false, error: `resource_not_found:${uri}` }, null, 2);
}

await ensurePluginsBootstrapped();

for (const resSpec of MCP_RESOURCES) {
	server.registerResource(
		resSpec.name,
		resSpec.uri,
		{
			description: resSpec.description,
			mimeType: resSpec.mimeType
		},
		async (uri) => ({
			contents: [
				{
					uri: uri.href,
					mimeType: resSpec.mimeType,
					text: await readStdioResourceText(uri.href)
				}
			]
		})
	);
}

server.server.registerCapabilities({
	tools: STUDIO_MCP_TOOL_CAPABILITIES,
	...MCP_CATALOG_CAPABILITIES
});
server.server.setRequestHandler(ListPromptsRequestSchema, listMcpPrompts);
server.server.setRequestHandler(GetPromptRequestSchema, ({ params }) => {
	const prompt = getMcpPrompt(params);
	if (!prompt.ok) throw new McpError(ErrorCode.InvalidParams, prompt.error);
	return prompt.result;
});

// Serve the registry's wire contract directly. Rebuilding Zod objects from their
// fields loses strictness, refinements and schemas registered after startup.
server.server.setRequestHandler(ListToolsRequestSchema, () => {
	const tools = listMcpToolDefinitions();
	return { tools, _meta: { fingerprint: computeStudioToolSurfaceFingerprint(tools) } };
});

function toolError(text: string) {
	return { isError: true, content: [{ type: 'text' as const, text }] };
}

server.server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
	const action = getStudioAction(params.name);
	if (!action) return toolError(`Tool ${params.name} not found`);
	assertNoForbiddenMcpTools([action]);

	const rawArgs = params.arguments ?? {};
	const input = parseMcpToolArguments(action, rawArgs);
	if (!input.ok) return input.result;
	const { approvalPromptId, approvalScopeId, cleanedArgs } = input;

	// Validate before contacting the daemon. Pass original inputs to the executor
	// so its own schema applies defaults and transforms exactly once.
	const parsed = action.schema.safeParse(cleanedArgs);
	if (!parsed.success) {
		const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
		return toolError(`Invalid arguments for tool ${action.name}: ${detail}`);
	}
	const signal =
		action.name === 'cubi_code_push_preview' || action.name === 'studio_codrive_wait_signal'
			? extra.signal
			: undefined;

	// Prefer forwarding to the running Studio daemon so operator approvals appear live in UI.
	const proxied = await forwardStdioCallToDaemon(action.name, rawArgs, {
		signal,
		timeoutMs: action.defaultTimeoutMs ?? (action.mutates ? 180_000 : 30_000)
	});
	if (proxied.forwarded && proxied.text !== undefined) {
		return {
			isError: Boolean(proxied.isError),
			content: [{ type: 'text' as const, text: proxied.text }],
			...(proxied.structuredContent ? { structuredContent: proxied.structuredContent } : {})
		};
	}

	if (!warnedEmbeddedFallback) {
		warnedEmbeddedFallback = true;
		console.warn(
			'[open-creator-studio/mcp] Studio daemon unreachable; falling back to fail-closed read-only observe mode (safe_local_writes=false). Start Human Creativity Studio on 127.0.0.1:5185 for interactive approvals and writes.'
		);
	}

	const res = await executeStudioAction(action.name, cleanedArgs, {
		signal,
		hub: stdioHub,
		consent: stdioConsent,
		approvalPromptId,
		approvalScopeId,
		approvalSource: 'mcp',
		agentId: STDIO_SESSION_ID
	});

	const enriched =
		res.blockedBy === 'approval_required' ||
		res.blockedBy === 'observe_mode' ||
		res.blockedBy === 'consent_required'
			? {
					...res,
					fallbackMode: 'observe_fail_closed',
					hint: 'Human Creativity Studio daemon (http://127.0.0.1:5185) is not reachable, so stdio MCP is running in fail-closed read-only observe mode (safe_local_writes=false). Start Human Creativity Studio to enable interactive Vela approvals and local writes.'
				}
			: res;

	return {
		isError: !res.ok,
		content: [
			{
				type: 'text' as const,
				text: JSON.stringify(enriched, null, 2)
			}
		],
		structuredContent: enriched as unknown as Record<string, unknown>
	};
});

export const STUDIO_MCP_SERVER = server;
export const STUDIO_MCP_TOOL_NAMES: readonly string[] = listMcpToolDefinitions().map((tool) => tool.name);
export const STUDIO_MCP_RESOURCE_URIS: readonly string[] = MCP_RESOURCES.map((r) => r.uri);

const isDirectEntry =
	typeof process !== 'undefined' &&
	process.env.VITEST !== 'true' &&
	Boolean(process.argv[1]) &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

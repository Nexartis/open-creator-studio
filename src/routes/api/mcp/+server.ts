// SPDX-License-Identifier: MIT
// Streamable HTTP MCP Endpoint (Protocol 2025-06-18) for Human Creativity Studio.
// Handles `initialize` (with instructions + tool fingerprint + protocol negotiation),
// `notifications/initialized` (HTTP 202), `ping`, `tools/list`, `tools/call`,
// `resources/list`, `resources/read`, `prompts/list`, and `prompts/get`.

import { randomUUID } from 'node:crypto';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	computeStudioToolSurfaceFingerprint,
	executeStudioAction,
	getStudioAction,
	listMcpToolDefinitions,
	parseMcpToolArguments,
	STUDIO_MCP_TOOL_CAPABILITIES
} from '$lib/server/agent-os/studio-actions';
import {
	getMcpPrompt,
	listMcpPrompts,
	MCP_CATALOG_CAPABILITIES,
	MCP_RESOURCES
} from '$lib/server/agent-os/mcp-catalog';
import { getAgentOsHub } from '$lib/server/agent-os/hub';
import { collectStudioLiveContext } from '$lib/server/agent-os/context-builder';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import {
	ensurePluginsBootstrapped,
	listActiveCopilotSkills,
	listInstalledPlugins
} from '$lib/server/plugins/manager';
import {
	RESERVED_STUDIO_AGENT_IDS,
	STUDIO_AGENT_IDENTITY
} from '@open-creator-studio/agent-os/agent-identity';
import { STUDIO_VERSION } from '$lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const MAX_MCP_BODY_BYTES = 256 * 1024;
const MCP_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const RESERVED_MCP_SESSION_IDS = RESERVED_STUDIO_AGENT_IDS;
const MAX_ISSUED_MCP_SESSIONS = 256;

const MCP_SESSIONS_GLOBAL_KEY = '__ocs_issued_mcp_sessions_v1__';
const issuedMcpSessions: Map<string, number> =
	((globalThis as Record<string, unknown>)[MCP_SESSIONS_GLOBAL_KEY] as Map<string, number> | undefined) ??
	(() => {
		const map = new Map<string, number>();
		(globalThis as Record<string, unknown>)[MCP_SESSIONS_GLOBAL_KEY] = map;
		return map;
	})();

function registerIssuedMcpSession(sessionId: string): void {
	if (issuedMcpSessions.size >= MAX_ISSUED_MCP_SESSIONS) {
		const oldest = issuedMcpSessions.keys().next().value;
		if (oldest) issuedMcpSessions.delete(oldest);
	}
	issuedMcpSessions.set(sessionId, Date.now());
}

const MCP_INSTRUCTIONS = [
	`${STUDIO_AGENT_IDENTITY.fullName} (OAEI 2.0, agent ID: ${STUDIO_AGENT_IDENTITY.id}) local-first media production & CubiCube full-stack MCP server.`,
	'Always call `initialize` once and send the returned `Mcp-Session-Id` header on every subsequent request so approval cards and scoped grants stay bound to your agent session.',
	'Use `studio_codrive_get_state` or read `studio://codrive/state` to inspect active station, project, mode, pending approvals, and active scope grants.',
	'Use `studio_search_tools` to discover core and add-on tools (including CubiCube full-stack manager tools when activated).',
	'Respect Human Priority Law: if `wheelHeldByOperator` is true, wait via `studio_codrive_wait_signal` until the operator resumes.',
	'For multi-step workflows, prefer calling `studio_codrive_request_scope` once with an explicit domain/project target. Whenever any call returns `blockedBy: "approval_required"` (or after requesting a scope), immediately block on `studio_codrive_wait_signal({ types: ["APPROVAL_DECIDED", "APPROVAL_SCOPE_UPDATED"], timeoutMs: 120000 })` until the operator approves in Vela (Studio Co-Drive), then auto-retry immediately with the exact same arguments plus `_approvalPromptId` (or approved scope).'
].join(' ');

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

function buildBaseHeaders(sessionId?: string, extra?: Record<string, string>): Record<string, string> {
	const headers: Record<string, string> = {
		'mcp-protocol-version': MCP_PROTOCOL_VERSION,
		...(extra ?? {})
	};
	if (sessionId) headers['mcp-session-id'] = sessionId;
	return headers;
}

function rpcResult(id: string | number | null, result: unknown, sessionId?: string) {
	return json({ jsonrpc: '2.0', id, result }, { headers: buildBaseHeaders(sessionId) });
}

function rpcError(
	id: string | number | null,
	code: number,
	message: string,
	status = 200,
	data?: unknown,
	sessionId?: string
) {
	return json(
		{
			jsonrpc: '2.0',
			id,
			error: data !== undefined ? { code, message, data } : { code, message }
		},
		{
			status,
			headers: buildBaseHeaders(sessionId)
		}
	);
}

async function readBoundedTextBody(
	request: Request,
	maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
	const contentLength = request.headers.get('content-length');
	if (contentLength) {
		const declared = Number(contentLength);
		if (Number.isFinite(declared) && declared > maxBytes) {
			return { ok: false, tooLarge: true };
		}
	}
	if (request.body && typeof request.body.getReader === 'function') {
		const reader = request.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) {
					total += value.byteLength;
					if (total > maxBytes) {
						try {
							await reader.cancel();
						} catch {
							// ignore cancel error
						}
						return { ok: false, tooLarge: true };
					}
					chunks.push(value);
				}
			}
		} finally {
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
	}
	const text = await request.text();
	if (Buffer.byteLength(text, 'utf8') > maxBytes) {
		return { ok: false, tooLarge: true };
	}
	return { ok: true, text };
}

async function readStudioResource(
	uri: string
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
	const hub = getAgentOsHub();
	if (uri === 'studio://codrive/state') {
		return {
			ok: true,
			text: JSON.stringify(collectStudioLiveContext(hub), null, 2)
		};
	}
	if (uri === 'studio://codrive/receipts') {
		const snap = hub.getSnapshot();
		return {
			ok: true,
			text: JSON.stringify(
				{
					sessionId: snap.sessionId,
					receiptDepth: snap.receiptDepth,
					count: snap.recentReceipts.length,
					receipts: snap.recentReceipts
				},
				null,
				2
			)
		};
	}
	if (uri === 'studio://plugins/skills') {
		return {
			ok: true,
			text: JSON.stringify(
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
			)
		};
	}
	if (uri === 'studio://cubicubes/fleet') {
		const listRes = await executeStudioAction('cubicube_list_fleet', {}, { hub, approvalSource: 'mcp' });
		return {
			ok: true,
			text: JSON.stringify(
				listRes.ok ? listRes.data : { active: false, message: listRes.error ?? 'cubicube_addon_not_active' },
				null,
				2
			)
		};
	}
	return { ok: false, error: `resource_not_found:${uri}` };
}

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/mcp', isMcp: true });
	if (blocked) return blocked;
	return json(
		{
			ok: false,
			error: 'method_not_allowed',
			message:
				'Streamable HTTP MCP endpoint does not serve SSE on GET. Use POST for JSON-RPC 2.0 requests or DELETE to end a session.'
		},
		{
			status: 405,
			headers: {
				allow: 'POST, DELETE',
				'mcp-protocol-version': MCP_PROTOCOL_VERSION
			}
		}
	);
};

export const OPTIONS: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/mcp', isMcp: true });
	if (blocked) return blocked;
	const origin = request.headers.get('origin');
	const headers: Record<string, string> = {
		'mcp-protocol-version': MCP_PROTOCOL_VERSION,
		allow: 'POST, DELETE, OPTIONS',
		'access-control-allow-methods': 'POST, DELETE, OPTIONS',
		'access-control-allow-headers': 'Content-Type, Mcp-Session-Id, Mcp-Protocol-Version',
		'access-control-expose-headers': 'Mcp-Session-Id, Mcp-Protocol-Version'
	};
	if (origin) {
		headers['access-control-allow-origin'] = origin;
		headers.vary = 'Origin';
	}
	return new Response(null, { status: 204, headers });
};

export const POST: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/mcp', isMcp: true });
	if (blocked) return blocked;

	const rawSessionHeader = request.headers.get('mcp-session-id');
	if (
		rawSessionHeader !== null &&
		(!MCP_SESSION_ID_RE.test(rawSessionHeader) ||
			RESERVED_MCP_SESSION_IDS.has(rawSessionHeader.toLowerCase()))
	) {
		return rpcError(null, -32600, 'Invalid Mcp-Session-Id header', 400);
	}
	const incomingSessionId = rawSessionHeader || undefined;

	const bodyRead = await readBoundedTextBody(request, MAX_MCP_BODY_BYTES);
	if (!bodyRead.ok) {
		return rpcError(
			null,
			-32600,
			`Payload too large: maximum request body is ${MAX_MCP_BODY_BYTES} bytes`,
			413,
			undefined,
			incomingSessionId
		);
	}

	await ensurePluginsBootstrapped();
	let payload: JsonRpcRequest;
	try {
		payload = JSON.parse(bodyRead.text) as JsonRpcRequest;
	} catch {
		return rpcError(null, -32700, 'Parse error: invalid JSON', 400, undefined, incomingSessionId);
	}

	if (payload?.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
		return rpcError(
			payload?.id ?? null,
			-32600,
			'Invalid JSON-RPC 2.0 request',
			400,
			undefined,
			incomingSessionId
		);
	}

	const method = payload.method;
	const id = payload.id ?? null;

	if (method === 'initialize') {
		const requestedProtocol =
			typeof payload.params?.protocolVersion === 'string' ? payload.params.protocolVersion.trim() : '';
		const negotiatedProtocol = SUPPORTED_PROTOCOL_VERSIONS.has(requestedProtocol)
			? requestedProtocol
			: MCP_PROTOCOL_VERSION;
		const sessionId = `ocs_mcp_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
		registerIssuedMcpSession(sessionId);
		const fingerprint = computeStudioToolSurfaceFingerprint();
		return rpcResult(
			id,
			{
				protocolVersion: negotiatedProtocol,
				capabilities: {
					tools: STUDIO_MCP_TOOL_CAPABILITIES,
					...MCP_CATALOG_CAPABILITIES
				},
				instructions: MCP_INSTRUCTIONS,
				serverInfo: {
					name: STUDIO_AGENT_IDENTITY.mcpServerName,
					agentId: STUDIO_AGENT_IDENTITY.id,
					agentName: STUDIO_AGENT_IDENTITY.displayName,
					version: STUDIO_VERSION,
					toolSurfaceFingerprint: fingerprint
				}
			},
			sessionId
		);
	}

	if (incomingSessionId && !issuedMcpSessions.has(incomingSessionId)) {
		return rpcError(id, -32000, 'Unknown or expired Mcp-Session-Id; call initialize first', 404, {
			code: 'mcp_session_required'
		});
	}

	// Notification: MUST return 202 Accepted with empty body per Streamable HTTP 2025-06-18
	if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
		return new Response(null, {
			status: 202,
			headers: buildBaseHeaders(incomingSessionId)
		});
	}

	const sessionId = incomingSessionId;

	if (method === 'ping') {
		return rpcResult(id, {}, sessionId);
	}

	if (method === 'tools/list') {
		const tools = listMcpToolDefinitions();
		const fingerprint = computeStudioToolSurfaceFingerprint(tools);
		return rpcResult(id, { tools, _meta: { fingerprint } }, sessionId);
	}

	if (method === 'prompts/list') {
		return rpcResult(id, listMcpPrompts(), sessionId);
	}

	if (method === 'prompts/get') {
		const prompt = getMcpPrompt(payload.params ?? {});
		if (!prompt.ok) return rpcError(id, -32602, prompt.error, 200, undefined, sessionId);
		return rpcResult(id, prompt.result, sessionId);
	}

	if (method === 'resources/list') {
		return rpcResult(id, { resources: MCP_RESOURCES }, sessionId);
	}

	if (method === 'resources/read') {
		const params = payload.params ?? {};
		const uri = typeof params.uri === 'string' ? params.uri : '';
		if (!uri) {
			return rpcError(id, -32602, 'Invalid params: resource uri required', 200, undefined, sessionId);
		}
		const read = await readStudioResource(uri);
		if (!read.ok) {
			return rpcError(id, -32002, read.error, 200, undefined, sessionId);
		}
		return rpcResult(
			id,
			{
				contents: [
					{
						uri,
						mimeType: 'application/json',
						text: read.text
					}
				]
			},
			sessionId
		);
	}

	if (method === 'tools/call') {
		const params = payload.params ?? {};
		const toolName = typeof params.name === 'string' ? params.name : '';
		const toolArgs =
			params.arguments && typeof params.arguments === 'object'
				? (params.arguments as Record<string, unknown>)
				: {};

		if (!toolName) {
			return rpcError(id, -32602, 'Invalid params: tool name required', 200, undefined, sessionId);
		}

		const actionDef = getStudioAction(toolName);
		const requiresIssuedSession =
			toolName === 'studio_codrive_request_scope' ||
			'_approvalPromptId' in toolArgs ||
			'_approvalScopeId' in toolArgs ||
			Boolean(actionDef?.mutates);

		let boundAgentId: string;
		if (incomingSessionId) {
			boundAgentId = incomingSessionId;
		} else {
			if (requiresIssuedSession) {
				return rpcError(
					id,
					-32000,
					'Initialized Mcp-Session-Id required for mutating or approval-bound tool calls; call initialize first',
					200,
					{ code: 'mcp_session_required' }
				);
			}
			boundAgentId = `ocs_mcp_ephem_${randomUUID().slice(0, 12)}`;
		}

		const input = parseMcpToolArguments(actionDef, toolArgs);
		if (!input.ok) return rpcResult(id, input.result, sessionId);
		const { approvalPromptId, approvalScopeId, cleanedArgs } = input;
		const result = await executeStudioAction(toolName, cleanedArgs, {
			signal: [
				'cubi_code_push_preview',
				'studio_codrive_wait_signal',
				'studio_generate_song_acemusic',
				'studio_generate_song_acestep',
				'cubicube_get_domain_order_status'
			].includes(toolName)
				? request.signal
				: undefined,
			approvalPromptId,
			approvalScopeId,
			approvalSource: 'mcp',
			agentId: boundAgentId
		});
		return rpcResult(
			id,
			{
				isError: !result.ok,
				content: [
					{
						type: 'text',
						text: JSON.stringify(result, null, 2)
					}
				],
				structuredContent: result
			},
			sessionId
		);
	}

	return rpcError(id, -32601, `Method not found: ${method}`, 200, undefined, sessionId);
};

export const DELETE: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/mcp', isMcp: true });
	if (blocked) return blocked;
	const rawSessionHeader = request.headers.get('mcp-session-id');
	if (
		rawSessionHeader !== null &&
		(!MCP_SESSION_ID_RE.test(rawSessionHeader) ||
			RESERVED_MCP_SESSION_IDS.has(rawSessionHeader.toLowerCase()))
	) {
		return rpcError(null, -32600, 'Invalid Mcp-Session-Id header', 400);
	}
	if (rawSessionHeader) {
		issuedMcpSessions.delete(rawSessionHeader);
	}
	return new Response(null, {
		status: 204,
		headers: buildBaseHeaders(rawSessionHeader || undefined, {
			allow: 'POST, DELETE'
		})
	});
};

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
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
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

const MCP_PROMPTS = [
	{
		name: 'plan_music_video',
		description:
			'Plan a beat-locked music video project with scenes, visual director preset, and audio/video generation sequence.',
		arguments: [
			{ name: 'concept', description: 'Creative concept or song mood', required: false },
			{ name: 'bpm', description: 'Target tempo in BPM (e.g. 124)', required: false },
			{
				name: 'styleTheme',
				description: 'Director style preset (cyber, noir, goldcel, etc.)',
				required: false
			}
		],
		build: (args: Record<string, string>) =>
			[
				'Inspect active projects (`studio_list_projects`) and local engines (`studio_model_registry`, `studio_list_director_presets`).',
				`Plan a beat-locked music video${args.concept ? ` for "${args.concept}"` : ''}${args.bpm ? ` at ${args.bpm} BPM` : ''}${args.styleTheme ? ` using the "${args.styleTheme}" director preset` : ''}.`,
				'Propose scene breakdowns, keyframe/video generation passes, and audio mastering steps before mutating.'
			].join(' ')
	},
	{
		name: 'master_and_qc',
		description:
			'Render the active timeline or director cut and verify broadcast Master QC (BT.709, EBU R128 loudness, A/V sync).',
		arguments: [
			{ name: 'projectId', description: 'Studio project ID', required: false },
			{ name: 'targetLufs', description: 'Target integrated loudness in LUFS (e.g. -14)', required: false }
		],
		build: (args: Record<string, string>) =>
			[
				`Inspect project state${args.projectId ? ` for ${args.projectId}` : ' via studio_codrive_get_state'}.`,
				'Render the timeline (`studio_render_timeline`) or verify an existing render (`studio_verify_master_pack`)' +
					`${args.targetLufs ? ` targeting ${args.targetLufs} LUFS` : ''}, and report loudness, BT.709 color tags, and SHA-256 receipt.`
			].join(' ')
	},
	{
		name: 'publish_to_cubi',
		description:
			'Validate 10,000-bps splits, probe paired Creator Cubi v2, and prepare a resumable OCME release pipeline.',
		arguments: [
			{ name: 'projectId', description: 'Studio project ID', required: false },
			{ name: 'collectionSlug', description: 'Target Creator Cubi collection slug', required: false }
		],
		build: (args: Record<string, string>) =>
			[
				'First run `studio_cubi_probe` and `studio_cloud_snapshot` to verify Sentinel auth and cloud collections.',
				`Confirm exact 10,000-bps splits via \`studio_allocate_splits\`${args.projectId ? ` for project ${args.projectId}` : ''}.`,
				`Stage publication with \`studio_publish_release_pipeline\`${args.collectionSlug ? ` targeting collection "${args.collectionSlug}"` : ''}, honoring operator approval cards.`
			].join(' ')
	},
	{
		name: 'inspect_cubicube_fleet',
		description:
			'Inspect connected CubiCube full-stack sites, readiness, archetypes, and pending human-approval proposals.',
		arguments: [
			{ name: 'siteUrl', description: 'Optional specific CubiCube origin URL to hydrate', required: false }
		],
		build: (args: Record<string, string>) =>
			[
				'Read `studio://cubicubes/fleet` or call `cubicube_list_fleet` to inspect your hydrated CubiCubes.',
				args.siteUrl
					? `Hydrate ${args.siteUrl} and summarize its stack role, readiness, archetype modules, and any pending proposals.`
					: 'Summarize each site stack role, health readiness, archetype modules, and pending proposal approval links.'
			].join(' ')
	}
] as const;

const MCP_INSTRUCTIONS = [
	`${STUDIO_AGENT_IDENTITY.fullName} (OAEI 2.0, agent ID: ${STUDIO_AGENT_IDENTITY.id}) local-first media production & CubiCube full-stack MCP server.`,
	'Always call `initialize` once and send the returned `Mcp-Session-Id` header on every subsequent request so approval cards and scoped grants stay bound to your agent session.',
	'Use `studio_codrive_get_state` or read `studio://codrive/state` to inspect active station, project, mode, pending approvals, and active scope grants.',
	'Use `studio_search_tools` to discover core and add-on tools (including CubiCube full-stack manager tools when activated).',
	'Respect Human Priority Law: if `wheelHeldByOperator` is true, wait via `studio_codrive_wait_signal` until the operator resumes.',
	'For multi-step workflows, prefer calling `studio_codrive_request_scope` once with an explicit domain/project target. Whenever any call returns `blockedBy: "approval_required"` (or after requesting a scope), immediately block on `studio_codrive_wait_signal({ types: ["APPROVAL_DECIDED", "APPROVAL_SCOPE_UPDATED"], timeoutMs: 120000 })` until the operator approves in Vela (Studio Co-Drive), then auto-retry immediately with the exact same arguments plus `_approvalPromptId` (or approved scope).'
].join(' ');

const MCP_RESOURCES = [
	{
		uri: 'studio://codrive/state',
		name: 'Co-Drive Live State',
		description:
			'Live OAEI 2.0 session snapshot: autonomy mode, wheel lock, active project, telemetry, pending approvals, and choices.',
		mimeType: 'application/json'
	},
	{
		uri: 'studio://codrive/receipts',
		name: 'Co-Drive Receipts',
		description: 'Recent L1/L2/L3 SHA-256 execution receipts recorded by Human Creativity Studio.',
		mimeType: 'application/json'
	},
	{
		uri: 'studio://plugins/skills',
		name: 'Installed Plugins & Copilot Skills',
		description: 'Active external/default add-on packages and their registered Copilot skill instructions.',
		mimeType: 'application/json'
	},
	{
		uri: 'studio://cubicubes/fleet',
		name: 'CubiCube Fleet Snapshot',
		description:
			'Current status of the CubiCube Full-Stack Manager add-on and hydrated CubiCube fleet (when activated).',
		mimeType: 'application/json'
	}
] as const;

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
					tools: { listChanged: true },
					resources: { subscribe: false, listChanged: false },
					prompts: { listChanged: false }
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
		return rpcResult(
			id,
			{
				prompts: MCP_PROMPTS.map((p) => ({
					name: p.name,
					description: p.description,
					arguments: p.arguments
				}))
			},
			sessionId
		);
	}

	if (method === 'prompts/get') {
		const params = payload.params ?? {};
		const promptName = typeof params.name === 'string' ? params.name.trim() : '';
		if (!promptName) {
			return rpcError(id, -32602, 'Invalid params: prompt name required', 200, undefined, sessionId);
		}
		const found = MCP_PROMPTS.find((p) => p.name === promptName);
		if (!found) {
			return rpcError(id, -32602, `Unknown prompt: ${promptName}`, 200, undefined, sessionId);
		}
		const rawPromptArgs =
			params.arguments && typeof params.arguments === 'object'
				? (params.arguments as Record<string, unknown>)
				: {};
		const stringArgs: Record<string, string> = {};
		for (const [k, v] of Object.entries(rawPromptArgs)) {
			if (typeof v === 'string' && v.trim()) {
				stringArgs[k] = v.trim();
			} else if (typeof v === 'number' || typeof v === 'boolean') {
				stringArgs[k] = String(v);
			}
		}
		return rpcResult(
			id,
			{
				description: found.description,
				messages: [
					{
						role: 'user',
						content: {
							type: 'text',
							text: found.build(stringArgs)
						}
					}
				]
			},
			sessionId
		);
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
		const approvalPromptId =
			typeof toolArgs._approvalPromptId === 'string' ? toolArgs._approvalPromptId : undefined;
		const approvalScopeId =
			typeof toolArgs._approvalScopeId === 'string' ? toolArgs._approvalScopeId : undefined;
		const cleanedArgs = { ...toolArgs };
		delete cleanedArgs._approvalPromptId;
		delete cleanedArgs._approvalScopeId;

		if (!toolName) {
			return rpcError(id, -32602, 'Invalid params: tool name required', 200, undefined, sessionId);
		}

		const actionDef = getStudioAction(toolName);
		const requiresIssuedSession =
			toolName === 'studio_codrive_request_scope' ||
			Boolean(approvalPromptId) ||
			Boolean(approvalScopeId) ||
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

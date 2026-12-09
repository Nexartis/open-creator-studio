// SPDX-License-Identifier: MIT
// Streamable HTTP MCP Endpoint (Protocol 2025-06-18) for Open Creator Studio.
// Handles `initialize` (with instructions + tool fingerprint), `notifications/initialized` (HTTP 202),
// `ping`, `tools/list`, `tools/call`, `resources/list`, and `resources/read`.

import { randomUUID } from 'node:crypto';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	computeStudioToolSurfaceFingerprint,
	executeStudioAction,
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
import { STUDIO_VERSION } from '$lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';

const MCP_INSTRUCTIONS = [
	'Open Creator Studio (OAEI 2.0) local-first media production & CubiCube full-stack MCP server.',
	'Use `studio_codrive_get_state` or read `studio://codrive/state` to inspect active station, project, mode, and approvals.',
	'Use `studio_search_tools` to discover core and add-on tools (including CubiCube full-stack manager tools when activated).',
	'Respect Human Priority Law: if `wheelHeldByOperator` is true, wait via `studio_codrive_wait_signal` until the operator resumes.',
	'When a mutating tool returns `blockedBy: "approval_required"`, wait for operator approval in Studio Co-Drive and retry the exact same arguments with `_approvalPromptId`.'
].join(' ');

const MCP_RESOURCES = [
	{
		uri: 'studio://codrive/state',
		name: 'Co-Drive Live State',
		description: 'Live OAEI 2.0 session snapshot: autonomy mode, wheel lock, active project, telemetry, pending approvals, and choices.',
		mimeType: 'application/json'
	},
	{
		uri: 'studio://codrive/receipts',
		name: 'Co-Drive Receipts',
		description: 'Recent L1/L2/L3 SHA-256 execution receipts recorded by Open Creator Studio.',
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
		description: 'Current status of the CubiCube Full-Stack Manager add-on and hydrated CubiCube fleet (when activated).',
		mimeType: 'application/json'
	}
] as const;

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

function rpcResult(id: string | number | null, result: unknown, sessionId?: string) {
	const headers: Record<string, string> = {
		'mcp-protocol-version': MCP_PROTOCOL_VERSION
	};
	if (sessionId) headers['mcp-session-id'] = sessionId;
	return json({ jsonrpc: '2.0', id, result }, { headers });
}

function rpcError(
	id: string | number | null,
	code: number,
	message: string,
	status = 200,
	data?: unknown
) {
	return json(
		{
			jsonrpc: '2.0',
			id,
			error: data !== undefined ? { code, message, data } : { code, message }
		},
		{
			status,
			headers: { 'mcp-protocol-version': MCP_PROTOCOL_VERSION }
		}
	);
}

async function readStudioResource(uri: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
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
				listRes.ok
					? listRes.data
					: { active: false, message: listRes.error ?? 'cubicube_addon_not_active' },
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
	await ensurePluginsBootstrapped();
	return json(
		{
			ok: true,
			name: 'open-creator-studio',
			version: STUDIO_VERSION,
			license: 'MIT',
			transport: 'streamable-http',
			protocolVersion: MCP_PROTOCOL_VERSION,
			tools: listMcpToolDefinitions().map((t) => t.name),
			resources: MCP_RESOURCES.map((r) => r.uri)
		},
		{
			headers: { 'mcp-protocol-version': MCP_PROTOCOL_VERSION }
		}
	);
};

export const POST: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/mcp', isMcp: true });
	if (blocked) return blocked;
	await ensurePluginsBootstrapped();
	let payload: JsonRpcRequest;
	try {
		payload = (await request.json()) as JsonRpcRequest;
	} catch {
		return rpcError(null, -32700, 'Parse error: invalid JSON', 400);
	}

	if (!payload || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
		return rpcError(payload?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request', 400);
	}

	const method = payload.method;
	const id = payload.id ?? null;
	const sessionId = request.headers.get('mcp-session-id') || `ocs_mcp_${randomUUID().slice(0, 12)}`;

	// Notification: MUST return 202 Accepted with empty body per Streamable HTTP 2025-06-18
	if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
		return new Response(null, {
			status: 202,
			headers: {
				'mcp-protocol-version': MCP_PROTOCOL_VERSION,
				'mcp-session-id': sessionId
			}
		});
	}

	if (method === 'initialize') {
		const fingerprint = computeStudioToolSurfaceFingerprint();
		return rpcResult(
			id,
			{
				protocolVersion: MCP_PROTOCOL_VERSION,
				capabilities: {
					tools: { listChanged: true },
					resources: { subscribe: false, listChanged: false }
				},
				instructions: MCP_INSTRUCTIONS,
				serverInfo: {
					name: 'open-creator-studio',
					version: STUDIO_VERSION,
					toolSurfaceFingerprint: fingerprint
				}
			},
			sessionId
		);
	}

	if (method === 'ping') {
		return rpcResult(id, {}, sessionId);
	}

	if (method === 'tools/list') {
		const tools = listMcpToolDefinitions();
		const fingerprint = computeStudioToolSurfaceFingerprint(tools);
		return rpcResult(id, { tools, _meta: { fingerprint } }, sessionId);
	}

	if (method === 'resources/list') {
		return rpcResult(id, { resources: MCP_RESOURCES }, sessionId);
	}

	if (method === 'resources/read') {
		const params = payload.params ?? {};
		const uri = typeof params.uri === 'string' ? params.uri : '';
		if (!uri) {
			return rpcError(id, -32602, 'Invalid params: resource uri required');
		}
		const read = await readStudioResource(uri);
		if (!read.ok) {
			return rpcError(id, -32002, read.error);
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
		const cleanedArgs = { ...toolArgs };
		delete cleanedArgs._approvalPromptId;

		if (!toolName) {
			return rpcError(id, -32602, 'Invalid params: tool name required');
		}

		const result = await executeStudioAction(toolName, cleanedArgs, {
			approvalPromptId,
			approvalSource: 'mcp',
			agentId: sessionId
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

	return rpcError(id, -32601, `Method not found: ${method}`);
};

export const DELETE: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/mcp', isMcp: true });
	if (blocked) return blocked;
	return new Response(null, {
		status: 204,
		headers: { 'mcp-protocol-version': MCP_PROTOCOL_VERSION }
	});
};

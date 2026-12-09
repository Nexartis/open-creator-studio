// SPDX-License-Identifier: MIT
// Streamable HTTP MCP Endpoint (Protocol 2025-06-18) for Open Creator Studio.
// Handles `initialize`, `notifications/initialized` (HTTP 202), `ping`, `tools/list`, and `tools/call`.

import { randomUUID } from 'node:crypto';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	computeStudioToolSurfaceFingerprint,
	executeStudioAction,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';
import { STUDIO_VERSION } from '$lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';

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
			tools: listMcpToolDefinitions().map((t) => t.name)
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
					tools: { listChanged: true }
				},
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
			approvalSource: 'mcp'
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

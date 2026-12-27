// SPDX-License-Identifier: MIT
// OAEI / MCP 2025-06-18 Discovery Manifest for Open Creator Studio (Loopback-Guarded).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	computeStudioToolSurfaceFingerprint,
	listMcpToolDefinitions,
	STUDIO_MCP_TOOL_CAPABILITIES
} from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';
import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
import { STUDIO_VERSION } from '$lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/.well-known/mcp.json', isMcp: true });
	if (blocked) return blocked;
	await ensurePluginsBootstrapped();

	const origin = url.origin.replace(/\/+$/, '');
	const tools = listMcpToolDefinitions();
	const fingerprint = computeStudioToolSurfaceFingerprint(tools);
	const humanInTheLoop = {
		riskContract: 'agentic-ui-contract/v1',
		contract: 'oaei-codrive/v1',
		humanPriorityLaw: true,
		toolFingerprintSpec: 'ozzydev-tool-fingerprint/v1',
		toolSurfaceFingerprint: fingerprint
	};

	return json(
		{
			schema: 'oaei-mcp-discovery/v1',
			schemaVersion: '1.0',
			name: STUDIO_AGENT_IDENTITY.mcpServerName,
			serverName: STUDIO_AGENT_IDENTITY.mcpServerName,
			agentId: STUDIO_AGENT_IDENTITY.id,
			agentDisplayName: STUDIO_AGENT_IDENTITY.displayName,
			legacyAgentIds: [...STUDIO_AGENT_IDENTITY.legacyAgentIds],
			version: STUDIO_VERSION,
			license: 'MIT',
			protocolVersion: MCP_PROTOCOL_VERSION,
			transport: 'streamable-http',
			transports: ['streamable-http', 'stdio'],
			endpoint: `${origin}/api/mcp`,
			auth: {
				mode: 'loopback-host-and-origin',
				loopbackOnly: true
			},
			capabilities: {
				tools: STUDIO_MCP_TOOL_CAPABILITIES,
				resources: true,
				prompts: true,
				humanInTheLoop
			},
			humanInTheLoop,
			toolCount: tools.length
		},
		{
			headers: {
				'mcp-protocol-version': MCP_PROTOCOL_VERSION,
				'cache-control': 'no-store'
			}
		}
	);
};

export const OPTIONS: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/.well-known/mcp.json', isMcp: true });
	if (blocked) return blocked;
	const origin = request.headers.get('origin');
	const headers: Record<string, string> = {
		'mcp-protocol-version': MCP_PROTOCOL_VERSION,
		allow: 'GET, OPTIONS',
		'access-control-allow-methods': 'GET, OPTIONS',
		'access-control-allow-headers': 'Content-Type, Mcp-Protocol-Version',
		'access-control-expose-headers': 'Mcp-Protocol-Version'
	};
	if (origin) {
		headers['access-control-allow-origin'] = origin;
		headers.vary = 'Origin';
	}
	return new Response(null, { status: 204, headers });
};

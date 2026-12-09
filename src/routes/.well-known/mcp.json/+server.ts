// SPDX-License-Identifier: MIT
// OAEI / MCP 2025-06-18 Discovery Manifest for Open Creator Studio (Loopback-Guarded).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	computeStudioToolSurfaceFingerprint,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';
import { STUDIO_VERSION } from '$lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/.well-known/mcp.json', isMcp: true });
	if (blocked) return blocked;
	await ensurePluginsBootstrapped();

	const origin = url.origin.replace(/\/+$/, '');
	const tools = listMcpToolDefinitions();
	const fingerprint = computeStudioToolSurfaceFingerprint(tools);

	return json(
		{
			schema: 'oaei-mcp-discovery/v1',
			name: 'open-creator-studio',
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
				tools: { listChanged: true },
				humanInTheLoop: {
					contract: 'oaei-codrive/v1',
					humanPriorityLaw: true,
					toolSurfaceFingerprint: fingerprint
				}
			},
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

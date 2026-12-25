// SPDX-License-Identifier: MIT
// OAEI / OCME Agent Card Discovery Endpoint for Open Creator Studio (Loopback-Guarded).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	computeStudioToolSurfaceFingerprint,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';
import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
import { STUDIO_VERSION } from '$lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, {
		pathname: '/.well-known/agent-card.json',
		isMcp: true
	});
	if (blocked) return blocked;
	await ensurePluginsBootstrapped();

	const origin = url.origin.replace(/\/+$/, '');
	const tools = listMcpToolDefinitions();
	const fingerprint = computeStudioToolSurfaceFingerprint(tools);

	return json(
		{
			schema: 'https://ocmeregistry.com/schemas/agent-card/v1',
			name: STUDIO_AGENT_IDENTITY.fullName,
			agentId: STUDIO_AGENT_IDENTITY.id,
			agentDisplayName: STUDIO_AGENT_IDENTITY.displayName,
			legacyAgentIds: [...STUDIO_AGENT_IDENTITY.legacyAgentIds],
			role: STUDIO_AGENT_IDENTITY.role,
			serverName: STUDIO_AGENT_IDENTITY.mcpServerName,
			version: STUDIO_VERSION,
			license: 'MIT',
			url: origin,
			description:
				'Local-first MIT desktop media studio for AI music/video production, broadcast mastering, 10,000-bps OCME split sheets, and CubiCube full-stack publishing.',
			mcp: {
				endpoint: `${origin}/api/mcp`,
				discoveryUrl: `${origin}/.well-known/mcp.json`,
				llmsTxtUrl: `${origin}/llms.txt`,
				protocolVersion: MCP_PROTOCOL_VERSION,
				transports: ['streamable-http', 'stdio'],
				capabilities: {
					tools: true,
					resources: true,
					prompts: true
				},
				toolCount: tools.length,
				toolFingerprintSpec: 'ozzydev-tool-fingerprint/v1',
				toolSurfaceFingerprint: fingerprint
			},
			webmcp: {
				enabled: true,
				namespace: 'navigator.modelContext',
				backingEndpoint: `${origin}/api/mcp`,
				antiSelfApprovalGuard: true,
				curatedToolSurface: true
			},
			codrive: {
				agentId: STUDIO_AGENT_IDENTITY.id,
				displayName: STUDIO_AGENT_IDENTITY.displayName,
				contract: 'oaei-codrive/v1',
				riskContract: 'agentic-ui-contract/v1',
				doorRoutingContract: 'approval-door-routing/v1',
				humanPriorityLaw: true,
				modes: ['observe', 'codrive', 'autopilot'],
				approvalPolicy: 'single-use-argument-bound-human-confirm'
			},
			ocme: {
				gatewayContract: 'ric-gateway-v4.2',
				remixCatalogSchema: 'ocme-remix-catalog-v1',
				remixPolicyVersion: 'ocme-license-v1',
				splitTotalBasisPoints: 10_000,
				resumableReceiptSchema: 'ho-resumable/v1'
			},
			studioArsenal: {
				toolCount: tools.length,
				otioInterchange: true,
				pluginRegistries: 7,
				engines: [
					'ffmpeg-bt709-ebu-r128',
					'stable-diffusion.cpp',
					'ace-step-1.5',
					'kokoro-82m',
					'qwen3-tts-1.7b',
					'flashsr-48k',
					'tangoflux-515m',
					'dia-1.6b',
					'vulkan-libplacebo-glsl'
				]
			}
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
	const blocked = guardLoopbackRequest(request, {
		pathname: '/.well-known/agent-card.json',
		isMcp: true
	});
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

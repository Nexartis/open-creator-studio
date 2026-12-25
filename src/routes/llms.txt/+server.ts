// SPDX-License-Identifier: MIT
// Machine-Readable Agent Discovery Guide (/llms.txt) for Open Creator Studio (Loopback-Guarded).

import type { RequestHandler } from './$types';
import {
	computeStudioToolSurfaceFingerprint,
	listAllStudioActions,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';
import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
import { STUDIO_VERSION } from '$lib/server/version';

const MCP_PROTOCOL_VERSION = '2025-06-18';

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/llms.txt', isMcp: true });
	if (blocked) return blocked;
	await ensurePluginsBootstrapped();

	const origin = url.origin.replace(/\/+$/, '');
	const mcpTools = listMcpToolDefinitions();
	const fingerprint = computeStudioToolSurfaceFingerprint(mcpTools);
	const actions = [...listAllStudioActions()].sort((a, b) => a.name.localeCompare(b.name));

	const byCategory = new Map<string, string[]>();
	for (const action of actions) {
		const cat = action.category || 'general';
		const list = byCategory.get(cat) ?? [];
		list.push(action.name);
		byCategory.set(cat, list);
	}

	const groupLines = [...byCategory.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([category, names]) => `- ${category} (${names.length}): ${names.join(', ')}`);

	const body = [
		`# ${STUDIO_AGENT_IDENTITY.fullName} (v${STUDIO_VERSION})`,
		'',
		`> Local-first MIT desktop media production studio with ${STUDIO_AGENT_IDENTITY.displayName} (agent ID: \`${STUDIO_AGENT_IDENTITY.id}\`, OAEI 2.0 Co-Drive), MCP 2025-06-18, WebMCP, OCME RIC Gateway v4.2, and CubiCube full-stack management.`,
		'',
		'## Discovery & Endpoints',
		`- MCP Streamable HTTP Endpoint: ${origin}/api/mcp (POST JSON-RPC 2.0, DELETE session, OPTIONS preflight; GET returns 405)`,
		`- MCP Discovery Manifest: ${origin}/.well-known/mcp.json`,
		`- Agent Card: ${origin}/.well-known/agent-card.json`,
		`- Stdio MCP Server: mcp/server.ts (auto-forwards to running loopback daemon at ${origin}/api/mcp)`,
		`- Browser WebMCP: navigator.modelContext (curated read-only & approval-gated surface)`,
		'',
		'## MCP Protocol & Transports',
		`- Protocol Version: ${MCP_PROTOCOL_VERSION}`,
		`- Transports: streamable-http, stdio`,
		`- Tool Surface Fingerprint (${fingerprint.spec}): ${fingerprint.surfaceSha256} (${fingerprint.toolCount} tools)`,
		`- Resources: studio://codrive/state, studio://codrive/receipts, studio://plugins/skills, studio://cubicubes/fleet`,
		`- Prompts: plan_music_video, master_and_qc, publish_to_cubi, inspect_cubicube_fleet`,
		'',
		'## Co-Drive Safety & Human Priority Law',
		'- Loopback-only host and origin enforcement protects local Studio endpoints from DNS rebinding and CSRF.',
		'- Human Priority Law: when `wheelHeldByOperator` is true, agents must yield and wait via `studio_codrive_wait_signal`.',
		'- Observe Mode is strictly read-only; Co-Drive pauses mutating actions for single-use argument-bound operator approval (`_approvalPromptId`).',
		'- Self-approval and proposal-commit tools (`decide_approval`, `*_commit_proposal`, `*_approve_proposal`) are strictly forbidden on MCP and WebMCP surfaces.',
		'',
		`## Live Tool Groups (${mcpTools.length} total)`,
		...groupLines,
		''
	].join('\n');

	return new Response(body, {
		status: 200,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'mcp-protocol-version': MCP_PROTOCOL_VERSION,
			'cache-control': 'no-store'
		}
	});
};

export const OPTIONS: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/llms.txt', isMcp: true });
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

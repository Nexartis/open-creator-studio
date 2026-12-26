// SPDX-License-Identifier: MIT
// 1-Click External MCP Auto-Connector detection and consent-gated config installation endpoint.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAgentOsConsentStore } from '$lib/server/agent-os/hub';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	assertValidStudioMcpEndpoint,
	installExternalConnector,
	listExternalConnectors,
	resolveStudioMcpEndpoint,
	uninstallExternalConnector,
	type ExternalConnectorId
} from '$lib/server/agent-os/agent-connectors';

const VALID_CONNECTORS = new Set<ExternalConnectorId>([
	'claude-desktop',
	'claude-code',
	'gemini-cli',
	'codex-cli',
	'cursor',
	'antigravity',
	'windsurf',
	'vscode',
	'opencode',
	'pi'
]);

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/connectors' });
	if (blocked) return blocked;
	let endpointUrl: string;
	try {
		endpointUrl = resolveStudioMcpEndpoint(`http://${url.host}`);
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : 'invalid_mcp_endpoint_url' },
			{ status: 400 }
		);
	}
	return json({
		ok: true,
		endpointUrl,
		connectors: listExternalConnectors({ endpointUrl })
	});
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/local/agent-os/connectors' });
	if (blocked) return blocked;
	const { request, url } = event;
	const consent = getAgentOsConsentStore();
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	const id = typeof body.connectorId === 'string' ? (body.connectorId as ExternalConnectorId) : null;
	if (!id || !VALID_CONNECTORS.has(id)) {
		return json({ ok: false, error: 'invalid_connector_id' }, { status: 400 });
	}

	const action = body.action === 'uninstall' ? 'uninstall' : 'install';
	if (!consent.isGranted('external_mcp_register')) {
		return json(
			{
				ok: false,
				error: 'consent_required:external_mcp_register',
				requiresConsent: 'external_mcp_register'
			},
			{ status: 403 }
		);
	}

	let endpointUrl: string;
	try {
		endpointUrl =
			typeof body.endpointUrl === 'string' && body.endpointUrl.trim()
				? assertValidStudioMcpEndpoint(body.endpointUrl)
				: resolveStudioMcpEndpoint(`http://${url.host}`);
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : 'invalid_mcp_endpoint_url' },
			{ status: 400 }
		);
	}

	const result =
		action === 'uninstall'
			? uninstallExternalConnector(id)
			: installExternalConnector(id, { endpointUrl });

	return json(
		{
			...result,
			connectors: listExternalConnectors({ endpointUrl })
		},
		{ status: result.ok ? 200 : 400 }
	);
};

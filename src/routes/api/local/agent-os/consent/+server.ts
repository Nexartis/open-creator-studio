// SPDX-License-Identifier: MIT
// Explicit capability consent management for Agent OS (`os_agent_acp`, `external_mcp_register`,
// `live_telemetry_spotlight`, `safe_local_writes`).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAgentOsConsentStore } from '$lib/server/agent-os/hub';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	ALL_CONSENT_CAPABILITIES,
	type ConsentCapability
} from '@open-creator-studio/agent-os/types';

const VALID_CAPS = new Set<string>(ALL_CONSENT_CAPABILITIES);

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/consent' });
	if (blocked) return blocked;
	const store = getAgentOsConsentStore();
	return json({ ok: true, consent: store.getState() });
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/local/agent-os/consent' });
	if (blocked) return blocked;
	const { request } = event;
	const store = getAgentOsConsentStore();
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	if (body.revokeAll === true) {
		return json({ ok: true, consent: store.revokeAll('operator') });
	}

	const capability = typeof body.capability === 'string' ? body.capability : '';
	if (!VALID_CAPS.has(capability)) {
		return json({ ok: false, error: 'invalid_consent_capability' }, { status: 400 });
	}
	if (typeof body.granted !== 'boolean') {
		return json({ ok: false, error: 'granted_boolean_required' }, { status: 400 });
	}

	const entry = store.setConsent(capability as ConsentCapability, body.granted, 'operator');
	return json({ ok: true, entry, consent: store.getState() });
};

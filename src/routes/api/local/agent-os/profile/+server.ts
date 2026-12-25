// SPDX-License-Identifier: MIT
// Agent Collaboration Profile endpoint (`GET` / `PUT /api/local/agent-os/profile`).
// PUT is strictly guarded by `guardOperatorControlRequest` (operator nonce required).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	getAgentBackendStatus,
	isAgentProviderId,
	saveAgentBackendConfig
} from '$lib/server/agent-os/agent-backend';
import { getAgentOsHub } from '$lib/server/agent-os/hub';
import {
	loadCollabProfile,
	OCS_PERSONA_PRESETS,
	saveCollabProfile
} from '$lib/server/collab-profile-store';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import { redactSnapshotForClient } from '@open-creator-studio/agent-os/session-hub';

const NO_STORE = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/profile' });
	if (blocked) return blocked;

	return json(
		{
			ok: true,
			profile: loadCollabProfile(),
			presets: OCS_PERSONA_PRESETS,
			backend: getAgentBackendStatus()
		},
		{ headers: NO_STORE }
	);
};

export const PUT: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, {
		pathname: '/api/local/agent-os/profile',
		enforceInTest: true
	});
	if (blocked) return blocked;

	let body: Record<string, unknown>;
	try {
		body = (await event.request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400, headers: NO_STORE });
	}

	const rawProfile =
		body.profile && typeof body.profile === 'object' && !Array.isArray(body.profile)
			? (body.profile as Record<string, unknown>)
			: body;

	const saved = saveCollabProfile(rawProfile);
	if (!saved.ok) {
		return json({ ok: false, error: saved.error }, { status: 400, headers: NO_STORE });
	}

	// Optionally synchronize BYOK/local provider & model routing if harness_id matches a known provider
	if (isAgentProviderId(saved.profile.harness_id)) {
		try {
			saveAgentBackendConfig({
				provider: saved.profile.harness_id,
				model: saved.profile.model_id !== 'default' ? saved.profile.model_id : undefined
			});
		} catch {
			// Preserve saved profile even if optional backend update is rejected (e.g. missing gateway profile)
		}
	}

	return json(
		{
			ok: true,
			profile: saved.profile,
			presets: OCS_PERSONA_PRESETS,
			backend: getAgentBackendStatus(),
			snapshot: redactSnapshotForClient(getAgentOsHub().getSnapshot())
		},
		{ headers: NO_STORE }
	);
};

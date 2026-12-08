// SPDX-License-Identifier: MIT
// BYOK Provider, loopback-only Ollama, and OS agent harness status/configuration endpoint.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	clearProviderApiKey,
	getAgentBackendStatus,
	saveAgentBackendConfig,
	saveProviderApiKey,
	type AgentProviderId
} from '$lib/server/agent-os/agent-backend';
import { probeOsAgentHarnesses } from '$lib/server/agent-os/omarchy-bridge';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';

const VALID_PROVIDERS = new Set<AgentProviderId>([
	'local-offline',
	'ollama',
	'openrouter',
	'anthropic',
	'openai',
	'gemini'
]);

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/backend' });
	if (blocked) return blocked;
	return json({
		ok: true,
		backend: getAgentBackendStatus(),
		harnesses: probeOsAgentHarnesses()
	});
};

export const POST: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/backend' });
	if (blocked) return blocked;
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	try {
		const provider =
			typeof body.provider === 'string' && VALID_PROVIDERS.has(body.provider as AgentProviderId)
				? (body.provider as AgentProviderId)
				: undefined;

		if (body.clearApiKey === true && provider) {
			clearProviderApiKey(provider);
		}

		if (typeof body.apiKey === 'string' && body.apiKey.trim() && provider) {
			const stored = saveProviderApiKey(provider, body.apiKey.trim());
			if (!stored.ok) {
				return json({ ok: false, error: stored.error ?? 'keyring_save_failed' }, { status: 400 });
			}
		}

		if (provider || typeof body.model === 'string' || typeof body.ollamaBaseUrl === 'string') {
			saveAgentBackendConfig({
				provider,
				model: typeof body.model === 'string' ? body.model : undefined,
				ollamaBaseUrl: typeof body.ollamaBaseUrl === 'string' ? body.ollamaBaseUrl : undefined
			});
		}

		return json({
			ok: true,
			backend: getAgentBackendStatus()
		});
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : 'backend_config_failed' },
			{ status: 400 }
		);
	}
};

// SPDX-License-Identifier: MIT
// BYOK Provider (12 modes), loopback-only Ollama probe, live connection test,
// and OS agent harness status/configuration endpoint.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	clearProviderApiKey,
	discoverProviderModels,
	getAgentBackendStatus,
	isAgentProviderId,
	loadAgentBackendConfig,
	probeOllamaModels,
	saveAgentBackendConfig,
	saveProviderApiKey,
	testAgentBackendConnection,
	type AgentProviderId
} from '$lib/server/agent-os/agent-backend';
import { probeOsAgentHarnesses } from '$lib/server/agent-os/omarchy-bridge';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/backend' });
	if (blocked) return blocked;
	return json({
		ok: true,
		backend: getAgentBackendStatus(),
		harnesses: probeOsAgentHarnesses()
	});
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/local/agent-os/backend' });
	if (blocked) return blocked;
	const { request } = event;
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	try {
		if (body.provider === 'nexartis-gateway' && (body.apiKey || body.clearApiKey || body.autoDetect)) {
			return json({ ok: false, error: 'The Nexartis gateway requires a server profile.' }, { status: 400 });
		}

		// Probe local loopback Ollama `/api/tags`
		if (body.action === 'probe_ollama') {
			const probe = await probeOllamaModels(
				typeof body.ollamaBaseUrl === 'string' ? body.ollamaBaseUrl : undefined
			);
			return json(probe, { status: 200 });
		}

		// Auto-detect provider from API key and fetch live `/models` catalog
		if (body.action === 'discover_models') {
			const explicitProvider: AgentProviderId | undefined = isAgentProviderId(body.provider)
				? body.provider
				: undefined;
			const discovery = await discoverProviderModels({
				provider: body.autoDetect === true ? undefined : explicitProvider,
				apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
				ollamaBaseUrl: typeof body.ollamaBaseUrl === 'string' ? body.ollamaBaseUrl : undefined
			});
			return json(discovery, { status: 200 });
		}

		// Live connection & latency test
		if (body.action === 'test') {
			const current = loadAgentBackendConfig();
			const provider: AgentProviderId = isAgentProviderId(body.provider)
				? body.provider
				: current.provider;
			const model =
				typeof body.model === 'string' && body.model.trim() ? body.model.trim() : current.model;
			const ollamaBaseUrl =
				typeof body.ollamaBaseUrl === 'string' && body.ollamaBaseUrl.trim()
					? body.ollamaBaseUrl.trim()
					: current.ollamaBaseUrl;
			const testResult = await testAgentBackendConnection({
				config: {
					provider,
					model,
					ollamaBaseUrl,
					updatedAt: current.updatedAt
				}
			});
			return json(testResult, { status: 200 });
		}

		const provider: AgentProviderId | undefined = isAgentProviderId(body.provider)
			? body.provider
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

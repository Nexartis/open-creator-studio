// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as net from '$lib/server/net-guard';
import { gatewayModel, gatewayRequest } from '$lib/server/agent-os/gateway';
import {
	runAgenticCoDriveTurn,
	testAgentBackendConnection,
	discoverProviderModels
} from '$lib/server/agent-os/agent-backend';

const tenant = 'test-tenant',
	model = '@cf/example/fixture',
	protocol = 'gen-ai-sse/v1';
const token = 'synthetic-credential';
const url = 'https://example.test/api/gen-ai/v1';
const config = {
	provider: 'nexartis-gateway' as const,
	model: 'ignored-model',
	ollamaBaseUrl: 'http://127.0.0.1:11434',
	updatedAt: ''
};
const profile = {
	GEN_AI_GATEWAY_URL: url,
	GEN_AI_GATEWAY_MODEL: model,
	GEN_AI_GATEWAY_ID: 'test-gateway',
	GEN_AI_TENANT_ID: tenant,
	GEN_AI_API_TOKEN: token
};
const capabilities = () =>
	Response.json({
		api_version: 'gen-ai-capabilities/v1',
		strict_stream_model: model,
		tenant_id: tenant,
		stream_protocols: [protocol]
	});
function stream(reply = 'Cut on the downbeat.', completed = true, gateway = 'test-gateway') {
	const meta = {
		api_version: 'gen-ai-invoke/v1',
		stream_protocol: protocol,
		invoke_id: 'fake-run',
		outcome: 'completed',
		model,
		gateway_id: gateway,
		actor: { tenant_id: tenant },
		usage: null
	};
	return new Response(
		'data: ' +
			JSON.stringify({ response: reply }) +
			'\r\n\r\ndata: ' +
			JSON.stringify({ meta }) +
			'\n\n' +
			(completed ? 'data: [DONE]\n\n' : ''),
		{ headers: { 'content-type': 'text/event-stream', 'X-Gen-AI-Stream-Protocol': protocol } }
	);
}
beforeEach(() => {
	for (const [name, value] of Object.entries(profile)) vi.stubEnv(name, value);
	vi.spyOn(net, 'assertSafeOutboundUrl').mockImplementation(async (raw) => new URL(raw));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});
it('probes the complete server profile using GET without sending a prompt', async () => {
	const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(capabilities());
	const res = await testAgentBackendConnection({ config, fetchImpl });
	expect(res).toMatchObject({ ok: true, model });
	expect(fetchImpl).toHaveBeenCalledTimes(1);
	expect(fetchImpl).toHaveBeenCalledWith(
		url + '/capabilities',
		expect.objectContaining({ method: 'GET', redirect: 'error', credentials: 'omit', body: undefined })
	);
	expect(net.assertSafeOutboundUrl).toHaveBeenCalledWith(url + '/capabilities', { resolveDns: true });
	expect(JSON.stringify(res)).not.toContain(token);
});
it('sends only the current message and range to the pinned model, then verifies terminal evidence', async () => {
	const fetchImpl = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(capabilities())
		.mockResolvedValueOnce(stream());
	const executeTool = vi.fn();
	const res = await runAgenticCoDriveTurn({
		config,
		fetchImpl,
		prompt: 'When to cut?',
		editorRange: { startSeconds: 3, endSeconds: 7 },
		history: [{ role: 'user', content: 'private history' }],
		systemPrompt: 'private context',
		tools: [],
		apiKeyOverride: 'untrusted-key',
		executeTool
	});
	expect(res).toMatchObject({ ok: true, model, reply: 'Cut on the downbeat.' });
	expect(fetchImpl).toHaveBeenCalledTimes(2);
	const [path, init] = fetchImpl.mock.calls[1];
	expect(path).toBe(url + '/invoke');
	expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + token);
	expect(String(init?.body)).not.toMatch(/private|untrusted|ignored-model/);
	expect(String(init?.body)).toContain('3s to 7s');
	expect(executeTool).not.toHaveBeenCalled();
});
it('blocks invalid profiles, untrusted hosts, key overrides and failed DNS checks before fetch', async () => {
	const fetchImpl = vi.fn<typeof fetch>();
	for (const endpoint of [
		'http://example.test',
		'https://localhost',
		'https://169.254.169.254',
		'https://example.test/path',
		'https://user@example.test',
		'https://example.test/?foo=1'
	]) {
		vi.stubEnv('GEN_AI_GATEWAY_URL', endpoint);
		expect(gatewayModel()).toBeUndefined();
	}
	vi.stubEnv('GEN_AI_GATEWAY_URL', url);
	vi.stubEnv('GEN_AI_TENANT_ID', undefined);
	expect((await gatewayRequest({ fetchImpl })).ok).toBe(false);
	vi.stubEnv('GEN_AI_TENANT_ID', tenant);
	expect(
		(await discoverProviderModels({ provider: 'nexartis-gateway', apiKey: 'untrusted', fetchImpl })).ok
	).toBe(false);
	vi.mocked(net.assertSafeOutboundUrl).mockRejectedValueOnce(Error(token));
	expect((await gatewayRequest({ fetchImpl })).ok).toBe(false);
	expect(fetchImpl).not.toHaveBeenCalled();
});
it('fails closed on redirects, oversized bodies, partial streams, mismatched metadata and reflected secrets', async () => {
	for (const response of [
		new Response(token, { status: 302 }),
		new Response(' ', {
			headers: {
				'content-length': '2000000',
				'content-type': 'text/event-stream',
				'X-Gen-AI-Stream-Protocol': protocol
			}
		}),
		stream('partial', false),
		stream('wrong', true, 'other'),
		stream(token)
	]) {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(capabilities())
			.mockResolvedValueOnce(response);
		const result = await gatewayRequest({ message: 'test', fetchImpl });
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toMatch(/synthetic-credential|partial|wrong/);
	}
});

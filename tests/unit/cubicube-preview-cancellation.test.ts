// SPDX-License-Identifier: MIT
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import { executeStudioAction, getStudioAction } from '$lib/server/agent-os/studio-actions';
import { cubiCodePushPreview } from '$lib/server/cubicube-workspace-client';
import { forwardStdioCallToDaemon } from '../../mcp/server';
import { POST } from '../../src/routes/api/mcp/+server';

vi.mock('node:dns/promises', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:dns/promises')>()),
	lookup: async () => [{ address: '203.0.113.3', family: 4 }]
}));

const tool = 'cubi_code_push_preview';
const domainId = 'test-domain';
const baseUrl = 'http://127.0.0.1:5185';
const metadata = {
	schema: 'cubi-local-sync/v1',
	controlPlaneUrl: 'https://cubicube.com',
	domainId,
	domainName: 'example.test',
	mode: 'universal_app',
	source: 'active_release',
	releaseId: 'release-1',
	previewId: 'preview-1',
	baseCommitSha: null,
	r2Assets: [],
	lastPulledAt: '2026-01-01T00:00:00.000Z'
};
let workspaceDir: string;
const args = () => ({ workspaceDir, agentToken: 'fixture' });

beforeEach(() => {
	workspaceDir = mkdtempSync(join(tmpdir(), 'ocs-preview-stop-'));
	writeFileSync(join(workspaceDir, '.cubi-sync.json'), JSON.stringify(metadata));
	writeFileSync(join(workspaceDir, 'image.png'), Buffer.from([1, 2, 3]));
	writeFileSync(join(workspaceDir, 'index.html'), '<main>Test</main>');
	const { hub, consent } = resetAgentOsSingletons();
	hub.setMode('autopilot');
	consent.setConsent('safe_local_writes', true);
});

afterEach(() => {
	vi.unstubAllGlobals();
	resetAgentOsSingletons();
	rmSync(workspaceDir, { recursive: true, force: true });
});

function response(method: string) {
	if (method === 'GET')
		return Response.json({ ok: true, domainId, mode: 'universal_app', activeRelease: { id: 'release-1' } });
	if (method === 'HEAD') return new Response(null, { status: 404 });
	if (method === 'PUT') return Response.json({ ok: true });
	return Response.json({
		ok: true,
		domainId,
		mode: 'universal_app',
		baseCommitSha: null,
		previewId: 'prv-new',
		queued: true
	});
}

describe('Preview cancellation', () => {
	it.each(['GET', 'HEAD', 'PUT', 'POST'])(
		'stops on %s even if the transport ignores cancellation',
		async (stage) => {
			const controller = new AbortController();
			const observed: string[] = [];
			const pending = cubiCodePushPreview({
				...args(),
				signal: controller.signal,
				fetchFn: async (_, init) => {
					const method = String(init?.method);
					observed.push(method);
					if (method === stage) {
						controller.abort(new Error('cancelled'));
						expect(init?.signal?.aborted).toBe(true);
					}
					return response(method);
				}
			});
			await expect(pending).rejects.toThrow('cancelled');
			const steps = ['GET', 'HEAD', 'PUT', 'POST'];
			expect(observed).toEqual(steps.slice(0, steps.indexOf(stage) + 1));
			expect(JSON.parse(readFileSync(join(workspaceDir, '.cubi-sync.json'), 'utf8'))).toEqual(metadata);
		}
	);

	it('aborts the in-flight lookup when Agent OS times out and does not resume after a late response', async () => {
		expect(getStudioAction(tool)).toMatchObject({ defaultTimeoutMs: 300_000, maxTimeoutMs: 600_000 });
		const late = Promise.withResolvers<Response>();
		const net = vi.fn<typeof fetch>(async (_, init) =>
			init?.method === 'HEAD' ? late.promise : response(String(init?.method))
		);
		vi.stubGlobal('fetch', net);
		const result = await executeStudioAction(tool, args(), { timeoutMs: 250 });
		expect(result.error).toContain('tool_timeout');
		expect(net.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
		late.resolve(response('HEAD'));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(net.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'HEAD']);
	});

	it('passes stdio cancellation through HTTP MCP into the preview action and prevents local replay', async () => {
		const controller = new AbortController();
		const init = await POST({
			request: new Request(`${baseUrl}/api/mcp`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: baseUrl },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
			})
		} as never);
		const session = init.headers.get('mcp-session-id');
		expect(session).toBeTruthy();
		const net = vi.fn<typeof fetch>(async (_, request) => {
			if (request?.method === 'HEAD') controller.abort(new Error('ECONNRESET'));
			return response(String(request?.method));
		});
		vi.stubGlobal('fetch', net);
		const forwarded = await forwardStdioCallToDaemon(tool, args(), {
			baseUrl,
			signal: controller.signal,
			fetchImpl: async (url, request) => {
				const headers = new Headers(request?.headers);
				headers.set('mcp-session-id', session!);
				return POST({ request: new Request(String(url), { ...request, headers }) } as never);
			}
		});
		expect(net.mock.calls.map(([, request]) => request?.method)).toEqual(['GET', 'HEAD']);
		expect(net.mock.calls[1][1]?.signal?.aborted).toBe(true);
		expect(forwarded).toMatchObject({ forwarded: true, isError: true });
	});

	it('avoids embedded execution after an ambiguous daemon dispatch', async () => {
		for (const fetchImpl of [
			async () => new Response(''),
			async () => {
				throw new Error('ECONNRESET');
			}
		]) {
			const result = await forwardStdioCallToDaemon(tool, args(), { baseUrl, fetchImpl });
			expect(result).toMatchObject({ forwarded: true, isError: true });
		}
	});
});

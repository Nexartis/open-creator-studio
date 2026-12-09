// SPDX-License-Identifier: MIT

import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
	computeStudioToolSurfaceFingerprint,
	executeStudioAction,
	listMcpToolDefinitions
} from '../../src/lib/server/agent-os/studio-actions';
import { POST as mcpPost } from '../../src/routes/api/mcp/+server';
import { GET as wellKnownMcpGet } from '../../src/routes/.well-known/mcp.json/+server';
import { POST as publishCubiPost } from '../../src/routes/api/publish/cubi/+server';
import {
	completeCubiPairingHandoff,
	decryptCubiPairingCiphertext
} from '../../src/lib/server/studio-pairing-client';
import { forwardStdioCallToDaemon, STUDIO_MCP_TOOL_NAMES } from '../../mcp/server';
import { STUDIO_VERSION } from '../../src/lib/server/version';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';

describe('OAEI / Creator Cubi V2 integration clear wins', () => {
	it('emits MCP 2025-06-18 annotations and deterministic ozzydev-tool-fingerprint/v1 on /api/mcp and /.well-known/mcp.json', async () => {
		const tools = listMcpToolDefinitions();
		expect(tools.length).toBeGreaterThanOrEqual(45);

		const healthTool = tools.find((t) => t.name === 'studio_health');
		expect(healthTool?.annotations).toMatchObject({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true
		});

		const publishTool = tools.find((t) => t.name === 'studio_ocme_upload_publish');
		expect(publishTool?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: true,
			openWorldHint: true
		});

		const fp1 = computeStudioToolSurfaceFingerprint(tools);
		const fp2 = computeStudioToolSurfaceFingerprint(tools);
		expect(fp1).toEqual(fp2);
		expect(fp1.spec).toBe('ozzydev-tool-fingerprint/v1');
		expect(fp1.toolCount).toBe(tools.length);
		expect(fp1.surfaceSha256).toMatch(/^[a-f0-9]{64}$/);

		const initReq = new Request('http://127.0.0.1:5185/api/mcp', {
			method: 'POST',
			headers: {
				host: '127.0.0.1:5185',
				'content-type': 'application/json'
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
		});
		const initRes = await mcpPost({ request: initReq } as never);
		const initBody = (await initRes.json()) as {
			result: { serverInfo: { version: string; toolSurfaceFingerprint: { spec: string } } };
		};
		expect(initBody.result.serverInfo.version).toBe(STUDIO_VERSION);
		expect(initBody.result.serverInfo.toolSurfaceFingerprint.spec).toBe('ozzydev-tool-fingerprint/v1');

		const discoveryReq = new Request('http://127.0.0.1:5185/.well-known/mcp.json', {
			headers: { host: '127.0.0.1:5185' }
		});
		const discoveryRes = await wellKnownMcpGet({
			request: discoveryReq,
			url: new URL('http://127.0.0.1:5185/.well-known/mcp.json')
		} as never);
		expect(discoveryRes.status).toBe(200);
		const discoveryBody = (await discoveryRes.json()) as {
			schema: string;
			version: string;
			endpoint: string;
			toolCount: number;
		};
		expect(discoveryBody.schema).toBe('oaei-mcp-discovery/v1');
		expect(discoveryBody.version).toBe(STUDIO_VERSION);
		expect(discoveryBody.endpoint).toBe('http://127.0.0.1:5185/api/mcp');
		expect(discoveryBody.toolCount).toBe(tools.length);
	});

	it('rejects set_visibility without valid 64-char fileHash instead of sending invalid schema to Cubi V2', async () => {
		const req = new Request('http://127.0.0.1:5185/api/publish/cubi', {
			method: 'POST',
			headers: {
				host: '127.0.0.1:5185',
				origin: 'http://127.0.0.1:5185',
				'content-type': 'application/json'
			},
			body: JSON.stringify({
				action: 'set_visibility',
				siteUrl: 'https://creatorcubi.link',
				contentDid: 'did:ocme:test-1',
				visibility: 'public'
			})
		});
		const res = await publishCubiPost({ request: req } as never);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { ok: boolean; error: string };
		expect(body.ok).toBe(false);
		expect(body.error).toContain('fileHash');
	});

	it('fails closed in studio_ocme_upload_publish when 10,000-bps split allocations are invalid', async () => {
		const hub = new AgentOsSessionHub();
		hub.setMode('autopilot');
		const consent = new AgentOsConsentStore();
		consent.setConsent('safe_local_writes', true);

		// First call creates an approval prompt; confirm it, then execute to hit split validation
		const first = await executeStudioAction(
			'studio_ocme_upload_publish',
			{
				projectId: 'proj_test',
				filePath: '/tmp/nonexistent.mp4',
				title: 'Broken Splits Release',
				collectionSlug: 'neon-nights',
				allocations: [
					{
						creatorEmail: 'artist@example.com',
						shares: 6000,
						role: 'primary'
					}
				]
			},
			{ hub, consent }
		);
		expect(first.blockedBy).toBe('approval_required');
		const promptId = first.approvalPrompt?.id;
		expect(promptId).toBeTruthy();
		hub.decideApproval(promptId!, 'approved');

		const second = await executeStudioAction(
			'studio_ocme_upload_publish',
			{
				projectId: 'proj_test',
				filePath: '/tmp/nonexistent.mp4',
				title: 'Broken Splits Release',
				collectionSlug: 'neon-nights',
				allocations: [
					{
						creatorEmail: 'artist@example.com',
						shares: 6000,
						role: 'primary'
					}
				]
			},
			{ hub, consent, approvalPromptId: promptId }
		);
		expect(second.ok).toBe(false);
		expect(second.error).toContain('10000');
	});

	it('decrypts and completes 1-click AEAD pairing handoff and rejects origin mismatches or untrusted origins', async () => {
		const rawKey = randomBytes(32);
		const iv = randomBytes(12);
		const cipher = createCipheriv('aes-256-gcm', rawKey, iv);
		const payload = {
			accessToken: 'sentinel-paired-access',
			refreshToken: 'sentinel-paired-refresh',
			siteOrigin: 'https://creatorcubi.link',
			creatorEmail: 'creator@example.com',
			issuedAt: Date.now()
		};
		const encrypted = Buffer.concat([
			cipher.update(JSON.stringify(payload), 'utf8'),
			cipher.final(),
			cipher.getAuthTag()
		]);
		const keyB64Url = rawKey
			.toString('base64')
			.replace(/\+/g, '-')
			.replace(/\//g, '_')
			.replace(/=+$/g, '');

		const decrypted = decryptCubiPairingCiphertext(
			encrypted.toString('base64'),
			iv.toString('base64'),
			keyB64Url
		);
		expect(decrypted.accessToken).toBe('sentinel-paired-access');
		expect(decrypted.refreshToken).toBe('sentinel-paired-refresh');

		// Untrusted origin rejected before any network call
		const untrustedFetch = vi.fn();
		const untrustedRes = await completeCubiPairingHandoff({
			siteUrl: 'https://evil.example.com',
			pairCode: `pair_${'a'.repeat(48)}`,
			ephemeralKey: keyB64Url,
			fetchImpl: untrustedFetch as unknown as typeof fetch,
			skipProbe: true
		});
		expect(untrustedRes.ok).toBe(false);
		expect(untrustedRes.error).toContain('Untrusted');
		expect(untrustedFetch).not.toHaveBeenCalled();

		// Trusted origin succeeds via mocked exchange
		const okFetch = vi.fn(async () =>
			new Response(
				JSON.stringify({
					ok: true,
					siteOrigin: 'https://creatorcubi.link',
					ciphertextB64: encrypted.toString('base64'),
					ivB64: iv.toString('base64')
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			)
		);
		const okRes = await completeCubiPairingHandoff({
			siteUrl: 'https://creatorcubi.link',
			pairCode: `pair_${'b'.repeat(48)}`,
			ephemeralKey: keyB64Url,
			fetchImpl: okFetch as unknown as typeof fetch,
			skipProbe: true
		});
		expect(okRes.ok).toBe(true);
		expect(okRes.siteUrl).toBe('https://creatorcubi.link');
		expect(okRes.creatorEmail).toBe('creator@example.com');
	});

	it('forwards Stdio MCP calls to running loopback daemon and exposes studio_publish_release_pipeline', async () => {
		expect(STUDIO_MCP_TOOL_NAMES).toContain('studio_publish_release_pipeline');

		const mockFetch = vi.fn(async () =>
			new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 'stdio_1',
					result: {
						isError: false,
						content: [{ type: 'text', text: '{"ok":true,"via":"daemon"}' }]
					}
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			)
		);

		const forwarded = await forwardStdioCallToDaemon(
			'studio_health',
			{},
			{ baseUrl: 'http://127.0.0.1:5185', fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(forwarded.forwarded).toBe(true);
		expect(forwarded.isError).toBe(false);
		expect(forwarded.text).toContain('"via":"daemon"');

		const offline = await forwardStdioCallToDaemon(
			'studio_health',
			{},
			{
				baseUrl: 'http://127.0.0.1:5185',
				fetchImpl: (async () => {
					throw new Error('ECONNREFUSED');
				}) as unknown as typeof fetch
			}
		);
		expect(offline.forwarded).toBe(false);
	});
});

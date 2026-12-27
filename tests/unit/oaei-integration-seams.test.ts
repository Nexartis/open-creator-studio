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
import { forwardStdioCallToDaemon, STUDIO_MCP_SERVER, STUDIO_MCP_TOOL_NAMES } from '../../mcp/server';
import { STUDIO_VERSION } from '../../src/lib/server/version';
import { resolveTimelineHistoryStacks } from '../../src/lib/server/timeline-history';
import { resolveOcmePublishAllocations, validateExplicitOcmeAllocations } from '../../src/lib/studio/split-validation';
import { bindReleaseToCubiCollection, proposeShowrunnerPublish } from '../../src/lib/server/creator-cubi-client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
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
		expect(discoveryBody).toMatchObject({ capabilities: { tools: { listChanged: false } } });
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

		// Timeout on a reachable daemon MUST NOT fall back (prevents double-executing mutating actions)
		const timedOut = await forwardStdioCallToDaemon(
			'studio_publish_release_pipeline',
			{},
			{
				baseUrl: 'http://127.0.0.1:5185',
				fetchImpl: (async () => {
					throw new DOMException('The operation timed out.', 'TimeoutError');
				}) as unknown as typeof fetch
			}
		);
		expect(timedOut.forwarded).toBe(true);
		expect(timedOut.isError).toBe(true);
	});

	it('hardens AEAD pairing against missing siteOrigin, stale timestamps, SSRF IPs, and supports explicit custom domain trust', async () => {
		const seal = (obj: Record<string, unknown>) => {
			const rawKey = randomBytes(32);
			const iv = randomBytes(12);
			const cipher = createCipheriv('aes-256-gcm', rawKey, iv);
			const encrypted = Buffer.concat([
				cipher.update(JSON.stringify(obj), 'utf8'),
				cipher.final(),
				cipher.getAuthTag()
			]);
			const keyB64Url = rawKey
				.toString('base64')
				.replace(/\+/g, '-')
				.replace(/\//g, '_')
				.replace(/=+$/g, '');
			return {
				ciphertextB64: encrypted.toString('base64'),
				ivB64: iv.toString('base64'),
				keyB64Url
			};
		};

		// 1. Missing siteOrigin inside decrypted ciphertext MUST fail closed
		const missingOrigin = seal({ accessToken: 'tok', issuedAt: Date.now() });
		expect(() =>
			decryptCubiPairingCiphertext(missingOrigin.ciphertextB64, missingOrigin.ivB64, missingOrigin.keyB64Url)
		).toThrow(/siteOrigin/i);

		// 2. Stale issuedAt (>5m old) MUST be rejected
		const stale = seal({
			accessToken: 'tok-stale',
			siteOrigin: 'https://creatorcubi.link',
			issuedAt: Date.now() - 10 * 60_000
		});
		const staleRes = await completeCubiPairingHandoff({
			siteUrl: 'https://creatorcubi.link',
			pairCode: `pair_${'c'.repeat(48)}`,
			ephemeralKey: stale.keyB64Url,
			skipProbe: true,
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						ok: true,
						siteOrigin: 'https://creatorcubi.link',
						ciphertextB64: stale.ciphertextB64,
						ivB64: stale.ivB64
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)) as unknown as typeof fetch
		});
		expect(staleRes.ok).toBe(false);
		expect(staleRes.error).toContain('expired');

		// 3. Cloud metadata IP SSRF MUST be blocked (both http:// and https://) even with allowCustomOrigin: true
		const ssrfFetch = vi.fn();
		for (const badOrigin of ['http://169.254.169.254', 'https://169.254.169.254']) {
			const ssrfRes = await completeCubiPairingHandoff({
				siteUrl: badOrigin,
				pairCode: `pair_${'d'.repeat(48)}`,
				ephemeralKey: stale.keyB64Url,
				allowCustomOrigin: true,
				fetchImpl: ssrfFetch as unknown as typeof fetch,
				skipProbe: true
			});
			expect(ssrfRes.ok).toBe(false);
		}
		expect(ssrfFetch).not.toHaveBeenCalled();

		// 4. Operator-approved custom HTTPS domain succeeds when allowCustomOrigin: true
		const customOrigin = 'https://studio-custom.example';
		const customSealed = seal({
			accessToken: 'sentinel-custom-access-token-123456',
			refreshToken: 'sentinel-custom-refresh-token-123456',
			siteOrigin: customOrigin,
			creatorEmail: 'owner@studio-custom.example',
			issuedAt: Date.now()
		});
		const customRes = await completeCubiPairingHandoff({
			siteUrl: customOrigin,
			pairCode: `pair_${'e'.repeat(48)}`,
			ephemeralKey: customSealed.keyB64Url,
			allowCustomOrigin: true,
			skipProbe: true,
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						ok: true,
						siteOrigin: customOrigin,
						ciphertextB64: customSealed.ciphertextB64,
						ivB64: customSealed.ivB64
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)) as unknown as typeof fetch
		});
		expect(customRes.ok).toBe(true);
		expect(customRes.keyringSaved).toBe(true);
		expect(customRes.siteUrl).toBe(customOrigin);

		// 5. Keyring save failure MUST fail closed (never lie keyringSaved: true)
		const shortTokSealed = seal({
			accessToken: 'short',
			siteOrigin: customOrigin,
			issuedAt: Date.now()
		});
		const shortRes = await completeCubiPairingHandoff({
			siteUrl: customOrigin,
			pairCode: `pair_${'f'.repeat(48)}`,
			ephemeralKey: shortTokSealed.keyB64Url,
			allowCustomOrigin: true,
			skipProbe: true,
			fetchImpl: (async () =>
				new Response(
					JSON.stringify({
						ok: true,
						siteOrigin: customOrigin,
						ciphertextB64: shortTokSealed.ciphertextB64,
						ivB64: shortTokSealed.ivB64
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)) as unknown as typeof fetch
		});
		expect(shortRes.ok).toBe(false);
		expect(shortRes.keyringSaved).toBe(false);
	});

	it('replays timeline Undo -> Redo -> Undo -> Redo accurately without getting stuck', () => {
		const t0 = { id: 'tl-1', projectId: 'p1', bpm: 120, fps: 30, width: 1920, height: 1080, targetLufs: -14, videoClips: [], audioClips: [], lastMasterPath: null, updatedAt: 't0' };
		const t1 = { ...t0, bpm: 124, updatedAt: 't1' };
		const t2 = { ...t0, bpm: 128, updatedAt: 't2' };

		// Newest-first event log after: Edit(t0->t1), Edit(t1->t2), Undo(t2->t1), Redo(t1->t2)
		const eventsNewestFirst = [
			{ action: 'redo', entityKind: 'timeline', payload: t2, inverse: t1 },
			{ action: 'undo', entityKind: 'timeline', payload: t1, inverse: t2 },
			{ action: 'update', entityKind: 'timeline', payload: t2, inverse: t1 },
			{ action: 'update', entityKind: 'timeline', payload: t1, inverse: t0 }
		];

		const stacksAfterRedo = resolveTimelineHistoryStacks(eventsNewestFirst);
		expect(stacksAfterRedo.undoStack).toHaveLength(2);
		expect(stacksAfterRedo.undoStack[1].before.bpm).toBe(124);
		expect(stacksAfterRedo.redoStack).toHaveLength(0);

		// Another Undo should pop t2->t1 cleanly and expose t1->t2 on redoStack
		const afterSecondUndo = resolveTimelineHistoryStacks([
			{ action: 'undo', entityKind: 'timeline', payload: t1, inverse: t2 },
			...eventsNewestFirst
		]);
		expect(afterSecondUndo.undoStack).toHaveLength(1);
		expect(afterSecondUndo.undoStack[0].before.bpm).toBe(120);
		expect(afterSecondUndo.redoStack).toHaveLength(1);
		expect(afterSecondUndo.redoStack[0].after.bpm).toBe(128);
	});

	it('advertises _approvalPromptId and tags /api/mcp prompts with source=mcp', async () => {
		const tools = listMcpToolDefinitions();
		const mutTool = tools.find((t) => t.name === 'studio_update_scene');
		const props = (mutTool?.inputSchema.properties ?? {}) as Record<string, unknown>;
		expect(props).toHaveProperty('_approvalPromptId');

		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const consent = new AgentOsConsentStore();
		consent.setConsent('safe_local_writes', true);
		const res = await executeStudioAction(
			'studio_update_scene',
			{
				projectId: 'proj-1',
				sceneId: 'scene-1',
				expectedRevision: 1,
				patch: { title: 'Test' }
			},
			{ hub, consent, approvalSource: 'mcp' }
		);
		expect(res.blockedBy).toBe('approval_required');
		expect(res.approvalPrompt?.source).toBe('mcp');
		expect(res.retryWith?._approvalPromptId).toBe(res.approvalPrompt?.id);
		expect(STUDIO_MCP_TOOL_NAMES.length).toBe(tools.length);
	});

	it('allows verified remix collaborator DIDs when email is redacted while still failing closed without email or DID', () => {
		const okRes = resolveOcmePublishAllocations({
			splitDrafts: [
				{ id: 'c1', label: 'Primary', email: 'lead@example.com', weight: 7000, role: 'primary' },
				{
					id: 'c2',
					label: 'Original Stems Creator',
					email: '',
					did: 'did:webvh:creatorcubi.link:creator:abc123',
					weight: 3000,
					role: 'collaborator'
				}
			]
		});
		expect(okRes.ok).toBe(true);
		if (okRes.ok) {
			expect(okRes.totalBasisPoints).toBe(10_000);
			expect(okRes.allocations[1].creatorDid).toBe('did:webvh:creatorcubi.link:creator:abc123');
		}

		const badRes = validateExplicitOcmeAllocations([
			{ creatorEmail: 'lead@example.com', shares: 7000, role: 'primary' },
			{ creatorEmail: '', creatorName: 'Missing Both', shares: 3000, role: 'collaborator' }
		]);
		expect(badRes.ok).toBe(false);
	});

	it('extracts nested proposal.proposalId in proposeShowrunnerPublish and preserves existing tracks when appending to a collection', async () => {
		const proposalRes = await proposeShowrunnerPublish(
			'https://creatorcubi.link',
			{
				contentDid: 'did:webvh:creatorcubi.link:content:abc',
				siteDid: 'did:webvh:showrunner.example:site:main'
			},
			{
				token: 'sentinel-test-token-123456',
				fetchImpl: (async () =>
					new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: {
								structuredContent: {
									ok: true,
									proposal: {
										proposalId: 'prop_nested_42',
										approvalPath: '/workspace/proposals/prop_nested_42'
									}
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					)) as unknown as typeof fetch
			}
		);
		expect(proposalRes.ok).toBe(true);
		expect(proposalRes.proposalId).toBe('prop_nested_42');
		expect(proposalRes.approvalUrl).toBe('https://creatorcubi.link/workspace/proposals/prop_nested_42');

		let reorderPayload: Record<string, unknown> | null = null;
		const bindRes = await bindReleaseToCubiCollection(
			'https://creatorcubi.link',
			'summer-mix',
			'did:webvh:new-2',
			{
				appendContentDids: ['did:webvh:new-1'],
				token: 'sentinel-test-token-123456',
				fetchImpl: (async (_url: unknown, init?: RequestInit) => {
					const reqBody = JSON.parse(String(init?.body ?? '{}')) as {
						params?: { name?: string; arguments?: Record<string, unknown> };
					};
					if (reqBody.params?.name === 'cubi_list_collections') {
						return new Response(
							JSON.stringify({
								jsonrpc: '2.0',
								id: 1,
								result: {
									structuredContent: {
										collections: [
											{
												id: 'col_1',
												slug: 'summer-mix',
												items: [
													{ contentDid: 'did:webvh:existing-0', discNumber: 2, customTitle: 'Intro Tape' }
												]
											}
										]
									}
								}
							}),
							{ status: 200, headers: { 'content-type': 'application/json' } }
						);
					}
					reorderPayload = reqBody.params?.arguments ?? null;
					return new Response(
						JSON.stringify({ jsonrpc: '2.0', id: 2, result: { structuredContent: { ok: true } } }),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}) as unknown as typeof fetch
			}
		);
		expect(bindRes.ok).toBe(true);
		expect(bindRes.itemCount).toBe(3);
		const items = ((reorderPayload as { items?: Array<Record<string, unknown>> } | null)?.items) ?? [];
		expect(items.map((i) => i.contentDid)).toEqual([
			'did:webvh:existing-0',
			'did:webvh:new-1',
			'did:webvh:new-2'
		]);
		expect(items[0].discNumber).toBe(2);
		expect(items[0].customTitle).toBe('Intro Tape');
	});
});

it('preserves incremental deploy prompts and approval metadata through stdio and rejects misspelled fields', async () => {
	const name = 'cubicube_deploy_stack';
	const client = new Client({ name: 'studio-incremental', version: '1' });
	const [caller, transport] = InMemoryTransport.createLinkedPair();
	const sent: unknown[] = [];
	vi.stubEnv('OPEN_CREATOR_STUDIO_URL', 'http://127.0.0.1:5197');
	vi.stubEnv('OPEN_CREATOR_MCP_FORCE_EMBEDDED', '0');
	vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
		const { method, params } = JSON.parse(String(init.body));
		if (method === 'initialize') {
			return Response.json({}, { headers: { 'mcp-session-id': 'test-stdio-session' } });
		}
		sent.push(params);
		return Response.json({ result: { structuredContent: { ok: true } } });
	});
	const call = (args: Record<string, unknown>) => client.callTool({ name, arguments: args });
	const input = {
		incremental: true,
		domainId: 'qa-domain',
		clientOperationId: crypto.randomUUID(),
		controlPlaneUrl: 'https://cubicube.com'
	};
	try {
		await STUDIO_MCP_SERVER.connect(transport);
		await client.connect(caller);
		for (const meta of [{ _approvalScopeId: 'fixture' }, { _approvalPromptId: 'fixture' }]) {
			const plain = { ...input, ...meta };
			for (const args of [plain, { ...plain, aiPrompt: 'Add a subtitle' }]) {
				expect(await call(args)).toMatchObject({ isError: false, structuredContent: { ok: true } });
				expect(sent.at(-1)).toEqual({ name, arguments: args });
			}
			for (const invalid of [{ ai_prompt: 'Add a subtitle' }, { base_ref: 'prod' }, { coreCubiId: 'core' }]) {
				expect(await call({ ...plain, ...invalid })).toMatchObject({ isError: true });
			}
		}
		expect(await call({ ...input, _approvalScopeId: 1 })).toMatchObject({ isError: true });
		vi.stubEnv('OPEN_CREATOR_MCP_FORCE_EMBEDDED', '1');
		expect(await call(input)).toMatchObject({
			isError: true,
			structuredContent: { blockedBy: 'observe_mode', fallbackMode: 'observe_fail_closed' }
		});
		expect(sent).toHaveLength(4);
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await client.close();
		await STUDIO_MCP_SERVER.close();
	}
});

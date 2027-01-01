// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	callCubiMcpTool,
	detectOcmeMediaType,
	detectOcmeMimeType,
	normalizeCubiOrigin,
	normalizePresignedUploadParts,
	publishContentToOcmeShowrunnerTarget,
	resolveOcmeGatewayUrl,
	uploadAndPublishToOcme
} from '../../src/lib/server/creator-cubi-client';
import { DEFAULT_CUBI_SITE_URL } from '../../src/lib/studio/config';

// Protocol fixtures use opaque byte buffers. Real probe and decode cases live in verified-upload.test.ts.
vi.mock('$lib/server/upload-measurement', async (original) => ({
	...await original<typeof import('$lib/server/upload-measurement')>(),
	probeMediaMetadata: () => ({ durationSeconds: 12, width: 320, height: 240 })
}));

const TEST_SITE_URL = DEFAULT_CUBI_SITE_URL;
const TEST_GATEWAY_URL = resolveOcmeGatewayUrl(TEST_SITE_URL);

const tempDirs: string[] = [];

function createTempMediaRoot(): { root: string; filePath: string } {
	const root = mkdtempSync(join(tmpdir(), 'open-creator-ric-v42-'));
	tempDirs.push(root);
	process.env.OPEN_CREATOR_MEDIA_ROOT = root;
	const filePath = join(root, 'master-release.mp4');
	writeFileSync(filePath, Buffer.from('0123456789abcdef-mock-bt709-master'));
	return { root, filePath };
}

afterEach(() => {
	delete process.env.OPEN_CREATOR_MEDIA_ROOT;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('Creator Cubi v2 & RIC Gateway v4.2 client contract', () => {
	it('maps dev/prod Creator Cubi origins to dev/prod RIC Gateways and detects audio/video MIME types', () => {
		expect(resolveOcmeGatewayUrl('https://dev.creatorcubi.link')).toBe('https://gateway-dev.theric.link');
		expect(resolveOcmeGatewayUrl(DEFAULT_CUBI_SITE_URL)).toBe(TEST_GATEWAY_URL);

		expect(detectOcmeMimeType('song.mp3')).toBe('audio/mpeg');
		expect(detectOcmeMimeType('master.flac')).toBe('audio/flac');
		expect(detectOcmeMimeType('loop.opus')).toBe('audio/opus');
		expect(detectOcmeMediaType(detectOcmeMimeType('song.mp3'))).toBe('audio');
		expect(detectOcmeMediaType(detectOcmeMimeType('video.mp4'))).toBe('video');

		expect(
			normalizePresignedUploadParts(['', { partNumber: 2, url: 'https://r2.test/p2' }], 2)
		).toEqual([
			{ partNumber: 1, url: null },
			{ partNumber: 2, url: 'https://r2.test/p2' }
		]);
	});

	it('completes async HTTP 202 finalize polling (`finalizeJobId` + `pollPath` -> `status: succeeded`) and publishes 10,000-bps splits', async () => {
		const { filePath } = createTempMediaRoot();
		let pollCount = 0;
		let publishBody: Record<string, unknown> | null = null;
		let r2PutHeaders: HeadersInit | undefined;

		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${TEST_GATEWAY_URL}/api/upload/check-duplicate`) {
				return new Response(JSON.stringify({ success: true, data: { isDuplicate: false } }), { status: 200 });
			}
			if (url === `${TEST_GATEWAY_URL}/api/upload/init`) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							uploadId: 'up_v42_async',
							storageKey: 'content/creator/master-release.mp4',
							chunkSize: 16,
							totalChunks: 3,
							completedParts: [{ partNumber: 1, etag: '"already-done-p1"' }],
							presignedUrls: ['', 'https://r2.test/part-2', 'https://r2.test/part-3']
						}
					}),
					{ status: 200 }
				);
			}
			if (url === 'https://r2.test/part-2') {
				r2PutHeaders = init?.headers;
				return new Response(null, { status: 200, headers: { ETag: '"etag-p2"' } });
			}
			if (url === 'https://r2.test/part-3') {
				return new Response(null, { status: 200, headers: { ETag: '"etag-p3"' } });
			}
			if (url === `${TEST_GATEWAY_URL}/api/upload/finalize`) {
				const parsed = JSON.parse(String(init?.body)) as {
					parts: Array<{ partNumber: number; etag: string }>;
				};
				expect(parsed.parts).toEqual([
					{ partNumber: 1, etag: 'already-done-p1' },
					{ partNumber: 2, etag: 'etag-p2' },
					{ partNumber: 3, etag: 'etag-p3' }
				]);
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							status: 'processing',
							finalizeJobId: 'job_42',
							pollPath: '/api/upload/finalize/status?jobId=job_42'
						}
					}),
					{ status: 202 }
				);
			}
			if (url === `${TEST_GATEWAY_URL}/api/upload/finalize/status?jobId=job_42`) {
				pollCount += 1;
				if (pollCount === 1) {
					return new Response(
						JSON.stringify({
							success: true,
							data: { status: 'processing', finalizeJobId: 'job_42' }
						}),
						{ status: 200 }
					);
				}
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							status: 'succeeded',
							finalizeJobId: 'job_42',
							result: {
								draftId: 'content:draft-42',
								contentDid: 'content:draft-42',
								mediaDid: 'media:draft-42',
								storageKey: 'content/creator/master-release.mp4',
								status: 'draft'
							}
						}
					}),
					{ status: 200 }
				);
			}
			if (url === `${TEST_GATEWAY_URL}/api/content/${encodeURIComponent('content:draft-42')}/publish`) {
				publishBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							contentDid: 'did:webvh:ocmeregistry.com:content:42',
							mediaDid: 'did:webvh:ocmeregistry.com:media:42',
							splitSheetDid: 'did:webvh:ocmeregistry.com:splitsheet:42',
							pendingInvites: 1,
							invitationsSent: 1,
							pendingCollaboratorEmails: ['guest@example.com']
						}
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: TEST_SITE_URL,
			localFilePath: filePath,
			title: 'Async V42 Master',
			allocations: [
				{ creatorEmail: 'lead@example.com', percentage: 66.67, basisPoints: 6667, role: 'primary' },
				{ creatorEmail: 'guest@example.com', percentage: 33.33, basisPoints: 3333, role: 'collaborator' }
			],
			attachRenditions: false,
			token: 'test-sentinel-jwt-token',
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(res.ok).toBe(true);
		expect(pollCount).toBe(2);
		expect(r2PutHeaders).toBeUndefined();
		expect(res.contentDid).toBe('did:webvh:ocmeregistry.com:content:42');
		expect(res.splitSheetDid).toBe('did:webvh:ocmeregistry.com:splitsheet:42');
		expect(publishBody).toMatchObject({
			mediaType: 'video',
			surfaceClass: 'personal_upload',
			splitSheet: {
				shareScale: 10000,
				allocations: [
					{ creatorEmail: 'lead@example.com', percentage: 66.67, shares: 6667, role: 'primary' },
					{ creatorEmail: 'guest@example.com', percentage: 33.33, shares: 3333, role: 'collaborator' }
				]
			}
		});
	});

	it('short-circuits canonical duplicates from /api/upload/check-duplicate without re-uploading or re-publishing', async () => {
		const { filePath } = createTempMediaRoot();
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith('/api/upload/check-duplicate')) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							isDuplicate: true,
							isPartialUpload: false,
							existingContentDid: 'did:webvh:ocmeregistry.com:content:canonical-existing'
						}
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: 'https://creatorcubi.link',
			localFilePath: filePath,
			title: 'Existing Release',
			allocations: [{ creatorEmail: 'lead@example.com', percentage: 100, role: 'primary' }],
			attachRenditions: false,
			token: 'test-sentinel-jwt-token',
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(res.ok).toBe(true);
		expect(res.isDuplicate).toBe(true);
		expect(res.contentDid).toBe('did:webvh:ocmeregistry.com:content:canonical-existing');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('enforces concrete did: siteDid and routes Showrunner publish-target through Creator Cubi without sending publishedSites', async () => {
		const rejected = await publishContentToOcmeShowrunnerTarget({
			siteUrl: 'https://creatorcubi.link',
			contentDid: 'did:webvh:ocmeregistry.com:content:1',
			siteDid: 'bare-slug-not-a-did',
			action: 'publish',
			token: 'test-jwt'
		});
		expect(rejected.ok).toBe(false);
		expect(rejected.status).toBe(400);

		const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			requests.push({
				url,
				method: init?.method ?? 'GET',
				body: JSON.parse(String(init?.body)) as Record<string, unknown>
			});
			return Response.json({
				ok: true,
				status: 200,
				publishedSites: ['did:webvh:ocmeregistry.com:showrunner:aimvc:site:main']
			});
		});

		const published = await publishContentToOcmeShowrunnerTarget({
			siteUrl: 'https://creatorcubi.link',
			contentDid: 'did:webvh:ocmeregistry.com:content:1',
			siteDid: 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main',
			action: 'publish',
			publishedSites: [],
			token: 'test-jwt',
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(published.ok).toBe(true);
		expect(published.publishedSites).toEqual(['did:webvh:ocmeregistry.com:showrunner:aimvc:site:main']);
		expect(requests).toHaveLength(1);
		expect(requests[0].method).toBe('POST');
		expect(requests[0].url).toBe(
			`https://creatorcubi.link/api/content/${encodeURIComponent('did:webvh:ocmeregistry.com:content:1')}/publish-target`
		);
		expect(requests[0].body).toMatchObject({
			siteDid: 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main',
			showrunnerDid: 'did:webvh:ocmeregistry.com:showrunner:aimvc',
			showrunnerSlug: 'aimvc',
			action: 'publish'
		});
		expect(requests[0].body).not.toHaveProperty('publishedSites');
	});

	it('propagates Creator Cubi v2 MCP result.isError as ok: false instead of silent success', async () => {
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					result: {
						isError: true,
						content: [{ type: 'text', text: '[FORBIDDEN] Owner JWT required' }]
					}
				}),
				{ status: 200 }
			)
		);

		const res = await callCubiMcpTool(
			TEST_SITE_URL,
			'cubi_upsert_collection',
			{ slug: 'test', title: 'Test' },
			{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
		);

		expect(res.ok).toBe(false);
		expect(res.status).toBe(400);
		expect(res.error).toContain('FORBIDDEN');
	});

	it('rejects non-loopback plaintext http:// origins while allowing loopback dev and https:// origins', () => {
		expect(() => normalizeCubiOrigin('http://creatorcubi.link')).toThrow(/loopback/i);
		expect(() => normalizeCubiOrigin('http://gateway.theric.link')).toThrow(/loopback/i);
		expect(normalizeCubiOrigin('http://127.0.0.1:5173/admin')).toBe('http://127.0.0.1:5173');
		expect(normalizeCubiOrigin('http://localhost:5173')).toBe('http://localhost:5173');
		expect(normalizeCubiOrigin('http://[::1]:5173')).toBe('http://[::1]:5173');
		expect(normalizeCubiOrigin('https://creatorcubi.link/path')).toBe('https://creatorcubi.link');
	});

	it('rejects cross-origin and protocol-relative pollPath values before sending Bearer tokens', async () => {
		const maliciousPollPaths = [
			'https://attacker.example/steal',
			'//evil.example/api/upload/finalize/job',
			'/api/upload/finalize/../../admin/secrets'
		];

		for (const maliciousPollPath of maliciousPollPaths) {
			const { filePath } = createTempMediaRoot();
			const requestedUrls: string[] = [];

			const fetchMock = vi.fn(async (input: string | URL | Request) => {
				const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
				requestedUrls.push(url);
				if (url === `${TEST_GATEWAY_URL}/api/upload/check-duplicate`) {
					return new Response(JSON.stringify({ success: true, data: { isDuplicate: false } }), { status: 200 });
				}
				if (url === `${TEST_GATEWAY_URL}/api/upload/init`) {
					return new Response(
						JSON.stringify({
							success: true,
							data: {
								uploadId: 'up_ssrf_test',
								storageKey: 'content/creator/master-release.mp4',
								chunkSize: 1024,
								totalChunks: 1,
								presignedUrls: ['https://r2.test/part-1']
							}
						}),
						{ status: 200 }
					);
				}
				if (url === 'https://r2.test/part-1') {
					return new Response(null, { status: 200, headers: { ETag: '"etag-p1"' } });
				}
				if (url === `${TEST_GATEWAY_URL}/api/upload/finalize`) {
					return new Response(
						JSON.stringify({
							success: true,
							data: {
								status: 'processing',
								finalizeJobId: 'job_evil',
								pollPath: maliciousPollPath
							}
						}),
						{ status: 202 }
					);
				}
				return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 500 });
			});

			const res = await uploadAndPublishToOcme({
				siteUrl: TEST_SITE_URL,
				localFilePath: filePath,
				title: 'SSRF Regression Test',
				allocations: [{ creatorEmail: 'lead@example.com', percentage: 100, role: 'primary' }],
				attachRenditions: false,
				token: 'secret-sentinel-jwt-token',
				fetchImpl: fetchMock as unknown as typeof fetch,
				pollDelayMs: 0
			});

			expect(res.ok).toBe(false);
			expect(res.error).toBe('unsafe_finalize_poll_url');
			expect(requestedUrls.some((u) => u.includes('attacker.example') || u.includes('evil.example') || u.includes('/admin/secrets'))).toBe(false);
		}
	});

	it('rejects non-HTTPS presigned part.url targets before calling PUT fetch', async () => {
		const { filePath } = createTempMediaRoot();
		const requestedUrls: string[] = [];

		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			requestedUrls.push(url);
			if (url === `${TEST_GATEWAY_URL}/api/upload/check-duplicate`) {
				return new Response(JSON.stringify({ success: true, data: { isDuplicate: false } }), { status: 200 });
			}
			if (url === `${TEST_GATEWAY_URL}/api/upload/init`) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							uploadId: 'up_part_ssrf',
							storageKey: 'content/creator/master-release.mp4',
							chunkSize: 1024,
							totalChunks: 1,
							presignedUrls: ['http://169.254.169.254/latest/meta-data/']
						}
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: TEST_SITE_URL,
			localFilePath: filePath,
			title: 'Presigned Part URL SSRF Test',
			allocations: [{ creatorEmail: 'lead@example.com', percentage: 100, role: 'primary' }],
			attachRenditions: false,
			token: 'secret-sentinel-jwt-token',
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(res.ok).toBe(false);
		expect(res.error).toBe('r2_chunk_1_unsafe_url');
		expect(requestedUrls.some((u) => u.includes('169.254.169.254'))).toBe(false);
	});
});

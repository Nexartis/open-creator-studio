// SPDX-License-Identifier: MIT

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStudioAction } from '$lib/server/agent-os/studio-actions';
import {
	normalizeOcmeDerivationsAndSegmentsForPublish,
	resolveOcmeGatewayUrl,
	uploadAndPublishToOcme,
	validateOcmeDid
} from '$lib/server/creator-cubi-client';
import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';

// Protocol fixtures use opaque byte buffers. Real probe and decode cases live in verified-upload.test.ts.
vi.mock('$lib/server/upload-measurement', async (original) => ({
	...await original<typeof import('$lib/server/upload-measurement')>(),
	probeMediaMetadata: () => ({ durationSeconds: 12, width: 320, height: 240 })
}));

describe('normalizeOcmeDerivationsAndSegmentsForPublish', () => {
	it('preserves multiple canonical sourceContentDid derivations instead of collapsing them', () => {
		const didA = 'did:webvh:prod.ocmeregistry.com:content:upload-QmAlpha0001';
		const didB = 'did:webvh:prod.ocmeregistry.com:content:upload-QmBeta00002';
		const didC = 'did:webvh:prod.ocmeregistry.com:content:upload-QmGamma0003';

		const normalized = normalizeOcmeDerivationsAndSegmentsForPublish(
			[
				{
					sourceContentDid: didA,
					derivationType: 'dj_set_mix',
					attributionWeightBps: 4000,
					totalAudibleMs: 20000
				},
				{
					sourceContentDid: didB,
					derivationType: 'dj_set_mix',
					attributionWeightBps: 3000,
					totalAudibleMs: 15000
				},
				{
					sourceContentDid: didA,
					derivationType: 'music_video_sync',
					attributionWeightBps: 1500,
					totalAudibleMs: 12000
				},
				{
					sourceContentDid: didC,
					derivationType: 'music_video_sync',
					attributionWeightBps: 1500,
					totalAudibleMs: 18000
				}
			],
			[
				{
					sourceContentDid: didA,
					derivationType: 'dj_set_mix',
					derivedStartMs: 0,
					derivedEndMs: 20000,
					channelLayer: 'A1',
					detectionMethod: 'daw_edl'
				},
				{
					sourceContentDid: didA,
					derivationType: 'music_video_sync',
					derivedStartMs: 0,
					derivedEndMs: 12000,
					channelLayer: 'V1',
					detectionMethod: 'daw_edl'
				}
			]
		);

		expect(normalized.derivations).toHaveLength(4);
		expect(normalized.derivations.map((d) => `${d.sourceContentDid}:${d.derivationType}`)).toEqual([
			`${didA}:dj_set_mix`,
			`${didB}:dj_set_mix`,
			`${didA}:music_video_sync`,
			`${didC}:music_video_sync`
		]);
		expect(normalized.attributionSegments).toHaveLength(2);
		expect(normalized.attributionSegments[0]).toEqual({
			sourceContentDid: didA,
			derivationType: 'dj_set_mix',
			derivedStartMs: 0,
			derivedEndMs: 20000,
			channelLayer: 'A1',
			detectionMethod: 'daw_edl'
		});
	});

	it('normalizes legacy parentContentDid and seconds-based segments, preserves merged fields, and strips PII', () => {
		const didLegacy = 'did:webvh:prod.ocmeregistry.com:content:upload-QmLegacy001';

		const normalized = normalizeOcmeDerivationsAndSegmentsForPublish(
			[
				{
					parentContentDid: didLegacy,
					derivationType: 'music_video_sync',
					licenseRuleId: 'lr_keep_me',
					creatorEmail: 'secret@example.com',
					creatorName: 'Secret Name',
					sourceSiteOrigin: 'https://creatorcubi.link',
					attributionText: 'credit'
				},
				{
					sourceContentDid: didLegacy,
					derivationType: 'music_video_sync',
					attributionWeightBps: 2500
				}
			],
			[
				{
					contentDid: didLegacy,
					startSeconds: 1.5,
					durationSeconds: 10.25,
					mediaType: 'video',
					creatorEmail: 'secret@example.com'
				}
			]
		);

		expect(normalized.derivations).toEqual([
			{
				sourceContentDid: didLegacy,
				derivationType: 'music_video_sync',
				licenseRuleId: 'lr_keep_me',
				attributionWeightBps: 2500
			}
		]);
		expect(normalized.attributionSegments).toEqual([
			{
				sourceContentDid: didLegacy,
				derivationType: 'music_video_sync',
				derivedStartMs: 1500,
				derivedEndMs: 11750,
				channelLayer: 'V1',
				detectionMethod: 'daw_edl'
			}
		]);
	});

	it('auto-registers missing derivation for standalone segment and prevents ambiguous multi-derivation 400 traps', () => {
		const didA = 'did:webvh:prod.ocmeregistry.com:content:upload-QmSegOnly1';
		const standalone = normalizeOcmeDerivationsAndSegmentsForPublish(undefined, [
			{ sourceContentDid: didA, derivedStartMs: 0, derivedEndMs: 5000 }
		]);
		expect(standalone.derivations).toEqual([{ sourceContentDid: didA, derivationType: 'dj_set_mix' }]);
		expect(standalone.attributionSegments[0]?.derivationType).toBe('dj_set_mix');

		// Order-dependent ambiguity: segment 0 lacks type while segment 1 introduces a 2nd type
		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[{ sourceContentDid: didA, derivationType: 'sample' }],
				[
					{ sourceContentDid: didA, derivedStartMs: 0, derivedEndMs: 5000 },
					{ sourceContentDid: didA, derivationType: 'music_video_sync', derivedStartMs: 0, derivedEndMs: 5000 }
				]
			)
		).not.toThrow();

		// When two derivations exist up front, omitting derivationType fails closed rather than guessing
		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[
					{ sourceContentDid: didA, derivationType: 'sample' },
					{ sourceContentDid: didA, derivationType: 'music_video_sync' }
				],
				[{ sourceContentDid: didA, derivedStartMs: 0, derivedEndMs: 5000 }]
			)
		).toThrow(/derivationType is required/);
	});

	it('fails closed on DID traversal, rounding-induced sourceEndMs<=sourceStartMs, non-plain metadata, and >500 bounds', () => {
		const validDid = 'did:webvh:prod.ocmeregistry.com:content:upload-QmValid1';

		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[{ sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:%2e%2e' }],
				undefined
			)
		).toThrow();
		expect(validateOcmeDid(`did:webvh:prod.ocmeregistry.com:content:${'a'.repeat(500)}`, 'did').ok).toBe(false);
		expect(validateOcmeDid('did:webvh:prod.ocmeregistry.com:content:x%00y', 'did').ok).toBe(false);

		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(undefined, [
				{
					sourceContentDid: validDid,
					derivedStartMs: 0,
					derivedEndMs: 2000,
					sourceStartMs: 1000,
					sourceEndMs: 1000.4
				}
			])
		).toThrow(/sourceEndMs/);

		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[{ sourceContentDid: validDid, metadata: new Date() as unknown as Record<string, unknown> }],
				undefined
			)
		).toThrow(/plain JSON object/);

		const cleanMeta = normalizeOcmeDerivationsAndSegmentsForPublish(
			[
				{
					sourceContentDid: validDid,
					metadata: JSON.parse('{"note":"ok","__proto__":{"polluted":true}}') as Record<string, unknown>
				}
			],
			undefined
		);
		expect(cleanMeta.derivations[0]?.metadata).toEqual(Object.assign(Object.create(null), { note: 'ok' }));

		const manySegments = Array.from({ length: 501 }, (_, i) => ({
			sourceContentDid: validDid,
			derivationType: 'dj_set_mix' as const,
			derivedStartMs: i * 10,
			derivedEndMs: i * 10 + 5
		}));
		expect(() => normalizeOcmeDerivationsAndSegmentsForPublish(undefined, manySegments)).toThrow(/500/);
	});
});

describe('studio_publish_release_pipeline composite provenance schema', () => {
	it('accepts canonical & nullish derivations/attributionSegments and rejects invalid ranges/DIDs', () => {
		const action = getStudioAction('studio_publish_release_pipeline');
		expect(action).toBeDefined();

		const baseArgs = {
			siteUrl: 'https://creatorcubi.link',
			projectId: 'proj-test',
			filePath: '/tmp/open-creator-studio-test/test.mp4',
			title: 'Test Remix',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }]
		};

		const valid = action!.schema.safeParse({
			...baseArgs,
			derivations: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivationType: 'dj_set_mix',
					sourceMediaDid: null,
					attributionWeightBps: 5000
				}
			],
			attributionSegments: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivationType: 'dj_set_mix',
					derivedStartMs: 0,
					derivedEndMs: 15000,
					sourceEndMs: null,
					channelLayer: 'A1',
					detectionMethod: 'daw_edl'
				}
			]
		});
		expect(valid.success).toBe(true);

		const invalidRange = action!.schema.safeParse({
			...baseArgs,
			attributionSegments: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivedStartMs: 5000,
					derivedEndMs: 5000
				}
			]
		});
		expect(invalidRange.success).toBe(false);

		const invalidSourceRange = action!.schema.safeParse({
			...baseArgs,
			attributionSegments: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivedStartMs: 0,
					derivedEndMs: 5000,
					sourceStartMs: 2000,
					sourceEndMs: 1000
				}
			]
		});
		expect(invalidSourceRange.success).toBe(false);

		const invalidDid = action!.schema.safeParse({
			...baseArgs,
			derivations: [{ sourceContentDid: '../bad', derivationType: 'dj_set_mix' }]
		});
		expect(invalidDid.success).toBe(false);
	});
});

describe('uploadAndPublishToOcme multipart abort hygiene', () => {
	const tempDirs: string[] = [];
	const testGateway = resolveOcmeGatewayUrl(DEFAULT_CUBI_SITE_URL);

	function createTempUploadFile(): string {
		const root = mkdtempSync(join(tmpdir(), 'ocs-abort-test-'));
		tempDirs.push(root);
		process.env.OPEN_CREATOR_MEDIA_ROOT = root;
		const filePath = join(root, 'clip.mp4');
		writeFileSync(filePath, Buffer.from('0123456789abcdef-test-video-bytes'));
		return filePath;
	}

	afterEach(() => {
		delete process.env.OPEN_CREATOR_MEDIA_ROOT;
		delete process.env.CUBI_BEARER_TOKEN;
		delete process.env.CUBI_REFRESH_TOKEN;
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	it('calls POST /api/upload/abort on fatal non-retryable chunk failure', async () => {
		const filePath = createTempUploadFile();
		const abortBodies: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({ success: true, data: { isDuplicate: false } });
			}
			if (url === `${testGateway}/api/upload/init`) {
				return Response.json({
					success: true,
					data: {
						uploadId: 'up_fatal_chunk',
						storageKey: 'uploads/fatal-chunk.mp4',
						chunkSize: 1024,
						totalChunks: 1,
						presignedUrls: ['https://r2.example.com/part-1?sig=ok']
					}
				});
			}
			if (url.startsWith('https://r2.example.com/part-1')) {
				return new Response('Bad Request', { status: 400 });
			}
			if (url === `${testGateway}/api/upload/abort`) {
				abortBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return Response.json({ success: true, data: { aborted: true, alreadyAbsent: false } });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Fatal Chunk Upload',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			token: 'test-token-1234567890',
			retryBaseDelayMs: 0,
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(res.ok).toBe(false);
		expect(res.error).toBe('r2_chunk_1_http_400');
		expect(abortBodies).toEqual([
			{ uploadId: 'up_fatal_chunk', storageKey: 'uploads/fatal-chunk.mp4' }
		]);
	});

	it('does NOT abort during transient retryable chunk errors when a retry succeeds', async () => {
		const filePath = createTempUploadFile();
		let r2Attempts = 0;
		let abortCount = 0;
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({ success: true, data: { isDuplicate: false } });
			}
			if (url === `${testGateway}/api/upload/init`) {
				return Response.json({
					success: true,
					data: {
						uploadId: 'up_retry_ok',
						storageKey: 'uploads/retry-ok.mp4',
						chunkSize: 1024,
						totalChunks: 1,
						presignedUrls: ['https://r2.example.com/part-1?sig=ok']
					}
				});
			}
			if (url.startsWith('https://r2.example.com/part-1')) {
				r2Attempts += 1;
				if (r2Attempts === 1) {
					return new Response('Temporarily Unavailable', { status: 503 });
				}
				return new Response(null, { status: 200, headers: { etag: '"etag-part-1"' } });
			}
			if (url === `${testGateway}/api/upload/finalize`) {
				return Response.json({
					success: true,
					data: { draftId: 'content:draft-retry-ok', storageKey: 'uploads/retry-ok.mp4' }
				});
			}
			if (url === `${testGateway}/api/content/${encodeURIComponent('content:draft-retry-ok')}/publish`) {
				return Response.json({
					success: true,
					data: {
						contentDid: 'did:webvh:prod.ocmeregistry.com:content:retry-ok',
						mediaDid: 'did:webvh:prod.ocmeregistry.com:media:retry-ok',
						splitSheetDid: 'did:webvh:prod.ocmeregistry.com:splitsheet:retry-ok'
					}
				});
			}
			if (url === `${testGateway}/api/upload/abort`) {
				abortCount += 1;
				return Response.json({ success: true, data: { aborted: true, alreadyAbsent: false } });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Retryable Chunk Upload',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			token: 'test-token-1234567890',
			retryBaseDelayMs: 0,
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(res.ok).toBe(true);
		expect(r2Attempts).toBe(2);
		expect(abortCount).toBe(0);
	});

	it('calls POST /api/upload/abort on fatal finalize failure without masking the finalize error', async () => {
		const filePath = createTempUploadFile();
		const abortBodies: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({ success: true, data: { isDuplicate: false } });
			}
			if (url === `${testGateway}/api/upload/init`) {
				return Response.json({
					success: true,
					data: {
						uploadId: 'up_fatal_finalize',
						storageKey: 'uploads/fatal-finalize.mp4',
						chunkSize: 1024,
						totalChunks: 1,
						presignedUrls: ['https://r2.example.com/part-1?sig=ok']
					}
				});
			}
			if (url.startsWith('https://r2.example.com/part-1')) {
				return new Response(null, { status: 200, headers: { etag: '"etag-1"' } });
			}
			if (url === `${testGateway}/api/upload/finalize`) {
				return Response.json({ success: false, error: 'hash_mismatch' }, { status: 422 });
			}
			if (url === `${testGateway}/api/upload/abort`) {
				abortBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return Response.json({ success: true, data: { aborted: true, alreadyAbsent: false } });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Fatal Finalize Upload',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			token: 'test-token-1234567890',
			retryBaseDelayMs: 0,
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(res.ok).toBe(false);
		expect(res.error).toBe('hash_mismatch');
		expect(abortBodies).toEqual([
			{ uploadId: 'up_fatal_finalize', storageKey: 'uploads/fatal-finalize.mp4' }
		]);
	});

	it('refreshes expired JWT on finalize 401 and completes without calling /api/upload/abort', async () => {
		const filePath = createTempUploadFile();
		process.env.CUBI_BEARER_TOKEN = 'expired-access-token-123456';
		process.env.CUBI_REFRESH_TOKEN = 'refresh-token-123456';
		const siteOrigin = new URL(DEFAULT_CUBI_SITE_URL).origin;
		let finalizeAttempts = 0;
		let abortCount = 0;

		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({ success: true, data: { isDuplicate: false } });
			}
			if (url === `${testGateway}/api/upload/init`) {
				return Response.json({
					success: true,
					data: {
						uploadId: 'up_finalize_401',
						storageKey: 'uploads/finalize-401.mp4',
						chunkSize: 1024,
						totalChunks: 1,
						presignedUrls: ['https://r2.example.com/part-1?sig=ok']
					}
				});
			}
			if (url.startsWith('https://r2.example.com/part-1')) {
				return new Response(null, { status: 200, headers: { etag: '"etag-401"' } });
			}
			if (url === `${siteOrigin}/api/auth/refresh`) {
				return Response.json({ success: true, accessToken: 'fresh-access-token-999999' });
			}
			if (url === `${testGateway}/api/upload/finalize`) {
				finalizeAttempts += 1;
				const auth = new Headers(init?.headers).get('authorization');
				if (auth === 'Bearer expired-access-token-123456') {
					return Response.json({ success: false, error: 'unauthorized' }, { status: 401 });
				}
				return Response.json({
					success: true,
					data: { draftId: 'content:draft-refreshed', storageKey: 'uploads/finalize-401.mp4' }
				});
			}
			if (url === `${testGateway}/api/content/${encodeURIComponent('content:draft-refreshed')}/publish`) {
				return Response.json({
					success: true,
					data: {
						contentDid: 'did:webvh:prod.ocmeregistry.com:content:refreshed',
						mediaDid: 'did:webvh:prod.ocmeregistry.com:media:refreshed',
						splitSheetDid: 'did:webvh:prod.ocmeregistry.com:splitsheet:refreshed'
					}
				});
			}
			if (url === `${testGateway}/api/upload/abort`) {
				abortCount += 1;
				return Response.json({ success: true, data: { aborted: true } });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Finalize 401 Refresh',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			retryBaseDelayMs: 0,
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(res.ok).toBe(true);
		expect(finalizeAttempts).toBe(2);
		expect(abortCount).toBe(0);
	});

	it('does NOT abort on async 202 transient poll 503 or poll timeout, but DOES abort on definitive poll failed', async () => {
		const filePath = createTempUploadFile();

		// (a) Transient 503 during async poll must NOT abort
		let abortCountTransient = 0;
		const transientFetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({ success: true, data: { isDuplicate: false } });
			}
			if (url === `${testGateway}/api/upload/init`) {
				return Response.json({
					success: true,
					data: {
						uploadId: 'up_async_503',
						storageKey: 'uploads/async-503.mp4',
						chunkSize: 1024,
						totalChunks: 1,
						presignedUrls: ['https://r2.example.com/part-1?sig=ok']
					}
				});
			}
			if (url.startsWith('https://r2.example.com/part-1')) {
				return new Response(null, { status: 200, headers: { etag: '"etag-1"' } });
			}
			if (url === `${testGateway}/api/upload/finalize`) {
				return Response.json(
					{ success: true, data: { finalizeJobId: 'job-503', pollPath: '/api/upload/finalize/status?jobId=job-503' } },
					{ status: 202 }
				);
			}
			if (url.startsWith(`${testGateway}/api/upload/finalize/status`)) {
				return Response.json({ success: false, error: 'gateway_busy' }, { status: 503 });
			}
			if (url === `${testGateway}/api/upload/abort`) {
				abortCountTransient += 1;
				return Response.json({ success: true, data: { aborted: true } });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const transientRes = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Async Poll 503',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			token: 'test-token-1234567890',
			pollDelayMs: 0,
			maxPollAttempts: 2,
			fetchImpl: transientFetch as unknown as typeof fetch
		});
		expect(transientRes.ok).toBe(false);
		expect(transientRes.error).toBe('gateway_busy');
		expect(abortCountTransient).toBe(0);

		// (b) Poll timeout (still processing after maxPollAttempts) must NOT abort
		let abortCountTimeout = 0;
		const timeoutFetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({ success: true, data: { isDuplicate: false } });
			}
			if (url === `${testGateway}/api/upload/init`) {
				return Response.json({
					success: true,
					data: {
						uploadId: 'up_async_timeout',
						storageKey: 'uploads/async-timeout.mp4',
						chunkSize: 1024,
						totalChunks: 1,
						presignedUrls: ['https://r2.example.com/part-1?sig=ok']
					}
				});
			}
			if (url.startsWith('https://r2.example.com/part-1')) {
				return new Response(null, { status: 200, headers: { etag: '"etag-1"' } });
			}
			if (url === `${testGateway}/api/upload/finalize`) {
				return Response.json(
					{ success: true, data: { finalizeJobId: 'job-slow' } },
					{ status: 202 }
				);
			}
			if (url.startsWith(`${testGateway}/api/upload/finalize/status`)) {
				return Response.json({ success: true, data: { status: 'processing' } });
			}
			if (url === `${testGateway}/api/upload/abort`) {
				abortCountTimeout += 1;
				return Response.json({ success: true, data: { aborted: true } });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const timeoutRes = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Async Poll Timeout',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			token: 'test-token-1234567890',
			pollDelayMs: 0,
			maxPollAttempts: 2,
			fetchImpl: timeoutFetch as unknown as typeof fetch
		});
		expect(timeoutRes.ok).toBe(false);
		expect(timeoutRes.error).toBe('finalize_did_not_return_content_did');
		expect(abortCountTimeout).toBe(0);

		// (c) Definitive server pollStatus === 'failed' MUST abort, and abort HTTP 500 must not mask primary error
		const failedAborts: Array<Record<string, unknown>> = [];
		const failedFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({ success: true, data: { isDuplicate: false } });
			}
			if (url === `${testGateway}/api/upload/init`) {
				return Response.json({
					success: true,
					data: {
						uploadId: 'up_async_failed',
						storageKey: 'uploads/async-failed.mp4',
						chunkSize: 1024,
						totalChunks: 1,
						presignedUrls: ['https://r2.example.com/part-1?sig=ok']
					}
				});
			}
			if (url.startsWith('https://r2.example.com/part-1')) {
				return new Response(null, { status: 200, headers: { etag: '"etag-1"' } });
			}
			if (url === `${testGateway}/api/upload/finalize`) {
				return Response.json({ success: true, data: { finalizeJobId: 'job-fail' } }, { status: 202 });
			}
			if (url.startsWith(`${testGateway}/api/upload/finalize/status`)) {
				return Response.json({ success: true, data: { status: 'failed', error: 'corrupt_container' } });
			}
			if (url === `${testGateway}/api/upload/abort`) {
				failedAborts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return Response.json({ success: false, error: 'abort_unavailable' }, { status: 500 });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const failedRes = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Async Poll Failed',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			token: 'test-token-1234567890',
			pollDelayMs: 0,
			maxPollAttempts: 2,
			fetchImpl: failedFetch as unknown as typeof fetch
		});
		expect(failedRes.ok).toBe(false);
		expect(failedRes.error).toBe('corrupt_container');
		expect(failedAborts).toEqual([
			{ uploadId: 'up_async_failed', storageKey: 'uploads/async-failed.mp4' }
		]);
	});

	it('never calls /api/upload/abort when uploadId is existing (dedup reuse)', async () => {
		const filePath = createTempUploadFile();
		let abortCount = 0;
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${testGateway}/api/upload/check-duplicate`) {
				return Response.json({
					success: true,
					data: { isDuplicate: true, existingStorageKey: 'uploads/existing-key.mp4' }
				});
			}
			if (url === `${testGateway}/api/upload/finalize`) {
				return Response.json({ success: false, error: 'existing_finalize_rejected' }, { status: 422 });
			}
			if (url === `${testGateway}/api/upload/abort`) {
				abortCount += 1;
				return Response.json({ success: true, data: { aborted: true } });
			}
			return new Response(`unexpected ${url}`, { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Existing Reuse Finalize Failure',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			token: 'test-token-1234567890',
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(res.ok).toBe(false);
		expect(res.error).toBe('existing_finalize_rejected');
		expect(abortCount).toBe(0);
	});
});

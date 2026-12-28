// SPDX-License-Identifier: MIT
// Unit tests for OCME upload transport adherence, streamed desktop asset intake (HTTP 507),
// disk-guarded streamed downloads, streamed rendition upload, and >16 GiB layer review.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAssetMultipartPost } from '$lib/server/asset-multipart-stream';
import {
	computeOcmeChunkTimeoutMs,
	parsePresignedUploadUrlMap,
	planOcmeMultipartChunkSize,
	uploadAndPublishToOcme,
	uploadRenditionToCreatorCubi
} from '$lib/server/creator-cubi-client';
import { importOcmeRemixAsset, type OcmeRemixCatalogItem } from '$lib/server/ocme-remix-catalog';
import {
	commitPartFileAtomic,
	InsufficientStorageError,
	streamResponseToPartFile
} from '$lib/server/stream-media-fs';
import { reviewSources, sourceBinding } from '$lib/server/master-sources';
import { savePassedRender } from '$lib/server/render-eligibility';
import { renderTimingKey } from '$lib/server/timeline-cues';
import { createIsolatedStudioStore } from '$lib/server/studio-store';

// Protocol fixtures use opaque byte buffers. Real probe and decode cases live in verified-upload.test.ts.
vi.mock('$lib/server/upload-measurement', async (original) => ({
	...await original<typeof import('$lib/server/upload-measurement')>(),
	probeMediaMetadata: () => ({ durationSeconds: 12, width: 320, height: 240 })
}));

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('OCME multipart upload planner, timeouts, windowed presigned URLs, and retries', () => {
	it('plans dynamic chunk sizes up to 25 MiB and scales chunk timeouts between 5 and 30 minutes', () => {
		const MiB = 1024 * 1024;
		const GiB = 1024 * MiB;
		expect(planOcmeMultipartChunkSize(12 * MiB)).toBe(12 * MiB);
		expect(planOcmeMultipartChunkSize(100 * MiB)).toBe(10 * MiB);
		expect(planOcmeMultipartChunkSize(512 * MiB)).toBe(15 * MiB);
		expect(planOcmeMultipartChunkSize(4 * GiB)).toBe(25 * MiB);
		expect(planOcmeMultipartChunkSize(200 * GiB)).toBe(25 * MiB);
		// Files above 10,000 * 25 MiB grow chunk size dynamically to stay within 10,000 R2 parts
		const hugeChunk = planOcmeMultipartChunkSize(300 * GiB);
		expect(hugeChunk).toBeGreaterThan(25 * MiB);
		expect(Math.ceil((300 * GiB) / hugeChunk)).toBeLessThanOrEqual(10_000);

		expect(computeOcmeChunkTimeoutMs(5 * MiB)).toBe(5 * 60_000);
		const midTimeout = computeOcmeChunkTimeoutMs(25 * MiB);
		expect(midTimeout).toBeGreaterThan(5 * 60_000);
		expect(midTimeout).toBeLessThanOrEqual(30 * 60_000);
		expect(computeOcmeChunkTimeoutMs(200 * MiB)).toBe(30 * 60_000);
	});

	it('parses both { partNumber, url } objects and bare strings in presignedUrls', () => {
		const fromObjects = parsePresignedUploadUrlMap(
			[
				{ partNumber: 3, url: 'https://r2.example/p3' },
				{ partNumber: 4, url: 'https://r2.example/p4' }
			],
			{ totalChunks: 10, requestedParts: [3, 4] }
		);
		expect(fromObjects.get(3)).toBe('https://r2.example/p3');
		expect(fromObjects.get(4)).toBe('https://r2.example/p4');

		const fromCompactStrings = parsePresignedUploadUrlMap(
			['https://r2.example/p3', 'https://r2.example/p4'],
			{ totalChunks: 10, requestedParts: [3, 4] }
		);
		expect(fromCompactStrings.get(3)).toBe('https://r2.example/p3');
		expect(fromCompactStrings.get(4)).toBe('https://r2.example/p4');

		const fromSparseFullArray = parsePresignedUploadUrlMap(
			['', '', 'https://r2.example/p3', 'https://r2.example/p4'],
			{ totalChunks: 4, requestedParts: [3, 4] }
		);
		expect(fromSparseFullArray.size).toBe(2);
		expect(fromSparseFullArray.get(3)).toBe('https://r2.example/p3');
		expect(fromSparseFullArray.get(4)).toBe('https://r2.example/p4');
	});

	it('fetches windowed presigned URL batches directly via POST /api/upload/refresh-urls, refreshes on TTL/403, and retries transient errors', async () => {
		const dir = makeTempDir('ocs-windowed-upload-');
		const mediaPath = join(dir, 'master.mp4');
		writeFileSync(mediaPath, Buffer.alloc(300, 0x41));

		const prevRoots = process.env.OPEN_CREATOR_MEDIA_ROOTS;
		process.env.OPEN_CREATOR_MEDIA_ROOTS = dir;
		try {
			let clockMs = 1_000_000;
			let refreshUrlsCalls = 0;
			const putAttempts = new Map<number, number>();
			const putUrls: string[] = [];

			const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
				if (url.endsWith('/api/upload/check-duplicate')) {
					return Response.json({ success: true, data: { isDuplicate: false } });
				}
				if (url.endsWith('/api/upload/init')) {
					return Response.json({
						success: true,
						data: {
							uploadId: 'upl_windowed',
							storageKey: 'creators/test/master.mp4',
							chunkSize: 100,
							totalChunks: 3,
							hasMoreUrls: true,
							presignedUrls: ['https://r2.example.com/part-1-v1']
						}
					});
				}
				if (url.endsWith('/api/upload/urls')) {
					throw new Error('Must NOT probe nonexistent /api/upload/urls endpoint');
				}
				if (url.endsWith('/api/upload/refresh-urls')) {
					refreshUrlsCalls++;
					const body = JSON.parse(String(init?.body ?? '{}')) as {
						uploadId: string;
						storageKey: string;
						totalChunks: number;
						remainingParts: number[];
					};
					expect(body.uploadId).toBe('upl_windowed');
					expect(body.storageKey).toBe('creators/test/master.mp4');
					expect(body.totalChunks).toBe(3);
					expect(body.remainingParts.length).toBeGreaterThan(0);
					const sparseUrls = Array.from({ length: body.totalChunks }, (_, idx) => {
						const pn = idx + 1;
						return body.remainingParts.includes(pn)
							? `https://r2.example.com/part-${pn}-v${refreshUrlsCalls + 1}`
							: '';
					});
					return Response.json({
						success: true,
						data: {
							presignedUrls: sparseUrls
						}
					});
				}
				if (url.includes('/api/upload/chunk')) {
					throw new Error('Must NOT fall back to Worker /api/upload/chunk when presigned URLs are windowed');
				}
				if (url.startsWith('https://r2.example.com/part-')) {
					putUrls.push(url);
					const m = /part-(\d+)-/.exec(url);
					const pn = Number(m?.[1] ?? 0);
					const count = (putAttempts.get(pn) ?? 0) + 1;
					putAttempts.set(pn, count);

					if (pn === 1 && count === 1) {
						throw new Error('ECONNRESET');
					}
					if (pn === 1 && count === 2) {
						return new Response('Rate limited', { status: 429 });
					}
					if (pn === 2 && count === 1) {
						return new Response('Expired', { status: 403 });
					}
					if (pn === 2 && count === 2) {
						// Advance clock past 6900s safety margin before part 3 so part 3 proactively refreshes!
						clockMs += 7_000_000;
					}
					return new Response(null, { status: 200, headers: { etag: `"etag-${pn}"` } });
				}
				if (url.endsWith('/api/upload/finalize')) {
					return Response.json({
						success: true,
						data: {
							draftId: 'did:webvh:prod.ocmeregistry.com:content:windowed-ok',
							storageKey: 'creators/test/master.mp4'
						}
					});
				}
				if (url.includes('/api/content/')) {
					return Response.json({ success: true, data: { status: 'active' } });
				}
				throw new Error(`Unexpected URL: ${url}`);
			}) as unknown as typeof fetch;

			const res = await uploadAndPublishToOcme({
				siteUrl: 'https://creatorcubi.link',
				localFilePath: mediaPath,
				title: 'Windowed Retry Master',
				allocations: [{ creatorEmail: 'creator@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
				token: 'test-token',
				fetchImpl: fakeFetch,
				retryBaseDelayMs: 1,
				presignedUrlRefreshSafetyMs: 6_900_000,
				nowMs: () => clockMs,
				allowedBaseRoot: dir,
				attachRenditions: false
			});

			expect(res.ok).toBe(true);
			expect(res.contentDid).toBe('did:webvh:prod.ocmeregistry.com:content:windowed-ok');
			expect(putAttempts.get(1)).toBe(3); // ECONNRESET + 429 + 200
			expect(putAttempts.get(2)).toBe(2); // 403 (refresh) + 200
			expect(putAttempts.get(3)).toBe(1); // proactively refreshed on TTL jump
			// Batch fetch for parts 2..3 + 403 refresh for part 2..3 + TTL proactive refresh for part 3
			expect(refreshUrlsCalls).toBe(3);
			expect(putUrls.at(-1)).toBe('https://r2.example.com/part-3-v4');
		} finally {
			if (prevRoots === undefined) delete process.env.OPEN_CREATOR_MEDIA_ROOTS;
			else process.env.OPEN_CREATOR_MEDIA_ROOTS = prevRoots;
		}
	});

	it('streams uploadRenditionToCreatorCubi as a ReadableStream with Content-Length instead of readFileSync', async () => {
		const dir = realpathSync(makeTempDir('ocs-rendition-stream-'));
		const proxyPath = join(dir, 'proxy.mp4');
		const payload = Buffer.from('proxy-stream-bytes-0123456789');
		writeFileSync(proxyPath, payload);

		const prevRoots = process.env.OPEN_CREATOR_MEDIA_ROOTS;
		process.env.OPEN_CREATOR_MEDIA_ROOTS = dir;
		const store = createIsolatedStudioStore(join(dir, 'studio.db'));
		try {
			const project = store.createProject({ title: 'Stream fixture', bpm: 110, genre: 'Test', category: 'music-video' });
			const timeline = store.saveTimeline({ ...store.getTimeline(project.id), lastMasterPath: proxyPath });
			const sha256 = createHash('sha256').update(payload).digest('hex');
			const revision = timeline.revision!;
			store.saveRenderReceipt({
				id: 'stream-1', projectId: project.id, sceneId: null, status: 'completed', kind: 'timeline-master',
				outputPath: proxyPath, sha256, audioProxyPath: null, peaksPath: null, durationSeconds: 12,
				encoder: 'fixture', colorMeta: 'fixture', elapsedSeconds: 1, createdAt: new Date().toISOString()
			});
			const { fingerprint } = reviewSources(timeline, [], new Map());
			store.setMeta(renderTimingKey(project.id, proxyPath), sourceBinding(revision, sha256, fingerprint));
			savePassedRender(store, 'stream-1', { projectId: project.id, revision, sha256, audioSha256: '', peaksSha256: '' });
			let observedBodyIsStream = false;
			let observedContentLength = '';
			let observedBytes = Buffer.alloc(0);

			const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				observedContentLength = headers.get('content-length') ?? '';
				if (init?.body && typeof (init.body as ReadableStream<Uint8Array>).getReader === 'function') {
					observedBodyIsStream = true;
					const reader = (init.body as ReadableStream<Uint8Array>).getReader();
					const chunks: Buffer[] = [];
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						if (value) chunks.push(Buffer.from(value));
					}
					observedBytes = Buffer.concat(chunks);
				}
				return Response.json({ ok: true });
			}) as unknown as typeof fetch;

			const res = await uploadRenditionToCreatorCubi({
				siteUrl: 'https://creatorcubi.link',
				contentDid: 'did:webvh:prod.ocmeregistry.com:content:rendition-1',
				hint: 'video_proxy',
				localFilePath: proxyPath,
				store, renderReceiptId: 'stream-1', fileHash: sha256,
				token: 'test-token',
				fetchImpl: fakeFetch
			});

			expect(res.ok).toBe(true);
			expect(observedBodyIsStream).toBe(true);
			expect(observedContentLength).toBe(String(payload.byteLength));
			expect(observedBytes.equals(payload)).toBe(true);
		} finally {
			store.close();
			if (prevRoots === undefined) delete process.env.OPEN_CREATOR_MEDIA_ROOTS;
			else process.env.OPEN_CREATOR_MEDIA_ROOTS = prevRoots;
		}
	});
});

describe('Streamed POST /api/assets multipart intake & HTTP 507 ENOSPC guard', () => {
	function makeChunkedMultipartRequest(
		boundary: string,
		parts: Array<{ name: string; filename?: string; contentType?: string; body: Buffer }>,
		chunkSize: number,
		extraHeaders?: Record<string, string>
	): Request {
		const segments: Buffer[] = [];
		for (const p of parts) {
			let header = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
			if (p.filename) header += `; filename="${p.filename}"`;
			header += '\r\n';
			if (p.contentType) header += `Content-Type: ${p.contentType}\r\n`;
			header += '\r\n';
			segments.push(Buffer.from(header, 'utf8'), p.body, Buffer.from('\r\n', 'utf8'));
		}
		segments.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
		const full = Buffer.concat(segments);

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < full.byteLength; i += chunkSize) {
					controller.enqueue(new Uint8Array(full.subarray(i, Math.min(full.byteLength, i + chunkSize))));
				}
				controller.close();
			}
		});

		return new Request('http://127.0.0.1:5185/api/assets', {
			method: 'POST',
			headers: {
				'content-type': `multipart/form-data; boundary=${boundary}`,
				'content-length': String(full.byteLength),
				...extraHeaders
			},
			body: stream,
			...({ duplex: 'half' } as Record<string, unknown>)
		});
	}

	it('streams multipart media directly to disk even with tiny chunk splits and file before projectId', async () => {
		const root = makeTempDir('ocs-assets-stream-');
		const dbPath = join(root, 'studio.db');
		const mediaRoot = join(root, 'media');
		const store = createIsolatedStudioStore(dbPath);
		try {
			const payload = Buffer.from('0123456789ABCDEF'.repeat(128));
			const expectedSha = createHash('sha256').update(payload).digest('hex');
			// Deliberately use 17-byte chunks to split boundary markers across chunks, and place `file` BEFORE `projectId`
			const req = makeChunkedMultipartRequest(
				'----ocsBoundaryTest99',
				[
					{ name: 'file', filename: 'session.mp4', contentType: 'video/mp4', body: payload },
					{ name: 'projectId', body: Buffer.from('proj-creator-launch') }
				],
				17
			);

			const res = await handleAssetMultipartPost(req, {
				mediaRoot,
				store,
				diskProbe: () => ({ freeBytes: BigInt(10 * 1024 * 1024 * 1024) })
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				ok: boolean;
				asset: { outputPath: string; sha256: string; meta: { byteSize: number } };
			};
			expect(body.ok).toBe(true);
			expect(body.asset.sha256).toBe(expectedSha);
			expect(body.asset.meta.byteSize).toBe(payload.byteLength);
			expect(readFileSync(body.asset.outputPath).equals(payload)).toBe(true);
			// Staging dir must not leak .part files
			expect(readdirSync(join(mediaRoot, '.staging'))).toEqual([]);
		} finally {
			store.close();
		}
	});

	it('returns HTTP 507 insufficient_storage on ENOSPC / low staging disk space and leaves zero .part files', async () => {
		const root = makeTempDir('ocs-assets-507-');
		const mediaRoot = join(root, 'media');
		const store = createIsolatedStudioStore(join(root, 'studio.db'));
		try {
			const req = makeChunkedMultipartRequest(
				'----ocsBoundary507',
				[
					{ name: 'projectId', body: Buffer.from('proj-creator-launch') },
					{ name: 'file', filename: 'big.mp4', contentType: 'video/mp4', body: Buffer.alloc(1024, 0x55) }
				],
				128
			);

			const res = await handleAssetMultipartPost(req, {
				mediaRoot,
				store,
				diskProbe: () => ({ freeBytes: 1024n }) // far below minFreeBytes
			});
			expect(res.status).toBe(507);
			const body = (await res.json()) as { ok: boolean; error: string };
			expect(body.ok).toBe(false);
			expect(body.error).toBe('insufficient_storage');
			expect(readdirSync(join(mediaRoot, '.staging'))).toEqual([]);
		} finally {
			store.close();
		}
	});
});

describe('Streamed media downloads & >16 GiB layer review', () => {
	it('streams Response to .part file with incremental SHA-256, 44-byte RIFF/WAVE prefix, and disk-space guard', async () => {
		const dir = makeTempDir('ocs-stream-dl-');
		const wavHeader = Buffer.alloc(44, 0);
		wavHeader.write('RIFF', 0, 'ascii');
		wavHeader.write('WAVE', 8, 'ascii');
		const bodyBytes = Buffer.concat([wavHeader, Buffer.alloc(2048, 0x33)]);
		const expectedSha = createHash('sha256').update(bodyBytes).digest('hex');

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(bodyBytes.subarray(0, 10)));
				controller.enqueue(new Uint8Array(bodyBytes.subarray(10, 60)));
				controller.enqueue(new Uint8Array(bodyBytes.subarray(60)));
				controller.close();
			}
		});

		const result = await streamResponseToPartFile(new Response(stream, { status: 200 }), {
			destDir: dir,
			partPrefix: 'wav-test',
			headerPrefixBytes: 44,
			diskProbe: () => ({ freeBytes: BigInt(10 * 1024 * 1024 * 1024) })
		});
		expect(result.byteSize).toBe(bodyBytes.byteLength);
		expect(result.sha256).toBe(expectedSha);
		expect(result.headerPrefix.subarray(0, 4).toString('ascii')).toBe('RIFF');
		expect(result.headerPrefix.subarray(8, 12).toString('ascii')).toBe('WAVE');

		const finalPath = join(dir, 'generated.wav');
		commitPartFileAtomic(result.partPath, finalPath);
		expect(existsSync(result.partPath)).toBe(false);
		expect(readFileSync(finalPath).equals(bodyBytes)).toBe(true);

		// ENOSPC guard throws InsufficientStorageError and leaves no .part file
		await expect(
			streamResponseToPartFile(new Response(new Uint8Array(100), { status: 200 }), {
				destDir: dir,
				partPrefix: 'enospc-test',
				diskProbe: () => ({ freeBytes: 10n })
			})
		).rejects.toBeInstanceOf(InsufficientStorageError);
		expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
	});

	it('streams remix catalog import to disk without Buffer.concat and without default 250 MiB ceiling', async () => {
		const root = makeTempDir('ocs-remix-stream-');
		const prevMediaRoot = process.env.OPEN_CREATOR_MEDIA_ROOT;
		process.env.OPEN_CREATOR_MEDIA_ROOT = join(root, 'media');
		const store = createIsolatedStudioStore(join(root, 'studio.db'));
		try {
			const audioBytes = Buffer.from('REMIX-STREAM-AUDIO-PAYLOAD-'.repeat(200));
			const expectedSha = createHash('sha256').update(audioBytes).digest('hex');
			const item: OcmeRemixCatalogItem = {
				contentDid: 'did:webvh:prod.ocmeregistry.com:content:stream-remix-1',
				shortCode: 'strm01',
				fileHash: expectedSha,
				title: 'Streamed Track',
				description: 'Streamed remix test track',
				genre: 'electronic',
				keywords: ['electronic'],
				mediaType: 'audio',
				durationSeconds: 12,
				shareScale: 10000,
				c2paStatus: 'verified',
				creator: {
					name: 'Artist',
					email: 'artist@example.com',
					did: 'did:webvh:prod.ocmeregistry.com:creator:artist'
				},
				sourceSite: {
					slug: 'artist-site',
					title: 'Artist Site',
					origin: 'https://artist.example.com',
					showcaseUrl: 'https://artist.example.com/showcase/1'
				},
				audioMetadata: null,
				media: {
					fileName: 'track.wav',
					mimeType: 'audio/wav',
					fileSize: audioBytes.byteLength,
					sha256: expectedSha,
					streamUrl: 'https://artist.example.com/media/track.wav',
					downloadUrl: 'https://artist.example.com/media/track.wav',
					peaksUrl: null,
					posterUrl: null,
					hasArchivalMaster: false,
					trustedMediaAccessPath: null
				},
				licenseRule: {
					contentDid: 'did:webvh:prod.ocmeregistry.com:content:stream-remix-1',
					policyVersion: 'ocme-license-v1',
					governanceFramework: 'ocme-revenue-splits-v1',
					remixEnabled: true,
					allowDjSetDerivative: true,
					allowMusicVideoSync: true,
					allowOcmeBroadcast: true,
					allowLosslessDownload: true,
					allowAiTraining: false,
					revShareMode: 'pro_rata_audible',
					minAudioPoolBps: 3000,
					minVisualPoolBps: 2000,
					territoryScope: 'global',
					attributionRequired: true,
					attributionTemplate: null,
					licenseRuleId: 'lic-stream-1',
					consentReceiptSha256: 'a'.repeat(64)
				}
			};

			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new Uint8Array(audioBytes.subarray(0, 500)));
					controller.enqueue(new Uint8Array(audioBytes.subarray(500)));
					controller.close();
				}
			});

			const res = await importOcmeRemixAsset({
				projectId: 'proj-creator-launch',
				item,
				store,
				fetchImpl: (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch
			});
			expect(res.ok).toBe(true);
			expect(res.asset?.sha256).toBe(expectedSha);
			expect(res.asset?.outputPath && readFileSync(res.asset.outputPath).equals(audioBytes)).toBe(true);
		} finally {
			store.close();
			if (prevMediaRoot === undefined) delete process.env.OPEN_CREATOR_MEDIA_ROOT;
			else process.env.OPEN_CREATOR_MEDIA_ROOT = prevMediaRoot;
		}
	});

	it('removes MAX_REVIEW_BYTES = 16 GiB cap in layer-review-service so >16 GiB masters pass size validation', async () => {
		const dir = makeTempDir('ocs-layer-review-17g-');
		const baseline = join(dir, 'baseline.mp4');
		const candidate = join(dir, 'candidate.mp4');
		mkdirSync(dir, { recursive: true });
		writeFileSync(baseline, Buffer.from('small-content-baseline'));
		writeFileSync(candidate, Buffer.from('small-content-candidate'));

		const source = readFileSync(
			join(process.cwd(), 'src/lib/server/layer-review-service.ts'),
			'utf8'
		);
		expect(source).not.toContain('MAX_REVIEW_BYTES');

		const { stat } = await import('node:fs/promises');
		const { resolveMediaRoots } = await import('@open-creator-studio/desktop-shell');
		const { createLayerReviewRunner } = await import('$lib/server/layer-review-service');
		const runner = createLayerReviewRunner({
			roots: resolveMediaRoots({ OPEN_CREATOR_MEDIA_ROOTS: dir }, dir),
			statFile: async (p) => {
				const res = await stat(p, { bigint: true });
				return Object.assign(Object.create(Object.getPrototypeOf(res)), res, {
					size: 18n * 1024n ** 3n // 18 GiB > old 16 GiB cap
				});
			}
		});

		// Supply an intentionally mismatched sha256 so runner passes the size gate
		// (which used to throw `review_media_size_invalid` at >16 GiB) and reaches `review_media_changed` (409)
		await expect(
			runner({
				baseline: { filePath: baseline, sha256: '0'.repeat(64) },
				candidate: { filePath: candidate }
			})
		).rejects.toMatchObject({
			code: 'review_media_changed',
			httpStatus: 409
		});
	});
});

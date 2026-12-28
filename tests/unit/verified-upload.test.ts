// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, expect, it, vi } from 'vitest';
import { bulkPortLocalFilesToOcme, uploadAndPublishToOcme, uploadRenditionToCreatorCubi } from '$lib/server/creator-cubi-client';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { completeAudioProxy, completeVideoProxy, probeMediaMetadata } from '$lib/server/upload-measurement';
import { readUploadPart } from '$lib/server/verified-upload';

const root = resolveMediaRoot();
const source = join(root, 'actual-five.mp4');
const partial = join(root, 'short-proxy.mp4');

beforeAll(() => {
	mkdirSync(root, { recursive: true });
	for (const [path, duration] of [[source, '5'], [partial, '1.25']]) {
		execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x120:r=24',
			'-f', 'lavfi', '-i', 'sine=f=500:r=48000', '-t', duration, '-c:v', 'libx264',
			'-threads', '1', '-preset', 'ultrafast', '-c:a', 'aac', '-movflags', '+faststart', path]);
	}
});

function send(localFilePath: string, fetchImpl: typeof fetch, expectedSha256?: string) {
	return uploadAndPublishToOcme({
		localFilePath, title: 'Verified cut', expectedSha256, siteUrl: 'https://creatorcubi.link',
		allocations: [{ creatorEmail: 'creator@example.com', percentage: 100, role: 'primary' }],
		attachRenditions: false, fetchImpl, token: 'test-only', syncManifest: false
	});
}

it('retains genuine five seconds and rejects unknown duration, short reads and incomplete proxies', async () => {
	const measured = probeMediaMetadata(source)!;
	expect(measured.durationSeconds).toBe(5);
	expect(probeMediaMetadata(partial)?.durationSeconds).toBe(1.25);
	expect(completeVideoProxy(source, measured)).toBe(true);
	expect(completeVideoProxy(partial, measured)).toBe(false);
	for (const [file, expected] of [[source, true], [partial, false]] as const) {
		execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-vn', '-c:a', 'copy', `${file}.m4a`]);
		expect(completeAudioProxy(`${file}.m4a`, measured)).toBe(expected);
	}
	const broken = join(root, 'broken.mp4');
	writeFileSync(broken, 'invalid');
	const fd = openSync(broken, 'r');
	try { expect(() => readUploadPart(fd, 0, 100)).toThrow('upload_short_read'); }
	finally { closeSync(fd); }
	const fetcher = vi.fn();
	expect(await send(broken, fetcher)).toMatchObject({ ok: false, error: 'upload_duration_unavailable' });
	expect(await send(source, fetcher, '0'.repeat(64))).toMatchObject({ ok: false, error: 'selected_upload_changed' });
	expect(fetcher).not.toHaveBeenCalled();
});

it('does not adopt duplicate evidence for a different source', async () => {
	const fetcher = vi.fn(async () => Response.json({ success: true, data: {
		existingContentDid: 'did:webvh:ocmeregistry.com:content:other', fileHash: '0'.repeat(64)
	} }));
	expect(await send(source, fetcher)).toMatchObject({ ok: false, error: 'upload_receipt_mismatch' });
	expect(fetcher).toHaveBeenCalledTimes(1);
});

it('remembers a projectless duplicate and refuses a conflicting bulk collection entry', async () => {
	const siteUrl = 'https://creatorcubi.link';
	const existingContentDid = 'did:webvh:ocmeregistry.com:content:bulk-duplicate';
	const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
		expect(new URL(String(input)).pathname).toBe('/api/upload/check-duplicate');
		return Response.json({ success: true, data: { existingContentDid } });
	});
	expect(await send(source, fetchImpl)).toMatchObject({ ok: true, contentDid: existingContentDid });
	const batch = await bulkPortLocalFilesToOcme({
		siteUrl, token: 'test-only', fetchImpl, allowedRoots: [root], files: [{ localPath: partial }],
		collectionSlug: 'collection',
		allocations: [{ creatorEmail: 'creator@example.com', percentage: 100, role: 'primary' }]
	});
	expect(batch.results).toMatchObject([{ ok: false, error: 'upload_receipt_mismatch' }]);
	expect(batch.succeededCount).toBe(0);
	expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it.each([
	['complete', 12, 12, true],
	['short picture', 11.8, 12, false],
	['short sound', 12, 11.8, false]
] as const)('checks the end of each decoded WebM track at 5 fps (%s)', (name, video, audio, valid) => {
	const file = join(root, `${name}.webm`);
	execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', `color=red:s=64x64:r=5:d=${video}`,
		'-f', 'lavfi', '-i', `sine=f=500:r=48000:d=${audio}`, '-c:v', 'libvpx-vp9',
		'-deadline', 'realtime', '-threads', '1', '-c:a', 'libopus', file]);
	const measured = probeMediaMetadata(file)!;
	expect(measured.durationSeconds).toBeCloseTo(12, 1);
	expect(completeVideoProxy(file, measured)).toBe(valid);
});

it('decodes small direct videos and reports rejected companions without skipping the poster', async () => {
	const damaged = join(root, 'damaged.mp4');
	const bytes = readFileSync(source);
	writeFileSync(damaged, bytes.subarray(0, Math.floor(bytes.length * 0.7)));
	expect(probeMediaMetadata(damaged)?.durationSeconds).toBe(5);
	const webm = join(root, 'small.webm');
	execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', source, '-c:v', 'libvpx-vp9',
		'-deadline', 'realtime', '-threads', '1', '-c:a', 'libopus', webm]);
	const capped = join(root, 'over-cap.mp4');
	writeFileSync(capped, '');
	truncateSync(capped, 24 * 1024 * 1024 + 1);

	for (const [title, localFilePath, videoProxyPath, valid] of [
		['direct', source, undefined, true],
		['webm', webm, undefined, true],
		['damaged', damaged, undefined, false],
		['partial', source, partial, false],
		['missing', source, join(root, 'absent.mp4'), false],
		['capped', source, capped, false]
	] as const) {
		const hints: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith('check-duplicate')) return Response.json({ success: true, data: {
				existingContentDid: `did:webvh:ocmeregistry.com:content:${title}`
			} });
			if (url.pathname.endsWith('renditions')) {
				hints.push(url.searchParams.get('hint')!);
				await new Response(init?.body).arrayBuffer();
				return Response.json({ ok: true });
			}
			throw new Error('unexpected call');
		});
		const result = await uploadAndPublishToOcme({
			title, localFilePath, videoProxyPath, siteUrl: 'https://creatorcubi.link',
			allocations: [{ creatorEmail: 'creator@example.com', percentage: 100, role: 'primary' }],
			attachRenditions: true, fetchImpl, token: 'test-only', syncManifest: false
		});
		expect(result.ok, title).toBe(true);
		expect(hints, title).toEqual(valid ? ['video_proxy', 'image'] : ['image']);
		expect(result.renditionsFailed ?? [], title).toEqual(valid ? [] : ['stream.mp4']);
		expect(result.renditionsAttached, title).toContain('poster.webp');
	}
}, 20000);

it('rejects a renamed proof by its receipt digest before duplicate lookup', async () => {
	const store = getStudioStore();
	const project = store.createProject({ title: 'Proof', bpm: 120, genre: 'Test', category: 'music-video' });
	const digest = createHash('sha256').update(readFileSync(partial)).digest('hex');
	store.saveRenderReceipt({
		id: 'private-proof', projectId: project.id, sceneId: null, kind: 'video-proof', status: 'completed',
		outputPath: join(root, 'before-rename.mp4'), sha256: digest, audioProxyPath: null, peaksPath: null,
		encoder: 'fixture', colorMeta: 'fixture', elapsedSeconds: 1, durationSeconds: 1.25, createdAt: new Date().toISOString()
	});
	const fetcher = vi.fn();
	expect(await send(partial, fetcher)).toMatchObject({ ok: false, error: 'proof_or_proxy_not_publishable' });
	for (const hint of ['video_proxy', 'audio_proxy', 'peaks_json', 'image'] as const) {
		const result = await uploadRenditionToCreatorCubi({
			siteUrl: 'https://creatorcubi.link', localFilePath: partial, hint, token: 'test-only',
			fileHash: digest, contentDid: 'did:webvh:ocmeregistry.com:content:fixture',
			renderReceiptId: 'private-proof', fetchImpl: fetcher
		});
		expect(result.response.error).toBe('rendition_receipt_mismatch');
	}
	expect(fetcher).not.toHaveBeenCalled();
});

it.each(['check-duplicate', 'init', 'init-existing', 'finalize', 'publish'])(
	'rejects conflicting fileSize at %s before accepting remote evidence', async (stage) => {
		const calls: string[] = [];
		const fetcher = vi.fn(async (input: RequestInfo | URL) => {
			const action = new URL(String(input)).pathname.split('/').at(-1)!;
			calls.push(action);
			const data: Record<string, unknown> = {};
			if (action === 'init') {
				data.uploadId = stage === 'init' ? 'upload' : 'existing';
				data.storageKey = 'fixture';
			}
			if (action === 'finalize') data.draftId = 'draft-1';
			if (action === 'publish') data.contentDid = 'did:webvh:ocmeregistry.com:content:fixture';
			if (stage === action || (action === 'init' && stage === 'init-existing')) {
				data.fileSizeBytes = readFileSync(source).length;
				data.fileSize = 42;
			}
			return Response.json({ success: true, data });
		});
		expect(await send(source, fetcher)).toMatchObject({ ok: false, error: 'upload_receipt_mismatch' });
		expect(calls.at(-1)).toBe(stage === 'init' ? 'abort' : stage === 'init-existing' ? 'init' : stage);
	}
);

it.each([false, true])('binds measured file bytes to finalize, changed during PUT = %s', async (change) => {
	const path = join(root, `candidate-${change}.mp4`);
	const bytes = readFileSync(source);
	writeFileSync(path, bytes);
	const hash = createHash('sha256').update(bytes).digest('hex');
	const calls: string[] = [];
	const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push(url.pathname);
		if (url.pathname.endsWith('check-duplicate')) return Response.json({ success: true, data: {} });
		if (url.pathname.endsWith('init')) return Response.json({ success: true, data: {
			uploadId: 'fixture', storageKey: 'fixture', chunkSize: bytes.length, totalChunks: 1,
			presignedUrls: ['https://r2.example.com/part']
		} });
		if (url.pathname === '/part') {
			if (change) writeFileSync(path, Buffer.alloc(bytes.length, 42));
			return new Response(null, { headers: { etag: '"fixture"' } });
		}
		if (url.pathname.endsWith('abort')) return Response.json({ success: true });
		if (url.pathname.endsWith('finalize')) {
			const body = JSON.parse(String(init?.body));
			expect(body.metadata).toMatchObject({ fileHash: hash, fileSize: bytes.length, durationSeconds: 5 });
			return Response.json({ success: true, data: { draftId: 'did:webvh:ocmeregistry.com:content:fixture' } });
		}
		throw new Error('unexpected call');
	});
	if (change) {
		await expect(send(path, fetcher, hash)).rejects.toThrow('selected_upload_changed');
		expect(calls).toContain('/api/upload/abort');
		expect(calls).not.toContain('/api/upload/finalize');
	} else {
		expect(await send(path, fetcher, hash)).toMatchObject({ ok: true, fileHash: hash });
		expect(calls.filter((path) => path.endsWith('/finalize'))).toHaveLength(1);
	}
});

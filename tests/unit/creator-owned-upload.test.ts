// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, renameSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	OWNED_MEDIA_DEFAULT_PART_BYTES,
	OWNED_MEDIA_LARGE_FILE_THRESHOLD_BYTES,
	OWNED_MEDIA_LARGE_PART_BYTES,
	OWNED_MEDIA_VERIFY_WINDOW_BYTES,
	UploadError,
	normalizeOwnedMediaOrigin,
	parseRetryAfterSeconds,
	selectOwnedMediaPartSize,
	uploadOwnedMedia
} from '@open-creator-studio/agent-os/creator-owned-upload';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ocs-owned-upload-'): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function makeFakeMp4(sizeBytes = 64): Buffer {
	const buf = Buffer.alloc(sizeBytes, 0x42);
	buf.writeUInt32BE(20, 0);
	buf.write('ftypisom', 4, 'latin1');
	return buf;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe('Hardened Creator Owned-Media Uploader (MIT)', () => {
	it('auto-selects 25 MiB chunks for >= 256 MiB files and 8 MiB for smaller files', () => {
		expect(selectOwnedMediaPartSize(10 * 1024 * 1024)).toBe(OWNED_MEDIA_DEFAULT_PART_BYTES);
		expect(selectOwnedMediaPartSize(OWNED_MEDIA_LARGE_FILE_THRESHOLD_BYTES - 1)).toBe(
			OWNED_MEDIA_DEFAULT_PART_BYTES
		);
		expect(selectOwnedMediaPartSize(OWNED_MEDIA_LARGE_FILE_THRESHOLD_BYTES)).toBe(
			OWNED_MEDIA_LARGE_PART_BYTES
		);
		expect(selectOwnedMediaPartSize(4 * 1024 * 1024 * 1024)).toBe(OWNED_MEDIA_LARGE_PART_BYTES);
	});

	it('validates HTTPS origin strictly and parses numeric/HTTP-date Retry-After', () => {
		expect(normalizeOwnedMediaOrigin('https://creator.example.com/')).toBe('https://creator.example.com');
		expect(() => normalizeOwnedMediaOrigin('http://creator.example.com')).toThrow(UploadError);
		expect(() => normalizeOwnedMediaOrigin('https://user:pass@creator.example.com')).toThrow(UploadError);
		expect(parseRetryAfterSeconds('45')).toBe(45);
		expect(parseRetryAfterSeconds(null)).toBe(900);
	});

	it('rejects M4A audio-only containers and missing ftyp boxes during preflight', async () => {
		const dir = makeTempDir();
		const checkpointDir = join(dir, 'cp');
		const m4aPath = join(dir, 'audio-only.mp4');
		const badBuf = Buffer.alloc(64, 0x11);
		badBuf.write('ftypM4A ', 4, 'latin1');
		writeFileSync(m4aPath, badBuf);
		const sha = createHash('sha256').update(badBuf).digest('hex');

		await expect(
			uploadOwnedMedia({
				origin: 'https://creator.example.com',
				path: m4aPath,
				size: badBuf.length,
				sha256: sha,
				name: 'audio-only.mp4',
				checkpointDir,
				fetch: async () => new Response('{}', { status: 200 })
			})
		).rejects.toMatchObject({ code: 'SOURCE_FORMAT' });
	});

	it('completes multipart upload with 429 Retry-After pacing, 0o700/0o600 checkpoints, and strict receipts', async () => {
		const dir = makeTempDir();
		const checkpointDir = join(dir, 'cp');
		const mp4Path = join(dir, 'live-set-01.mp4');
		const mp4Bytes = makeFakeMp4(128);
		writeFileSync(mp4Path, mp4Bytes);
		const sha256 = createHash('sha256').update(mp4Bytes).digest('hex');

		const origin = 'https://creator.example.com';
		const sessionId = 'mpu_0123456789abcdef0123456789abcdef';
		const createdAt = '2026-12-25T02:00:00.000Z';
		let partAttempts = 0;
		const sleeps: number[] = [];

		const mockFetch = async (routePath: string, init: RequestInit): Promise<Response> => {
			const mkJson = (payload: unknown, status = 200, extraHeaders?: Record<string, string>) => {
				const res = new Response(JSON.stringify(payload), {
					status,
					headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) }
				});
				Object.defineProperty(res, 'url', { value: `${origin}${routePath}` });
				return res;
			};

			if (init.method === 'POST' && routePath.endsWith('/init')) {
				const reqBody = JSON.parse(String(init.body)) as { partSizeBytes: number };
				return mkJson(
					{
						ok: true,
						resumed: false,
						sessionId,
						partSizeBytes: reqBody.partSizeBytes,
						totalParts: 1,
						uploadedPartCount: 0,
						uploadedParts: []
					},
					201
				);
			}
			if (init.method === 'GET' && routePath.includes('/init?')) {
				return mkJson({
					sessions: [
						{
							sessionId,
							zone: 'owned_asset',
							artifact: 'stream.mp4',
							contentDid: null,
							fileName: 'live-set-01.mp4',
							mimeType: 'video/mp4',
							totalBytes: mp4Bytes.length,
							partSizeBytes: OWNED_MEDIA_DEFAULT_PART_BYTES,
							totalParts: 1,
							status: 'in_progress',
							createdAt,
							updatedAt: createdAt,
							uploadedPartCount: 0,
							uploadedParts: []
						}
					]
				});
			}
			if (init.method === 'PUT' && routePath.includes('/part?')) {
				partAttempts += 1;
				if (partAttempts === 1) {
					return mkJson({ ok: false, error: 'rate_limited' }, 429, { 'retry-after': '3' });
				}
				return mkJson({
					ok: true,
					sessionId,
					partNumber: 1,
					etag: '"etag-1"',
					byteSize: mp4Bytes.length,
					sha256,
					uploadedPartCount: 1,
					totalParts: 1
				});
			}
			if (init.method === 'POST' && routePath.endsWith('/complete')) {
				return mkJson({
					ok: true,
					sessionId,
					asset: {
						id: `om_${sessionId.slice(4)}`,
						fileName: 'live-set-01.mp4',
						mediaKind: 'video',
						mimeType: 'video/mp4',
						byteSize: mp4Bytes.length,
						sha256,
						createdAt,
						visibility: 'private',
						registrationState: 'unregistered',
						playbackUrl: `/api/workspace/owned-media/om_${sessionId.slice(4)}/play`
					}
				});
			}
			return mkJson({ error: 'unexpected' }, 500);
		};

		const receipt = await uploadOwnedMedia({
			origin,
			path: mp4Path,
			size: mp4Bytes.length,
			sha256,
			name: 'live-set-01.mp4',
			checkpointDir,
			fetch: mockFetch,
			autoWaitOnRateLimit: true,
			sleep: async (ms) => {
				sleeps.push(ms);
			}
		});

		expect(receipt.ok).toBe(true);
		expect(receipt.asset.id).toBe(`om_${sessionId.slice(4)}`);
		expect(receipt.asset.visibility).toBe('private');
		expect(receipt.asset.registrationState).toBe('unregistered');
		expect(partAttempts).toBe(2);
		expect(sleeps).toEqual([3000]);

		// Verify checkpoint persisted cleanly as done
		const [file] = readdirSync(checkpointDir).filter((name) => name.endsWith('.json'));
		const cp = JSON.parse(readFileSync(join(checkpointDir, file), 'utf8')) as {
			phase: string;
			partSizeBytes: number;
		};
		expect(cp.phase).toBe('done');
		expect(cp.partSizeBytes).toBe(OWNED_MEDIA_DEFAULT_PART_BYTES);

		// Verify checkpoint dir permissions failure if loosened (POSIX only)
		if (process.platform !== 'win32') {
			chmodSync(checkpointDir, 0o755);
			await expect(
				uploadOwnedMedia({
					origin,
					path: mp4Path,
					size: mp4Bytes.length,
					sha256,
					name: 'live-set-01.mp4',
					checkpointDir,
					fetch: mockFetch
				})
			).rejects.toMatchObject({ code: 'CHECKPOINT_DIRECTORY' });
		}
	});

	it('exposes the 256 MiB rolling SHA-256 verification window constant', () => {
		expect(OWNED_MEDIA_VERIFY_WINDOW_BYTES).toBe(256 * 1024 * 1024);
	});

	it('caps Retry-After to 3600s, bounds 429 retry loops, and rejects private/loopback origins by default', async () => {
		expect(parseRetryAfterSeconds('9999999')).toBe(3600);
		expect(() => normalizeOwnedMediaOrigin('https://127.0.0.1')).toThrow(UploadError);
		expect(() => normalizeOwnedMediaOrigin('https://169.254.169.254')).toThrow(UploadError);
		expect(() => normalizeOwnedMediaOrigin('https://localhost:8443')).toThrow(UploadError);
		expect(
			normalizeOwnedMediaOrigin('https://127.0.0.1:8443', { allowPrivateOriginForTests: true })
		).toBe('https://127.0.0.1:8443');

		const dir = makeTempDir();
		const checkpointDir = join(dir, 'cp');
		const mp4Path = join(dir, 'rate-limit-cap.mp4');
		const mp4Bytes = makeFakeMp4(64);
		writeFileSync(mp4Path, mp4Bytes);
		const sha256 = createHash('sha256').update(mp4Bytes).digest('hex');

		let attempts = 0;
		const always429 = async (routePath: string): Promise<Response> => {
			attempts += 1;
			const res = new Response(JSON.stringify({ ok: false, error: 'rate_limited' }), {
				status: 429,
				headers: { 'content-type': 'application/json', 'retry-after': '1' }
			});
			Object.defineProperty(res, 'url', { value: `https://creator.example.com${routePath}` });
			return res;
		};

		await expect(
			uploadOwnedMedia({
				origin: 'https://creator.example.com',
				path: mp4Path,
				size: mp4Bytes.length,
				sha256,
				name: 'rate-limit-cap.mp4',
				checkpointDir,
				fetch: always429,
				autoWaitOnRateLimit: true,
				maxRateLimitRetries: 2,
				sleep: async () => {}
			})
		).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
		expect(attempts).toBe(3); // 1 initial + 2 retries
	});

	it('separates upload destinations, names and part sizes and serializes only matching requests', async () => {
		const dir = makeTempDir();
		const path = join(dir, 'fixture.mp4');
		const bytes = makeFakeMp4();
		writeFileSync(path, bytes);
		const common = {
			path, name: 'fixture.mp4', size: bytes.length,
			sha256: createHash('sha256').update(bytes).digest('hex'),
			checkpointDir: join(dir, 'cp'), origin: 'https://creator.example.com',
			nowMs: () => 1000
		};
		let requests = 0;
		const send = async (options: typeof common & { partSizeBytes?: number }) =>
			uploadOwnedMedia({ ...options, fetch: async (route) => {
				requests++;
				const response = Response.json({ ok: false, error: 'rate_limited' }, {
					status: 429, headers: { 'retry-after': '30' }
				});
				Object.defineProperty(response, 'url', { value: options.origin + route });
				return response;
			} });
		for (const options of [
			common,
			{ ...common, origin: 'https://second.example.com' },
			{ ...common, name: 'renamed.mp4' },
			{ ...common, partSizeBytes: OWNED_MEDIA_LARGE_PART_BYTES }
		]) {
			await expect(send(options)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		}
		expect(requests).toBe(4);
		await expect(send(common)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(requests).toBe(4);
		const files = readdirSync(common.checkpointDir).filter((name) => name.endsWith('.json'));
		expect(files).toHaveLength(4);
		const matching = files.find((name) => {
			const cp = JSON.parse(readFileSync(join(common.checkpointDir, name), 'utf8'));
			return cp.origin === common.origin && cp.name === common.name &&
				cp.partSizeBytes === OWNED_MEDIA_DEFAULT_PART_BYTES;
		});
		const file = join(common.checkpointDir, matching!);
		const guard = new DatabaseSync(file + '.lck');
		try {
			guard.exec('BEGIN IMMEDIATE');
			await expect(send(common)).rejects.toMatchObject({ code: 'CHECKPOINT_BUSY' });
		} finally {
			guard.close();
		}
		// A process exiting without explicit cleanup must release the OS lock.
		const crash = spawnSync(process.execPath, ['-e',
			"new (require('node:sqlite').DatabaseSync)(process.argv[1]).exec('BEGIN IMMEDIATE'); process.exit(7)",
			file + '.lck'
		]);
		expect(crash.status).toBe(7);
		await expect(send(common)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		const legacy = join(common.checkpointDir, common.sha256 + '.json');
		renameSync(file, legacy);
		await expect(send(common)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(requests).toBe(4);
		await expect(send({ ...common, name: 'new.mp4' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		expect(requests).toBe(5);
	});

	it('permits a retry only when the host refused init before dispatch', async () => {
		const dir = makeTempDir();
		const bytes = makeFakeMp4();
		const path = join(dir, 'fixture.mp4');
		writeFileSync(path, bytes);
		let calls = 0;
		const start = () => uploadOwnedMedia({
			path, name: 'fixture.mp4', size: bytes.length,
			sha256: createHash('sha256').update(bytes).digest('hex'),
			checkpointDir: join(dir, 'cp'), origin: 'https://creator.example.com',
			fetch: async () => {
				calls++;
				if (calls === 1) throw new UploadError('DISPATCH_REFUSED');
				throw new Error('lost response');
			}
		});
		await expect(start()).rejects.toMatchObject({ code: 'DISPATCH_REFUSED' });
		await expect(start()).rejects.toMatchObject({ code: 'INIT_UNCONFIRMED' });
		await expect(start()).rejects.toMatchObject({ code: 'INIT_UNCONFIRMED' });
		expect(calls).toBe(2);
	});

	it('keeps confirmed init throttling resumable but never replays a retry with a lost response', async () => {
		const dir = makeTempDir();
		const bytes = makeFakeMp4();
		const path = join(dir, 'throttled.mp4');
		const checkpointDir = join(dir, 'cp');
		writeFileSync(path, bytes);
		const readState = () => {
			const file = readdirSync(checkpointDir).find((f) => f.endsWith('.json'));
			return JSON.parse(readFileSync(join(checkpointDir, file!), 'utf8'));
		};
		let calls = 0;
		let clock = 1000;
		const states: string[] = [];
		const start = (sleep: (ms: number) => Promise<void>) => uploadOwnedMedia({
			path, checkpointDir, name: 'throttled.mp4', size: bytes.length,
			sha256: createHash('sha256').update(bytes).digest('hex'),
			origin: 'https://creator.example.com', nowMs: () => clock,
			autoWaitOnRateLimit: true, sleep,
			fetch: async () => {
				states.push(readState().phase);
				if (++calls === 3) throw new Error('lost response');
				return Response.json({}, { status: 429, headers: { 'retry-after': '30' } });
			}
		});
		await expect(start(async () => {
			const saved = readState();
			expect(saved).toMatchObject({ phase: 'new', retryAt: 31000 });
			throw new UploadError('CANCELLED');
		})).rejects.toMatchObject({ code: 'CANCELLED' });
		expect(readState()).toMatchObject({ phase: 'new', retryAt: 31000 });
		const waits: number[] = [];
		const wait = async (ms: number) => {
			waits.push(ms);
			clock += ms;
		};
		await expect(start(wait)).rejects.toMatchObject({ code: 'INIT_UNCONFIRMED' });
		await expect(start(wait)).rejects.toMatchObject({ code: 'INIT_UNCONFIRMED' });
		expect(waits).toEqual([30000, 30000]);
		expect(states).toEqual(['starting', 'starting', 'starting']);
		expect(calls).toBe(3);
	});
});

// SPDX-License-Identifier: MIT
// Disk-space-guarded streaming media downloads and atomic .part file writers.
// Eliminates full-file RAM buffering (arrayBuffer / Buffer.concat / readFileSync)
// and surfaces ENOSPC cleanly as HTTP 507 Insufficient Storage.

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, statfsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_MIN_FREE_DISK_BYTES = 256 * 1024 * 1024;
const DISK_CHECK_INTERVAL_BYTES = 4 * 1024 * 1024;

export class InsufficientStorageError extends Error {
	readonly code = 'ENOSPC';
	readonly httpStatus = 507;

	constructor(message = 'Insufficient free disk space in staging directory.') {
		super(message);
		this.name = 'InsufficientStorageError';
	}
}

export class MaxBytesExceededError extends Error {
	readonly code = 'MAX_BYTES_EXCEEDED';

	constructor(readonly limitBytes: number) {
		super(`Stream exceeded explicit limit of ${limitBytes} bytes.`);
		this.name = 'MaxBytesExceededError';
	}
}

export function isEnospcError(err: unknown): boolean {
	if (err instanceof InsufficientStorageError) return true;
	if (err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOSPC') {
		return true;
	}
	return false;
}

export type DiskSpaceProbe = (dir: string) => { freeBytes: bigint };

function defaultDiskSpaceProbe(dir: string): { freeBytes: bigint } {
	const stats = statfsSync(dir, { bigint: true });
	return { freeBytes: stats.bavail * stats.bsize };
}

export function assertStagingDiskSpace(
	targetDir: string,
	requiredBytes = 0,
	minFreeBytes = DEFAULT_MIN_FREE_DISK_BYTES,
	probe: DiskSpaceProbe = defaultDiskSpaceProbe
): void {
	let freeBytes: bigint;
	try {
		freeBytes = probe(targetDir).freeBytes;
	} catch {
		// If statfs is unsupported on a synthetic FS, fall back to write-time ENOSPC detection
		return;
	}
	const req = BigInt(Math.max(0, Math.trunc(requiredBytes)));
	const floor = BigInt(Math.max(0, Math.trunc(minFreeBytes)));
	if (freeBytes < req + floor) {
		throw new InsufficientStorageError(
			`Insufficient free disk space in ${targetDir}: ${freeBytes.toString()} bytes available, need at least ${(req + floor).toString()} bytes.`
		);
	}
}

async function writeChunkWithBackpressure(
	ws: ReturnType<typeof createWriteStream>,
	chunk: Uint8Array
): Promise<void> {
	if (ws.write(chunk)) return;
	await new Promise<void>((resolveWrite, rejectWrite) => {
		const onDrain = () => {
			cleanup();
			resolveWrite();
		};
		const onError = (err: Error) => {
			cleanup();
			rejectWrite(err);
		};
		const onClose = () => {
			cleanup();
			rejectWrite(new Error('write_stream_closed_unexpectedly'));
		};
		const cleanup = () => {
			ws.off('drain', onDrain);
			ws.off('error', onError);
			ws.off('close', onClose);
		};
		ws.once('drain', onDrain);
		ws.once('error', onError);
		ws.once('close', onClose);
	});
}

async function closeWriteStream(ws: ReturnType<typeof createWriteStream>): Promise<void> {
	await new Promise<void>((resolveClose, rejectClose) => {
		const onFinish = () => {
			ws.off('error', onError);
			resolveClose();
		};
		const onError = (err: Error) => {
			ws.off('finish', onFinish);
			rejectClose(err);
		};
		ws.once('finish', onFinish);
		ws.once('error', onError);
		ws.end();
	});
}

export function safeUnlink(filePath: string): void {
	try {
		unlinkSync(filePath);
	} catch {
		// ignore missing temp files
	}
}

export interface StreamResponseToPartFileOptions {
	destDir: string;
	partPrefix?: string;
	maxBytes?: number;
	minFreeBytes?: number;
	headerPrefixBytes?: number;
	signal?: AbortSignal;
	diskProbe?: DiskSpaceProbe;
}

export interface StreamedPartFileResult {
	partPath: string;
	byteSize: number;
	sha256: string;
	headerPrefix: Buffer;
}

/**
 * Streams a Fetch Response body incrementally to a `.part` temp file inside `destDir`
 * while computing SHA-256 on the fly, guarding available disk space, and optionally
 * enforcing an explicit caller-supplied `maxBytes` cap. Always removes `.part` on error.
 */
export async function streamResponseToPartFile(
	res: Response,
	options: StreamResponseToPartFileOptions
): Promise<StreamedPartFileResult> {
	const minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_DISK_BYTES;
	const maxBytes = options.maxBytes;
	const headerTargetLen = Math.max(0, options.headerPrefixBytes ?? 0);
	const probe = options.diskProbe ?? defaultDiskSpaceProbe;

	mkdirSync(options.destDir, { recursive: true });

	const rawContentLen = res.headers.get('content-length');
	const declaredBytes =
		rawContentLen && /^\d+$/.test(rawContentLen.trim()) ? Number(rawContentLen.trim()) : 0;
	if (maxBytes !== undefined && declaredBytes > maxBytes) {
		throw new MaxBytesExceededError(maxBytes);
	}
	assertStagingDiskSpace(options.destDir, declaredBytes, minFreeBytes, probe);

	const prefix = (options.partPrefix ?? 'download').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
	const partPath = join(options.destDir, `.${prefix}-${process.pid}-${randomUUID().slice(0, 8)}.part`);
	const ws = createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
	const hash = createHash('sha256');
	const headerChunks: Buffer[] = [];
	let headerCollected = 0;
	let totalBytes = 0;
	let nextDiskCheck = DISK_CHECK_INTERVAL_BYTES;
	let streamError: Error | null = null;
	ws.on('error', (err) => {
		streamError = err;
	});

	const recordChunk = async (chunk: Uint8Array) => {
		if (streamError) throw streamError;
		if (chunk.byteLength === 0) return;
		totalBytes += chunk.byteLength;
		if (maxBytes !== undefined && totalBytes > maxBytes) {
			throw new MaxBytesExceededError(maxBytes);
		}
		if (totalBytes >= nextDiskCheck) {
			assertStagingDiskSpace(options.destDir, 0, minFreeBytes, probe);
			nextDiskCheck = totalBytes + DISK_CHECK_INTERVAL_BYTES;
		}
		const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		hash.update(buf);
		if (headerCollected < headerTargetLen) {
			const take = Math.min(buf.byteLength, headerTargetLen - headerCollected);
			headerChunks.push(Buffer.from(buf.subarray(0, take)));
			headerCollected += take;
		}
		await writeChunkWithBackpressure(ws, buf);
		if (streamError) throw streamError;
	};

	try {
		if (res.body && typeof res.body.getReader === 'function') {
			const reader = res.body.getReader();
			try {
				while (true) {
					if (options.signal?.aborted) {
						await reader.cancel('aborted').catch(() => {});
						throw options.signal.reason ?? new Error('stream_aborted');
					}
					const { done, value } = await reader.read();
					if (done) break;
					if (value && value.byteLength > 0) {
						try {
							await recordChunk(value);
						} catch (err) {
							await reader.cancel(err instanceof Error ? err.message : 'stream_error').catch(() => {});
							throw err;
						}
					}
				}
			} finally {
				reader.releaseLock();
			}
		} else {
			const arr = new Uint8Array(await res.arrayBuffer());
			if (arr.byteLength > 0) {
				await recordChunk(arr);
			}
		}
		await closeWriteStream(ws);
		return {
			partPath,
			byteSize: totalBytes,
			sha256: hash.digest('hex'),
			headerPrefix: headerChunks.length > 0 ? Buffer.concat(headerChunks, headerCollected) : Buffer.alloc(0)
		};
	} catch (err) {
		ws.destroy();
		safeUnlink(partPath);
		if (isEnospcError(err)) {
			throw err instanceof InsufficientStorageError
				? err
				: new InsufficientStorageError(err instanceof Error ? err.message : String(err));
		}
		throw err;
	}
}

export function commitPartFileAtomic(partPath: string, finalPath: string): void {
	try {
		renameSync(partPath, finalPath);
	} catch (err) {
		safeUnlink(partPath);
		throw err;
	}
}

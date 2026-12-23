// SPDX-License-Identifier: MIT
// Streaming multipart/form-data local asset uploader for POST /api/assets.
// Streams uploaded media directly to a `.part` staging file with incremental SHA-256
// and disk-space enforcement (HTTP 507 on ENOSPC), avoiding full-file RAM buffering.

import { json } from '@sveltejs/kit';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import {
	assertStagingDiskSpace,
	commitPartFileAtomic,
	DEFAULT_MIN_FREE_DISK_BYTES,
	type DiskSpaceProbe,
	isEnospcError,
	safeUnlink
} from '$lib/server/stream-media-fs';
import { getStudioStore, resolveMediaRoot, type StudioStore } from '$lib/server/studio-store';
import type { LocalAssetKind, LocalAssetRecord } from '$lib/studio/types';

const ALLOWED_EXTS: Record<string, LocalAssetKind> = {
	'.png': 'image',
	'.jpg': 'image',
	'.jpeg': 'image',
	'.webp': 'image',
	'.mp4': 'video',
	'.webm': 'video',
	'.mov': 'video',
	'.wav': 'audio',
	'.m4a': 'audio',
	'.mp3': 'audio',
	'.flac': 'audio'
};

const MAX_TEXT_FIELD_BYTES = 64 * 1024;
const MAX_PART_HEADER_BYTES = 16 * 1024;
const DISK_CHECK_INTERVAL_BYTES = 4 * 1024 * 1024;

function extractMultipartBoundary(contentType: string): string | null {
	const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
	const boundary = (match?.[1] ?? match?.[2] ?? '').trim();
	return boundary.length > 0 ? boundary : null;
}

function parsePartDisposition(headerBlock: string): { name: string; filename: string | null } {
	const lines = headerBlock.split(/\r?\n/);
	let name = '';
	let filename: string | null = null;
	for (const line of lines) {
		if (!/^content-disposition:/i.test(line)) continue;
		const nameMatch = /\bname="([^"]*)"/i.exec(line);
		if (nameMatch) name = nameMatch[1];
		const fnStarMatch = /\bfilename\*=UTF-8''([^;\s]+)/i.exec(line);
		if (fnStarMatch) {
			try {
				filename = decodeURIComponent(fnStarMatch[1]);
			} catch {
				filename = fnStarMatch[1];
			}
		} else {
			const fnMatch = /\bfilename="([^"]*)"/i.exec(line);
			if (fnMatch) filename = fnMatch[1];
		}
	}
	return { name, filename };
}

async function writeWithBackpressure(
	ws: ReturnType<typeof createWriteStream>,
	chunk: Buffer
): Promise<void> {
	if (chunk.byteLength === 0 || ws.write(chunk)) return;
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
			rejectWrite(new Error('upload_write_stream_closed'));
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

async function finalizeWriteStream(ws: ReturnType<typeof createWriteStream>): Promise<void> {
	await new Promise<void>((resolveEnd, rejectEnd) => {
		const onFinish = () => {
			ws.off('error', onError);
			resolveEnd();
		};
		const onError = (err: Error) => {
			ws.off('finish', onFinish);
			rejectEnd(err);
		};
		ws.once('finish', onFinish);
		ws.once('error', onError);
		ws.end();
	});
}

export interface StreamedMultipartAsset {
	fields: Record<string, string>;
	file: {
		originalName: string;
		ext: string;
		kind: LocalAssetKind;
		partPath: string;
		byteSize: number;
		sha256: string;
	} | null;
}

class MultipartHttpError extends Error {
	constructor(
		readonly status: number,
		readonly code: string
	) {
		super(code);
		this.name = 'MultipartHttpError';
	}
}

/**
 * Incrementally streams a `multipart/form-data` request directly to a `.part` file
 * in `stagingDir` without buffering the uploaded media in RAM.
 */
export async function streamMultipartAssetUpload(
	request: Request,
	options: {
		stagingDir: string;
		minFreeBytes?: number;
		diskProbe?: DiskSpaceProbe;
	}
): Promise<StreamedMultipartAsset> {
	const ct = request.headers.get('content-type') || '';
	const boundary = extractMultipartBoundary(ct);
	if (!boundary) {
		throw new MultipartHttpError(400, 'invalid_multipart_boundary');
	}
	if (!request.body) {
		throw new MultipartHttpError(400, 'empty_multipart_body');
	}

	const minFreeBytes = options.minFreeBytes ?? DEFAULT_MIN_FREE_DISK_BYTES;
	mkdirSync(options.stagingDir, { recursive: true });
	const rawContentLen = request.headers.get('content-length');
	const declaredBytes =
		rawContentLen && /^\d+$/.test(rawContentLen.trim()) ? Number(rawContentLen.trim()) : 0;
	assertStagingDiskSpace(options.stagingDir, declaredBytes, minFreeBytes, options.diskProbe);

	const boundaryToken = Buffer.from(`--${boundary}`);
	const nextBoundaryMarker = Buffer.from(`\r\n--${boundary}`);
	const headerDelimiter = Buffer.from('\r\n\r\n');
	const safeKeepTail = nextBoundaryMarker.byteLength + 4;

	const fields: Record<string, string> = {};
	let fileResult: StreamedMultipartAsset['file'] = null;
	const clearFileResult = () => {
		if (fileResult) {
			safeUnlink(fileResult.partPath);
			fileResult = null;
		}
	};
	let activePartPath: string | null = null;
	let activeWs: ReturnType<typeof createWriteStream> | null = null;
	let activeWsError: Error | null = null;
	let activeHash: ReturnType<typeof createHash> | null = null;
	let activeFileBytes = 0;
	let nextDiskCheck = DISK_CHECK_INTERVAL_BYTES;
	let activeFileMeta: { originalName: string; ext: string; kind: LocalAssetKind } | null = null;

	let state: 'preamble' | 'headers' | 'text_body' | 'file_body' | 'done' = 'preamble';
	let activeFieldName = '';
	let activeTextChunks: Buffer[] = [];
	let activeTextBytes = 0;
	let pending: Buffer = Buffer.alloc(0);

	const flushFileChunk = async (data: Buffer) => {
		if (data.byteLength === 0 || !activeWs || !activeHash) return;
		if (activeWsError) throw activeWsError;
		activeFileBytes += data.byteLength;
		if (activeFileBytes >= nextDiskCheck) {
			assertStagingDiskSpace(options.stagingDir, 0, minFreeBytes, options.diskProbe);
			nextDiskCheck = activeFileBytes + DISK_CHECK_INTERVAL_BYTES;
		}
		activeHash.update(data);
		await writeWithBackpressure(activeWs, data);
		if (activeWsError) throw activeWsError;
	};

	const closeCurrentFile = async () => {
		if (!activeWs || !activeHash || !activePartPath || !activeFileMeta) return;
		const ws = activeWs;
		activeWs = null;
		await finalizeWriteStream(ws);
		if (activeWsError) throw activeWsError;
		fileResult = {
			originalName: activeFileMeta.originalName,
			ext: activeFileMeta.ext,
			kind: activeFileMeta.kind,
			partPath: activePartPath,
			byteSize: activeFileBytes,
			sha256: activeHash.digest('hex')
		};
		activePartPath = null;
		activeHash = null;
		activeFileMeta = null;
	};

	const reader = request.body.getReader();
	try {
		while (state !== 'done') {
			const { done, value } = await reader.read();
			if (value && value.byteLength > 0) {
				const chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
				pending = pending.byteLength > 0 ? Buffer.concat([pending, chunkBuf]) : chunkBuf;
			}

			let progress = true;
			while (progress && state !== 'done') {
				progress = false;

				if (state === 'preamble') {
					const idx = pending.indexOf(boundaryToken);
					if (idx === -1) {
						if (done) throw new MultipartHttpError(400, 'malformed_multipart_stream');
						if (pending.byteLength > boundaryToken.byteLength) {
							pending = pending.subarray(pending.byteLength - boundaryToken.byteLength);
						}
						break;
					}
					const after = idx + boundaryToken.byteLength;
					if (pending.byteLength < after + 2) {
						if (done) throw new MultipartHttpError(400, 'malformed_multipart_stream');
						break;
					}
					if (pending[after] === 0x2d && pending[after + 1] === 0x2d) {
						state = 'done';
						break;
					}
					if (pending[after] === 0x0d && pending[after + 1] === 0x0a) {
						pending = pending.subarray(after + 2);
						state = 'headers';
						progress = true;
					} else {
						throw new MultipartHttpError(400, 'malformed_multipart_boundary');
					}
				} else if (state === 'headers') {
					const hdrEnd = pending.indexOf(headerDelimiter);
					if (hdrEnd === -1) {
						if (pending.byteLength > MAX_PART_HEADER_BYTES || done) {
							throw new MultipartHttpError(400, 'malformed_multipart_headers');
						}
						break;
					}
					const headerBlock = pending.subarray(0, hdrEnd).toString('utf8');
					pending = pending.subarray(hdrEnd + headerDelimiter.byteLength);
					const { name, filename } = parsePartDisposition(headerBlock);
					activeFieldName = name;

					if (name === 'file' && filename !== null) {
						const cleanOriginal = filename.replace(/[/\\]/g, '_').trim() || 'upload';
						const ext = extname(cleanOriginal).toLowerCase();
						const kind = ALLOWED_EXTS[ext];
						if (!kind) {
							throw new MultipartHttpError(415, `unsupported_extension:${ext}`);
						}
						clearFileResult();
						activePartPath = join(
							options.stagingDir,
							`.upload-${process.pid}-${randomUUID().slice(0, 12)}.part`
						);
						activeWsError = null;
						activeWs = createWriteStream(activePartPath, { flags: 'wx' });
						activeWs.on('error', (err) => {
							activeWsError = err;
						});
						activeHash = createHash('sha256');
						activeFileBytes = 0;
						nextDiskCheck = DISK_CHECK_INTERVAL_BYTES;
						activeFileMeta = { originalName: cleanOriginal, ext, kind };
						state = 'file_body';
						progress = true;
					} else {
						activeTextChunks = [];
						activeTextBytes = 0;
						state = 'text_body';
						progress = true;
					}
				} else if (state === 'text_body') {
					const bIdx = pending.indexOf(nextBoundaryMarker);
					if (bIdx === -1) {
						if (done) throw new MultipartHttpError(400, 'unterminated_multipart_field');
						const flushLen = pending.byteLength - safeKeepTail;
						if (flushLen > 0) {
							activeTextBytes += flushLen;
							if (activeTextBytes > MAX_TEXT_FIELD_BYTES) {
								throw new MultipartHttpError(413, 'multipart_field_too_large');
							}
							activeTextChunks.push(Buffer.from(pending.subarray(0, flushLen)));
							pending = pending.subarray(flushLen);
						}
						break;
					}
					const tail = pending.subarray(0, bIdx);
					activeTextBytes += tail.byteLength;
					if (activeTextBytes > MAX_TEXT_FIELD_BYTES) {
						throw new MultipartHttpError(413, 'multipart_field_too_large');
					}
					activeTextChunks.push(Buffer.from(tail));
					if (activeFieldName) {
						fields[activeFieldName] = Buffer.concat(activeTextChunks, activeTextBytes).toString('utf8');
					}
					activeTextChunks = [];
					activeTextBytes = 0;

					const afterBoundary = bIdx + nextBoundaryMarker.byteLength;
					if (pending.byteLength < afterBoundary + 2) {
						pending = pending.subarray(bIdx);
						if (done) throw new MultipartHttpError(400, 'unterminated_multipart_boundary');
						break;
					}
					if (pending[afterBoundary] === 0x2d && pending[afterBoundary + 1] === 0x2d) {
						state = 'done';
					} else if (pending[afterBoundary] === 0x0d && pending[afterBoundary + 1] === 0x0a) {
						pending = pending.subarray(afterBoundary + 2);
						state = 'headers';
						progress = true;
					} else {
						throw new MultipartHttpError(400, 'malformed_multipart_boundary');
					}
				} else if (state === 'file_body') {
					const bIdx = pending.indexOf(nextBoundaryMarker);
					if (bIdx === -1) {
						if (done) throw new MultipartHttpError(400, 'unterminated_multipart_file');
						const flushLen = pending.byteLength - safeKeepTail;
						if (flushLen > 0) {
							await flushFileChunk(pending.subarray(0, flushLen));
							pending = pending.subarray(flushLen);
						}
						break;
					}
					if (bIdx > 0) {
						await flushFileChunk(pending.subarray(0, bIdx));
					}
					const afterBoundary = bIdx + nextBoundaryMarker.byteLength;
					if (pending.byteLength < afterBoundary + 2) {
						pending = pending.subarray(bIdx);
						if (done) throw new MultipartHttpError(400, 'unterminated_multipart_boundary');
						break;
					}
					await closeCurrentFile();
					if (pending[afterBoundary] === 0x2d && pending[afterBoundary + 1] === 0x2d) {
						state = 'done';
					} else if (pending[afterBoundary] === 0x0d && pending[afterBoundary + 1] === 0x0a) {
						pending = pending.subarray(afterBoundary + 2);
						state = 'headers';
						progress = true;
					} else {
						throw new MultipartHttpError(400, 'malformed_multipart_boundary');
					}
				}
			}

			if (done && state !== 'done') {
				throw new MultipartHttpError(400, 'unexpected_eof_multipart');
			}
		}

		return { fields, file: fileResult };
	} catch (err) {
		if (activeWs) {
			activeWs.destroy();
			activeWs = null;
		}
		if (activePartPath) {
			safeUnlink(activePartPath);
			activePartPath = null;
		}
		clearFileResult();
		await reader.cancel('upload_aborted').catch(() => {});
		throw err;
	} finally {
		reader.releaseLock();
	}
}

export async function handleAssetMultipartPost(
	request: Request,
	options?: {
		diskProbe?: DiskSpaceProbe;
		minFreeBytes?: number;
		mediaRoot?: string;
		store?: StudioStore;
	}
): Promise<Response> {
	const mediaRoot = options?.mediaRoot ?? resolveMediaRoot();
	const stagingDir = join(mediaRoot, '.staging');
	let streamed: StreamedMultipartAsset;
	try {
		streamed = await streamMultipartAssetUpload(request, {
			stagingDir,
			diskProbe: options?.diskProbe,
			minFreeBytes: options?.minFreeBytes
		});
	} catch (err) {
		if (isEnospcError(err)) {
			return json(
				{
					ok: false,
					error: 'insufficient_storage',
					detail: err instanceof Error ? err.message : 'ENOSPC'
				},
				{ status: 507 }
			);
		}
		if (err instanceof MultipartHttpError) {
			return json({ ok: false, error: err.code }, { status: err.status });
		}
		return json(
			{
				ok: false,
				error: 'upload_stream_failed',
				detail: err instanceof Error ? err.message : String(err)
			},
			{ status: 400 }
		);
	}

	if (!streamed.file) {
		return json({ ok: false, error: 'file_required' }, { status: 400 });
	}

	const projectId = (streamed.fields.projectId ?? 'proj-creator-launch').trim() || 'proj-creator-launch';
	const sceneId = (streamed.fields.sceneId ?? '').trim() || null;
	const store = options?.store ?? getStudioStore();
	const project = store.getProject(projectId);
	if (!project) {
		safeUnlink(streamed.file.partPath);
		return json({ ok: false, error: 'project_not_found' }, { status: 404 });
	}

	const outDir = join(mediaRoot, 'projects', project.slug, 'imports');
	mkdirSync(outDir, { recursive: true });
	const { originalName, ext, kind, partPath, byteSize, sha256 } = streamed.file;
	const stem = originalName
		.slice(0, Math.max(1, originalName.length - ext.length))
		.replace(/[^a-zA-Z0-9._-]/g, '_')
		.slice(0, 72);
	const safeName = `${stem}${ext}`;
	const outPath = join(outDir, `${Date.now()}-${safeName}`);

	try {
		commitPartFileAtomic(partPath, outPath);
	} catch (err) {
		if (isEnospcError(err)) {
			return json({ ok: false, error: 'insufficient_storage' }, { status: 507 });
		}
		throw err;
	}

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId,
		engine: 'local-import',
		kind,
		prompt: `Imported ${originalName}`,
		outputPath: outPath,
		sha256,
		durationSeconds: 0,
		elapsedSeconds: 0,
		hearted: false,
		meta: { originalName, byteSize },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return json({ ok: true, asset });
}

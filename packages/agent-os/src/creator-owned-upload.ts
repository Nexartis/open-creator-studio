// SPDX-License-Identifier: MIT
// Hardened resumable Creator Cubi v2 owned-media multipart uploader.
// Parameterized HTTPS origin, automatic 25 MiB chunk sizing for >= 256 MiB files,
// 0o700/0o600 atomic checkpoints, 429 Retry-After pacing, 202 256 MiB rolling SHA-256 verification,
// MP4 `ftyp` & TOCTOU inode/mtime stability preflight, and strict JSON/origin checks.

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';

export const OWNED_MEDIA_MULTIPART_ROUTE = '/api/workspace/upload/multipart/';
export const OWNED_MEDIA_ZONE = 'owned_asset';
export const OWNED_MEDIA_CHECKPOINT_SCHEMA_V1 = 'creator-cubi/owned_asset/v1';

export const OWNED_MEDIA_DEFAULT_PART_BYTES = 8 * 1024 * 1024; // 8 MiB
export const OWNED_MEDIA_LARGE_FILE_THRESHOLD_BYTES = 256 * 1024 * 1024; // 256 MiB
export const OWNED_MEDIA_LARGE_PART_BYTES = 25 * 1024 * 1024; // 25 MiB
export const OWNED_MEDIA_MAX_PARTS = 10_000;
export const OWNED_MEDIA_MAX_FILE_BYTES = OWNED_MEDIA_LARGE_PART_BYTES * OWNED_MEDIA_MAX_PARTS;
export const OWNED_MEDIA_VERIFY_WINDOW_BYTES = 256 * 1024 * 1024; // 256 MiB

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_RESPONSE_BYTES = 1024 * 1024;
export const MAX_RETRY_AFTER_SECONDS = 3600;
export const DEFAULT_MAX_RATE_LIMIT_RETRIES = 12;
export const DEFAULT_MAX_TOTAL_RATE_LIMIT_WAIT_MS = 3_600_000;
const SESSION_ID_RE = /^mpu_[a-f0-9]{32}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ISO_MS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const BAD_NAME_RE = /[/\\\p{Cc}\p{Cf}\p{Cs}]/u;

export type OwnedMediaUploadPhase = 'checking' | 'uploading' | 'verifying' | 'done';

export interface OwnedMediaUploadProgress {
	phase: OwnedMediaUploadPhase;
	confirmedBytes: number;
	size: number;
}

export interface OwnedMediaAssetReceipt {
	ok: true;
	asset: {
		id: string;
		fileName: string;
		mediaKind: 'video';
		mimeType: 'video/mp4';
		byteSize: number;
		sha256: string;
		createdAt: string;
		visibility: 'private';
		registrationState: 'unregistered';
		playbackUrl: string;
	};
}

export interface UploadOwnedMediaOptions {
	/** Exact HTTPS origin of the Creator Cubi target (e.g. `https://creator.example.com`). */
	origin: string;
	/** Absolute path to the local MP4 file authorized by the host. */
	path: string;
	/** Exact byte size of the MP4 file. */
	size: number;
	/** Lowercase 64-char hex SHA-256 digest of the MP4 file. */
	sha256: string;
	/** Clean `.mp4` filename (5..180 chars, no slashes or control chars). */
	name: string;
	/** Private owner-isolated checkpoint directory (`0o700`). */
	checkpointDir: string;
	/** Optional explicit part size in bytes (must be within [8 MiB, 25 MiB] and <= 10,000 parts). */
	partSizeBytes?: number;
	/** Host-supplied authenticated no-redirect fetch transport. */
	fetch: (path: string, init: RequestInit) => Promise<Response>;
	/** Optional AbortSignal for cancellation. */
	signal?: AbortSignal;
	/** Optional progress callback. */
	onProgress?: (event: OwnedMediaUploadProgress) => unknown;
	/**
	 * When true, automatically sleeps for `Retry-After` on HTTP 429 (up to `maxRateLimitWaitMs`)
	 * before resuming instead of throwing `UploadError('RATE_LIMITED')`. Defaults to `false`.
	 */
	autoWaitOnRateLimit?: boolean;
	/** Maximum milliseconds to wait on a single 429 retry when `autoWaitOnRateLimit` is true. */
	maxRateLimitWaitMs?: number;
	/** Maximum number of 429 retries before failing with `RATE_LIMITED` (default: 12). */
	maxRateLimitRetries?: number;
	/** Cumulative maximum milliseconds spent sleeping on 429 retries across an upload (default: 1h). */
	maxTotalRateLimitWaitMs?: number;
	/** Allow private/loopback/metadata origins ONLY for isolated local tests. Defaults to `false`. */
	allowPrivateOriginForTests?: boolean;
	/** Optional sleep implementation for deterministic unit tests. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Optional clock for deterministic unit tests. */
	nowMs?: () => number;
}

interface CheckpointState {
	schema: string;
	origin: string;
	sha256: string;
	name: string;
	size: number;
	partSizeBytes: number;
	sessionId: string;
	phase: 'new' | 'starting' | 'parts' | 'putting' | 'verify' | 'done' | 'halted';
	count: number;
	verified: number;
	retryAt: number;
}

export class UploadError extends Error {
	readonly code: string;
	readonly status: number;
	readonly retryAfterSeconds: number;

	constructor(code: string, status = 0, retryAfterSeconds = 0) {
		super(code);
		this.name = 'UploadError';
		this.code = code;
		this.status = status;
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

function check(ok: unknown, code: string): asserts ok {
	if (!ok) throw new UploadError(code);
}

function hasExactShape(obj: unknown, keys: string): obj is Record<string, unknown> {
	const fields = keys.split(' ');
	return (
		Boolean(obj) &&
		typeof obj === 'object' &&
		!Array.isArray(obj) &&
		fields.length === Object.keys(obj as Record<string, unknown>).length &&
		fields.every((key) => Object.hasOwn(obj as object, key))
	);
}

function isValidSessionId(s: unknown): s is string {
	return typeof s === 'string' && SESSION_ID_RE.test(s);
}

function isValidTimestamp(s: unknown): s is string {
	return (
		typeof s === 'string' &&
		ISO_MS_RE.test(s) &&
		Number.isFinite(Date.parse(s)) &&
		new Date(s).toISOString() === s
	);
}

function isPrivateOrMetadataHost(rawHost: string): boolean {
	const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
	if (
		!host ||
		host === 'localhost' ||
		host.endsWith('.localhost') ||
		host.endsWith('.local') ||
		host.endsWith('.internal')
	) {
		return true;
	}
	const ipVer = isIP(host);
	if (ipVer === 4) {
		const parts = host.split('.').map(Number);
		if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
		const [a, b] = parts;
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 169 && b === 254) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true;
		return false;
	}
	if (ipVer === 6) {
		if (host === '::' || host === '::1') return true;
		if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true;
		if (host.startsWith('::ffff:')) {
			return isPrivateOrMetadataHost(host.slice('::ffff:'.length));
		}
		return false;
	}
	return false;
}

export function normalizeOwnedMediaOrigin(
	rawOrigin: string,
	options?: { allowPrivateOriginForTests?: boolean }
): string {
	check(typeof rawOrigin === 'string' && rawOrigin.trim().length > 0, 'INVALID_INPUT');
	const trimmed = rawOrigin.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new UploadError('INVALID_INPUT');
	}
	check(
		parsed.protocol === 'https:' &&
			Boolean(parsed.hostname) &&
			!parsed.username &&
			!parsed.password &&
			(parsed.pathname === '/' || parsed.pathname === '') &&
			!parsed.search &&
			!parsed.hash &&
			(options?.allowPrivateOriginForTests === true || !isPrivateOrMetadataHost(parsed.hostname)),
		'INVALID_INPUT'
	);
	return parsed.origin;
}

/**
 * Selects optimal multipart chunk size:
 * - For files >= 256 MiB, automatically chooses 25 MiB (`26_214_400` bytes) to stay well within
 *   15-minute rate-limit ceilings on multi-GiB DJ sets.
 * - For smaller files, uses 8 MiB (or larger if needed to keep part count <= 10,000).
 */
export function selectOwnedMediaPartSize(size: number, explicitPartSizeBytes?: number): number {
	const minRequired = Math.ceil(size / OWNED_MEDIA_MAX_PARTS);
	if (explicitPartSizeBytes !== undefined) {
		check(
			Number.isSafeInteger(explicitPartSizeBytes) &&
				explicitPartSizeBytes >= OWNED_MEDIA_DEFAULT_PART_BYTES &&
				explicitPartSizeBytes <= OWNED_MEDIA_LARGE_PART_BYTES &&
				explicitPartSizeBytes >= minRequired,
			'INVALID_INPUT'
		);
		return explicitPartSizeBytes;
	}
	if (size >= OWNED_MEDIA_LARGE_FILE_THRESHOLD_BYTES) {
		return Math.max(OWNED_MEDIA_LARGE_PART_BYTES, minRequired);
	}
	return Math.max(OWNED_MEDIA_DEFAULT_PART_BYTES, minRequired);
}

function totalPartsFor(size: number, partBytes: number): number {
	return Math.ceil(size / partBytes);
}

function lengthOfPart(size: number, partBytes: number, index: number): number {
	return Math.min(partBytes, size - index * partBytes);
}

function validateInputs(o: UploadOwnedMediaOptions): { origin: string; partBytes: number } {
	check(
		Boolean(o) &&
			typeof o.fetch === 'function' &&
			(!o.onProgress || typeof o.onProgress === 'function') &&
			typeof o.path === 'string' &&
			isAbsolute(o.path) &&
			/\.mp4$/i.test(o.path) &&
			typeof o.checkpointDir === 'string' &&
			isAbsolute(o.checkpointDir) &&
			typeof o.name === 'string' &&
			o.name.length > 4 &&
			o.name.length <= 180 &&
			o.name === o.name.trim() &&
			!BAD_NAME_RE.test(o.name) &&
			/\.mp4$/i.test(o.name) &&
			Number.isSafeInteger(o.size) &&
			o.size >= 12 &&
			o.size <= OWNED_MEDIA_MAX_FILE_BYTES &&
			typeof o.sha256 === 'string' &&
			SHA256_RE.test(o.sha256),
		'INVALID_INPUT'
	);
	const origin = normalizeOwnedMediaOrigin(o.origin, {
		allowPrivateOriginForTests: o.allowPrivateOriginForTests
	});
	const partBytes = selectOwnedMediaPartSize(o.size, o.partSizeBytes);
	return { origin, partBytes };
}

function assertActive(o: UploadOwnedMediaOptions): void {
	check(!o.signal?.aborted, 'CANCELLED');
}

async function emitProgress(
	o: UploadOwnedMediaOptions,
	phase: OwnedMediaUploadPhase,
	confirmedBytes: number
): Promise<void> {
	if (!o.onProgress) return;
	try {
		await o.onProgress({ phase, confirmedBytes, size: o.size });
	} catch {
		throw new UploadError('PROGRESS_INTERRUPTED');
	}
}

async function readPart(
	file: FileHandle,
	size: number,
	partBytes: number,
	index: number
): Promise<Buffer> {
	const bytes = Buffer.alloc(lengthOfPart(size, partBytes, index));
	let offset = 0;
	while (offset < bytes.length) {
		const result = await file.read(bytes, offset, bytes.length - offset, index * partBytes + offset);
		check(result.bytesRead > 0, 'SOURCE_CHANGED');
		offset += result.bytesRead;
	}
	return bytes;
}

function digestHex(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

async function preflight(file: FileHandle, o: UploadOwnedMediaOptions, partBytes: number) {
	const initial = await file.stat({ bigint: true });
	check(initial.isFile() && initial.size === BigInt(o.size), 'SOURCE_SIZE');
	async function stable() {
		const current = await stat(o.path, { bigint: true });
		check(
			current.dev === initial.dev &&
				current.ino === initial.ino &&
				current.size === initial.size &&
				current.ctimeNs === initial.ctimeNs &&
				current.mtimeNs === initial.mtimeNs,
			'SOURCE_CHANGED'
		);
	}
	await emitProgress(o, 'checking', 0);
	const hash = createHash('sha256');
	const hashes: string[] = [];
	const partsCount = totalPartsFor(o.size, partBytes);
	for (let i = 0; i < partsCount; i++) {
		assertActive(o);
		const bytes = await readPart(file, o.size, partBytes, i);
		if (i === 0) {
			check(
				bytes.toString('latin1', 4, 8) === 'ftyp' &&
					!['M4A ', 'M4B '].includes(bytes.toString('latin1', 8, 12)),
				'SOURCE_FORMAT'
			);
		}
		hash.update(bytes);
		hashes.push(digestHex(bytes));
	}
	check(hash.digest('hex') === o.sha256, 'SOURCE_HASH');
	await stable();
	return { stable, hashes };
}

function isFsCode(err: unknown, code: string): boolean {
	return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === code);
}

async function ensurePrivateDir(dir: string): Promise<string> {
	try {
		await mkdir(dir, { mode: 0o700 });
	} catch (err) {
		if (!isFsCode(err, 'EEXIST')) throw err;
	}
	const linfo = await lstat(dir);
	check(!linfo.isSymbolicLink() && linfo.isDirectory(), 'CHECKPOINT_DIRECTORY');
	const realDir = await realpath(dir);
	const expectedReal = join(await realpath(dirname(dir)), basename(dir));
	check(realDir === expectedReal, 'CHECKPOINT_DIRECTORY');
	if (process.platform !== 'win32') {
		check(
			(typeof process.getuid !== 'function' || linfo.uid === process.getuid()) &&
				(linfo.mode & 0o777) === 0o700,
			'CHECKPOINT_DIRECTORY'
		);
	}
	return realDir;
}

async function saveCheckpoint(filePath: string, dir: string, state: CheckpointState): Promise<void> {
	const next = `${filePath}.${process.pid}.${randomUUID()}.next`;
	let file: FileHandle | null = null;
	try {
		file = await open(next, 'wx', 0o600);
		await file.writeFile(JSON.stringify(state));
		await file.sync();
		await file.close();
		file = null;
		await rename(next, filePath);
	} catch (err) {
		if (file) {
			await file.close().catch(() => {});
		}
		await unlink(next).catch(() => {});
		throw err;
	}
	if (process.platform !== 'win32') {
		const folder = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		try {
			await folder.sync();
		} finally {
			await folder.close();
		}
	}
}

// The private file is a stable lock target, never an ownership flag. An empty
// SQLite write transaction holds an OS-backed lock until close or process exit.
// Never unlink a shared lock target while another process may be opening it.
async function lockCheckpoint(path: string): Promise<DatabaseSync> {
	// Use SQLite alone to open the file. Closing a separate descriptor in
	// this process can release another connection's POSIX advisory lock.
	try {
		const info = await lstat(path);
		check(
			info.isFile() && info.nlink === 1 &&
				(process.platform === 'win32' || typeof process.getuid !== 'function' || info.uid === process.getuid()),
			'CHECKPOINT_INVALID'
		);
	} catch (err) {
		if (!isFsCode(err, 'ENOENT')) throw err;
	}
	const db = new DatabaseSync(path);
	try {
		if (process.platform !== 'win32') await chmod(path, 0o600);
		db.exec('BEGIN IMMEDIATE');
		return db;
	} catch (err) {
		db.close();
		if (err instanceof Error && 'errcode' in err && err.errcode === 5) {
			throw new UploadError('CHECKPOINT_BUSY');
		}
		throw err;
	}
}

async function loadCheckpoint(
	filePath: string,
	o: UploadOwnedMediaOptions,
	origin: string,
	partBytes: number,
	legacy = false
): Promise<CheckpointState> {
	const fresh = (): CheckpointState => ({
		schema: OWNED_MEDIA_CHECKPOINT_SCHEMA_V1,
		origin,
		sha256: o.sha256,
		name: o.name,
		size: o.size,
		partSizeBytes: partBytes,
		sessionId: '',
		phase: 'new',
		count: 0,
		verified: 0,
		retryAt: 0
	});
	let file: FileHandle;
	try {
		file = await open(filePath, READ_FLAGS);
	} catch (err) {
		if (!isFsCode(err, 'ENOENT')) throw err;
		// A pre-upgrade checkpoint remains authoritative for its original upload.
		if (legacy) return fresh();
		return loadCheckpoint(join(o.checkpointDir, `${o.sha256}.json`), o, origin, partBytes, true);
	}
	const invalid = 'CHECKPOINT_INVALID';
	try {
		const info = await file.stat();
		check(
			info.isFile() &&
				info.nlink === 1 &&
				info.size <= 4096 &&
				(process.platform === 'win32' ||
					((typeof process.getuid !== 'function' || info.uid === process.getuid()) &&
						(info.mode & 0o777) === 0o600)),
			invalid
		);
		const text = await file.readFile('utf8');
		let data: unknown;
		try {
			data = JSON.parse(text);
		} catch {
			throw new UploadError(invalid);
		}
		check(
			hasExactShape(
				data,
				'schema origin sha256 name size partSizeBytes sessionId phase count verified retryAt'
			) &&
				JSON.stringify(data) === text &&
				data.schema === OWNED_MEDIA_CHECKPOINT_SCHEMA_V1 &&
				data.sha256 === o.sha256 &&
				data.size === o.size &&
				typeof data.origin === 'string' &&
				typeof data.name === 'string' &&
				typeof data.partSizeBytes === 'number',
			invalid
		);
		if (data.origin !== origin || data.name !== o.name || data.partSizeBytes !== partBytes) {
			if (legacy) return fresh();
			throw new UploadError(invalid);
		}
		const { count, verified, retryAt, phase, sessionId } = data;
		const n = totalPartsFor(o.size, partBytes);
		check(
			typeof count === 'number' &&
				Number.isInteger(count) &&
				count >= 0 &&
				count <= n &&
				typeof verified === 'number' &&
				Number.isInteger(verified) &&
				verified >= 0 &&
				verified < o.size &&
				verified % OWNED_MEDIA_VERIFY_WINDOW_BYTES === 0 &&
				typeof retryAt === 'number' &&
				Number.isSafeInteger(retryAt) &&
				retryAt >= 0 &&
				typeof sessionId === 'string',
			invalid
		);
		if (phase === 'starting') throw new UploadError('INIT_UNCONFIRMED');
		if (phase === 'halted') throw new UploadError('RECONCILE');
		check(
			(phase === 'new' && !sessionId && count === 0 && !verified) ||
				(isValidSessionId(sessionId) &&
					(((phase === 'parts' || (phase === 'putting' && count < n)) && verified === 0) ||
						((phase === 'verify' || phase === 'done') && count === n))),
			invalid
		);
		return {
			schema: OWNED_MEDIA_CHECKPOINT_SCHEMA_V1,
			origin,
			sha256: o.sha256,
			name: o.name,
			size: o.size,
			partSizeBytes: partBytes,
			sessionId,
			phase: phase as CheckpointState['phase'],
			count,
			verified,
			retryAt
		};
	} finally {
		await file.close();
	}
}

export function parseRetryAfterSeconds(raw: string | null, nowMs = Date.now()): number {
	if (!raw) return 900;
	const trimmed = raw.trim();
	const seconds = /^\d+$/.test(trimmed)
		? Number(trimmed)
		: Math.ceil((Date.parse(trimmed) - nowMs) / 1000);
	if (!Number.isSafeInteger(seconds) || seconds <= 0) return 900;
	return Math.min(MAX_RETRY_AFTER_SECONDS, seconds);
}

async function readStrictJson(response: Response): Promise<unknown> {
	const stream = response.body;
	const invalid = 'BAD_RESPONSE';
	check(
		Boolean(stream) &&
			response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json',
		invalid
	);
	const reader = stream!.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			size += value.length;
			check(size <= MAX_RESPONSE_BYTES, invalid);
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
		const data: unknown = JSON.parse(text);
		check(JSON.stringify(data) === text, invalid);
		return data;
	} catch {
		throw new UploadError(invalid);
	}
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return;
	await new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new UploadError('CANCELLED'));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new UploadError('CANCELLED'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

async function sendRequest(
	o: UploadOwnedMediaOptions,
	origin: string,
	endpoint: string,
	method: 'GET' | 'POST' | 'PUT',
	body?: string | Uint8Array
): Promise<{ status: number; body: unknown }> {
	assertActive(o);
	const nowMs = o.nowMs ?? (() => Date.now());
	const routePath = OWNED_MEDIA_MULTIPART_ROUTE + endpoint;
	const headers = new Headers({ Accept: 'application/json' });
	if (body !== undefined) {
		headers.set('Content-Type', method === 'POST' ? 'application/json' : 'application/octet-stream');
	}
	const init: RequestInit = {
		method,
		headers,
		body: body as BodyInit | undefined,
		redirect: 'error',
		cache: 'no-store',
		credentials: 'omit',
		signal: o.signal
	};
	let response: Response;
	try {
		response = await o.fetch(routePath, init);
	} catch (err) {
		if (err instanceof UploadError && err.code === 'DISPATCH_REFUSED') throw err;
		assertActive(o);
		throw new UploadError('TRANSPORT');
	}
	check(response instanceof Response, 'BAD_RESPONSE');
	try {
		check(!response.redirected && (!response.url || response.url === origin + routePath), 'WRONG_ORIGIN');
		const status = response.status;
		if (status === 429) {
			throw new UploadError(
				'RATE_LIMITED',
				status,
				parseRetryAfterSeconds(response.headers.get('retry-after'), nowMs())
			);
		}
		if (!response.ok) {
			throw new UploadError(status === 401 || status === 403 ? 'DENIED' : 'HTTP_ERROR', status);
		}
		return { status, body: await readStrictJson(response) };
	} catch (err) {
		await response.body?.cancel().catch(() => {});
		if (err instanceof UploadError) throw err;
		assertActive(o);
		throw new UploadError('TRANSPORT');
	}
}

function verifyManifest(body: unknown, state: CheckpointState): boolean {
	const invalid = 'SESSION_MISMATCH';
	check(
		hasExactShape(body, 'sessions') && Array.isArray(body.sessions) && body.sessions.length === 1,
		invalid
	);
	const row = body.sessions[0];
	const { size, partSizeBytes, sessionId, phase, count } = state;
	const totalParts = totalPartsFor(size, partSizeBytes);
	check(
		hasExactShape(
			row,
			'sessionId zone artifact contentDid fileName mimeType totalBytes partSizeBytes totalParts status createdAt updatedAt uploadedPartCount uploadedParts'
		) &&
			row.sessionId === sessionId &&
			row.zone === OWNED_MEDIA_ZONE &&
			row.artifact === 'stream.mp4' &&
			row.contentDid === null &&
			row.fileName === state.name &&
			row.mimeType === 'video/mp4' &&
			row.totalBytes === size &&
			row.partSizeBytes === partSizeBytes &&
			row.totalParts === totalParts &&
			isValidTimestamp(row.createdAt) &&
			isValidTimestamp(row.updatedAt) &&
			Array.isArray(row.uploadedParts) &&
			row.uploadedPartCount === row.uploadedParts.length,
		invalid
	);
	if (row.status === 'completed') {
		check((phase === 'verify' || phase === 'done') && row.uploadedPartCount === 0, invalid);
		return true;
	}
	check(
		row.status === 'in_progress' &&
			phase !== 'done' &&
			(row.uploadedPartCount === count || (phase === 'putting' && row.uploadedPartCount === count + 1)) &&
			(row.uploadedParts as unknown[]).every(
				(part, i) =>
					hasExactShape(part, 'partNumber byteSize') &&
					part.partNumber === i + 1 &&
					part.byteSize === lengthOfPart(size, partSizeBytes, i)
			),
		invalid
	);
	if (phase === 'putting') {
		state.count = (row.uploadedParts as unknown[]).length;
		state.phase = 'parts';
	}
	return false;
}

function verifyReceipt(
	body: unknown,
	state: CheckpointState,
	replay: boolean
): OwnedMediaAssetReceipt {
	const invalid = 'RECEIPT_MISMATCH';
	check(
		((!replay && hasExactShape(body, 'ok sessionId asset')) ||
			(hasExactShape(body, 'ok sessionId asset idempotent') && body.idempotent === true)) &&
			body.ok === true &&
			body.sessionId === state.sessionId,
		invalid
	);
	const value = (body as Record<string, unknown>).asset;
	const id = `om_${state.sessionId.slice(4)}`;
	const playbackUrl = `/api/workspace/owned-media/${id}/play`;
	check(
		hasExactShape(
			value,
			'id fileName mediaKind mimeType byteSize sha256 createdAt visibility registrationState playbackUrl'
		) &&
			value.id === id &&
			value.fileName === state.name &&
			value.mediaKind === 'video' &&
			value.mimeType === 'video/mp4' &&
			value.byteSize === state.size &&
			value.sha256 === state.sha256 &&
			isValidTimestamp(value.createdAt) &&
			value.visibility === 'private' &&
			value.registrationState === 'unregistered' &&
			value.playbackUrl === playbackUrl,
		invalid
	);
	return {
		ok: true,
		asset: {
			id,
			fileName: state.name,
			mediaKind: 'video',
			mimeType: 'video/mp4',
			byteSize: state.size,
			sha256: state.sha256,
			createdAt: value.createdAt as string,
			visibility: 'private',
			registrationState: 'unregistered',
			playbackUrl
		}
	};
}

interface RateLimitBudget {
	retriesUsed: number;
	totalWaitMs: number;
}

async function requestWithOptionalRateLimitWait(
	o: UploadOwnedMediaOptions,
	origin: string,
	endpoint: string,
	method: 'GET' | 'POST' | 'PUT',
	body: string | Uint8Array | undefined,
	onRateLimitPersist: (retryAfterSec: number) => Promise<void>,
	budget: RateLimitBudget,
	beforeAttempt?: () => Promise<void>
): Promise<{ status: number; body: unknown }> {
	const sleepFn = o.sleep ?? defaultSleep;
	const maxSingleWaitMs = Math.min(
		MAX_RETRY_AFTER_SECONDS * 1000,
		o.maxRateLimitWaitMs ?? 16 * 60_000
	);
	const maxRetries = Math.max(
		0,
		Math.min(100, Math.round(o.maxRateLimitRetries ?? DEFAULT_MAX_RATE_LIMIT_RETRIES))
	);
	const maxTotalWaitMs = Math.max(
		0,
		Math.round(o.maxTotalRateLimitWaitMs ?? DEFAULT_MAX_TOTAL_RATE_LIMIT_WAIT_MS)
	);
	for (;;) {
		if (beforeAttempt) await beforeAttempt();
		try {
			return await sendRequest(o, origin, endpoint, method, body);
		} catch (err) {
			if (err instanceof UploadError && err.code === 'RATE_LIMITED' && o.autoWaitOnRateLimit) {
				const waitMs = err.retryAfterSeconds * 1000;
				if (
					waitMs <= maxSingleWaitMs &&
					budget.retriesUsed < maxRetries &&
					budget.totalWaitMs + waitMs <= maxTotalWaitMs
				) {
					budget.retriesUsed += 1;
					budget.totalWaitMs += waitMs;
					await onRateLimitPersist(err.retryAfterSeconds);
					await sleepFn(waitMs, o.signal);
					assertActive(o);
					continue;
				}
			}
			throw err;
		}
	}
}

async function runTransfer(
	o: UploadOwnedMediaOptions,
	origin: string,
	file: FileHandle,
	s: CheckpointState,
	checkpointPath: string
): Promise<OwnedMediaAssetReceipt> {
	const { size, name, sha256, partSizeBytes } = s;
	const nowMs = o.nowMs ?? (() => Date.now());
	const { stable, hashes } = await preflight(file, o, partSizeBytes);
	const persist = () => saveCheckpoint(checkpointPath, o.checkpointDir, s);
	const n = totalPartsFor(size, partSizeBytes);
	const rateLimitBudget: RateLimitBudget = { retriesUsed: 0, totalWaitMs: 0 };
	let putAttempted = false;

	const persistRateLimit = async (retryAfterSec: number) => {
		s.retryAt = nowMs() + retryAfterSec * 1000;
		await persist();
	};

	try {
		assertActive(o);
		if (s.phase === 'new') {
			const { status, body } = await requestWithOptionalRateLimitWait(
				o,
				origin,
				'init',
				'POST',
				JSON.stringify({ zone: OWNED_MEDIA_ZONE, fileName: name, totalBytes: size, partSizeBytes }),
				async (retryAfterSec) => {
					// A confirmed 429 did not create a session. Keep the full wait
					// across cancellation or process exit, without blocking a later retry.
					s.phase = 'new';
					await persistRateLimit(retryAfterSec);
				},
				rateLimitBudget,
				async () => {
					assertActive(o);
					s.phase = 'starting';
					s.retryAt = 0;
					await persist();
				}
			);
			check(
				status === 201 &&
					hasExactShape(
						body,
						'ok resumed sessionId partSizeBytes totalParts uploadedPartCount uploadedParts'
					) &&
					body.ok === true &&
					body.resumed === false &&
					isValidSessionId(body.sessionId) &&
					body.partSizeBytes === partSizeBytes &&
					body.totalParts === n &&
					body.uploadedPartCount === 0 &&
					Array.isArray(body.uploadedParts) &&
					body.uploadedParts.length === 0,
				'INIT_UNCONFIRMED'
			);
			s.sessionId = body.sessionId as string;
			s.phase = 'parts';
			s.retryAt = 0;
			await persist();
		}

		const sessionId = s.sessionId;
		const detail = await requestWithOptionalRateLimitWait(
			o,
			origin,
			`init?zone=${OWNED_MEDIA_ZONE}&sessionId=${sessionId}`,
			'GET',
			undefined,
			persistRateLimit,
			rateLimitBudget
		);
		check(detail.status === 200, 'SESSION_MISMATCH');
		const replay = verifyManifest(detail.body, s);
		const confirmed = () => Math.min(size, s.count * partSizeBytes);
		s.retryAt = 0;
		await persist();
		if (s.phase === 'parts') await emitProgress(o, 'uploading', confirmed());

		while (s.count < n) {
			assertActive(o);
			const partNumber = s.count + 1;
			const bytes = await readPart(file, size, partSizeBytes, s.count);
			check(digestHex(bytes) === hashes[s.count], 'SOURCE_CHANGED');
			await stable();
			assertActive(o);
			s.phase = 'putting';
			await persist();
			putAttempted = true;
			const { status, body } = await requestWithOptionalRateLimitWait(
				o,
				origin,
				`part?sessionId=${sessionId}&partNumber=${partNumber}`,
				'PUT',
				bytes,
				persistRateLimit,
				rateLimitBudget
			);
			check(
				status === 200 &&
					hasExactShape(
						body,
						'ok sessionId partNumber etag byteSize sha256 uploadedPartCount totalParts'
					) &&
					body.ok === true &&
					body.sessionId === sessionId &&
					body.partNumber === partNumber &&
					typeof body.etag === 'string' &&
					body.etag.length > 0 &&
					body.byteSize === bytes.length &&
					body.sha256 === hashes[s.count] &&
					body.uploadedPartCount === partNumber &&
					body.totalParts === n,
				'PART_MISMATCH'
			);
			putAttempted = false;
			s.count = partNumber;
			s.phase = 'parts';
			s.retryAt = 0;
			await persist();
			await emitProgress(o, 'uploading', confirmed());
		}

		if (!replay) {
			s.phase = 'verify';
			await persist();
		}

		for (;;) {
			await emitProgress(o, 'verifying', size);
			await stable();
			assertActive(o);
			const { status, body } = await requestWithOptionalRateLimitWait(
				o,
				origin,
				'complete',
				'POST',
				JSON.stringify({ sessionId, sha256 }),
				persistRateLimit,
				rateLimitBudget
			);
			if (status === 202) {
				check(
					!replay &&
						hasExactShape(body, 'ok sessionId verifying verifiedBytes') &&
						body.ok === true &&
						body.sessionId === sessionId &&
						body.verifying === true &&
						typeof body.verifiedBytes === 'number' &&
						body.verifiedBytes > s.verified &&
						body.verifiedBytes < size &&
						body.verifiedBytes % OWNED_MEDIA_VERIFY_WINDOW_BYTES === 0,
					'VERIFICATION_MISMATCH'
				);
				s.verified = body.verifiedBytes as number;
				s.retryAt = 0;
				await persist();
				continue;
			}
			check(status === 200, 'RECEIPT_MISMATCH');
			const result = verifyReceipt(body, s, replay);
			s.phase = 'done';
			s.retryAt = 0;
			await persist();
			await emitProgress(o, 'done', size);
			return result;
		}
	} catch (err) {
		if (!(err instanceof UploadError)) throw err;
		if (s.phase === 'starting') {
			if (err.code === 'DISPATCH_REFUSED' || [400, 401, 403, 413, 415, 429].includes(err.status)) {
				s.phase = 'new';
			} else throw new UploadError('INIT_UNCONFIRMED', err.status);
		}
		if (putAttempted && [400, 401, 403, 413, 415, 429].includes(err.status)) {
			s.phase = 'parts';
		}
		if (err.code === 'RATE_LIMITED') {
			s.retryAt = nowMs() + err.retryAfterSeconds * 1000;
		}
		if (
			['PART_MISMATCH', 'VERIFICATION_MISMATCH', 'RECEIPT_MISMATCH', 'BAD_RESPONSE', 'WRONG_ORIGIN'].includes(
				err.code
			)
		) {
			s.phase = 'halted';
		}
		await persist();
		throw err;
	}
}

/**
 * Upload one operator-approved MP4 to the private owned-media library of the authenticated Creator Cubi owner.
 * Automatically selects 25 MiB chunks for >= 256 MiB files and persists 0o600 atomic resumable checkpoints.
 */
export async function uploadOwnedMedia(options: UploadOwnedMediaOptions): Promise<OwnedMediaAssetReceipt> {
	try {
		const o = { ...options };
		const { origin, partBytes } = validateInputs(o);
		const nowMs = o.nowMs ?? (() => Date.now());
		assertActive(o);
		const safeCheckpointDir = await ensurePrivateDir(o.checkpointDir);
		o.checkpointDir = safeCheckpointDir;
		const identity = JSON.stringify([origin, o.sha256, o.size, o.name, partBytes]);
		const key = createHash('sha256').update(identity).digest('hex');
		const checkpointPath = join(safeCheckpointDir, `${key}.json`);
		const guard = await lockCheckpoint(`${checkpointPath}.lck`);
		try {
			const state = await loadCheckpoint(checkpointPath, o, origin, partBytes);
			const delaySeconds = Math.ceil((state.retryAt - nowMs()) / 1000);
			if (delaySeconds > 0) {
				if (o.autoWaitOnRateLimit && delaySeconds * 1000 <= (o.maxRateLimitWaitMs ?? 16 * 60_000)) {
					const sleepFn = o.sleep ?? defaultSleep;
					await sleepFn(delaySeconds * 1000, o.signal);
					assertActive(o);
				} else {
					throw new UploadError('RATE_LIMITED', 429, delaySeconds);
				}
			}
			state.retryAt = 0;
			const srcLstat = await lstat(o.path);
			check(!srcLstat.isSymbolicLink() && srcLstat.isFile(), 'SOURCE_PATH');
			const realSourcePath = await realpath(o.path);
			const expectedRealSource = join(await realpath(dirname(o.path)), basename(o.path));
			check(realSourcePath === expectedRealSource, 'SOURCE_PATH');
			o.path = realSourcePath;
			const file = await open(realSourcePath, READ_FLAGS);
			try {
				return await runTransfer(o, origin, file, state, checkpointPath);
			} finally {
				await file.close();
			}
		} finally {
			guard.close();
		}
	} catch (err) {
		if (err instanceof UploadError) throw err;
		throw new UploadError('LOCAL_IO');
	}
}

// SPDX-License-Identifier: MIT
// Configurable local/external Media Root registry with unified sensitive-path denylist,
// symlink root & component refusal, and O_NOFOLLOW fd-verified handoff media opening.

import { createHash } from 'node:crypto';
import {
	closeSync,
	constants as fsConstants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

const SAFE_PATH_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

const BLOCKED_SYSTEM_PREFIXES = [
	'/etc',
	'/proc',
	'/sys',
	'/dev',
	'/var',
	'/usr',
	'/boot',
	'/root',
	'/opt',
	'/srv',
	'/bin',
	'/sbin',
	'/System',
	'/private/etc',
	'/private/var',
	'/Library/Keychains'
] as const;

const BLOCKED_HOME_SUBDIRS = [
	'.ssh',
	'.gnupg',
	'.config',
	'.local',
	'.aws',
	'.kube',
	'.gemini',
	'.claude',
	'.agents',
	'.openclaw',
	'Library/Keychains'
] as const;

export function assertSafePathSegment(value: string, label = 'identifier'): string {
	const trimmed = typeof value === 'string' ? value.trim() : '';
	if (!trimmed || !SAFE_PATH_SEGMENT_RE.test(trimmed) || trimmed.includes('..')) {
		throw new MediaRootError(
			'media_root_path_invalid',
			`Invalid ${label}: must match ${SAFE_PATH_SEGMENT_RE.source} without path traversal.`,
			400
		);
	}
	return trimmed;
}

export interface MediaRootEntry {
	id: string;
	path: string;
	resolvedPath?: string;
	online: boolean;
}

export type MediaRootErrorCode =
	| 'media_root_escape_refused'
	| 'media_root_offline'
	| 'media_root_path_invalid'
	| 'media_root_sensitive_path_blocked'
	| 'media_root_symlink_refused'
	| 'media_root_sha256_mismatch';

export class MediaRootError extends Error {
	constructor(
		readonly code: MediaRootErrorCode,
		message: string,
		readonly httpStatus: number
	) {
		super(message);
		this.name = 'MediaRootError';
	}
}

/**
 * Unified sensitive-path denylist enforced on both write and load (Board H6).
 * Blocks `/`, `$HOME`, system trees (`/etc`, `/proc`, `/sys`, `/dev`, `/var`, `/usr`, `/boot`,
 * `/root`, `/opt`, `/srv`, `/run` except `/run/media`), and sensitive credential/config dirs
 * under `$HOME` (`~/.ssh`, `~/.gnupg`, `~/.config`, `~/.local`, `~/.aws`, `~/.kube`,
 * `~/.gemini`, `~/.claude`, `~/.agents`, `~/.openclaw`).
 */
export function isBlockedSensitivePath(candidatePath: string, homeOverride?: string): boolean {
	if (!candidatePath || typeof candidatePath !== 'string' || candidatePath.includes('\0')) {
		return true;
	}
	const normalized = candidatePath.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
	const homeRaw = homeOverride ?? homedir();
	const homeNorm = homeRaw.replace(/\\/g, '/').replace(/\/+$/, '');

	// Never allow filesystem root or exact $HOME root
	if (normalized === '/' || (homeNorm && normalized === homeNorm)) {
		return true;
	}

	// Block `/run` except `/run/media` (removable external media mounts)
	if (normalized === '/run' || normalized.startsWith('/run/')) {
		if (normalized === '/run/media' || normalized.startsWith('/run/media/')) {
			return false;
		}
		return true;
	}

	// Block sensitive OS system prefixes
	for (const prefix of BLOCKED_SYSTEM_PREFIXES) {
		if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
			return true;
		}
	}

	// Block sensitive credential/config directories inside $HOME
	if (homeNorm) {
		for (const sub of BLOCKED_HOME_SUBDIRS) {
			const target = `${homeNorm}/${sub}`;
			if (normalized === target || normalized.startsWith(`${target}/`)) {
				return true;
			}
		}
	}

	return false;
}

/**
 * Returns true if any existing path component from filesystem root to `targetPath` is a symlink.
 * Fails closed (`true`) if the path contains NUL bytes or cannot be safely inspected.
 */
export function hasSymlinkComponent(targetPath: string): boolean {
	if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
		return true;
	}
	const abs = resolve(targetPath);
	const parsed = parse(abs);
	let current = parsed.root;
	const tail = abs.slice(parsed.root.length);
	const splitRe = sep === '/' ? /\/+/ : /[\\/]+/;
	const segments = tail.split(splitRe).filter((seg) => seg.length > 0 && seg !== '.');

	for (const seg of segments) {
		current = join(current, seg);
		try {
			const st = lstatSync(current);
			if (st.isSymbolicLink()) {
				return true;
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
			if (code === 'ENOENT' || code === 'ENOTDIR') {
				return false;
			}
			return true;
		}
	}
	return false;
}

export function resolveMediaRoots(
	env: Record<string, string | undefined>,
	fallbackRoot: string
): MediaRootEntry[] {
	const raw = env.OPEN_CREATOR_MEDIA_ROOTS?.trim() || env.NEXARTIS_MEDIA_ROOTS?.trim();
	const rawPaths = raw
		? raw
				.split(delimiter)
				.map((s) => s.trim())
				.filter(Boolean)
		: [];
	const paths = rawPaths.length > 0 ? rawPaths : [fallbackRoot];
	if (fallbackRoot && !paths.some((p) => resolve(p) === resolve(fallbackRoot))) {
		paths.push(fallbackRoot);
	}

	const entries: MediaRootEntry[] = [];
	for (let idx = 0; idx < paths.length; idx++) {
		const entryPath = paths[idx];
		const abs = resolve(entryPath);
		// Enforce sensitive-path denylist on load
		if (isBlockedSensitivePath(abs)) {
			continue;
		}
		const online = existsSync(abs);
		let resolvedPath: string | undefined;
		if (online) {
			try {
				if (hasSymlinkComponent(abs)) {
					// Reject symlinked roots on load
					continue;
				}
				const lst = lstatSync(abs);
				if (lst.isSymbolicLink() || !lst.isDirectory()) {
					continue;
				}
				const real = realpathSync(abs);
				if (isBlockedSensitivePath(real)) {
					continue;
				}
				resolvedPath = real;
			} catch {
				resolvedPath = undefined;
			}
		}
		entries.push({
			id: idx === 0 ? 'primary' : `root-${idx}`,
			path: abs,
			resolvedPath,
			online: Boolean(resolvedPath)
		});
	}
	return entries;
}

function isInsideRoot(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function assertPathWithinMediaRoots(
	targetPath: string,
	roots: ReadonlyArray<MediaRootEntry>
): { realPath: string; rootId: string } {
	if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
		throw new MediaRootError('media_root_path_invalid', 'Media path is required.', 400);
	}
	const abs = resolve(targetPath);
	if (isBlockedSensitivePath(abs)) {
		throw new MediaRootError(
			'media_root_sensitive_path_blocked',
			`Refused sensitive media path: ${abs}`,
			403
		);
	}
	if (!existsSync(abs)) {
		throw new MediaRootError('media_root_offline', `Media path is offline or missing: ${abs}`, 404);
	}
	if (hasSymlinkComponent(abs)) {
		throw new MediaRootError(
			'media_root_symlink_refused',
			`Symlink path components are forbidden: ${abs}`,
			403
		);
	}
	const realPath = realpathSync(abs);
	if (isBlockedSensitivePath(realPath)) {
		throw new MediaRootError(
			'media_root_sensitive_path_blocked',
			`Refused sensitive resolved path: ${realPath}`,
			403
		);
	}
	for (const root of roots) {
		if (
			root.online &&
			root.resolvedPath &&
			!isBlockedSensitivePath(root.resolvedPath) &&
			!hasSymlinkComponent(root.resolvedPath) &&
			isInsideRoot(realPath, root.resolvedPath)
		) {
			return { realPath, rootId: root.id };
		}
	}
	throw new MediaRootError(
		'media_root_escape_refused',
		`Resolved media path is outside all configured media roots: ${realPath}`,
		403
	);
}

export interface VerifiedHandoffMediaHandle {
	fd: number;
	realPath: string;
	rootId: string;
	sizeBytes: number;
	sha256: string;
}

/**
 * Opens an incoming handoff media file safely without TOCTOU or symlink escapes:
 * 1. Validates `expectedSha256`, rejects sensitive paths, and rejects any symlink path component.
 * 2. Confirms confinement within an authorized, non-symlink, non-sensitive media root.
 * 3. Opens the file with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`.
 * 4. Calls `fstatSync(fd)` to require a regular file (never FIFO/socket/device/dir).
 * 5. Computes SHA-256 directly on the exact opened `fd` and compares against `expectedSha256`.
 * Caller MUST close `handle.fd` when finished. On any failure, `fd` is closed before throwing.
 */
export function openVerifiedHandoffMediaFd(
	filePath: string,
	expectedSha256: string,
	roots: ReadonlyArray<MediaRootEntry>
): VerifiedHandoffMediaHandle {
	if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) {
		throw new MediaRootError(
			'media_root_path_invalid',
			'Expected SHA-256 must be a 64-char lowercase hex digest.',
			400
		);
	}
	if (!filePath || typeof filePath !== 'string' || !isAbsolute(filePath) || filePath.includes('\0')) {
		throw new MediaRootError(
			'media_root_path_invalid',
			'Handoff media path must be an absolute path without NUL bytes.',
			400
		);
	}

	const checked = assertPathWithinMediaRoots(filePath, roots);

	const preStat = lstatSync(checked.realPath);
	if (preStat.isSymbolicLink() || !preStat.isFile()) {
		throw new MediaRootError(
			'media_root_symlink_refused',
			`Handoff media target must be a regular non-symlink file: ${checked.realPath}`,
			403
		);
	}

	const flags =
		fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

	let fd: number;
	try {
		fd = openSync(checked.realPath, flags);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
		if (code === 'ELOOP') {
			throw new MediaRootError(
				'media_root_symlink_refused',
				`Refused symlink on open(O_NOFOLLOW): ${checked.realPath}`,
				403
			);
		}
		throw new MediaRootError(
			'media_root_offline',
			`Failed to open handoff media file: ${checked.realPath}`,
			404
		);
	}

	try {
		const st = fstatSync(fd);
		if (!st.isFile()) {
			throw new MediaRootError(
				'media_root_path_invalid',
				`Handoff media fd is not a regular file: ${checked.realPath}`,
				403
			);
		}

		const hasher = createHash('sha256');
		const buf = Buffer.allocUnsafe(256 * 1024);
		let offset = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, offset);
			if (n === 0) break;
			hasher.update(n === buf.length ? buf : buf.subarray(0, n));
			offset += n;
		}
		const actualSha = hasher.digest('hex');
		if (actualSha !== expectedSha256) {
			throw new MediaRootError(
				'media_root_sha256_mismatch',
				`Handoff media SHA-256 mismatch (expected ${expectedSha256}, got ${actualSha}).`,
				403
			);
		}

		return {
			fd,
			realPath: checked.realPath,
			rootId: checked.rootId,
			sizeBytes: st.size,
			sha256: actualSha
		};
	} catch (err) {
		try {
			closeSync(fd);
		} catch {
			// Best-effort close on failure
		}
		throw err;
	}
}

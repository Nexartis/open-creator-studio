// SPDX-License-Identifier: MIT
// Configurable local/external Media Root registry with symlink-escape refusal.

import { existsSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, relative, resolve } from 'node:path';

const SAFE_PATH_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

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

export class MediaRootError extends Error {
	constructor(
		readonly code: 'media_root_escape_refused' | 'media_root_offline' | 'media_root_path_invalid',
		message: string,
		readonly httpStatus: number
	) {
		super(message);
		this.name = 'MediaRootError';
	}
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

	return paths.map((entryPath, idx) => {
		const abs = resolve(entryPath);
		const online = existsSync(abs);
		let resolvedPath: string | undefined;
		if (online) {
			try {
				resolvedPath = realpathSync(abs);
			} catch {
				resolvedPath = undefined;
			}
		}
		return {
			id: idx === 0 ? 'primary' : `root-${idx}`,
			path: abs,
			resolvedPath,
			online: Boolean(resolvedPath)
		};
	});
}

function isInsideRoot(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function assertPathWithinMediaRoots(
	targetPath: string,
	roots: ReadonlyArray<MediaRootEntry>
): { realPath: string; rootId: string } {
	if (!targetPath || typeof targetPath !== 'string') {
		throw new MediaRootError('media_root_path_invalid', 'Media path is required.', 400);
	}
	const abs = resolve(targetPath);
	if (!existsSync(abs)) {
		throw new MediaRootError('media_root_offline', `Media path is offline or missing: ${abs}`, 404);
	}
	const realPath = realpathSync(abs);
	for (const root of roots) {
		if (root.online && root.resolvedPath && isInsideRoot(realPath, root.resolvedPath)) {
			return { realPath, rootId: root.id };
		}
	}
	throw new MediaRootError(
		'media_root_escape_refused',
		`Resolved media path is outside all configured media roots: ${realPath}`,
		403
	);
}

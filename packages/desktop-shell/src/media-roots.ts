// SPDX-License-Identifier: MIT
// Configurable local/external Media Root registry with symlink-escape refusal.

import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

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
	const raw = env.NEXARTIS_MEDIA_ROOTS?.trim();
	const paths = raw
		? raw
				.split(':')
				.map((s) => s.trim())
				.filter(Boolean)
		: [fallbackRoot];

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

// SPDX-License-Identifier: MIT
// Persistent user-linked local media folders (outside the app bundle, symlink-safe).

import { randomUUID } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { type MediaRootEntry, resolveMediaRoots } from '@open-creator-studio/desktop-shell';
import { resolveMediaRoot, resolveStudioDataDir } from './studio-store';

export interface LinkedFolderRecord {
	id: string;
	path: string;
	label: string;
	addedAt: string;
}

export interface LinkedFolderStatus extends LinkedFolderRecord {
	online: boolean;
}

const MAX_LINKED_FOLDERS = 24;

function linkedFoldersConfigPath(): string {
	const dir = resolveStudioDataDir();
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	return join(dir, 'linked-folders.json');
}

function expandHomeDir(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === '~') return homedir();
	if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
		return join(homedir(), trimmed.slice(2));
	}
	return trimmed;
}

function isBlockedSensitivePath(realPath: string): boolean {
	const home = homedir();
	const normalized = realPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
	const homeNorm = home.replace(/\\/g, '/').replace(/\/+$/, '');

	// Never link filesystem root or the entire home directory directly
	if (normalized === '/' || normalized === homeNorm) return true;

	// Block OS system roots
	const blockedSystemPrefixes = [
		'/etc',
		'/System',
		'/usr',
		'/bin',
		'/sbin',
		'/var',
		'/private/etc',
		'/private/var',
		'/Library/Keychains',
		'/proc',
		'/sys',
		'/dev'
	];
	for (const prefix of blockedSystemPrefixes) {
		if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
	}

	// Block sensitive credential/config directories inside home
	const blockedHomeSubdirs = [
		'.ssh',
		'.aws',
		'.gnupg',
		'.kube',
		'.config',
		'.gemini',
		'.claude',
		'.openclaw',
		'Library/Keychains'
	];
	for (const sub of blockedHomeSubdirs) {
		const target = `${homeNorm}/${sub}`;
		if (normalized === target || normalized.startsWith(`${target}/`)) return true;
	}

	return false;
}

function readRawLinkedFolders(): LinkedFolderRecord[] {
	const file = linkedFoldersConfigPath();
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, 'utf8')) as { folders?: LinkedFolderRecord[] };
		if (!Array.isArray(parsed?.folders)) return [];
		return parsed.folders.filter((f): f is LinkedFolderRecord =>
			Boolean(f && typeof f.id === 'string' && typeof f.path === 'string' && f.path.trim())
		);
	} catch {
		return [];
	}
}

function writeRawLinkedFolders(folders: LinkedFolderRecord[]): void {
	const file = linkedFoldersConfigPath();
	writeFileSync(file, JSON.stringify({ version: 1, folders }, null, 2), 'utf8');
}

export function listLinkedFolders(): LinkedFolderStatus[] {
	return readRawLinkedFolders().map((folder) => {
		let online = false;
		try {
			online = existsSync(folder.path) && statSync(folder.path).isDirectory();
		} catch {
			online = false;
		}
		return { ...folder, online };
	});
}

export function addLinkedFolder(
	rawPath: string,
	label?: string
): { ok: true; folder: LinkedFolderStatus; alreadyLinked: boolean } | { ok: false; error: string } {
	const expanded = expandHomeDir(rawPath);
	if (!expanded) {
		return { ok: false, error: 'Folder path is required.' };
	}

	const abs = resolve(expanded);
	if (!existsSync(abs)) {
		return { ok: false, error: `Folder does not exist: ${abs}` };
	}

	let real: string;
	try {
		const st = statSync(abs);
		if (!st.isDirectory()) {
			return { ok: false, error: 'Selected path is a file, not a folder.' };
		}
		real = realpathSync(abs);
	} catch {
		return { ok: false, error: `Cannot access folder: ${abs}` };
	}

	if (isBlockedSensitivePath(real)) {
		return {
			ok: false,
			error: 'For security, system folders, home root, and credential folders cannot be linked.'
		};
	}

	const existing = readRawLinkedFolders();
	const found = existing.find((f) => f.path === real);
	if (found) {
		return { ok: true, folder: { ...found, online: true }, alreadyLinked: true };
	}

	if (existing.length >= MAX_LINKED_FOLDERS) {
		return { ok: false, error: `Maximum of ${MAX_LINKED_FOLDERS} linked folders reached.` };
	}

	const folder: LinkedFolderRecord = {
		id: `lf-${randomUUID().slice(0, 8)}`,
		path: real,
		label: label?.trim() || basename(real) || real,
		addedAt: new Date().toISOString()
	};
	writeRawLinkedFolders([...existing, folder]);
	return { ok: true, folder: { ...folder, online: true }, alreadyLinked: false };
}

export function removeLinkedFolder(idOrPath: string): { ok: boolean; removed: boolean } {
	const key = idOrPath.trim();
	if (!key) return { ok: false, removed: false };
	const existing = readRawLinkedFolders();
	const next = existing.filter((f) => f.id !== key && f.path !== key);
	if (next.length === existing.length) {
		return { ok: true, removed: false };
	}
	writeRawLinkedFolders(next);
	return { ok: true, removed: true };
}

/**
 * Returns all authorized MediaRootEntry items: default media root, env OPEN_CREATOR_MEDIA_ROOTS,
 * plus all online user-linked folders persisted in linked-folders.json.
 */
export function resolveAllAuthorizedMediaRoots(): MediaRootEntry[] {
	const base = resolveMediaRoots(process.env, resolveMediaRoot());
	const seen = new Set(base.map((r) => r.resolvedPath ?? r.path));

	const linked = listLinkedFolders();
	for (const folder of linked) {
		if (!folder.online) continue;
		let real: string | undefined;
		try {
			real = realpathSync(folder.path);
		} catch {
			real = undefined;
		}
		if (!real || seen.has(real)) continue;
		seen.add(real);
		base.push({
			id: folder.id,
			path: folder.path,
			resolvedPath: real,
			online: true
		});
	}

	return base;
}

function resolveCanonicalPathStrict(filePath: string): string | null {
	if (!filePath?.trim() || filePath.includes('\0')) {
		return null;
	}
	const trimmed = filePath.trim();
	const parsed = parse(trimmed);
	let current: string;
	let tail: string;

	if (isAbsolute(trimmed)) {
		try {
			current = realpathSync(parsed.root);
		} catch {
			current = parsed.root;
		}
		tail = trimmed.slice(parsed.root.length);
	} else {
		try {
			current = realpathSync(process.cwd());
		} catch {
			current = resolve(process.cwd());
		}
		tail = trimmed;
	}

	const splitRe = sep === '/' ? /\/+/ : /[\\/]+/;
	const segments = tail.split(splitRe).filter((seg) => seg.length > 0 && seg !== '.');

	for (const seg of segments) {
		if (seg === '..') {
			current = dirname(current);
			continue;
		}
		const next = join(current, seg);
		try {
			const st = lstatSync(next);
			if (st.isSymbolicLink()) {
				try {
					current = realpathSync(next);
				} catch {
					// Dangling/unresolvable symlink must fail closed.
					return null;
				}
			} else {
				current = next;
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
			if (code === 'ENOENT' || code === 'ENOTDIR') {
				current = next;
			} else {
				return null;
			}
		}
	}

	return current;
}

export function isPathInsideLinkedFolder(filePath: string): LinkedFolderStatus | null {
	const targetReal = resolveCanonicalPathStrict(filePath);
	if (!targetReal) return null;

	for (const folder of listLinkedFolders()) {
		if (!folder.online) continue;
		let folderReal: string;
		try {
			folderReal = realpathSync(folder.path);
		} catch {
			continue;
		}
		const rel = relative(folderReal, targetReal);
		if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
			return folder;
		}
	}
	return null;
}

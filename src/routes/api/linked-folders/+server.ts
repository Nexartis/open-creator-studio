// SPDX-License-Identifier: MIT
// Loopback-guarded API for managing persistent user-linked local media folders.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	addLinkedFolder,
	listLinkedFolders,
	removeLinkedFolder
} from '$lib/server/linked-folders';
import { scanProjectMediaAssets } from '$lib/server/open-toolbox';
import { getStudioStore } from '$lib/server/studio-store';

const execFileAsync = promisify(execFile);
const NO_STORE = { 'cache-control': 'no-store' };

async function openNativeFolderDialog(): Promise<{ ok: true; path: string } | { ok: false; error: string; cancelled?: boolean }> {
	if (process.platform === 'darwin') {
		try {
			const { stdout } = await execFileAsync(
				'osascript',
				[
					'-e',
					'POSIX path of (choose folder with prompt "Choose a media folder to keep linked to Human Creativity Studio")'
				],
				{ timeout: 120_000 }
			);
			const chosen = stdout.trim().replace(/\/+$/, '');
			if (!chosen) return { ok: false, error: 'cancelled', cancelled: true };
			return { ok: true, path: chosen };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes('-128') || msg.toLowerCase().includes('cancel')) {
				return { ok: false, error: 'cancelled', cancelled: true };
			}
			return { ok: false, error: 'Could not open macOS folder picker. Paste a folder path instead.' };
		}
	}
	return {
		ok: false,
		error: 'Paste a folder path directly to link it on this OS.'
	};
}

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/linked-folders' });
	if (blocked) return blocked;

	return json(
		{
			ok: true,
			platform: process.platform,
			supportsNativePicker: process.platform === 'darwin',
			folders: listLinkedFolders()
		},
		{ headers: NO_STORE }
	);
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/linked-folders' });
	if (blocked) return blocked;

	let body: Record<string, unknown>;
	try {
		body = (await event.request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400, headers: NO_STORE });
	}

	const action = String(body.action ?? '').trim();
	const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';

	if (action === 'pick') {
		const picked = await openNativeFolderDialog();
		if (!picked.ok) {
			return json(
				{ ok: false, cancelled: Boolean(picked.cancelled), error: picked.error, folders: listLinkedFolders() },
				{ status: picked.cancelled ? 200 : 400, headers: NO_STORE }
			);
		}
		const added = addLinkedFolder(picked.path);
		if (!added.ok) {
			return json({ ok: false, error: added.error, folders: listLinkedFolders() }, { status: 400, headers: NO_STORE });
		}
		let scanResult: { scanned: number; registered: number } | null = null;
		if (projectId) {
			try {
				const res = await scanProjectMediaAssets({ projectId });
				scanResult = { scanned: res.scanned, registered: res.registered };
			} catch {
				// non-fatal
			}
		}
		return json(
			{
				ok: true,
				folder: added.folder,
				alreadyLinked: added.alreadyLinked,
				folders: listLinkedFolders(),
				scan: scanResult
			},
			{ headers: NO_STORE }
		);
	}

	if (action === 'add') {
		const rawPath = String(body.path ?? '').trim();
		const label = typeof body.label === 'string' ? body.label.trim() : undefined;
		const added = addLinkedFolder(rawPath, label);
		if (!added.ok) {
			return json({ ok: false, error: added.error, folders: listLinkedFolders() }, { status: 400, headers: NO_STORE });
		}
		let scanResult: { scanned: number; registered: number } | null = null;
		if (projectId) {
			try {
				const res = await scanProjectMediaAssets({ projectId });
				scanResult = { scanned: res.scanned, registered: res.registered };
			} catch {
				// non-fatal
			}
		}
		return json(
			{
				ok: true,
				folder: added.folder,
				alreadyLinked: added.alreadyLinked,
				folders: listLinkedFolders(),
				scan: scanResult
			},
			{ headers: NO_STORE }
		);
	}

	if (action === 'remove') {
		const idOrPath = String(body.id ?? body.path ?? '').trim();
		const res = removeLinkedFolder(idOrPath);
		const remaining = listLinkedFolders();
		const pruned = getStudioStore().pruneUnlinkedFolderAssets(remaining.map((f) => f.path));
		return json(
			{ ok: res.ok, removed: res.removed, pruned, folders: remaining },
			{ headers: NO_STORE }
		);
	}

	return json({ ok: false, error: `unsupported_action:${action}` }, { status: 400, headers: NO_STORE });
};

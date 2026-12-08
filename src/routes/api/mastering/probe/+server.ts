// SPDX-License-Identifier: MIT
// Path-jailed Audio Mastering Loudness & Spectral Probe API (`POST /api/mastering/probe`).

import { existsSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	assertPathWithinMediaRoots,
	MediaRootError,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import { probeAudioMasteringMetrics } from '$lib/server/audio-mastering-probe';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';

const ALLOWED_MEDIA_EXTENSIONS = new Set([
	'.wav',
	'.flac',
	'.mp3',
	'.m4a',
	'.aac',
	'.ogg',
	'.opus',
	'.aif',
	'.aiff',
	'.mp4',
	'.mov',
	'.mkv',
	'.webm'
]);

function resolveExplicitProbePath(
	rawPath: string
): { ok: true; realPath: string } | { ok: false; status: number; error: string } {
	const trimmed = rawPath.trim();
	if (!trimmed) {
		return { ok: false, status: 400, error: 'path_required' };
	}

	const candidate = resolve(trimmed);
	if (!existsSync(candidate)) {
		return { ok: false, status: 404, error: 'file_not_found' };
	}

	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	let realPath: string;
	try {
		const checked = assertPathWithinMediaRoots(candidate, roots);
		realPath = realpathSync(checked.realPath);
	} catch (err) {
		return {
			ok: false,
			status: err instanceof MediaRootError ? err.httpStatus : 403,
			error: 'path_outside_media_roots'
		};
	}

	const info = statSync(realPath);
	if (!info.isFile()) {
		return { ok: false, status: 400, error: 'path_not_a_file' };
	}

	if (!ALLOWED_MEDIA_EXTENSIONS.has(extname(realPath).toLowerCase())) {
		return { ok: false, status: 400, error: 'unsupported_media_extension' };
	}

	return { ok: true, realPath };
}

function findLatestProjectAudioPath(projectId: string): string | null {
	const store = getStudioStore();
	const receipts = store.listRenderReceipts(projectId);
	for (const receipt of receipts) {
		if (receipt.outputPath && existsSync(receipt.outputPath)) {
			return receipt.outputPath;
		}
	}

	const assets = store.listLocalAssets(projectId);
	const audioAsset = assets.find(
		(a) => (a.kind === 'audio' || a.kind === 'video') && a.outputPath && existsSync(a.outputPath)
	);
	if (audioAsset?.outputPath) {
		return audioAsset.outputPath;
	}

	const timeline = store.getTimeline(projectId);
	const clip = timeline.audioClips?.find((c) => c.sourcePath && existsSync(c.sourcePath));
	if (clip?.sourcePath) {
		return clip.sourcePath;
	}

	return null;
}

export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json().catch(() => null)) as {
		path?: unknown;
		projectId?: unknown;
	} | null;

	const rawPath = typeof body?.path === 'string' ? body.path.trim() : '';
	const rawProjectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';

	if (!rawPath && !rawProjectId) {
		return json({ ok: false, error: 'path_or_project_id_required' }, { status: 400 });
	}

	let targetPath: string | null = null;
	if (rawPath) {
		const resolved = resolveExplicitProbePath(rawPath);
		if (!resolved.ok) {
			return json({ ok: false, error: resolved.error }, { status: resolved.status });
		}
		targetPath = resolved.realPath;
	} else {
		targetPath = findLatestProjectAudioPath(rawProjectId);
		if (!targetPath) {
			return json(
				{ ok: false, error: 'no_audio_found_for_project', projectId: rawProjectId },
				{ status: 404 }
			);
		}
	}

	try {
		const result = await probeAudioMasteringMetrics(targetPath);
		return json({
			ok: true,
			path: targetPath,
			...result
		});
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

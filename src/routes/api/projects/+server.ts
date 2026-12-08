// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getStudioStore } from '$lib/server/studio-store';
import { PALETTE_PRESETS } from '$lib/studio/types';
import { CLIP_MODELS } from '@open-creator-studio/media-generation';

export const GET: RequestHandler = async () => {
	const store = getStudioStore();
	return json({
		ok: true,
		projects: store.listProjects(),
		receipts: store.listRenderReceipts(),
		palettes: PALETTE_PRESETS,
		generationModels: CLIP_MODELS.slice(0, 14)
	});
};

export const POST: RequestHandler = async ({ request }) => {
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}
	const title = String(body.title ?? '').trim();
	if (!title) return json({ ok: false, error: 'title_required' }, { status: 400 });
	const category = (['music-video', 'dj-set', 'short-film', 'action-sports', 'audio-release', 'channel-promo'].includes(
		String(body.category)
	)
		? String(body.category)
		: 'music-video') as
		| 'music-video'
		| 'dj-set'
		| 'short-film'
		| 'action-sports'
		| 'audio-release'
		| 'channel-promo';
	const project = getStudioStore().createProject({
		title,
		category,
		bpm: Number(body.bpm ?? 120),
		genre: typeof body.genre === 'string' ? body.genre : 'Electronic',
		cubiSiteUrl: typeof body.cubiSiteUrl === 'string' ? body.cubiSiteUrl : undefined
	});
	return json({ ok: true, project }, { status: 201 });
};

export const PATCH: RequestHandler = async ({ request }) => {
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}
	const projectId = typeof body.projectId === 'string' ? body.projectId : '';
	const expectedRevision = Number(body.expectedRevision);
	const patch =
		body.patch && typeof body.patch === 'object' ? (body.patch as Record<string, unknown>) : null;
	if (!projectId || !Number.isSafeInteger(expectedRevision) || !patch) {
		return json({ ok: false, error: 'invalid_patch_payload' }, { status: 400 });
	}

	const store = getStudioStore();
	if (typeof body.sceneId === 'string' && body.sceneId) {
		const result = store.updateScene(projectId, body.sceneId, expectedRevision, patch);
		return json(result, { status: result.ok ? 200 : result.status });
	}

	const result = store.updateProjectMeta(projectId, expectedRevision, patch);
	return json(result, { status: result.ok ? 200 : result.status });
};

// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { renderSceneProof } from '$lib/server/visual-engines';
import { getStudioStore } from '$lib/server/studio-store';

export const GET: RequestHandler = async () => {
	return json({ ok: true, receipts: getStudioStore().listRenderReceipts() });
};

export const POST: RequestHandler = async ({ request }) => {
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}
	const projectId = String(body.projectId ?? 'proj-creator-launch');
	const sceneId = String(body.sceneId ?? 'sc-01-music-video');
	const durationSeconds = Number(body.durationSeconds ?? 5);
	try {
		const receipt = await renderSceneProof({ projectId, sceneId, durationSeconds });
		return json({ ok: true, receipt });
	} catch (error) {
		return json(
			{ ok: false, error: error instanceof Error ? error.message : String(error) },
			{ status: 500 }
		);
	}
};

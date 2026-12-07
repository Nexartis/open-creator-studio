// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getStudioStore } from '$lib/server/studio-store';
import { renderProjectTimeline } from '$lib/server/timeline-render';
import type { StudioTimeline } from '$lib/studio/types';

export const GET: RequestHandler = async ({ url }) => {
	const projectId = url.searchParams.get('projectId')?.trim() || 'proj-creator-launch';
	const timeline = getStudioStore().getTimeline(projectId);
	return json({ ok: true, timeline });
};

export const PUT: RequestHandler = async ({ request }) => {
	let body: { timeline?: StudioTimeline };
	try {
		body = (await request.json()) as { timeline?: StudioTimeline };
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}
	if (!body.timeline || !body.timeline.projectId) {
		return json({ ok: false, error: 'timeline_required' }, { status: 400 });
	}
	const saved = getStudioStore().saveTimeline(body.timeline);
	return json({ ok: true, timeline: saved });
};

export const POST: RequestHandler = async ({ request }) => {
	let body: { projectId?: string; timeline?: StudioTimeline };
	try {
		body = (await request.json()) as { projectId?: string; timeline?: StudioTimeline };
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}
	const store = getStudioStore();
	if (body.timeline?.projectId) {
		store.saveTimeline(body.timeline);
	}
	const projectId = body.projectId || body.timeline?.projectId || 'proj-creator-launch';
	try {
		const result = await renderProjectTimeline(projectId);
		return json({ ok: true, ...result });
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

// SPDX-License-Identifier: MIT
// OpenTimelineIO (.otio) Export & Import API (`GET/POST /api/timeline/otio`).

import { z } from 'zod';
import type { RequestHandler } from './$types';
import {
	exportTimelineToOtio,
	importTimelineFromOtio,
	type OtioTimeline
} from '@open-creator-studio/media-timeline/otio';
import { apiError, apiOk, badRequest, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import { assertSafeMediaPath } from '$lib/server/timeline-render';
import type { StudioTimeline } from '$lib/studio/types';

const ImportOtioSchema = z.object({
	projectId: z.string().trim().min(1),
	otio: z.record(z.string(), z.unknown())
});

export const GET: RequestHandler = async ({ url, locals }) => {
	try {
		const store = locals?.store ?? getStudioStore();
		const projectId = url.searchParams.get('projectId')?.trim() || 'proj-creator-launch';
		const project = store.getProject(projectId);
		const timeline = store.getTimeline(projectId);
		const otio = exportTimelineToOtio(timeline, project?.title || timeline.id);
		return apiOk({ otio }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, ImportOtioSchema);
		const store = locals?.store ?? getStudioStore();
		const previous = store.getTimeline(body.projectId);
		const imported = importTimelineFromOtio(body.otio as unknown as OtioTimeline, {
			projectId: body.projectId,
			id: previous.id
		});
		// Fail closed: every imported clip sourcePath must resolve inside authorized media roots.
		try {
			imported.videoClips = imported.videoClips.map((clip) => ({
				...clip,
				sourcePath: assertSafeMediaPath(clip.sourcePath)
			}));
			imported.audioClips = imported.audioClips.map((clip) => ({
				...clip,
				sourcePath: assertSafeMediaPath(clip.sourcePath)
			}));
		} catch (pathErr) {
			throw badRequest(
				pathErr instanceof Error ? pathErr.message : 'otio_media_path_not_allowed'
			);
		}
		const saved = store.saveTimeline(imported as unknown as StudioTimeline);
		store.appendProjectEvent({
			projectId: body.projectId,
			entityKind: 'timeline',
			action: 'import_otio',
			revision: saved.revision ?? 1,
			payload: saved,
			inverse: previous
		});
		return apiOk({ timeline: saved }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

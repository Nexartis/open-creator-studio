// SPDX-License-Identifier: MIT
// Persistent SQLite-backed Timeline Redo API (`POST /api/timeline/redo`).

import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, AppError, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import { resolveTimelineHistoryStacks } from '$lib/server/timeline-history';

const RedoSchema = z.object({
	projectId: z.string().trim().min(1)
});

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, RedoSchema);
		const store = locals?.store ?? getStudioStore();
		const events = store
			.listProjectEvents(body.projectId, 100)
			.filter((e) => e.entityKind === 'timeline');

		const { redoStack } = resolveTimelineHistoryStacks(events);
		const targetEntry = redoStack[redoStack.length - 1] ?? null;

		if (!targetEntry) {
			throw new AppError('nothing_to_redo', 'No undone timeline edits available to redo.', 409);
		}

		const current = store.getTimeline(body.projectId);
		const restored = store.saveTimeline(targetEntry.after);
		store.appendProjectEvent({
			projectId: body.projectId,
			entityKind: 'timeline',
			action: 'redo',
			revision: restored.revision ?? 1,
			payload: restored,
			inverse: current
		});
		return apiOk({ timeline: restored }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

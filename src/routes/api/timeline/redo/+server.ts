// SPDX-License-Identifier: MIT
// Persistent SQLite-backed Timeline Redo API (`POST /api/timeline/redo`).

import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, AppError, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import type { StudioTimeline } from '$lib/studio/types';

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

		// Redo is valid only when the latest event(s) are undo entries not yet re-applied
		let redoSkip = 0;
		let targetUndo = null;
		for (const evt of events) {
			if (evt.action === 'redo') {
				redoSkip += 1;
				continue;
			}
			if (evt.action === 'undo') {
				if (redoSkip > 0) {
					redoSkip -= 1;
					continue;
				}
				targetUndo = evt;
				break;
			}
			// A fresh edit clears the redo branch
			break;
		}

		if (!targetUndo || !targetUndo.inverse) {
			throw new AppError('nothing_to_redo', 'No undone timeline edits available to redo.', 409);
		}

		const current = store.getTimeline(body.projectId);
		const restored = store.saveTimeline(targetUndo.inverse as StudioTimeline);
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

// SPDX-License-Identifier: MIT
// Persistent SQLite-backed Timeline Undo API (`POST /api/timeline/undo`).

import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, AppError, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import type { StudioTimeline } from '$lib/studio/types';

const UndoSchema = z.object({
	projectId: z.string().trim().min(1)
});

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, UndoSchema);
		const store = locals?.store ?? getStudioStore();
		const events = store
			.listProjectEvents(body.projectId, 100)
			.filter((e) => e.entityKind === 'timeline');

		// Find most recent undoable mutation that hasn't already been undone
		let undoDepth = 0;
		let targetEvent = null;
		for (const evt of events) {
			if (evt.action === 'undo') {
				undoDepth += 1;
				continue;
			}
			if (evt.action === 'redo') {
				undoDepth = Math.max(0, undoDepth - 1);
				continue;
			}
			if (undoDepth > 0) {
				undoDepth -= 1;
				continue;
			}
			targetEvent = evt;
			break;
		}

		if (!targetEvent || !targetEvent.inverse) {
			throw new AppError('nothing_to_undo', 'No timeline edits available to undo.', 409);
		}

		const current = store.getTimeline(body.projectId);
		const restored = store.saveTimeline(targetEvent.inverse as StudioTimeline);
		store.appendProjectEvent({
			projectId: body.projectId,
			entityKind: 'timeline',
			action: 'undo',
			revision: restored.revision ?? 1,
			payload: restored,
			inverse: current
		});
		return apiOk({ timeline: restored, undoneAction: targetEvent.action }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

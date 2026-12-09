// SPDX-License-Identifier: MIT
// Pure chronological Undo/Redo stack resolver over SQLite `project_events` for timelines.
// Handles arbitrary Undo -> Redo -> Undo chains and clears redo branches on fresh edits.

import type { StudioTimeline } from '$lib/studio/types';

export interface TimelineProjectEventLike {
	action: string;
	entityKind?: string;
	payload: unknown;
	inverse: unknown;
}

export interface TimelineHistoryEntry {
	action: string;
	before: StudioTimeline;
	after: StudioTimeline;
}

export interface TimelineHistoryStacks {
	undoStack: TimelineHistoryEntry[];
	redoStack: TimelineHistoryEntry[];
}

export function resolveTimelineHistoryStacks(
	eventsNewestFirst: ReadonlyArray<TimelineProjectEventLike>
): TimelineHistoryStacks {
	const chronological = [...eventsNewestFirst]
		.filter((e) => !e.entityKind || e.entityKind === 'timeline')
		.reverse();

	const undoStack: TimelineHistoryEntry[] = [];
	const redoStack: TimelineHistoryEntry[] = [];

	for (const evt of chronological) {
		if (evt.action === 'undo') {
			if (undoStack.length > 0) {
				const entry = undoStack.pop()!;
				redoStack.push(entry);
			} else if (evt.payload && evt.inverse) {
				redoStack.push({
					action: 'edit',
					before: evt.payload as StudioTimeline,
					after: evt.inverse as StudioTimeline
				});
			}
			continue;
		}

		if (evt.action === 'redo') {
			if (redoStack.length > 0) {
				const entry = redoStack.pop()!;
				undoStack.push(entry);
			} else if (evt.inverse && evt.payload) {
				undoStack.push({
					action: 'edit',
					before: evt.inverse as StudioTimeline,
					after: evt.payload as StudioTimeline
				});
			}
			continue;
		}

		if (evt.inverse && evt.payload) {
			undoStack.push({
				action: evt.action,
				before: evt.inverse as StudioTimeline,
				after: evt.payload as StudioTimeline
			});
			redoStack.length = 0;
		}
	}

	return { undoStack, redoStack };
}

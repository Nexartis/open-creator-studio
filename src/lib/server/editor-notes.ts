// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getStudioStore } from './studio-store';
import { badRequest, conflict, notFound } from './http/api';
import type { EditorNotebook } from '$lib/studio/editor-notes';
import { computeTotalDuration } from '$lib/studio/timeline-helpers';

const time = z.number().finite().nonnegative();
const fields = {
	startSeconds: time,
	endSeconds: time,
	clipId: z.string().min(1).max(80).optional(),
	text: z.string().trim().min(1).max(1200),
	timelineRevision: z.number().int().positive()
};
const notebook = z.strictObject({
	revision: z.number().int().nonnegative(),
	notes: z
		.array(z.strictObject({ ...fields, id: z.uuid(), createdAt: z.iso.datetime(), resolved: z.boolean() }))
		.max(200)
});
const changeSchema = z.discriminatedUnion('action', [
	z.strictObject({ action: z.literal('add'), ...fields }),
	z.strictObject({ action: z.literal('resolve'), id: z.uuid(), resolved: z.boolean() }),
	z.strictObject({ action: z.literal('delete'), id: z.uuid() })
]);

// Keep local operator feedback out of project bootstrap, OTIO, and automatic model context.
// An independent revision avoids adding review-only actions to the media undo stack.
const key = (projectId: string) => 'editor_notes_v1:' + projectId;

export function listEditorNotes(projectId: string): EditorNotebook {
	const store = getStudioStore();
	if (!store.getProject(projectId)) throw notFound('project_missing');
	const raw = store.getMeta(key(projectId));
	return raw === null ? { revision: 0, notes: [] } : notebook.parse(JSON.parse(raw));
}

export function mutateEditorNotes(
	projectId: string,
	expectedRevision: number,
	input: unknown
): EditorNotebook {
	const parsed = changeSchema.safeParse(input);
	if (!parsed.success) throw badRequest('invalid_note');
	const change = parsed.data;
	const store = getStudioStore();
	return store.runTransaction(() => {
		const { revision, notes } = listEditorNotes(projectId);
		if (revision !== expectedRevision) throw conflict('stale_revision');
		if (change.action === 'add') {
			const { action: _action, ...anchor } = change;
			const timeline = store.getTimeline(projectId, { initialize: false });
			if (timeline.revision !== anchor.timelineRevision) throw conflict('timeline_changed');
			if (anchor.startSeconds > anchor.endSeconds || anchor.endSeconds > computeTotalDuration(timeline))
				throw badRequest('invalid_range');
			if (
				anchor.clipId &&
				![...timeline.videoClips, ...timeline.audioClips].some((clip) => clip.id === anchor.clipId)
			)
				throw badRequest('unknown_clip');
			if (notes.length >= 200) throw badRequest('note_limit');
			notes.push({ ...anchor, id: randomUUID(), createdAt: new Date().toISOString(), resolved: false });
		} else {
			const i = notes.findIndex((n) => n.id === change.id);
			if (i === -1) throw notFound('note_missing');
			if (change.action === 'delete') notes.splice(i, 1);
			else notes[i].resolved = change.resolved;
		}
		const result = { revision: revision + 1, notes };
		store.setMeta(key(projectId), JSON.stringify(result));
		return result;
	});
}

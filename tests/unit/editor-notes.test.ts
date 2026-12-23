// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';
import { listEditorNotes, mutateEditorNotes } from '$lib/server/editor-notes';
import { rangeLabel, timeAnchor } from '$lib/studio/editor-notes';
import { GET, POST } from '../../src/routes/api/timeline/notes/+server';

const id = 'proj-creator-launch';
function route(data?: unknown, extra: Record<string, string> = {}) {
	const url = new URL('http://127.0.0.1:5185/api/timeline/notes?projectId=' + id);
	const request = new Request(url, {
		method: data ? 'POST' : 'GET',
		headers: { host: url.host, origin: url.origin, 'content-type': 'application/json', ...extra },
		body: data ? JSON.stringify(data) : undefined
	});
	return (data ? POST : GET)({ url, request } as Parameters<typeof POST>[0]);
}
const change = {
	action: 'add',
	text: 'Private cut note',
	timelineRevision: 1,
	startSeconds: 0.5,
	endSeconds: 2
};

describe('project-local editor feedback', () => {
	let root: string;
	beforeEach(() => {
		resetStudioStoreSingleton();
		root = mkdtempSync(join(tmpdir(), 'ocs-editor-note-'));
		vi.stubEnv('OPEN_CREATOR_DATA_DIR', root);
		vi.stubEnv('OPEN_CREATOR_MEDIA_ROOT', join(root, 'media'));
		vi.stubEnv('OPEN_CREATOR_DISABLE_OS_KEYRING', '1');
		getStudioStore().getTimeline(id);
	});
	afterEach(() => {
		resetStudioStoreSingleton();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});
	it('clamps, normalizes reverse drags, and formats centiseconds across minute boundaries', () => {
		expect(timeAnchor(10, -1, 8)).toEqual({ startSeconds: 0, endSeconds: 8 });
		expect(rangeLabel(timeAnchor(60.01, 59.99, 100))).toBe('00:59:99 – 01:00:01');
		expect(rangeLabel(timeAnchor(1, 1, 5))).toBe('00:01:00');
	});
	it('keeps notes local to the project, independent of timeline revisions, through restart', () => {
		const project = getStudioStore().createProject({ title: 'Second cut' });
		const saved = mutateEditorNotes(id, 0, change);
		expect(saved.revision).toBe(1);
		expect(saved.notes[0]).toMatchObject({ resolved: false, text: change.text });
		resetStudioStoreSingleton();
		expect(listEditorNotes(id)).toEqual(saved);
		expect(listEditorNotes(project.id).notes).toEqual([]);
		expect(getStudioStore().getTimeline(id).revision).toBe(1);
		expect(JSON.stringify(getStudioStore().listProjects())).not.toContain(change.text);
		expect(() => listEditorNotes('missing')).toThrow('project_missing');
	});
	it('detects simultaneous writers, stale cuts, and resolution conflicts', () => {
		const first = mutateEditorNotes(id, 0, change);
		const noteId = first.notes[0].id;
		expect(() => mutateEditorNotes(id, 0, change)).toThrow('stale_revision');
		expect(() => mutateEditorNotes(id, 1, { ...change, timelineRevision: 2 })).toThrow('timeline_changed');
		const result = mutateEditorNotes(id, 1, { action: 'resolve', id: noteId, resolved: true });
		expect(result.notes[0].resolved).toBe(true);
		expect(() => mutateEditorNotes(id, 1, { action: 'delete', id: noteId })).toThrow('stale_revision');
		expect(mutateEditorNotes(id, 2, { action: 'delete', id: noteId }).notes).toEqual([]);
	});
	it('rejects unknown clips, unsupported fields, invalid ranges and unbounded notes', () => {
		for (const item of [
			{ clipId: 'no-such-clip' },
			{ startSeconds: -1 },
			{ endSeconds: 0.2 },
			{ endSeconds: 9 },
			{ text: ' ' },
			{ text: 'x'.repeat(1201) },
			{ path: 'unsupported' }
		])
			expect(() => mutateEditorNotes(id, 0, { ...change, ...item })).toThrow();
		expect(listEditorNotes(id).revision).toBe(0);
	});
	it('requires the same local operator as chat and does not cache or echo malformed input', async () => {
		const cmd = { expectedRevision: 0, change };
		const saved = await route(cmd);
		expect(saved.ok).toBe(true);
		expect(saved.headers.get('cache-control')).toBe('no-store');
		const denied = await route(undefined, { cookie: 'ocs_operator_nonce=wrong' });
		expect(denied.status).toBe(403);
		expect(await denied.text()).not.toContain(change.text);
		expect((await route(cmd, { origin: 'https://outside.example' })).status).toBe(403);
		expect((await route(cmd)).status).toBe(409);
		expect((await route({ ...cmd, injected: 'x'.repeat(17000) })).status).toBe(413);
		const invalid = await route({ ...cmd, change: { ...change, text: '', extra: 'CANARY' } });
		expect(invalid.status).toBe(400);
		expect(await invalid.text()).not.toContain('CANARY');
	});
});

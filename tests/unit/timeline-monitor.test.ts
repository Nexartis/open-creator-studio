// SPDX-License-Identifier: MIT
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';
import { previewGain } from '$lib/studio/timeline-helpers';
import { PUT, POST } from '../../src/routes/api/timeline/+server';

const projectId = 'proj-creator-launch';
const clip = {
	id: 'song',
	label: 'Vocal',
	sourcePath: '/fixture/song.wav',
	bus: 'music' as const,
	startSeconds: 0,
	durationSeconds: 12,
	gainDb: 6,
	fadeInSeconds: 0.25,
	fadeOutSeconds: 1,
	muted: false
};
let dir: string;
beforeEach(() => {
	resetStudioStoreSingleton();
	dir = mkdtempSync(join(tmpdir(), 'ocs-monitor-'));
	vi.stubEnv('OPEN_CREATOR_DATA_DIR', dir);
	vi.stubEnv('OPEN_CREATOR_MEDIA_ROOT', join(dir, 'media'));
	vi.stubEnv('OPEN_CREATOR_DISABLE_OS_KEYRING', '1');
});
afterEach(() => {
	resetStudioStoreSingleton();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});
const call = (method: 'POST' | 'PUT', body: unknown) => {
	const request = new Request('http://127.0.0.1/api/timeline', {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	return (method === 'PUT' ? PUT : POST)({ request } as Parameters<typeof PUT>[0]);
};
it('invalidates the previous master when a song is added and refuses a stale render', async () => {
	const store = getStudioStore();
	const tl = store.getTimeline(projectId);
	const old = store.patchTimelineLastMasterPath(projectId, '/fixture/old.mp4', tl.revision!);
	const res = await call('PUT', { timeline: { ...old, audioClips: [clip] }, expectedRevision: old.revision });
	expect(res.status).toBe(200);
	expect(store.getTimeline(projectId)).toMatchObject({ lastMasterPath: null, audioClips: [clip] });
	expect((await call('POST', { projectId, timeline: old })).status).toBe(409);
	expect((await call('POST', { projectId, expectedRevision: old.revision })).status).toBe(409);
	expect((await call('POST', { projectId: 'wrong', timeline: old })).status).toBe(400);
	expect(store.getTimeline(projectId).audioClips).toEqual([clip]);
});
it('matches clip gain, fade, mute and boundary behavior in live audio', () => {
	const level = 10 ** 0.3;
	expect(previewGain(clip, -0.1)).toBe(0);
	expect(previewGain(clip, 0.125)).toBeCloseTo(level / 2);
	expect(previewGain(clip, 3)).toBeCloseTo(level);
	expect(previewGain(clip, 11.5)).toBeCloseTo(level / 2);
	expect(previewGain(clip, 12)).toBe(0);
	expect(previewGain({ ...clip, muted: true }, 3)).toBe(0);
});

it('round-trips source bounds on both tracks even when a new trim disagrees', async () => {
	const store = getStudioStore();
	const tl = store.getTimeline(projectId);
	const bounds = { sourceStartMs: 500, sourceEndMs: 12500 };
	const picture = {
		id: 'archive',
		sourcePath: '/fixture/clip.mp4',
		label: 'Archive',
		kind: 'video',
		transitionIn: 'cut',
		startSeconds: 0,
		durationSeconds: 12,
		trimStartSeconds: 1,
		...bounds
	};
	const response = await call('PUT', {
		timeline: { ...tl, videoClips: [picture], audioClips: [{ ...clip, ...bounds }] }
	});
	expect(response.status).toBe(200);
	const saved = store.getTimeline(projectId);
	expect(saved.videoClips[0]).toMatchObject(picture);
	expect(saved.audioClips[0]).toMatchObject(bounds);
	const bad = { ...picture, sourceStartMs: -1 };
	expect((await call('POST', { projectId, timeline: { ...saved, videoClips: [bad] } })).status).toBe(400);
	expect(store.getTimeline(projectId).revision).toBe(saved.revision);
});

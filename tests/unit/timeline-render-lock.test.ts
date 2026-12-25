// SPDX-License-Identifier: MIT
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireRuntimeLock, releaseRuntimeLock } from '$lib/server/job-runner';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { renderProjectTimeline } from '$lib/server/timeline-render';

const fail = vi.hoisted(() => ({ cleanup: false }));
vi.mock('node:fs', async (importOriginal) => {
	const fs = await importOriginal<typeof import('node:fs')>();
	return {
		...fs,
		rmSync(path: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) {
			if (fail.cleanup && String(path).includes('.tmp-render-')) throw new Error('cleanup failed');
			return fs.rmSync(path, options);
		}
	};
});

afterEach(() => {
	fail.cleanup = false;
	vi.unstubAllEnvs();
});

describe('render lock ownership', () => {
	it.each(['setup', 'cleanup'])('allows an immediate retry after %s fails', async (phase) => {
		const store = getStudioStore();
		const project = store.createProject({
			title: 'Render ' + phase, bpm: 96, genre: 'Synth', category: 'music-video'
		});
		store.saveTimeline({
			...store.getTimeline(project.id),
			videoClips: [{
				id: 'v1', label: 'Clip', sourcePath: 'fixture.mp4', kind: 'video',
				startSeconds: 0, durationSeconds: 2, transitionIn: 'cut', caption: ''
			}]
		});
		const dir = join(resolveMediaRoot(), 'projects', project.slug);
		mkdirSync(dir, { recursive: true });
		// A file in place of the output directory stops the render before any encoder runs.
		const blocker = join(dir, 'renders');
		writeFileSync(blocker, 'blocked');
		fail.cleanup = phase === 'cleanup';
		vi.stubEnv('STUDIO_RENDER_SCRATCH_DIR', fail.cleanup ? dir : blocker);
		await expect(renderProjectTimeline(project.id)).rejects.toThrow(
			fail.cleanup ? /cleanup failed/ : /EEXIST|ENOTDIR|EPERM/
		);
		const name = 'timeline-render:' + project.id;
		const retry = acquireRuntimeLock(name, 5000, store);
		expect(retry.acquired).toBe(true);
		releaseRuntimeLock(name, retry.ownerId, store);
	});
});

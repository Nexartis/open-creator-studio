// SPDX-License-Identifier: MIT
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateAceMusicSong } from '$lib/server/acemusic-client';
import { generateAceStepSong } from '$lib/server/open-toolbox';
import * as guard from '$lib/server/process-guard';
import * as runner from '$lib/server/process-runner';
import * as models from '$lib/server/model-registry';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import { executeStudioAction } from '$lib/server/agent-os/studio-actions';

let dir: string;
let context: ReturnType<typeof resetAgentOsSingletons>;
let song: { projectId: string; sceneId: string; caption: string };
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ocs-song-worker-'));
	resetStudioStoreSingleton();
	vi.stubEnv('OPEN_CREATOR_DATA_DIR', dir);
	vi.stubEnv('OPEN_CREATOR_MEDIA_ROOT', dir);
	vi.stubEnv('OPEN_CREATOR_DISABLE_OS_KEYRING', '1');
	vi.stubEnv('GEN_AI_API_TOKEN', 'fixture-excluded');
	vi.stubEnv('ACEMUSIC_HOST', 'http://127.0.0.1:24569');
	vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('unexpected fetch')));
	context = resetAgentOsSingletons();
	context.consent.setConsent('safe_local_writes', true);
	const project = getStudioStore().createProject({
		title: 'Intro',
		bpm: 96,
		genre: 'Pop',
		category: 'music-video'
	});
	song = { projectId: project.id, sceneId: project.scenes[0].id, caption: 'Synth' };
});
afterEach(() => {
	vi.restoreAllMocks();
	resetAgentOsSingletons();
	resetStudioStoreSingleton();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

it('rejects foreign scenes and pre-cancelled song requests before running a worker or probing a service', async () => {
	const worker = vi.spyOn(runner, 'runSubprocess').mockRejectedValue(Error('unexpected worker'));
	for (const generate of [generateAceStepSong, generateAceMusicSong]) {
		await expect(generate({ ...song, sceneId: 'wrong' })).rejects.toThrow('scene_not_found');
		await expect(generate({ ...song, signal: AbortSignal.abort() })).rejects.toThrow();
	}
	expect(fetch).not.toHaveBeenCalled();
	expect(worker).not.toHaveBeenCalled();
});

it('limits the environment in every ACE-Step phase and prevents late cancellation from committing a take', async () => {
	vi.spyOn(models, 'findInToolbox').mockImplementation((name) => join(dir, name));
	vi.spyOn(models, 'resolveAceStepWeights').mockReturnValue({
		dir,
		lmModel: 'fixture.gguf',
		chosenDit: { key: 'turbo', file: 'fixture.gguf', defaultSteps: 8 }
	});
	const controller = new AbortController();
	let output = '';
	const worker = vi.spyOn(runner, 'runSubprocess').mockImplementation(async (cmd, args, opts) => {
		expect(opts?.env).not.toHaveProperty('GEN_AI_API_TOKEN');
		expect(opts?.env).not.toHaveProperty('ACEMUSIC_HOST');
		expect(opts?.signal).toBe(controller.signal);
		if (cmd.endsWith('ace-synth')) writeFileSync(join(opts!.cwd!, 'song.wav'), '');
		if (!opts?.cwd) {
			output = args.at(-1)!;
			writeFileSync(output, 'test');
		}
		return { code: 0, signal: null, elapsedMs: 0, stdout: '', stderr: '' };
	});
	vi.spyOn(guard, 'streamSha256File').mockImplementation(async () => {
		controller.abort(Error('cancelled_before_save'));
		return 'digest';
	});
	await expect(generateAceStepSong({ ...song, lyrics: 'Verse', signal: controller.signal })).rejects.toThrow(
		'cancelled_before_save'
	);
	expect(worker).toHaveBeenCalledTimes(3);
	expect(output).toBeTruthy();
	expect(existsSync(output)).toBe(false);
	expect(getStudioStore().listLocalAssets(song.projectId)).toHaveLength(0);
});

it('stops only the issued Flash session when the caller cancels during generation', async () => {
	const controller = new AbortController();
	const calls: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: RequestInit) => {
			const path = new URL(url).pathname;
			calls.push(path);
			if (path === '/api/identity') return Response.json({ service: 'acemusic' });
			if (path === '/api/info') return Response.json({ readiness: 'ready', model: 'flash' });
			if (path === '/api/sessions') return Response.json({ id: 'fixture_job' });
			if (path.endsWith('/events')) {
				controller.abort();
				throw Error('poll aborted');
			}
			if (path.endsWith('/stop')) {
				expect(init.method).toBe('POST');
				expect(init.signal?.aborted).toBe(false);
				return Response.json({});
			}
			throw Error('unexpected URL');
		})
	);
	await expect(generateAceMusicSong({ ...song, signal: controller.signal })).rejects.toThrow(
		'acemusic_generation_aborted'
	);
	expect(calls.filter((s) => s.endsWith('/stop'))).toEqual(['/api/sessions/fixture_job/stop']);
	expect(getStudioStore().listLocalAssets(song.projectId)).toHaveLength(0);
});

it('binds the revision when an older MCP client omits it and never replays an approval against a newer cut', async () => {
	const projectId = song.projectId;
	const store = getStudioStore();
	const t = store.getTimeline(projectId);
	const name = 'studio_set_timeline_settings';
	const args = { projectId, bpm: 110 };
	const review = await executeStudioAction(name, args, context);
	expect(review.approvalPrompt?.argsPreview.expectedRevision).toBe(t.revision);
	const id = review.approvalPrompt!.id;
	context.hub.decideApproval(id, 'approved');
	const newer = store.saveTimeline({ ...t, bpm: 101 });
	const stale = await executeStudioAction(name, args, { ...context, approvalPromptId: id });
	expect(stale.error).toContain('timeline_revision_conflict');
	expect(store.getTimeline(projectId)).toEqual(newer);
	const second = await executeStudioAction(name, args, context);
	const approved = second.approvalPrompt!.id;
	context.hub.decideApproval(approved, 'approved');
	expect((await executeStudioAction(name, args, { ...context, approvalPromptId: approved })).ok).toBe(true);
	expect(store.getTimeline(projectId).bpm).toBe(110);
});

it('adding a song to A1 invalidates the old master and journals the previous cut for undo', async () => {
	const store = getStudioStore();
	const projectId = song.projectId;
	const before = store.saveTimeline({ ...store.getTimeline(projectId), lastMasterPath: 'prior.mp4' });
	const sourcePath = join(dir, 'song.wav');
	writeFileSync(sourcePath, 'fixture');
	context.hub.setMode('autopilot');
	const add = await executeStudioAction(
		'studio_add_timeline_clip',
		{ projectId, sourcePath, track: 'audio' },
		context
	);
	expect(add.ok).toBe(true);
	const after = store.getTimeline(projectId);
	expect(after.lastMasterPath).toBeNull();
	expect(after.audioClips).toHaveLength(1);
	const events = store.listProjectEvents(projectId).filter((e) => e.entityKind === 'timeline');
	expect(events).toHaveLength(1);
	expect(events[0].inverse).toEqual(before);
	const stale = await executeStudioAction(
		'studio_remove_timeline_clip',
		{ projectId, clipId: after.audioClips[0].id, expectedRevision: before.revision },
		context
	);
	expect(stale.error).toContain('timeline_revision_conflict');
	expect(store.getTimeline(projectId)).toEqual(after);
});

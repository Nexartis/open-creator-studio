// SPDX-License-Identifier: MIT
import * as aceMusic from '$lib/server/acemusic-client';
import { resolveAceStepWeights } from '$lib/server/model-registry';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import { selectScopedToolsForTurn } from '$lib/server/agent-os/agent-backend';
import {
	executeStudioAction,
	isIndividualConfirmationForced,
	listAllStudioActions
} from '$lib/server/agent-os/studio-actions';
import { collectStudioLiveContext } from '$lib/server/agent-os/context-builder';
import { POST } from '../../src/routes/api/local/agent-os/chat/+server';
import { resolveTimelineHistoryStacks } from '$lib/server/timeline-history';
import { applyTimelineEdits } from '$lib/server/agent-os/editor';

const noWeights: aceMusic.AceMusicProbeStatus = {
	serviceUrl: 'http://127.0.0.1:23765',
	serviceRunning: false,
	readiness: null,
	version: null,
	lmBackend: null,
	flashPrecision: null,
	audioBackend: null,
	binaryPath: 'synthetic-cli',
	modelsDir: null,
	binaryReady: true,
	modelsReady: false,
	ready: false
};

let dir: string, projectId: string;
let context: ReturnType<typeof resetAgentOsSingletons>;
const edits = [
	{ clipId: 'v', caption: 'First light', captionStyle: 'lyric' as const },
	{ clipId: 'a', gainDb: -8 }
];
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'ocs-agent-editor-'));
	resetStudioStoreSingleton();
	vi.stubEnv('OPEN_CREATOR_DATA_DIR', dir);
	vi.stubEnv('OPEN_CREATOR_MEDIA_ROOT', dir);
	vi.stubEnv('OPEN_CREATOR_DISABLE_OS_KEYRING', '1');
	vi.spyOn(aceMusic, 'probeAceMusic').mockResolvedValue(noWeights);
	vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('unexpected remote fetch')));
	context = resetAgentOsSingletons();
	const store = getStudioStore();
	projectId = store.createProject({ title: 'Cut', bpm: 96, genre: 'Synth', category: 'music-video' }).id;
	const tl = store.getTimeline(projectId);
	store.saveTimeline({
		...tl,
		bpm: 96,
		videoClips: [
			{
				id: 'v',
				label: 'Glide',
				sourcePath: 'private-source',
				kind: 'video',
				startSeconds: 0,
				durationSeconds: 15,
				transitionIn: 'cut',
				caption: ''
			}
		],
		audioClips: [
			{
				id: 'a',
				label: 'Pulse',
				bus: 'music',
				sourcePath: 'private-source',
				startSeconds: 5,
				durationSeconds: 10,
				gainDb: 0,
				muted: false
			}
		]
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	resetAgentOsSingletons();
	resetStudioStoreSingleton();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});
function ask(message: string, revision = 2, reviewOnly = false, clipId?: string) {
	const o = 'http://127.0.0.1:5185';
	const request = new Request(o + '/api/local/agent-os/chat', {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin: o, host: '127.0.0.1:5185' },
		body: JSON.stringify({
			station: 'editor',
			message,
			reviewOnly,
			editorContext: { projectId, revision, clipId, startSeconds: 0, endSeconds: 15 }
		})
	});
	return POST({ request, url: new URL(request.url) } as Parameters<typeof POST>[0]);
}
it('grounds editor replies in a checked revision and range, omitting paths and private notes', async () => {
	const result = await executeStudioAction(
		'studio_get_timeline',
		{ projectId, startSeconds: 0, endSeconds: 5 },
		context
	);
	expect(result.data).toMatchObject({ revision: 2, total: 1, clips: [{ id: 'v', track: 'video' }] });
	const editor = collectStudioLiveContext(context.hub, {
		projectId,
		revision: 2,
		startSeconds: 5,
		endSeconds: 10
	});
	expect(editor).toMatchObject({ activeProject: { id: projectId }, selectedTimeline: { total: 2 } });
	expect(JSON.stringify([result.data, editor])).not.toContain('private-source');
	expect(editor).not.toHaveProperty('pendingChoices');
	expect(editor).not.toHaveProperty('approvalScopes');
	expect((await ask('inspect timeline', 1)).status).toBe(409);
	expect((await (await ask('inspect timeline')).json()).message.text).toContain('Pulse');
});
it('routes all three shortcuts without inference, spending or changing a cut', async () => {
	const response = await (await ask('sketch storyboard: In orbit')).json();
	expect(response.message.projectId).toBe(projectId);
	expect(response.message.text).toContain('10–15s');
	expect(response.message.text).toContain('In orbit');
	expect((await (await ask('show generators')).json()).message.text).toContain('procedural-keyframe');
	expect(getStudioStore().getTimeline(projectId).revision).toBe(2);
	expect(fetch).not.toHaveBeenCalled();
});
it('never interprets note text as a command, even in Co-Drive mode', async () => {
	const result = await (await ask('autopilot mode', 2, true)).json();
	expect(context.hub.getMode()).toBe('codrive');
	expect(result.scopedTools).toEqual([]);
	expect(result.message.reviewOnly).toBe(true);
});
it('requires consent and explicit one-time review, then commits a batch as one undo step', async () => {
	const name = 'studio_apply_timeline_edits';
	const args = { projectId, expectedRevision: 2, edits };
	const store = getStudioStore();
	context.hub.setMode('autopilot');
	expect(isIndividualConfirmationForced(name, args)).toBe(true);
	expect((await executeStudioAction(name, args, context)).blockedBy).toBe('consent_required');
	context.consent.setConsent('safe_local_writes', true);
	const request = await executeStudioAction(name, args, context);
	expect(request.blockedBy).toBe('approval_required');
	const approvalPromptId = request.approvalPrompt!.id;
	context.hub.decideApproval(approvalPromptId, 'approved');
	const approved = { ...context, approvalPromptId };
	const response = await executeStudioAction(name, args, approved);
	expect(response.data).toMatchObject({ revision: 3, updated: ['v', 'a'] });
	expect((await executeStudioAction(name, args, approved)).blockedBy).toBe('approval_invalid');
	expect(store.getTimeline(projectId)).toMatchObject({
		revision: 3,
		videoClips: [{ caption: 'First light' }],
		audioClips: [{ gainDb: -8 }]
	});
	const history = resolveTimelineHistoryStacks(
		store.listProjectEvents(projectId, 100).filter((e) => e.entityKind === 'timeline')
	);
	expect(history.undoStack).toHaveLength(1);
	expect(history.undoStack[0].before.audioClips[0].gainDb).toBe(0);
});
it('rejects stale, partial, duplicate, cross-track and path edits', async () => {
	const args = { projectId, expectedRevision: 2, edits };
	expect(() => applyTimelineEdits({ ...args, expectedRevision: 1 })).toThrow('revision_conflict');
	for (const bad of [{ clipId: 'missing', muted: true }, { clipId: 'a', fx: 'clean' as const }, edits[0]]) {
		expect(() => applyTimelineEdits({ ...args, edits: [edits[0], bad] })).toThrow();
	}
	expect(
		(
			await executeStudioAction(
				'studio_apply_timeline_edits',
				{ ...args, edits: [{ clipId: 'v', sourcePath: 'new-file' }] },
				context
			)
		).blockedBy
	).toBe('validation_error');
	expect(getStudioStore().getTimeline(projectId).revision).toBe(2);
});

it('offers an offline mute action only for the selected audio clip, with single use review', async () => {
	const db = getStudioStore();
	context.consent.setConsent('safe_local_writes', true);
	const request = async (id: string) => (await ask('mute selected audio', 2, false, id)).json();
	expect((await request('v')).pendingApproval).toBeUndefined();
	const result = await request('a');
	expect(result.routed).toBe('editor_approval');
	expect(result.pendingApproval.argsPreview).toEqual({
		projectId,
		expectedRevision: 2,
		edits: [{ clipId: 'a', muted: true }]
	});
	expect(db.getTimeline(projectId).audioClips[0].muted).toBe(false);
	const id = result.pendingApproval.id;
	context.hub.decideApproval(id, 'approved');
	const res = await executeStudioAction('studio_apply_timeline_edits', result.pendingApproval.argsPreview, {
		...context,
		approvalPromptId: id
	});
	expect(res.ok).toBe(true);
	expect(db.getTimeline(projectId).audioClips[0].muted).toBe(true);
	expect(fetch).not.toHaveBeenCalled();
});
it('distinguishes file detection, catalog only models and optional services', async () => {
	const { data } = await executeStudioAction('studio_media_capabilities', {}, context);
	expect(data).toMatchObject({
		local: expect.arrayContaining([
			expect.objectContaining({ id: 'llama-cpp-director', status: 'catalog_only' }),
			expect.objectContaining({
				id: 'acemusic-v1-flash',
				status: 'missing_files',
				missing: ['weights'],
				transport: null
			})
		])
	});
	expect(JSON.stringify(data)).not.toContain(dir);
	expect(fetch).not.toHaveBeenCalled();
});

it('offers the revision-checked clip edit in the editor and keeps observe mode read-only', () => {
	const scope = (mode: 'observe' | 'codrive') =>
		selectScopedToolsForTurn('adjust the mix', listAllStudioActions(), { station: 'editor', mode }).map(
			(tool) => tool.name
		);
	expect(scope('codrive')).toContain('studio_apply_timeline_edits');
	expect(scope('codrive')).not.toContain('studio_update_timeline_clip');
	expect(scope('observe')).not.toContain('studio_apply_timeline_edits');
	expect(scope('observe')).toContain('studio_get_timeline');
});

it('requires one complete ACE-Step installation including a 5Hz LM and a supported v15 variant', () => {
	const roots = ['one', 'two'].map((name) => join(dir, name));
	const put = (root: string, name: string) => {
		mkdirSync(join(root, 'acestep'), { recursive: true });
		const file = join(root, 'acestep', name + '.gguf');
		writeFileSync(file, '');
		truncateSync(file, 100_000_000);
	};
	put(roots[0], 'vae-BF16');
	put(roots[0], 'Qwen3-Embedding-0.6B-Q8_0');
	put(roots[0], 'acestep-v15-xl-sft-Q8_0');
	put(roots[1], 'acestep-5Hz-lm-1.7B-Q8_0');
	expect(resolveAceStepWeights(undefined, roots)).toBeNull();
	put(roots[0], 'acestep-5Hz-lm-1.7B-Q8_0');
	expect(resolveAceStepWeights(undefined, roots)?.chosenDit).toMatchObject({
		key: 'xl-sft',
		defaultSteps: 28
	});
	put(roots[0], 'acestep-v15-turbo-Q8_0');
	expect(resolveAceStepWeights('turbo', roots)?.chosenDit).toMatchObject({ key: 'turbo', defaultSteps: 8 });
});

it.each([
	['ready', false, true, 'service_ready', 'loopback'],
	['cold', false, true, 'service_warming', 'loopback'],
	['warming', false, true, 'service_warming', 'loopback'],
	['failed', false, false, 'missing_files', null],
	[null, true, true, 'files_detected', 'cli'],
	[null, false, false, 'missing_files', null]
] as const)(
	'aligns local discovery and editor chat for service %s, CLI weights %s',
	async (readiness, modelsReady, ready, status, transport) => {
		vi.mocked(aceMusic.probeAceMusic).mockResolvedValue({
			...noWeights,
			readiness,
			modelsReady,
			ready,
			serviceRunning: Boolean(readiness)
		});
		const id = 'acemusic-v1-flash';
		const { data } = await executeStudioAction('studio_media_capabilities', {}, context);
		expect(data).toMatchObject({
			local: expect.arrayContaining([
				expect.objectContaining({ id, status, transport, coverInputAvailable: modelsReady })
			])
		});
		const registry = await executeStudioAction('studio_model_registry', {}, context);
		expect(registry.data).toMatchObject({
			curated: expect.arrayContaining([expect.objectContaining({ id, ready })])
		});
		const reply = (await (await ask('show generators')).json()).message.text;
		expect(reply).toContain('ACE-Music V1 Flash');
		expect(reply).not.toContain('synthetic-cli');
		expect(fetch).not.toHaveBeenCalled();
	}
);

it('checks song consent, caption and project ownership of a scene before invoking the local runtime', async () => {
	const run = vi.spyOn(aceMusic, 'generateAceMusicSong').mockRejectedValue(Error('fixture_stop'));
	const action = 'studio_generate_song_acemusic';
	const sceneId = getStudioStore().getProject(projectId)!.scenes[0].id;
	const args = { projectId, sceneId, caption: 'Instrumental synth' };
	expect((await executeStudioAction(action, args, context)).blockedBy).toBe('consent_required');
	context.consent.setConsent('safe_local_writes', true);
	expect((await executeStudioAction(action, { ...args, caption: '  ' }, context)).ok).toBe(false);
	expect((await executeStudioAction(action, args, context)).blockedBy).toBe('approval_required');
	context.hub.setMode('autopilot');
	expect((await executeStudioAction(action, { ...args, sceneId: 'other' }, context)).error).toBe(
		'scene_not_found'
	);
	expect(run).not.toHaveBeenCalled();
	await executeStudioAction(action, args, context);
	expect(run).toHaveBeenCalledWith(expect.objectContaining(args));
	expect(fetch).not.toHaveBeenCalled();
});

// SPDX-License-Identifier: MIT
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DIRECTOR_PRESETS, getDirectorPreset, listDirectorPresets } from '$lib/server/director-presets';
import {
	DEFAULT_DIRECTOR_CUT_FPS,
	getDirectorCutJob,
	parseCompositorProgressLine,
	renderDirectorCut,
	resolveDirectorCutFrameRates,
	startDirectorCutJob
} from '$lib/server/compositor-service';
import { studioJobRunner } from '$lib/server/job-runner';
import { resolveShaderPresetPath } from '$lib/server/shaders';
import { createIsolatedStudioStore } from '$lib/server/studio-store';
import { getStudioAction, listMcpToolDefinitions } from '$lib/server/agent-os/studio-actions';

function withTempDirectorEnv<T>(
	fn: (ctx: {
		store: ReturnType<typeof createIsolatedStudioStore>;
		mediaRoot: string;
		projectId: string;
		musicPath: string;
		clipPath: string;
	}) => Promise<T>
): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), 'ocs-director-cut-'));
	const prevMediaRoot = process.env.OPEN_CREATOR_MEDIA_ROOT;
	process.env.OPEN_CREATOR_MEDIA_ROOT = dir;
	const store = createIsolatedStudioStore(join(dir, 'studio.db'));
	const projects = store.listProjects();
	const projectId = projects[0]!.id;
	const musicPath = join(dir, 'music.wav');
	const clipPath = join(dir, 'clip.mp4');
	writeFileSync(musicPath, 'fake-wav');
	writeFileSync(clipPath, 'fake-mp4');

	return fn({ store, mediaRoot: dir, projectId, musicPath, clipPath }).finally(() => {
		if (prevMediaRoot === undefined) delete process.env.OPEN_CREATOR_MEDIA_ROOT;
		else process.env.OPEN_CREATOR_MEDIA_ROOT = prevMediaRoot;
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
}

describe('Sprint A3 Director Presets & V5 Kinetic Compositor Wiring', () => {
	it('exposes all 10 distinct Director Presets with valid built-in GLSL shaders', () => {
		const presets = listDirectorPresets();
		expect(presets).toHaveLength(10);
		const ids = presets.map((p) => p.id);
		for (const expected of [
			'cyber',
			'noir',
			'vhs',
			'monochrome',
			'goldcel',
			'swiss',
			'brutalist',
			'miniature',
			'imax',
			'beatgrid'
		]) {
			expect(ids).toContain(expected);
			const preset = getDirectorPreset(expected);
			expect(preset).toBeDefined();
			expect(resolveShaderPresetPath(preset!.defaultShader)).toBeTruthy();
		}
		expect(DIRECTOR_PRESETS.every((p) => p.targetLufs < 0 && p.fps >= 30)).toBe(true);
	});

	it('registers studio_list_director_presets, studio_render_director_cut (15fps + async), and studio_get_job MCP tools', () => {
		const tools = listMcpToolDefinitions();
		const listTool = tools.find((t) => t.name === 'studio_list_director_presets');
		const renderTool = tools.find((t) => t.name === 'studio_render_director_cut');
		const jobTool = tools.find((t) => t.name === 'studio_get_job');
		expect(listTool).toBeDefined();
		expect(listTool?.annotations?.readOnlyHint).toBe(true);
		expect(renderTool).toBeDefined();
		expect(jobTool).toBeDefined();
		expect(jobTool?.annotations?.readOnlyHint).toBe(true);

		const action = getStudioAction('studio_render_director_cut');
		expect(action).toBeDefined();
		expect(
			action!.schema.safeParse({
				projectId: 'proj-1',
				styleTheme: 'cyber',
				durationSeconds: 10,
				fps: 15,
				renderPreset: 'fast',
				async: true,
				musicPath: '/tmp/music.wav',
				cuts: [{ file: '/tmp/clip.mp4', duration: 5 }]
			}).success
		).toBe(true);
		expect(
			action!.schema.safeParse({
				projectId: 'proj-1',
				styleTheme: 'cyber',
				durationSeconds: 10,
				fps: 10,
				musicPath: '/tmp/music.wav',
				cuts: [{ file: '/tmp/clip.mp4', duration: 5 }]
			}).success
		).toBe(false);
	});

	it('resolves configurable fps (15fps default/fast preset vs master preset) and overlayFps', () => {
		expect(DEFAULT_DIRECTOR_CUT_FPS).toBe(15);
		expect(resolveDirectorCutFrameRates({}, 60)).toEqual({
			fps: 15,
			overlayFps: 15,
			renderPreset: 'fast'
		});
		expect(resolveDirectorCutFrameRates({ renderPreset: 'master' }, 60)).toEqual({
			fps: 60,
			overlayFps: 30,
			renderPreset: 'master'
		});
		expect(resolveDirectorCutFrameRates({ fps: 24 }, 60)).toEqual({
			fps: 24,
			overlayFps: 24,
			renderPreset: 'fast'
		});
		expect(resolveDirectorCutFrameRates({ fps: 30, overlayFps: 15 }, 60)).toEqual({
			fps: 30,
			overlayFps: 15,
			renderPreset: 'master'
		});
	});

	it('parses [v5] compositor stdout lines into monotonic progress stages', () => {
		expect(parseCompositorProgressLine('[v5] Building zero-overlap broadcast voice stem...')).toEqual({
			percent: 8,
			stage: 'voice_stem'
		});
		expect(parseCompositorProgressLine('[v5] Rendering 15fps cinema cut 1/2 (cut-1)...')).toEqual({
			percent: 42,
			stage: 'render_cut_1_of_2'
		});
		expect(parseCompositorProgressLine('[v5] Streamed 120/240 1920x1080@15fps RGBA frames...')).toEqual({
			percent: 75,
			stage: 'overlay_stream'
		});
		expect(parseCompositorProgressLine('[v5] === RENDER COMPLETE ===')).toEqual({
			percent: 98,
			stage: 'compositor_done'
		});
		expect(parseCompositorProgressLine('unrelated log line')).toBeNull();
	});

	it('runs non-blocking async director cut job at 15fps default and tracks progress to completion', async () => {
		await withTempDirectorEnv(async ({ store, mediaRoot, projectId, musicPath, clipPath }) => {
			const fakeScript = join(mediaRoot, 'fake-compositor.mjs');
			writeFileSync(
				fakeScript,
				`import { readFileSync, writeFileSync } from 'node:fs';
const idx = process.argv.indexOf('--manifest');
const manifest = JSON.parse(readFileSync(process.argv[idx + 1], 'utf8'));
console.log('[v5] Building zero-overlap broadcast voice stem...');
console.log('[v5] Rendering 15fps cinema cut 1/1 (cut-1)...');
console.log('[v5] Streamed 150/150 1920x1080@15fps RGBA frames...');
writeFileSync(manifest.outputMasterPath, 'fake-mp4-master');
writeFileSync(manifest.outputSocialXPath, 'fake-mp4-social');
writeFileSync(manifest.outputContactSheetPath, 'fake-png');
writeFileSync(manifest.outputAudioMasterPath, 'fake-wav');
console.log('[v5] === RENDER COMPLETE ===');
`
			);

			const { job, done } = startDirectorCutJob(
				{
					projectId,
					styleTheme: 'cyber',
					durationSeconds: 10,
					outputSlug: 'fast-15fps-cut',
					musicPath,
					cuts: [{ file: clipPath, duration: 10 }]
				},
				{ store, scriptPath: fakeScript }
			);

			expect(job.id).toMatch(/^job_/);
			expect(job.kind).toBe('director_cut_render');
			expect(job.payload.fps).toBe(15);
			expect(job.payload.overlayFps).toBe(15);
			expect(job.payload.renderPreset).toBe('fast');

			const finished = await done;
			expect(finished.status).toBe('completed');
			expect(finished.progress).toBe(100);

			const persisted = getDirectorCutJob(job.id, store);
			expect(persisted?.status).toBe('completed');
			const res = finished.result as {
				ok: boolean;
				fps: number;
				overlayFps: number;
				manifestPath: string;
				sha256: string;
			};
			expect(res.ok).toBe(true);
			expect(res.fps).toBe(15);
			expect(res.overlayFps).toBe(15);
			expect(res.sha256).toHaveLength(64);
			const writtenManifest = JSON.parse(readFileSync(res.manifestPath, 'utf8'));
			expect(writtenManifest.fps).toBe(15);
			expect(writtenManifest.overlayFps).toBe(15);
		});
	});

	it('enforces timeoutMs and job cancellation cleanly without leaving hanging compositor processes', async () => {
		await withTempDirectorEnv(async ({ store, mediaRoot, projectId, musicPath, clipPath }) => {
			const hangingScript = join(mediaRoot, 'hanging-compositor.mjs');
			writeFileSync(hangingScript, `setInterval(() => {}, 1000);\n`);

			await expect(
				renderDirectorCut(
					{
						projectId,
						styleTheme: 'noir',
						durationSeconds: 5,
						fps: 15,
						timeoutMs: 150,
						musicPath,
						cuts: [{ file: clipPath, duration: 5 }]
					},
					{ store, scriptPath: hangingScript }
				)
			).rejects.toThrow(/director_cut_timeout:150ms/);

			const { job, done } = startDirectorCutJob(
				{
					projectId,
					styleTheme: 'noir',
					durationSeconds: 5,
					fps: 15,
					musicPath,
					cuts: [{ file: clipPath, duration: 5 }]
				},
				{ store, scriptPath: hangingScript }
			);

			await new Promise((r) => setTimeout(r, 40));
			expect(studioJobRunner.cancel(job.id, store)).toBe(true);
			const cancelled = await done;
			expect(cancelled.status).toBe('cancelled');
		});
	});
});

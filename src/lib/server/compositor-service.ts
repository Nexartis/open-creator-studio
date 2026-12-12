// SPDX-License-Identifier: MIT
// First-Class TypeScript Runner for the V5 Kinetic Typography, Keycap HUD & Vulkan Shader Compositor (Sprint A3).

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import { type DirectorStyleThemeId, getDirectorPreset } from '$lib/server/director-presets';
import { type MasterQcReport, verifyMasterFile } from '$lib/server/master-qc';
import { studioJobRunner, type StudioJobRecord } from '$lib/server/job-runner';
import { appendBoundedTail, streamSha256File } from '$lib/server/process-guard';
import { getStudioStore, resolveMediaRoot, type StudioStore } from '$lib/server/studio-store';

export const DEFAULT_DIRECTOR_CUT_FPS = 15;
export const DEFAULT_DIRECTOR_CUT_TIMEOUT_MS = 600_000;
export type DirectorCutRenderPreset = 'fast' | 'master';

export interface DirectorCutClip {
	file: string;
	duration: number;
	trimStart?: number;
	mode?: 'full' | 'zoom' | 'stage3d' | 'stage3dR';
	transition?: 'cut' | 'fade' | 'dissolve' | 'wipeleft' | 'wiperight' | 'slideright';
	transitionDuration?: number;
}

export interface DirectorCutCaption {
	start: number;
	end: number;
	text: string;
	subtext?: string;
	style?: 'massive' | 'split' | 'keycap' | 'hud' | 'invert' | 'lyric';
}

export interface DirectorCutVoiceCue {
	name: string;
	file: string;
	start: number;
}

export interface DirectorCutSfxCue {
	file: string;
	start: number;
	duration?: number;
	gainDb?: number;
}

export interface RenderDirectorCutOptions {
	projectId: string;
	styleTheme: DirectorStyleThemeId;
	title?: string;
	bpm?: number;
	durationSeconds: number;
	width?: number;
	height?: number;
	fps?: number;
	overlayFps?: number;
	renderPreset?: DirectorCutRenderPreset;
	musicPath: string;
	musicGainDb?: number;
	cuts: DirectorCutClip[];
	voiceCues?: DirectorCutVoiceCue[];
	sfxCues?: DirectorCutSfxCue[];
	captions?: DirectorCutCaption[];
	shaderPreset?: string;
	hudTopRight?: string;
	hudBottomLeft?: string;
	hudTopLeftLabel?: string;
	outputSlug?: string;
	runMasterQc?: boolean;
	timeoutMs?: number;
}

export interface DirectorCutProgressUpdate {
	percent: number;
	stage: string;
}

export interface RenderDirectorCutRunContext {
	signal?: AbortSignal;
	onProgress?: (update: DirectorCutProgressUpdate) => void;
	store?: StudioStore;
	scriptPath?: string;
}

export interface RenderDirectorCutResult {
	ok: true;
	styleTheme: DirectorStyleThemeId;
	fps: number;
	overlayFps: number;
	renderPreset: DirectorCutRenderPreset;
	outputMasterPath: string;
	outputSocialXPath: string;
	outputContactSheetPath: string;
	outputAudioMasterPath: string;
	manifestPath: string;
	sha256: string;
	elapsedSeconds: number;
	qc?: MasterQcReport;
}

/**
 * Resolves effective video & overlay FPS for Director Cut renders.
 * Defaults to 15 fps (`fast` preset) unless an explicit `fps` or `renderPreset: 'master'` is requested.
 */
export function resolveDirectorCutFrameRates(
	options: Pick<RenderDirectorCutOptions, 'fps' | 'overlayFps' | 'renderPreset'>,
	presetFps: number
): { fps: number; overlayFps: number; renderPreset: DirectorCutRenderPreset } {
	const renderPreset: DirectorCutRenderPreset =
		options.renderPreset ?? (options.fps && options.fps >= 30 ? 'master' : 'fast');
	const rawFps = options.fps ?? (renderPreset === 'master' ? presetFps : DEFAULT_DIRECTOR_CUT_FPS);
	const fps = Math.max(15, Math.min(60, Math.round(rawFps)));
	const rawOverlayFps = options.overlayFps ?? Math.min(30, fps);
	const overlayFps = Math.max(15, Math.min(60, Math.round(rawOverlayFps)));
	return { fps, overlayFps, renderPreset };
}

/**
 * Maps `[v5]` stdout log lines from `v5-kinetic-compositor.mjs` into deterministic 0..100 progress percentages.
 */
export function parseCompositorProgressLine(line: string): DirectorCutProgressUpdate | null {
	const trimmed = line.trim();
	if (!trimmed) return null;

	const cutMatch = /Rendering .* cut (\d+)\/(\d+)/.exec(trimmed);
	if (cutMatch) {
		const idx = Number(cutMatch[1]);
		const total = Math.max(1, Number(cutMatch[2]));
		const pct = 32 + Math.round((Math.min(idx, total) / total) * 20);
		return { percent: pct, stage: `render_cut_${idx}_of_${total}` };
	}

	const streamMatch = /Streamed (\d+)\/(\d+).*RGBA frames/.exec(trimmed);
	if (streamMatch) {
		const received = Number(streamMatch[1]);
		const total = Math.max(1, Number(streamMatch[2]));
		const pct = 64 + Math.round((Math.min(received, total) / total) * 22);
		return { percent: pct, stage: 'overlay_stream' };
	}

	if (
		trimmed.includes('Building zero-overlap broadcast voice stem') ||
		trimmed.includes('Creating silent voice bus')
	) {
		return { percent: 8, stage: 'voice_stem' };
	}
	if (trimmed.includes('Building SFX stem') || trimmed.includes('Creating silent SFX bus')) {
		return { percent: 12, stage: 'sfx_stem' };
	}
	if (trimmed.includes('Mixing sidechain-ducked')) {
		return { percent: 18, stage: 'audio_mix' };
	}
	if (trimmed.includes('Verified Master Loudness')) {
		return { percent: 24, stage: 'audio_master' };
	}
	if (trimmed.includes('Extracting ') && trimmed.includes('telemetry')) {
		return { percent: 30, stage: 'stem_telemetry' };
	}
	if (trimmed.includes('Compositing V1') || trimmed.includes('Concatenating V1')) {
		return { percent: 55, stage: 'v1_timeline' };
	}
	if (trimmed.includes('Compositing V2')) {
		return { percent: 58, stage: 'v2_pip' };
	}
	if (trimmed.includes('Vulkan GLSL shader pass') || trimmed.includes('Finalizing base multitrack')) {
		return { percent: 62, stage: 'shader_pass' };
	}
	if (trimmed.includes('Exporting X-optimized')) {
		return { percent: 90, stage: 'social_export' };
	}
	if (trimmed.includes('Exporting compact web-streaming')) {
		return { percent: 93, stage: 'web_export' };
	}
	if (trimmed.includes('Generating 3x3 visual QA contact sheet')) {
		return { percent: 96, stage: 'contact_sheet' };
	}
	if (trimmed.includes('=== RENDER COMPLETE ===')) {
		return { percent: 98, stage: 'compositor_done' };
	}
	return null;
}

function resolveV5CompositorScript(): string {
	const runtimeRoot = process.env.OPEN_CREATOR_RUNTIME_ROOT?.trim();
	const thisDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		...(runtimeRoot ? [join(runtimeRoot, 'scripts', 'v5-kinetic-compositor.mjs')] : []),
		resolve(thisDir, '..', '..', '..', 'scripts', 'v5-kinetic-compositor.mjs'),
		resolve(process.cwd(), 'scripts', 'v5-kinetic-compositor.mjs')
	];
	const found = candidates.find((p) => existsSync(p));
	if (!found) {
		throw new Error('v5_compositor_script_not_found');
	}
	return found;
}

function prepareDirectorCutContext(options: RenderDirectorCutOptions, store: StudioStore) {
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const preset = getDirectorPreset(options.styleTheme);
	if (!preset) throw new Error(`unknown_director_preset:${options.styleTheme}`);

	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const safeMusic = assertPathWithinMediaRoots(options.musicPath, roots).realPath;
	const safeCuts = options.cuts.map((c, idx) => ({
		src: assertPathWithinMediaRoots(c.file, roots).realPath,
		dur: c.duration,
		ss: c.trimStart ?? 0,
		mode: c.mode ?? 'full',
		transition: c.transition ?? 'cut',
		transitionDur: c.transitionDuration ?? 0.3,
		label: `cut-${idx + 1}`
	}));
	const safeVoice = (options.voiceCues ?? []).map((v) => ({
		...v,
		file: assertPathWithinMediaRoots(v.file, roots).realPath
	}));
	const safeSfx = (options.sfxCues ?? []).map((s) => ({
		...s,
		file: assertPathWithinMediaRoots(s.file, roots).realPath
	}));
	const { fps, overlayFps, renderPreset } = resolveDirectorCutFrameRates(options, preset.fps);
	const tag = options.outputSlug
		? assertSafePathSegment(options.outputSlug, 'outputSlug')
		: `${options.styleTheme}-${randomUUID().slice(0, 8)}`;

	return {
		project,
		preset,
		safeMusic,
		safeCuts,
		safeVoice,
		safeSfx,
		fps,
		overlayFps,
		renderPreset,
		tag
	};
}

function runCompositorChild(options: {
	scriptPath: string;
	manifestPath: string;
	timeoutMs: number;
	signal?: AbortSignal;
	onProgress?: (update: DirectorCutProgressUpdate) => void;
}): Promise<void> {
	const killGraceMs = 5_000;
	return new Promise<void>((resolvePromise, rejectPromise) => {
		if (options.signal?.aborted) {
			rejectPromise(new Error('director_cut_aborted'));
			return;
		}

		const child = spawn(process.execPath, [options.scriptPath, '--manifest', options.manifestPath], {
			cwd: dirname(dirname(options.scriptPath)),
			env: process.env,
			stdio: ['ignore', 'pipe', 'pipe']
		});

		let tail = '';
		let stdoutLineBuffer = '';
		let settled = false;
		let forceKillTimer: ReturnType<typeof setTimeout> | null = null;

		const terminate = () => {
			try {
				child.kill('SIGTERM');
			} catch {
				// already exited
			}
			forceKillTimer = setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {
					// already exited
				}
			}, killGraceMs);
			forceKillTimer.unref();
		};

		const cleanup = () => {
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (abortHandler && options.signal) {
				options.signal.removeEventListener('abort', abortHandler);
			}
		};

		let abortHandler: (() => void) | null = null;
		if (options.signal) {
			abortHandler = () => {
				if (settled) return;
				settled = true;
				cleanup();
				terminate();
				rejectPromise(new Error('director_cut_aborted'));
			};
			options.signal.addEventListener('abort', abortHandler, { once: true });
		}

		const timeoutTimer =
			options.timeoutMs > 0
				? setTimeout(() => {
						if (settled) return;
						settled = true;
						cleanup();
						terminate();
						rejectPromise(new Error(`director_cut_timeout:${options.timeoutMs}ms: ${tail.slice(-400)}`));
					}, options.timeoutMs)
				: null;

		const handleStdoutChunk = (chunk: Buffer | string) => {
			const text = String(chunk);
			tail = appendBoundedTail(tail, text);
			if (!options.onProgress) return;
			stdoutLineBuffer += text;
			const lines = stdoutLineBuffer.split(/\r?\n/u);
			stdoutLineBuffer = lines.pop() ?? '';
			for (const line of lines) {
				const parsed = parseCompositorProgressLine(line);
				if (parsed) options.onProgress(parsed);
			}
		};

		child.stdout?.on('data', handleStdoutChunk);
		child.stderr?.on('data', (c) => {
			tail = appendBoundedTail(tail, c);
		});
		child.on('error', (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (forceKillTimer) clearTimeout(forceKillTimer);
			rejectPromise(err);
		});
		child.on('close', (code) => {
			if (forceKillTimer) clearTimeout(forceKillTimer);
			cleanup();
			if (stdoutLineBuffer && options.onProgress) {
				const parsed = parseCompositorProgressLine(stdoutLineBuffer);
				if (parsed) options.onProgress(parsed);
			}
			if (settled) return;
			settled = true;
			if (code === 0) {
				resolvePromise();
			} else {
				rejectPromise(new Error(`v5_compositor_exit_${code}: ${tail.slice(-600)}`));
			}
		});
	});
}

export async function renderDirectorCut(
	options: RenderDirectorCutOptions,
	runCtx: RenderDirectorCutRunContext = {}
): Promise<RenderDirectorCutResult> {
	const store = runCtx.store ?? getStudioStore();
	const { project, preset, safeMusic, safeCuts, safeVoice, safeSfx, fps, overlayFps, renderPreset, tag } =
		prepareDirectorCutContext(options, store);

	const titleEvents = (options.captions ?? []).map((cap) => {
		const layoutMap: Record<string, string> = {
			massive: 'massive',
			split: 'split',
			keycap: 'keycap',
			hud: 'split',
			invert: 'invert',
			lyric: 'split'
		};
		return {
			t0: cap.start,
			t1: cap.end,
			layout: layoutMap[cap.style ?? 'split'] ?? 'split',
			top: cap.text,
			bot: '',
			sub: cap.subtext ?? '',
			accent: preset.hudAccent,
			key: '⌘'
		};
	});

	const outDir = join(resolveMediaRoot(), 'projects', project.slug, 'exports', 'director-cuts');
	mkdirSync(outDir, { recursive: true });

	const outputMasterPath = join(outDir, `${tag}.mp4`);
	const outputSocialXPath = join(outDir, `${tag}-social.mp4`);
	const outputContactSheetPath = join(outDir, `${tag}-contact-3x3.png`);
	const outputAudioMasterPath = join(outDir, `${tag}-master.wav`);

	const manifestPath = join(outDir, `${tag}-manifest.json`);
	const manifest = {
		title: options.title ?? project.title,
		styleTheme: options.styleTheme,
		shaderPreset: options.shaderPreset ?? preset.defaultShader,
		bpm: options.bpm ?? project.scenes[0]?.bpm ?? 120,
		durationSeconds: options.durationSeconds,
		width: options.width ?? 1920,
		height: options.height ?? 1080,
		fps,
		overlayFps,
		renderPreset,
		targetLufs: preset.targetLufs,
		hudAccent: preset.hudAccent,
		hudSecondary: preset.hudSecondary,
		hudTopRight: options.hudTopRight ?? `OPEN CREATOR STUDIO · ${preset.id.toUpperCase()}`,
		hudBottomLeft: options.hudBottomLeft ?? 'OPEN CREATOR STUDIO // V5 ENGINE',
		hudTopLeftLabel: options.hudTopLeftLabel ?? 'LIVE MASTER',
		musicPath: safeMusic,
		musicGainDb: options.musicGainDb ?? -2.0,
		cuts: safeCuts,
		voiceCues: safeVoice,
		sfxCues: safeSfx,
		titleEvents,
		outputMasterPath,
		outputSocialXPath,
		outputContactSheetPath,
		outputAudioMasterPath
	};
	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
	runCtx.onProgress?.({ percent: 5, stage: 'manifest_ready' });

	const scriptPath = runCtx.scriptPath ?? resolveV5CompositorScript();
	const timeoutMs = Math.max(
		100,
		Math.min(DEFAULT_DIRECTOR_CUT_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_DIRECTOR_CUT_TIMEOUT_MS)
	);
	const t0 = performance.now();
	await runCompositorChild({
		scriptPath,
		manifestPath,
		timeoutMs,
		signal: runCtx.signal,
		onProgress: runCtx.onProgress
	});

	if (!existsSync(outputMasterPath)) {
		throw new Error('v5_compositor_output_missing');
	}

	const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
	const sha256 = await streamSha256File(outputMasterPath);
	if (options.runMasterQc) {
		runCtx.onProgress?.({ percent: 99, stage: 'master_qc' });
	}
	const qc = options.runMasterQc
		? await verifyMasterFile(outputMasterPath, {
				targetLufs: preset.targetLufs,
				requireBt709: true
			})
		: undefined;
	runCtx.onProgress?.({ percent: 100, stage: 'completed' });

	return {
		ok: true,
		styleTheme: options.styleTheme,
		fps,
		overlayFps,
		renderPreset,
		outputMasterPath,
		outputSocialXPath,
		outputContactSheetPath,
		outputAudioMasterPath,
		manifestPath,
		sha256,
		elapsedSeconds,
		qc
	};
}

/**
 * Enqueues a non-blocking async Director Cut render job onto `studioJobRunner` (`ffmpeg` lane)
 * with live SQLite progress tracking and AbortSignal cancellation.
 */
export function startDirectorCutJob(
	options: RenderDirectorCutOptions,
	runCtx: { store?: StudioStore; scriptPath?: string } = {}
): { job: StudioJobRecord; done: Promise<StudioJobRecord> } {
	const store = runCtx.store ?? getStudioStore();
	const prepared = prepareDirectorCutContext(options, store);

	return studioJobRunner.enqueue({
		kind: 'director_cut_render',
		lane: 'ffmpeg',
		projectId: options.projectId,
		store,
		payload: {
			styleTheme: options.styleTheme,
			fps: prepared.fps,
			overlayFps: prepared.overlayFps,
			renderPreset: prepared.renderPreset,
			durationSeconds: options.durationSeconds,
			outputSlug: prepared.tag
		},
		run: async ({ signal, setProgress }) => {
			let lastPct = 0;
			return renderDirectorCut(options, {
				signal,
				store,
				scriptPath: runCtx.scriptPath,
				onProgress: (update) => {
					if (update.percent > lastPct) {
						lastPct = update.percent;
						setProgress(update.percent);
					}
				}
			});
		}
	});
}

export function getDirectorCutJob(jobId: string, store?: StudioStore): StudioJobRecord | null {
	return studioJobRunner.getJob(jobId, store);
}

export function listDirectorCutJobs(projectId?: string, limit = 25, store?: StudioStore): StudioJobRecord[] {
	return studioJobRunner.listJobs(projectId, limit, store);
}

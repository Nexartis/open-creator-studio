// SPDX-License-Identifier: MIT
// First-Class TypeScript Runner for the V5 Kinetic Typography, Keycap HUD & Vulkan Shader Compositor (Sprint A3).

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import { getDirectorPreset, type DirectorStyleThemeId } from '$lib/server/director-presets';
import { verifyMasterFile, type MasterQcReport } from '$lib/server/master-qc';
import { appendBoundedTail, streamSha256File } from '$lib/server/process-guard';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';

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

export async function renderDirectorCut(options: RenderDirectorCutOptions): Promise<{
	ok: true;
	styleTheme: DirectorStyleThemeId;
	outputMasterPath: string;
	outputSocialXPath: string;
	outputContactSheetPath: string;
	outputAudioMasterPath: string;
	sha256: string;
	elapsedSeconds: number;
	qc?: MasterQcReport;
}> {
	const store = getStudioStore();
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
	const tag = options.outputSlug
		? assertSafePathSegment(options.outputSlug, 'outputSlug')
		: `${options.styleTheme}-${randomUUID().slice(0, 8)}`;

	const outputMasterPath = join(outDir, `${tag}.mp4`);
	const outputSocialXPath = join(outDir, `${tag}-social.mp4`);
	const outputContactSheetPath = join(outDir, `${tag}-contact-3x3.png`);
	const outputAudioMasterPath = join(outDir, `${tag}-master.wav`);

	const manifestPath = join(tmpdir(), `ocs-v5-manifest-${randomUUID().slice(0, 8)}.json`);
	const manifest = {
		title: options.title ?? project.title,
		styleTheme: options.styleTheme,
		shaderPreset: options.shaderPreset ?? preset.defaultShader,
		bpm: options.bpm ?? project.scenes[0]?.bpm ?? 120,
		durationSeconds: options.durationSeconds,
		width: options.width ?? 1920,
		height: options.height ?? 1080,
		fps: options.fps ?? preset.fps,
		overlayFps: options.overlayFps ?? 30,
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

	const scriptPath = resolveV5CompositorScript();
	const t0 = performance.now();
	try {
		await new Promise<void>((resolvePromise, rejectPromise) => {
			const child = spawn(process.execPath, [scriptPath, '--manifest', manifestPath], {
				cwd: dirname(dirname(scriptPath)),
				env: process.env,
				stdio: ['ignore', 'pipe', 'pipe']
			});
			let tail = '';
			child.stdout?.on('data', (c) => (tail = appendBoundedTail(tail, c)));
			child.stderr?.on('data', (c) => (tail = appendBoundedTail(tail, c)));
			child.on('error', rejectPromise);
			child.on('close', (code) => {
				if (code === 0) resolvePromise();
				else rejectPromise(new Error(`v5_compositor_exit_${code}: ${tail.slice(-600)}`));
			});
		});
	} finally {
		rmSync(manifestPath, { force: true });
	}

	if (!existsSync(outputMasterPath)) {
		throw new Error('v5_compositor_output_missing');
	}

	const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
	const sha256 = await streamSha256File(outputMasterPath);
	const qc = options.runMasterQc
		? await verifyMasterFile(outputMasterPath, {
				targetLufs: preset.targetLufs,
				requireBt709: true
			})
		: undefined;

	return {
		ok: true,
		styleTheme: options.styleTheme,
		outputMasterPath,
		outputSocialXPath,
		outputContactSheetPath,
		outputAudioMasterPath,
		sha256,
		elapsedSeconds,
		qc
	};
}

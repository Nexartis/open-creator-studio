// SPDX-License-Identifier: MIT
// Full NLE Multitrack Video + Audio Assembly & 2-Pass EBU R128 Mastering Renderer.
// Audio-first render order, mixed cut/xfade transitions, beat-synced FX (`beat-zoom`, `glitch-rgb`, `stage3d`),
// OOM-safe `showfreqs=rate=${fps}` reactive visualizer (never downstream `fps=`),
// optional `libplacebo` custom GLSL shader pass (`<mediaRoot>/shaders/*.glsl`),
// 2-pass EBU R128 loudnorm mastering presets (`social-x`, `social-x-punch`, `club-dj`, `broadcast-tv`),
// explicit BT.709 color metadata, and optional Master QC verification.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { assertPathWithinMediaRoots, resolveMediaRoots } from '@open-creator-studio/desktop-shell';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import {
	CANONICAL_MASTERING_PROFILES,
	resolveCanonicalMasteringProfile
} from '@open-creator-studio/media-engine/loudness';
import { studioRegistries } from '$lib/server/plugins/registry';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { resolveShaderPresetPath } from '$lib/server/shaders';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { writeOmarchyMediaSidecarAtomic } from '$lib/server/omarchy-media-sidecar';
import { extractAudioWaveformPeaks } from '$lib/server/visual-engines';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap,
	streamSha256File
} from '$lib/server/process-guard';
import { escapeFfmpegFilterValue } from '$lib/server/visual-engines';
import { parseLoudnormJson, verifyMasterFile, type LoudnormMeasurements, type MasterQcReport } from '$lib/server/master-qc';
import { parseGlslShaderMetadata } from '$lib/skins/registry';
import type { CustomShaderDescriptor } from '$lib/skins/types';
import type { RenderReceipt, StudioTimeline, TimelineVideoClip } from '$lib/studio/types';

export type MasteringPresetId =
	| 'social-x'
	| 'social-x-punch'
	| 'club-dj'
	| 'broadcast-tv'
	| 'web-release'
	| 'social-punch';

export interface MasteringPreset {
	id: MasteringPresetId;
	label: string;
	targetI: number;
	targetTp: number;
	targetLra: number;
}

function toLegacyPreset(
	id: MasteringPresetId,
	canonicalId: 'web-release' | 'social-punch' | 'club-dj' | 'broadcast-tv'
): MasteringPreset {
	const p = CANONICAL_MASTERING_PROFILES.find((c) => c.id === canonicalId)!;
	return {
		id,
		label: p.label,
		targetI: p.targetLufs,
		targetTp: p.maxTruePeakDbtp,
		targetLra: p.targetLraLu
	};
}

export const MASTERING_PRESETS: Record<MasteringPresetId, MasteringPreset> = {
	'social-x': toLegacyPreset('social-x', 'web-release'),
	'web-release': toLegacyPreset('web-release', 'web-release'),
	'social-x-punch': toLegacyPreset('social-x-punch', 'social-punch'),
	'social-punch': toLegacyPreset('social-punch', 'social-punch'),
	'club-dj': toLegacyPreset('club-dj', 'club-dj'),
	'broadcast-tv': toLegacyPreset('broadcast-tv', 'broadcast-tv')
};

export function resolveMasteringPreset(
	presetId?: MasteringPresetId | string | null,
	fallbackLufs?: number
): MasteringPreset {
	if (presetId && presetId in MASTERING_PRESETS) {
		return MASTERING_PRESETS[presetId as MasteringPresetId];
	}
	const canonical = resolveCanonicalMasteringProfile(presetId, fallbackLufs);
	return {
		id: canonical.id,
		label: canonical.label,
		targetI: canonical.targetLufs,
		targetTp: canonical.maxTruePeakDbtp,
		targetLra: canonical.targetLraLu
	};
}

export function buildTwoPassLoudnormFilter(
	preset: MasteringPreset,
	measured?: LoudnormMeasurements | null
): string {
	if (!measured) {
		return `loudnorm=I=${preset.targetI}:TP=${preset.targetTp}:LRA=${preset.targetLra}`;
	}
	return [
		`loudnorm=I=${preset.targetI}`,
		`TP=${preset.targetTp}`,
		`LRA=${preset.targetLra}`,
		`measured_I=${measured.inputI.toFixed(2)}`,
		`measured_TP=${measured.inputTp.toFixed(2)}`,
		`measured_LRA=${measured.inputLra.toFixed(2)}`,
		`measured_thresh=${measured.inputThresh.toFixed(2)}`,
		`offset=${measured.targetOffset.toFixed(2)}`,
		'linear=true'
	].join(':');
}

/**
 * OOM-safe reactive visualizer filter using `showfreqs=rate=${fps}` directly.
 * NEVER appends a downstream `fps=` filter (which can stall/OOM FFmpeg filter queues).
 */
export function buildShowfreqsVisualizerFilter(options: {
	width: number;
	height: number;
	fps: number;
	barHeightRatio?: number;
}): string {
	const barHeight = Math.max(48, Math.round(options.height * (options.barHeightRatio ?? 0.16)));
	const safeFps = Math.max(12, Math.min(60, Math.round(options.fps)));
	return `showfreqs=s=${options.width}x${barHeight}:mode=bar:ascale=log:fscale=log:colors=0x468be8|0x9ec5ff:rate=${safeFps},format=rgba,colorchannelmixer=aa=0.68`;
}

let cachedLibplaceboAvailable: boolean | null = null;

export function probeLibplaceboFilter(): boolean {
	if (cachedLibplaceboAvailable !== null) return cachedLibplaceboAvailable;
	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	try {
		const res = spawnSync(ffmpegPath, ['-hide_banner', '-filters'], {
			encoding: 'utf8',
			timeout: 3000
		});
		cachedLibplaceboAvailable = res.status === 0 && /\blibplacebo\b/u.test(res.stdout || '');
	} catch {
		cachedLibplaceboAvailable = false;
	}
	return cachedLibplaceboAvailable;
}

export function discoverCustomShaders(mediaRoot = resolveMediaRoot()): CustomShaderDescriptor[] {
	const shadersDir = join(mediaRoot, 'shaders');
	if (!existsSync(shadersDir)) return [];
	const rootReal = realpathSync(shadersDir);
	const out: CustomShaderDescriptor[] = [];

	for (const entry of readdirSync(rootReal, { withFileTypes: true })) {
		if (!entry.name.toLowerCase().endsWith('.glsl')) continue;
		const full = join(rootReal, entry.name);
		try {
			const lstat = lstatSync(full);
			if (lstat.isSymbolicLink()) {
				const real = realpathSync(full);
				if (!real.startsWith(rootReal + sep)) continue;
			}
			const st = statSync(full);
			if (!st.isFile() || st.size > 512 * 1024) continue;
			const src = readFileSync(full, 'utf8');
			const meta = parseGlslShaderMetadata(entry.name, src);
			out.push({
				id: meta.id,
				name: meta.name,
				fileName: entry.name,
				filePath: full,
				author: meta.author,
				description: meta.description,
				sizeBytes: st.size,
				updatedAt: st.mtime.toISOString()
			});
		} catch {
			// skip unreadable shader
		}
	}
	return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function buildLibplaceboShaderFilter(
	shaderPathOrPresetId: string,
	mediaRoot = resolveMediaRoot()
): string | null {
	if (!shaderPathOrPresetId?.trim()) return null;
	// 1. Built-in shader preset ID (e.g. 'lunar-v5')
	const builtInPath = resolveShaderPresetPath(shaderPathOrPresetId.trim());
	if (builtInPath && existsSync(builtInPath)) {
		return `libplacebo=custom_shader_path=${escapeFfmpegFilterValue(realpathSync(builtInPath))}`;
	}
	// 2. User-droppable <mediaRoot>/shaders/*.glsl
	const shadersRoot = resolve(join(mediaRoot, 'shaders'));
	const candidate = resolve(shaderPathOrPresetId);
	if (!existsSync(shadersRoot) || !existsSync(candidate)) {
		return null;
	}
	let shadersRootReal: string;
	let realPath: string;
	try {
		shadersRootReal = realpathSync(shadersRoot);
		realPath = realpathSync(candidate);
	} catch {
		return null;
	}
	if (!realPath.startsWith(shadersRootReal + sep) || !realPath.toLowerCase().endsWith('.glsl')) {
		return null;
	}
	const st = statSync(realPath);
	if (!st.isFile()) return null;
	return `libplacebo=custom_shader_path=${escapeFfmpegFilterValue(realPath)}`;
}

function runFfmpeg(
	args: string[],
	timeoutMs = 240_000,
	loglevel: 'error' | 'info' = 'error'
): Promise<{ stderr: string }> {
	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	const guarded = buildMemoryCappedSpawn(
		ffmpegPath,
		['-nostdin', '-hide_banner', '-loglevel', loglevel, '-y', ...args],
		defaultFfmpegMemoryCap()
	);
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(guarded.cmd, guarded.args, { stdio: ['ignore', 'ignore', 'pipe'] });
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill('SIGTERM');
				rejectPromise(new Error('timeline_ffmpeg_timeout'));
			}
		}, timeoutMs);
		child.stderr.on('data', (c) => (stderr = appendBoundedTail(stderr, c)));
		child.on('error', (err) => {
			clearTimeout(timer);
			if (!settled) {
				settled = true;
				rejectPromise(err);
			}
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			if (settled) return;
			settled = true;
			if (code !== 0) rejectPromise(new Error(`timeline_ffmpeg_exit_${code}: ${stderr.slice(-500)}`));
			else resolvePromise({ stderr });
		});
	});
}

export function assertSafeMediaPath(rawPath: string, mediaRoot?: string): string {
	if (!rawPath?.trim()) {
		throw new Error(`media_path_not_allowed:${rawPath}`);
	}
	try {
		const roots = mediaRoot
			? resolveMediaRoots(process.env, mediaRoot)
			: resolveAllAuthorizedMediaRoots();
		return assertPathWithinMediaRoots(rawPath, roots).realPath;
	} catch {
		throw new Error(`media_path_not_allowed:${rawPath}`);
	}
}

function findFontFile(): string | null {
	const candidates = [
		join(process.cwd(), 'static', 'fonts', 'inter-700-normal.ttf'),
		join(process.cwd(), 'static', 'fonts', 'poppins-700-normal.ttf'),
		'/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
		'/System/Library/Fonts/Supplemental/Arial Bold.ttf'
	];
	for (const p of candidates) {
		if (existsSync(p)) return p;
	}
	return null;
}

export type ExtendedVideoFx = NonNullable<TimelineVideoClip['fx']> | 'stage3d' | (string & {});
export type ExtendedTransition = TimelineVideoClip['transitionIn'] | 'xfade' | 'dissolve';

export type ExtendedTimelineVideoClip = Omit<TimelineVideoClip, 'fx' | 'transitionIn'> & {
	fx?: ExtendedVideoFx;
	transitionIn: ExtendedTransition;
};

export function buildClipFxChain(
	clip: ExtendedTimelineVideoClip,
	width: number,
	height: number,
	dur: number,
	bpm = 120
): string[] {
	const chain: string[] = [];

	// Extensible VideoFxRegistry lookup (built-ins + third-party plugins)
	const fxId = clip.fx;
	if (fxId && !(fxId === 'beat-zoom' && clip.kind !== 'video')) {
		const fxPlugin = studioRegistries.videoFx.get(fxId);
		if (fxPlugin) {
			chain.push(
				...fxPlugin.buildFilters({
					width,
					height,
					fps: 30,
					bpm,
					durationSeconds: dur
				})
			);
		}
	}

	// Single-clip transitions (xfade/dissolve are applied across adjacent clips in join stage)
	if (clip.transitionIn === 'fade') {
		chain.push(`fade=t=in:st=0:d=${Math.min(0.45, dur * 0.25).toFixed(2)}`);
	} else if (clip.transitionIn === 'flash') {
		chain.push(`fade=t=in:st=0:d=${Math.min(0.18, dur * 0.15).toFixed(2)}:color=white`);
	}

	// Burned-in Kinetic Caption (hardened with escapeFfmpegFilterValue)
	const capText = clip.caption?.trim();
	const style = clip.captionStyle && clip.captionStyle !== 'none' ? clip.captionStyle : capText ? 'lyric' : 'none';
	if (capText && style !== 'none') {
		const font = findFontFile();
		const fontArg = font ? `fontfile=${escapeFfmpegFilterValue(font)}:` : '';
		const safeText = escapeFfmpegFilterValue(style === 'impact' ? capText.toUpperCase() : capText);
		if (style === 'impact') {
			chain.push(
				`drawtext=${fontArg}text=${safeText}:expansion=none:fontsize=${Math.round(height * 0.068)}:fontcolor=white:borderw=3:bordercolor=black@0.8:x=(w-text_w)/2:y=(h-text_h)/2`
			);
		} else if (style === 'hud') {
			chain.push(
				`drawtext=${fontArg}text=${safeText}:expansion=none:fontsize=${Math.round(height * 0.038)}:fontcolor=#E0F2FE:box=1:boxcolor=black@0.68:boxborderw=14:x=48:y=44`
			);
		} else {
			chain.push(
				`drawtext=${fontArg}text=${safeText}:expansion=none:fontsize=${Math.round(height * 0.042)}:fontcolor=white:borderw=2:bordercolor=black@0.85:x=(w-text_w)/2:y=h-${Math.round(height * 0.12)}`
			);
		}
	}

	return chain;
}

export interface SegmentJoinSpec {
	path: string;
	durationSeconds: number;
	transitionIn: ExtendedTransition;
}

/**
 * Builds a mixed cut / `xfade` filter_complex join graph when one or more segments use `xfade` or `dissolve`.
 * Returns `null` when all joins are hard cuts (so lossless `-f concat -c copy` can be used).
 */
export function buildXfadeJoinGraph(
	segments: SegmentJoinSpec[],
	xfadeDuration = 0.45
): { filterComplex: string; outLabel: string; effectiveDuration: number } | null {
	if (segments.length < 2) return null;
	const hasXfade = segments
		.slice(1)
		.some((s) => s.transitionIn === 'xfade' || s.transitionIn === 'dissolve');
	if (!hasXfade) return null;

	const lines: string[] = [];
	let currentLabel = '[0:v]';
	let cumulativeDur = segments[0].durationSeconds;

	for (let i = 1; i < segments.length; i++) {
		const seg = segments[i];
		const nextLabel = i === segments.length - 1 ? '[vjoin]' : `[vx${i}]`;
		const isCrossfade = seg.transitionIn === 'xfade' || seg.transitionIn === 'dissolve';
		if (isCrossfade) {
			const d = Math.max(0.15, Math.min(xfadeDuration, cumulativeDur * 0.4, seg.durationSeconds * 0.4));
			const offset = Math.max(0.05, cumulativeDur - d);
			lines.push(
				`${currentLabel}[${i}:v]xfade=transition=fade:duration=${d.toFixed(3)}:offset=${offset.toFixed(3)}${nextLabel}`
			);
			cumulativeDur = cumulativeDur + seg.durationSeconds - d;
		} else {
			lines.push(`${currentLabel}[${i}:v]concat=n=2:v=1:a=0${nextLabel}`);
			cumulativeDur += seg.durationSeconds;
		}
		currentLabel = nextLabel;
	}

	return {
		filterComplex: lines.join(';'),
		outLabel: currentLabel,
		effectiveDuration: Number(cumulativeDur.toFixed(3))
	};
}

export interface TimelineRenderOptions {
	masteringPreset?: MasteringPresetId;
	visualizerOverlay?: boolean;
	customShaderPath?: string | null;
	runMasterQc?: boolean;
}

export async function renderProjectTimeline(
	projectId: string,
	options?: TimelineRenderOptions
): Promise<{
	receipt: RenderReceipt;
	timeline: StudioTimeline;
	qc?: MasterQcReport;
}> {
	const store = getStudioStore();
	const project = store.getProject(projectId);
	if (!project) throw new Error(`project_not_found:${projectId}`);
	const timeline = store.getTimeline(projectId);
	if (timeline.videoClips.length === 0) {
		throw new Error('timeline_has_no_video_clips');
	}

	const t0 = performance.now();
	const rawW = Number(timeline.width);
	const rawH = Number(timeline.height);
	const rawFps = Number(timeline.fps);
	const rawBpm = Number(timeline.bpm);
	const width = Number.isFinite(rawW) ? Math.max(320, Math.min(3840, Math.round(rawW / 2) * 2)) : 1280;
	const height = Number.isFinite(rawH) ? Math.max(240, Math.min(2160, Math.round(rawH / 2) * 2)) : 720;
	const fps = Number.isFinite(rawFps) ? Math.max(12, Math.min(120, Math.round(rawFps))) : 30;
	const bpm = Number.isFinite(rawBpm) ? Math.max(40, Math.min(260, Math.round(rawBpm))) : 120;
	const preset = resolveMasteringPreset(options?.masteringPreset, timeline.targetLufs);

	const plannedSegSpecs: SegmentJoinSpec[] = timeline.videoClips.map((c, idx) => ({
		path: `seg-${String(idx).padStart(3, '0')}.mp4`,
		durationSeconds: Math.max(0.5, Math.min(180, c.durationSeconds)),
		transitionIn: (c as ExtendedTimelineVideoClip).transitionIn
	}));
	const plannedXfadeGraph = buildXfadeJoinGraph(plannedSegSpecs);
	const rawTotalDuration = Math.max(
		2,
		plannedSegSpecs.reduce((acc, c) => acc + c.durationSeconds, 0)
	);
	const targetAudioDuration = Math.max(
		2,
		plannedXfadeGraph ? plannedXfadeGraph.effectiveDuration : rawTotalDuration
	);

	const scratch = await mkdtemp(join(tmpdir(), 'open-creator-tl-'));
	const outDir = join(resolveMediaRoot(), 'projects', project.slug, 'renders');
	mkdirSync(outDir, { recursive: true });
	const runId = `master-${Date.now()}`;
	const outMp4 = join(outDir, `${runId}.mp4`);
	const outM4a = join(outDir, `${runId}.m4a`);
	const outPeaks = join(outDir, `${runId}.peaks.json`);

	const encoder = process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264';
	const codecArgs =
		encoder === 'h264_videotoolbox'
			? ['-c:v', 'h264_videotoolbox', '-b:v', '12M']
			: ['-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-threads', '0'];

	const bt709ColorFilterTail = [
		'scale=in_range=auto:out_range=tv:out_color_matrix=bt709',
		'format=yuv420p',
		'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'
	];

	try {
		// =========================================================================
		// STAGE 1 (AUDIO-FIRST): Mix A1/A2/A3 buses & apply 2-Pass EBU R128 loudnorm
		// =========================================================================
		const activeAudio = timeline.audioClips.filter((c) => !c.muted);
		const preMasterWav = join(scratch, 'pre-master-audio.wav');
		const masterWav = join(scratch, 'master-audio.wav');

		if (activeAudio.length > 0) {
			const inputArgs: string[] = [];
			const filters: string[] = [];
			const musicLabels: string[] = [];
			const voiceLabels: string[] = [];
			const sfxLabels: string[] = [];

			activeAudio.forEach((clip, idx) => {
				const src = assertSafeMediaPath(clip.sourcePath);
				inputArgs.push('-i', src);
				const delayMs = Math.max(0, Math.round(clip.startSeconds * 1000));
				const trimStart = Math.max(0, clip.trimStartSeconds ?? 0);
				const dur = Math.max(0.5, clip.durationSeconds);
				const gain = Number.isFinite(clip.gainDb) ? clip.gainDb : 0;
				const fadeIn = Math.max(0, Math.min(3, clip.fadeInSeconds ?? 0.03));
				const fadeOut = Math.max(0, Math.min(3, clip.fadeOutSeconds ?? 0.1));
				const fadeOutStart = Math.max(0, dur - fadeOut);
				const voiceChain =
					clip.bus === 'voice'
						? ',highpass=f=85,equalizer=f=3200:t=q:w=1.4:g=2.5,acompressor=threshold=-18dB:ratio=3:attack=8:release=110'
						: '';

				filters.push(
					`[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=start=${trimStart}:duration=${dur},asetpts=PTS-STARTPTS${voiceChain},afade=t=in:st=0:d=${fadeIn.toFixed(2)},afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeOut.toFixed(2)},volume=${gain}dB,adelay=${delayMs}|${delayMs},apad=whole_dur=${targetAudioDuration.toFixed(2)},atrim=0:${targetAudioDuration.toFixed(2)}[a${idx}]`
				);
				if (clip.bus === 'voice') voiceLabels.push(`[a${idx}]`);
				else if (clip.bus === 'sfx') sfxLabels.push(`[a${idx}]`);
				else musicLabels.push(`[a${idx}]`);
			});

			const busOutputs: string[] = [];
			let musicBusLabel: string | null = null;
			if (musicLabels.length === 1) {
				musicBusLabel = musicLabels[0];
			} else if (musicLabels.length > 1) {
				filters.push(`${musicLabels.join('')}amix=inputs=${musicLabels.length}:normalize=0[mbus]`);
				musicBusLabel = '[mbus]';
			}

			let voiceBusLabel: string | null = null;
			if (voiceLabels.length === 1) {
				voiceBusLabel = voiceLabels[0];
			} else if (voiceLabels.length > 1) {
				filters.push(`${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:normalize=0[vbus]`);
				voiceBusLabel = '[vbus]';
			}

			if (sfxLabels.length === 1) {
				busOutputs.push(sfxLabels[0]);
			} else if (sfxLabels.length > 1) {
				filters.push(`${sfxLabels.join('')}amix=inputs=${sfxLabels.length}:normalize=0[sbus]`);
				busOutputs.push('[sbus]');
			}

			// Automatic broadcast sidechain ducking when both music and voice are active
			if (musicBusLabel && voiceBusLabel) {
				filters.push(`${voiceBusLabel}asplit=2[vsc][vout]`);
				filters.push(
					`${musicBusLabel}[vsc]sidechaincompress=threshold=0.025:ratio=4.5:attack=15:release=220[mduck]`
				);
				busOutputs.push('[mduck]', '[vout]');
			} else {
				if (musicBusLabel) busOutputs.push(musicBusLabel);
				if (voiceBusLabel) busOutputs.push(voiceBusLabel);
			}

			const amix =
				busOutputs.length === 1
					? `${busOutputs[0]}atrim=0:${targetAudioDuration.toFixed(2)}[aout]`
					: `${busOutputs.join('')}amix=inputs=${busOutputs.length}:normalize=0,atrim=0:${targetAudioDuration.toFixed(2)}[aout]`;

			await runFfmpeg([
				...inputArgs,
				'-filter_complex',
				`${filters.join(';')};${amix}`,
				'-map',
				'[aout]',
				'-c:a',
				'pcm_s24le',
				'-ar',
				'48000',
				'-ac',
				'2',
				preMasterWav
			]);
		} else {
			const bps = (Math.max(60, bpm) / 60).toFixed(4);
			const expr = `0.32*sin(2*PI*55*t)*exp(-4.5*mod(t*${bps},1))+0.08*sin(2*PI*110*t)*exp(-2.2*mod(t*${bps},2))`;
			await runFfmpeg([
				'-f',
				'lavfi',
				'-i',
				`aevalsrc='${expr}|${expr}':s=48000:d=${targetAudioDuration.toFixed(2)}`,
				'-c:a',
				'pcm_s24le',
				'-ar',
				'48000',
				'-ac',
				'2',
				preMasterWav
			]);
		}

		// EBU R128 Pass 1: Measure loudness stats
		const pass1 = await runFfmpeg(
			[
				'-i',
				preMasterWav,
				'-af',
				`loudnorm=I=${preset.targetI}:TP=${preset.targetTp}:LRA=${preset.targetLra}:print_format=json`,
				'-f',
				'null',
				'-'
			],
			120_000,
			'info'
		);
		const measured = parseLoudnormJson(pass1.stderr);

		// EBU R128 Pass 2: Apply exact linear mastering filter + transparent -1.5 dBFS pre-AAC brickwall ceiling
		// so lossy AAC inter-sample peaks never breach -1.0 dBTP Master QC limits.
		await runFfmpeg([
			'-i',
			preMasterWav,
			'-af',
			`${buildTwoPassLoudnormFilter(preset, measured)},alimiter=limit=0.84:level=false:attack=2:release=40`,
			'-c:a',
			'pcm_s24le',
			'-ar',
			'48000',
			'-ac',
			'2',
			masterWav
		]);

		// =========================================================================
		// STAGE 2: Render each V1 clip with trim, speed, beat-synced FX & captions
		// =========================================================================
		const segSpecs: SegmentJoinSpec[] = [];
		for (let i = 0; i < timeline.videoClips.length; i++) {
			const clip = timeline.videoClips[i] as ExtendedTimelineVideoClip;
			const src = assertSafeMediaPath(clip.sourcePath);
			const dur = Math.max(0.5, Math.min(180, clip.durationSeconds));
			const trimStart = Math.max(0, clip.trimStartSeconds ?? 0);
			const speed = Math.max(0.25, Math.min(4, clip.speed ?? 1));
			const segPath = join(scratch, `seg-${String(i).padStart(3, '0')}.mp4`);
			const fxExtra = buildClipFxChain(clip, width, height, dur, bpm);

			if (clip.kind === 'image') {
				const frames = Math.round(dur * fps);
				const zoomRate = clip.fx === 'beat-zoom' ? '0.14' : '0.07';
				const vf = [
					`scale=${width}:${height}:force_original_aspect_ratio=increase`,
					`crop=${width}:${height}`,
					`scale=${width * 2}:${height * 2}`,
					`zoompan=z='1+${zoomRate}*on/${Math.max(1, frames - 1)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps}`,
					...fxExtra,
					...bt709ColorFilterTail
				].join(',');
				await runFfmpeg([
					'-loop',
					'1',
					'-i',
					src,
					'-vf',
					vf,
					'-t',
					String(dur),
					...codecArgs,
					'-an',
					segPath
				]);
			} else {
				const pts = speed !== 1 ? [`setpts=${(1 / speed).toFixed(4)}*PTS`] : [];
				const vf = [
					...pts,
					`scale=${width}:${height}:force_original_aspect_ratio=increase`,
					`crop=${width}:${height}`,
					`fps=${fps}`,
					...fxExtra,
					...bt709ColorFilterTail
				].join(',');
				await runFfmpeg([
					'-stream_loop',
					'-1',
					...(trimStart > 0 ? ['-ss', String(trimStart)] : []),
					'-i',
					src,
					'-t',
					String(dur),
					'-vf',
					vf,
					...codecArgs,
					'-an',
					segPath
				]);
			}
			segSpecs.push({ path: segPath, durationSeconds: dur, transitionIn: clip.transitionIn });
		}

		// =========================================================================
		// STAGE 3: Join V1 track (mixed cut/xfade filtergraph OR lossless concat)
		// =========================================================================
		let joinedVideo = join(scratch, 'video-joined.mp4');
		let totalDuration = rawTotalDuration;
		const xfadeGraph = buildXfadeJoinGraph(segSpecs);
		if (xfadeGraph) {
			const inputArgs: string[] = [];
			for (const s of segSpecs) inputArgs.push('-i', s.path);
			await runFfmpeg([
				...inputArgs,
				'-filter_complex',
				`${xfadeGraph.filterComplex};${xfadeGraph.outLabel}${bt709ColorFilterTail.join(',')}[vout]`,
				'-map',
				'[vout]',
				...codecArgs,
				'-an',
				joinedVideo
			]);
			totalDuration = xfadeGraph.effectiveDuration;
		} else {
			const concatList = join(scratch, 'concat.txt');
			writeFileSync(
				concatList,
				`${segSpecs
					.map((s) => `file '${s.path.replace(/\\/g, '\\\\').replace(/'/g, "'\\''")}'`)
					.join('\n')}\n`,
				'utf8'
			);
			await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', joinedVideo]);
		}

		// =========================================================================
		// STAGE 4: Optional OOM-safe `showfreqs=rate=${fps}` overlay & `libplacebo` shader pass
		// =========================================================================
		const requestedShader = options?.customShaderPath?.trim() || timeline.shaderPreset?.trim() || '';
		const shaderFilter =
			requestedShader && requestedShader !== 'none' && probeLibplaceboFilter()
				? buildLibplaceboShaderFilter(requestedShader)
				: null;

		if (options?.visualizerOverlay || shaderFilter) {
			const styledVideo = join(scratch, 'video-styled.mp4');
			if (options?.visualizerOverlay) {
				const vizFilter = buildShowfreqsVisualizerFilter({ width, height, fps });
				const postOverlay = shaderFilter
					? `${shaderFilter},${bt709ColorFilterTail.join(',')}`
					: bt709ColorFilterTail.join(',');
				await runFfmpeg([
					'-i',
					joinedVideo,
					'-i',
					masterWav,
					'-filter_complex',
					`[1:a]${vizFilter}[viz];[0:v][viz]overlay=0:H-h-12:shortest=1,${postOverlay}[vout]`,
					'-map',
					'[vout]',
					...codecArgs,
					'-an',
					styledVideo
				]);
			} else if (shaderFilter) {
				await runFfmpeg([
					'-i',
					joinedVideo,
					'-vf',
					`${shaderFilter},${bt709ColorFilterTail.join(',')}`,
					...codecArgs,
					'-an',
					styledVideo
				]);
			}
			joinedVideo = styledVideo;
		}

		// =========================================================================
		// STAGE 5: Mux final BT.709 MP4 + AAC 256k proxy + peaks.json
		// =========================================================================
		await runFfmpeg([
			'-i',
			joinedVideo,
			'-i',
			masterWav,
			'-map',
			'0:v:0',
			'-map',
			'1:a:0',
			'-c:v',
			'copy',
			'-c:a',
			'aac',
			'-b:a',
			'256k',
			'-ar',
			'48000',
			'-ac',
			'2',
			'-color_primaries',
			'bt709',
			'-color_trc',
			'bt709',
			'-colorspace',
			'bt709',
			'-color_range',
			'tv',
			'-shortest',
			'-movflags',
			'+faststart+write_colr',
			outMp4
		]);

		await runFfmpeg(['-i', masterWav, '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', outM4a]);

		const peaks = extractAudioWaveformPeaks({
			audioPath: masterWav,
			bpm,
			durationSeconds: totalDuration,
			bins: 160
		});
		writeFileAtomic(outPeaks, JSON.stringify(peaks), { encoding: 'utf8' });

		let qc: MasterQcReport | undefined;
		if (options?.runMasterQc) {
			qc = await verifyMasterFile(outMp4, {
				targetLufs: preset.targetI,
				targetTruePeak: preset.targetTp,
				targetLra: preset.targetLra
			});
		}

		const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
		const probe = spawnSync(
			ffprobePath,
			[
				'-v',
				'error',
				'-select_streams',
				'v:0',
				'-show_entries',
				'stream=width,height,color_range,color_space,color_transfer,color_primaries',
				'-of',
				'json',
				outMp4
			],
			{ encoding: 'utf8' }
		);
		let colorMeta = `${width}x${height} bt709 · ${preset.id} (${preset.targetI} LUFS)`;
		if (probe.status === 0) {
			try {
				const s = JSON.parse(probe.stdout).streams?.[0] ?? {};
				colorMeta = `${s.width}x${s.height} ${s.color_range}/${s.color_space}/${s.color_transfer}/${s.color_primaries} · ${preset.id} (${preset.targetI} LUFS)`;
			} catch {
				// keep default
			}
		}

		const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
		const sha256 = await streamSha256File(outMp4);
		let takeNumber = 1;
		try {
			const existingReceipts = store.listRenderReceipts(project.id);
			takeNumber =
				existingReceipts.filter((r) => r.kind === 'timeline-master').length + 1;
		} catch {
			// fallback take 1
		}
		try {
			writeOmarchyMediaSidecarAtomic(outMp4, {
				sha256,
				durationSeconds: Number(totalDuration.toFixed(2)),
				mimeType: 'video/mp4',
				title: `${project.title || project.slug} (Take ${takeNumber})`,
				projectSlug: project.slug,
				takeGroupId: `tg_${project.id}`,
				takeNumber,
				width,
				height,
				fpsNum: fps,
				fpsDen: 1,
				videoCodec: qc?.videoStream.codec ?? encoder,
				audioCodec: qc?.audioStream.codec ?? 'aac',
				integratedLufs: qc?.loudness.measured?.inputI ?? preset.targetI,
				truePeakDbtp: qc?.loudness.measured?.inputTp ?? preset.targetTp,
				bpm,
				triageState: 'needs_review',
				tags: ['timeline-master', preset.id],
				crateHints: ['open-creator-studio']
			});
		} catch (err) {
			console.warn('[omarchy-media-sidecar] timeline render sidecar warning:', err);
		}
		const receipt: RenderReceipt = {
			id: randomUUID(),
			projectId: project.id,
			sceneId: null,
			kind: 'timeline-master',
			status: 'completed',
			outputPath: outMp4,
			audioProxyPath: outM4a,
			peaksPath: outPeaks,
			sha256,
			durationSeconds: Number(totalDuration.toFixed(2)),
			encoder,
			colorMeta,
			elapsedSeconds,
			createdAt: new Date().toISOString()
		};
		const savedTimeline = store.runTransaction(() => {
			store.saveRenderReceipt(receipt);
			return store.patchTimelineLastMasterPath(project.id, outMp4);
		});
		return { receipt, timeline: savedTimeline, qc };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

// SPDX-License-Identifier: MIT
// Full NLE Multitrack Video + Audio Assembly & 2-Pass EBU R128 Mastering Renderer.
// Audio-first render order, mixed cut/xfade transitions, beat-synced FX (`beat-zoom`, `glitch-rgb`, `stage3d`),
// OOM-safe `showfreqs=rate=${fps}` reactive visualizer (never downstream `fps=`),
// optional `libplacebo` custom GLSL shader pass (`<mediaRoot>/shaders/*.glsl`),
// 2-pass EBU R128 loudnorm mastering presets (`social-x`, `social-x-punch`, `club-dj`, `broadcast-tv`),
// explicit BT.709 color metadata, and optional Master QC verification.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { assertPathWithinMediaRoots, resolveMediaRoots } from '@open-creator-studio/desktop-shell';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import { acquireRuntimeLock, releaseRuntimeLock } from '$lib/server/job-runner';
import { loadValidatedOriginSidecar } from '$lib/server/origin-attribution';
import {
	buildProvenanceReceipt,
	type EncodedAssemblyPart,
	type EncodedAssemblyPlan,
	validateEncodedAssemblyPlan
} from '@open-creator-studio/media-engine';
import {
	CANONICAL_MASTERING_PROFILES,
	SPOKEN_EDU_PROFILE,
	resolveCanonicalMasteringProfile
} from '@open-creator-studio/media-engine/loudness';
import {
	exportCaptionsToSrt,
	exportCaptionsToVtt,
	extractCaptionCuesFromTimeline,
	normalizeTimelineChapters,
	type TimelineCaptionCue,
	type TimelineChapter
} from '@open-creator-studio/media-timeline';
import {
	buildC2paDualBindingClaim,
	deduplicateC2paIngredients,
	type C2paOriginAttribution
} from '@open-creator-studio/platform-ports';
import { studioRegistries } from '$lib/server/plugins/registry';
import { contributingImports, observeSources, reviewSources, sourceBinding } from '$lib/server/master-sources';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { resolveShaderPresetPath } from '$lib/server/shaders';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { writeOmarchyMediaSidecarAtomicAsync } from '$lib/server/omarchy-media-sidecar';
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
import { measurementReport } from '$lib/studio/sponsor-measurement';
import type { RenderCueSheet, RenderReceipt, StudioTimeline, TimelineVideoClip } from '$lib/studio/types';
import {
	audioTiming,
	buildRenderCueSheet,
	checkedIngredient,
	planContributions,
	computeClipTimelineWindows,
	renderTimingKey,
	transitionOverlap,
	validateTimelineClipDurationSeconds,
	videoTiming
} from '$lib/server/timeline-cues';

export {
	type ClipTimelineWindow,
	computeClipTimelineWindows,
	MAX_MODULAR_CLIP_DURATION_SEC,
	validateTimelineClipDurationSeconds
} from '$lib/server/timeline-cues';

export type MasteringPresetId =
	| 'social-x'
	| 'social-x-punch'
	| 'club-dj'
	| 'broadcast-tv'
	| 'spoken-edu'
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
	canonicalId: 'web-release' | 'social-punch' | 'club-dj' | 'broadcast-tv' | 'spoken-edu'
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
	'broadcast-tv': toLegacyPreset('broadcast-tv', 'broadcast-tv'),
	'spoken-edu': toLegacyPreset('spoken-edu', 'spoken-edu')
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

	// concat emits AVTB. Normalize each MP4 input before joining so a later
	// crossfade always receives matching time bases and zero-based timestamps.
	const lines = segments.map((_, i) => `[${i}:v]settb=AVTB,setpts=PTS-STARTPTS[part${i}]`);
	let currentLabel = '[part0]';
	let cumulativeDur = segments[0].durationSeconds;

	for (let i = 1; i < segments.length; i++) {
		const seg = segments[i];
		const nextLabel = i === segments.length - 1 ? '[vjoin]' : `[vx${i}]`;
		const isCrossfade = seg.transitionIn === 'xfade' || seg.transitionIn === 'dissolve';
		if (isCrossfade) {
			const d = transitionOverlap(cumulativeDur, seg.durationSeconds, xfadeDuration);
			const offset = Math.max(0.05, cumulativeDur - d);
			lines.push(
				`${currentLabel}[part${i}]xfade=transition=fade:duration=${d.toFixed(3)}:offset=${offset.toFixed(3)}${nextLabel}`
			);
			cumulativeDur = cumulativeDur + seg.durationSeconds - d;
		} else {
			lines.push(`${currentLabel}[part${i}]concat=n=2:v=1:a=0${nextLabel}`);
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

export const MAX_MODULAR_TIMELINE_DURATION_SEC = 7200;
export const MODULAR_GOP_SECONDS = 3;
export const MAX_RENDER_TIMEOUT_MS = 14_400_000;

export function resolveRenderScratchRoot(
	projectSlug: string,
	mediaRoot = resolveMediaRoot()
): string {
	const override = process.env.STUDIO_RENDER_SCRATCH_DIR?.trim();
	if (override) {
		return resolve(override);
	}
	const safeSlug = projectSlug.trim().replace(/[^a-z0-9._-]+/gi, '-') || 'default';
	return join(mediaRoot, 'projects', safeSlug);
}

export const MAX_LOWER_THIRD_DRAWTEXT_FILTERS = 64;

/**
 * Builds safely escaped FFmpeg `drawtext` filters with `enable='between(t,s,e)'`
 * for timecoded lower-third chapter titles and caption cues.
 */
export function buildLowerThirdDrawtextFilters(options: {
	chapters?: readonly TimelineChapter[];
	captionCues?: readonly TimelineCaptionCue[];
	width: number;
	height: number;
}): string[] {
	const filters: string[] = [];
	const font = findFontFile();
	const fontArg = font ? `fontfile=${escapeFfmpegFilterValue(font)}:` : '';
	const titleSize = Math.max(20, Math.round(options.height * 0.034));
	const cueSize = Math.max(18, Math.round(options.height * 0.032));

	for (const ch of options.chapters ?? []) {
		if (filters.length >= MAX_LOWER_THIRD_DRAWTEXT_FILTERS) break;
		const title = ch.title?.trim();
		if (
			!title ||
			typeof ch.startMs !== 'number' ||
			typeof ch.endMs !== 'number' ||
			!Number.isFinite(ch.startMs) ||
			!Number.isFinite(ch.endMs) ||
			ch.endMs <= ch.startMs
		) {
			continue;
		}
		const startSec = Math.max(0, ch.startMs / 1000);
		const chapterEndSec = Math.max(startSec + 0.5, ch.endMs / 1000);
		const displayEndSec = Math.min(chapterEndSec, startSec + 6.0);
		const safeText = escapeFfmpegFilterValue(title.slice(0, 140));
		filters.push(
			`drawtext=${fontArg}text=${safeText}:expansion=none:fontsize=${titleSize}:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=14:x=48:y=h-${Math.round(options.height * 0.16)}:enable='between(t,${startSec.toFixed(3)},${displayEndSec.toFixed(3)})'`
		);
	}

	for (const cue of options.captionCues ?? []) {
		if (filters.length >= MAX_LOWER_THIRD_DRAWTEXT_FILTERS) break;
		const text = cue.text?.trim();
		if (
			!text ||
			typeof cue.startMs !== 'number' ||
			typeof cue.endMs !== 'number' ||
			!Number.isFinite(cue.startMs) ||
			!Number.isFinite(cue.endMs) ||
			cue.endMs <= cue.startMs
		) {
			continue;
		}
		const startSec = Math.max(0, cue.startMs / 1000);
		const endSec = Math.max(startSec + 0.25, cue.endMs / 1000);
		const safeText = escapeFfmpegFilterValue(text.replace(/\r?\n/g, ' · ').slice(0, 180));
		filters.push(
			`drawtext=${fontArg}text=${safeText}:expansion=none:fontsize=${cueSize}:fontcolor=#F8FAFC:box=1:boxcolor=black@0.65:boxborderw=10:x=(w-text_w)/2:y=h-${Math.round(options.height * 0.09)}:enable='between(t,${startSec.toFixed(3)},${endSec.toFixed(3)})'`
		);
	}

	return filters;
}

export function isGopAlignedOffset(offsetSec: number, gopSec = MODULAR_GOP_SECONDS): boolean {
	if (!Number.isFinite(offsetSec) || offsetSec < 0 || gopSec <= 0) return false;
	const nearest = Math.round(offsetSec / gopSec) * gopSec;
	return Math.abs(offsetSec - nearest) <= 0.025;
}

export function computeScaledRenderTimeoutMs(durationSec: number): number {
	if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
		return 240_000;
	}
	return Math.min(MAX_RENDER_TIMEOUT_MS, Math.max(240_000, Math.round(durationSec * 1500)));
}

export interface ModularAssemblySegmentPlan {
	id: string;
	index: number;
	title: string;
	moduleType?: string;
	language?: string;
	startSeconds: number;
	endSeconds: number;
	durationSeconds: number;
	startFrame: number;
	endFrame: number;
	gopSizeFrames: number;
	clipIndices: number[];
}

export interface ModularAssemblyPlanSummary {
	useModularAssembly: boolean;
	reason: 'chapters' | 'long_duration' | 'standard';
	fps: number;
	gopSeconds: number;
	gopSizeFrames: number;
	totalFrames: number;
	totalDurationSeconds: number;
	segments: ModularAssemblySegmentPlan[];
}

export function planModularAssemblySegments(
	timeline: Pick<StudioTimeline, 'fps' | 'videoClips' | 'chapters'>,
	options?: {
		gopSeconds?: number;
		maxSegmentSec?: number;
		chapters?: TimelineChapter[];
	}
): ModularAssemblyPlanSummary {
	if (!Array.isArray(timeline.videoClips) || timeline.videoClips.length === 0) {
		throw new Error('timeline_has_no_video_clips');
	}

	const rawFps = Number(timeline.fps);
	const assemblyFps = Number.isFinite(rawFps) ? Math.max(1, Math.min(60, Math.round(rawFps))) : 30;
	const gopSeconds =
		typeof options?.gopSeconds === 'number' && Number.isFinite(options.gopSeconds) && options.gopSeconds > 0
			? options.gopSeconds
			: MODULAR_GOP_SECONDS;
	const gopSizeFrames = Math.max(1, Math.round(assemblyFps * gopSeconds));

	const { windows: clipWindows, effectiveDurationSec, xfadeBoundarySecs } =
		computeClipTimelineWindows(timeline.videoClips);

	const rawClipSum = clipWindows.reduce((acc, c) => acc + c.durSec, 0);
	if (
		!Number.isFinite(rawClipSum) ||
		rawClipSum <= 0 ||
		rawClipSum > MAX_MODULAR_TIMELINE_DURATION_SEC
	) {
		throw new Error(`timeline_total_duration_out_of_bounds:${String(rawClipSum)}`);
	}
	const totalDurationSeconds = effectiveDurationSec;
	const totalFrames = Math.max(2, Math.round(totalDurationSeconds * assemblyFps));

	const chapters = normalizeTimelineChapters(options?.chapters ?? timeline.chapters);
	const useModularAssembly = chapters.length >= 2 || totalDurationSeconds > 180;
	const reason: ModularAssemblyPlanSummary['reason'] =
		chapters.length >= 2 ? 'chapters' : totalDurationSeconds > 180 ? 'long_duration' : 'standard';

	const findOverlappingClipIndices = (startSec: number, endSec: number): number[] => {
		const indices = clipWindows
			.filter((cw) => cw.endSec > startSec + 0.001 && cw.startSec < endSec - 0.001)
			.map((cw) => cw.index);
		if (indices.length > 0) return indices;
		const nearest = clipWindows.reduce((best, cur) =>
			Math.abs(cur.startSec - startSec) < Math.abs(best.startSec - startSec) ? cur : best
		);
		return [nearest.index];
	};

	// Keep xfade/dissolve transitions strictly inside a segment so no crossfade is split across boundaries.
	const avoidXfadeBoundaryFrame = (candidateFrame: number, minFrame: number, maxFrame: number): number => {
		let adjusted = candidateFrame;
		for (const boundarySec of xfadeBoundarySecs) {
			const bFrame = Math.round(boundarySec * assemblyFps);
			if (Math.abs(adjusted - bFrame) <= assemblyFps) {
				const nudgedForward = bFrame + gopSizeFrames;
				const nudgedBack = bFrame - gopSizeFrames;
				if (nudgedForward <= maxFrame) adjusted = nudgedForward;
				else if (nudgedBack >= minFrame) adjusted = nudgedBack;
			}
		}
		return Math.max(minFrame, Math.min(maxFrame, adjusted));
	};

	const segments: ModularAssemblySegmentPlan[] = [];
	if (!useModularAssembly) {
		segments.push({
			id: 'part-000',
			index: 0,
			title: chapters[0]?.title ?? 'Full Timeline',
			...(chapters[0]?.moduleType ? { moduleType: chapters[0].moduleType } : {}),
			...(chapters[0]?.language ? { language: chapters[0].language } : {}),
			startSeconds: 0,
			endSeconds: totalDurationSeconds,
			durationSeconds: totalDurationSeconds,
			startFrame: 0,
			endFrame: totalFrames,
			gopSizeFrames,
			clipIndices: clipWindows.map((cw) => cw.index)
		});
		return {
			useModularAssembly,
			reason,
			fps: assemblyFps,
			gopSeconds,
			gopSizeFrames,
			totalFrames,
			totalDurationSeconds,
			segments
		};
	}

	if (chapters.length >= 2) {
		const effectiveChapters = chapters.slice(0, 1000);
		let cursorFrame = 0;
		for (let i = 0; i < effectiveChapters.length; i++) {
			const ch = effectiveChapters[i];
			const remaining = effectiveChapters.length - 1 - i;
			const isLast = i === effectiveChapters.length - 1;
			const rawEndFrame = isLast
				? totalFrames
				: Math.min(
						totalFrames - remaining,
						Math.max(cursorFrame + 1, Math.round((ch.endMs / 1000) * assemblyFps))
					);
			const targetEndFrame = isLast
				? totalFrames
				: avoidXfadeBoundaryFrame(rawEndFrame, cursorFrame + 1, totalFrames - remaining);
			const startSeconds = Number((cursorFrame / assemblyFps).toFixed(3));
			const endSeconds = Number((targetEndFrame / assemblyFps).toFixed(3));
			segments.push({
				id: `part-${String(i).padStart(3, '0')}`,
				index: i,
				title: ch.title,
				...(ch.moduleType ? { moduleType: ch.moduleType } : {}),
				...(ch.language ? { language: ch.language } : {}),
				startSeconds,
				endSeconds,
				durationSeconds: Number((endSeconds - startSeconds).toFixed(3)),
				startFrame: cursorFrame,
				endFrame: targetEndFrame,
				gopSizeFrames,
				clipIndices: findOverlappingClipIndices(startSeconds, endSeconds)
			});
			cursorFrame = targetEndFrame;
		}
	} else {
		// Long duration (> 180s) without explicit chapters: partition into >= 2 GOP-aligned parts
		const maxSegSec = Math.max(
			gopSeconds * 2,
			Math.min(180, options?.maxSegmentSec ?? 180)
		);
		const maxSegFrames = Math.max(gopSizeFrames * 2, Math.floor(maxSegSec * assemblyFps));
		const partCount = Math.max(2, Math.ceil(totalFrames / maxSegFrames));
		const baseFrames = Math.floor(totalFrames / partCount);
		const alignedStep = Math.max(gopSizeFrames, Math.floor(baseFrames / gopSizeFrames) * gopSizeFrames);

		let cursorFrame = 0;
		for (let i = 0; i < partCount; i++) {
			const isLast = i === partCount - 1;
			const remaining = partCount - 1 - i;
			const rawEndFrame = isLast
				? totalFrames
				: Math.min(totalFrames - remaining, cursorFrame + alignedStep);
			const endFrame = isLast
				? totalFrames
				: avoidXfadeBoundaryFrame(rawEndFrame, cursorFrame + 1, totalFrames - remaining);
			const startSeconds = Number((cursorFrame / assemblyFps).toFixed(3));
			const endSeconds = Number((endFrame / assemblyFps).toFixed(3));
			segments.push({
				id: `part-${String(i).padStart(3, '0')}`,
				index: i,
				title: `Segment ${i + 1}`,
				startSeconds,
				endSeconds,
				durationSeconds: Number((endSeconds - startSeconds).toFixed(3)),
				startFrame: cursorFrame,
				endFrame,
				gopSizeFrames,
				clipIndices: findOverlappingClipIndices(startSeconds, endSeconds)
			});
			cursorFrame = endFrame;
		}
	}

	return {
		useModularAssembly,
		reason,
		fps: assemblyFps,
		gopSeconds,
		gopSizeFrames,
		totalFrames,
		totalDurationSeconds,
		segments
	};
}

export interface TimelineRenderOptions {
	/** The local editor requests an in-memory review. Never attach it to published sidecars. */
	includeCueSheet?: boolean;
	masteringPreset?: MasteringPresetId;
	visualizerOverlay?: boolean;
	burnLowerThirds?: boolean;
	customShaderPath?: string | null;
	runMasterQc?: boolean;
	chapters?: TimelineChapter[];
	captionCues?: TimelineCaptionCue[];
	captionLanguage?: string;
	originAttribution?: C2paOriginAttribution | null;
	ingredients?: C2paOriginAttribution[] | null;
}

export async function renderProjectTimeline(
	projectId: string,
	options?: TimelineRenderOptions
): Promise<{
	receipt: RenderReceipt;
	cueSheet?: RenderCueSheet;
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

	const imports = contributingImports(timeline, store.listProjectAttributionWithAssets(projectId));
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
	const resolvedChapters = normalizeTimelineChapters(options?.chapters ?? timeline.chapters);
	const modularPlan = planModularAssemblySegments(timeline, { chapters: resolvedChapters });

	const plannedSegSpecs: SegmentJoinSpec[] = timeline.videoClips.map((c, idx) => ({
		path: `seg-${String(idx).padStart(3, '0')}.mp4`,
		durationSeconds: validateTimelineClipDurationSeconds(c.durationSeconds, c.id || `clip_${idx}`),
		transitionIn: (c as ExtendedTimelineVideoClip).transitionIn
	}));
	const plannedXfadeGraph = buildXfadeJoinGraph(plannedSegSpecs);
	const rawTotalDuration = Math.max(
		2,
		plannedSegSpecs.reduce((acc, c) => acc + c.durationSeconds, 0)
	);
	if (!Number.isFinite(rawTotalDuration) || rawTotalDuration > MAX_MODULAR_TIMELINE_DURATION_SEC) {
		throw new Error(`timeline_total_duration_out_of_bounds:${String(rawTotalDuration)}`);
	}
	const targetAudioDuration = Math.max(
		2,
		plannedXfadeGraph ? plannedXfadeGraph.effectiveDuration : rawTotalDuration
	);
	const renderTimeoutMs = computeScaledRenderTimeoutMs(targetAudioDuration);

	const encoder = process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264';
	const codecArgs =
		encoder === 'h264_videotoolbox'
			? ['-c:v', 'h264_videotoolbox', '-b:v', '12M']
			: ['-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-threads', '0'];
	const gopCodecArgs =
		encoder === 'h264_videotoolbox'
			? ['-c:v', 'h264_videotoolbox', '-b:v', '12M', '-g', String(modularPlan.gopSizeFrames)]
			: [
					'-c:v',
					'libx264',
					'-preset',
					'fast',
					'-crf',
					'19',
					'-g',
					String(modularPlan.gopSizeFrames),
					'-keyint_min',
					String(modularPlan.gopSizeFrames),
					'-sc_threshold',
					'0',
					'-force_key_frames',
					`expr:gte(t,n_forced*${MODULAR_GOP_SECONDS})`,
					'-threads',
					'0'
				];

	const bt709ColorFilterTail = [
		'scale=in_range=auto:out_range=tv:out_color_matrix=bt709',
		'format=yuv420p',
		'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'
	];

	const lockName = `timeline-render:${project.id}`;
	const lock = acquireRuntimeLock(lockName, renderTimeoutMs, store);
	if (!lock.acquired) {
		throw new Error(`timeline_render_already_in_progress:${project.id}`);
	}

	let scratchPath: string | undefined;
	try {
		const mediaRoot = resolveMediaRoot();
		const scratchParent = resolveRenderScratchRoot(project.slug, mediaRoot);
		mkdirSync(scratchParent, { recursive: true });
		const scratch = await mkdtemp(join(scratchParent, '.tmp-render-'));
		scratchPath = scratch;
		const outDir = join(mediaRoot, 'projects', project.slug, 'renders');
		mkdirSync(outDir, { recursive: true });
		const runId = `master-${Date.now()}`;
		const outMp4 = join(outDir, `${runId}.mp4`);
		const outM4a = join(outDir, `${runId}.m4a`);
		const outPeaks = join(outDir, `${runId}.peaks.json`);

		// =========================================================================
		// STAGE 1 (AUDIO-FIRST): Mix A1/A2/A3 buses & apply 2-Pass EBU R128 loudnorm
		// =========================================================================
		const initial = { imports, observations: await observeSources(timeline) };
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
				const { delayMs, trimStart, dur } = audioTiming(clip, idx);
				const gain = Number.isFinite(clip.gainDb) ? clip.gainDb : 0;
				const fadeIn = Number.isFinite(clip.fadeInSeconds ?? 0.03)
					? Math.max(0, Math.min(3, clip.fadeInSeconds ?? 0.03))
					: 0.03;
				const fadeOut = Number.isFinite(clip.fadeOutSeconds ?? 0.1)
					? Math.max(0, Math.min(3, clip.fadeOutSeconds ?? 0.1))
					: 0.1;
				const fadeOutStart = Math.max(0, dur - fadeOut);
				const voiceChain =
					clip.bus === 'voice'
						? ',highpass=f=85,equalizer=f=3200:t=q:w=1.4:g=2.5,acompressor=threshold=-18dB:ratio=3:attack=8:release=110'
						: '';

				filters.push(
					`[${idx}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=start=${trimStart}:duration=${dur},asetpts=PTS-STARTPTS${voiceChain},afade=t=in:st=0:d=${fadeIn.toFixed(2)},afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeOut.toFixed(2)},volume=${gain}dB,adelay=${delayMs}|${delayMs},apad=whole_dur=${targetAudioDuration.toFixed(3)},atrim=0:${targetAudioDuration.toFixed(3)}[a${idx}]`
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
					? `${busOutputs[0]}atrim=0:${targetAudioDuration.toFixed(3)}[aout]`
					: `${busOutputs.join('')}amix=inputs=${busOutputs.length}:normalize=0,atrim=0:${targetAudioDuration.toFixed(3)}[aout]`;

			await runFfmpeg(
				[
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
				],
				renderTimeoutMs
			);
		} else {
			const bps = (Math.max(60, bpm) / 60).toFixed(4);
			const expr = `0.32*sin(2*PI*55*t)*exp(-4.5*mod(t*${bps},1))+0.08*sin(2*PI*110*t)*exp(-2.2*mod(t*${bps},2))`;
			await runFfmpeg(
				[
					'-f',
					'lavfi',
					'-i',
					`aevalsrc='${expr}|${expr}':s=48000:d=${targetAudioDuration.toFixed(3)}`,
					'-c:a',
					'pcm_s24le',
					'-ar',
					'48000',
					'-ac',
					'2',
					preMasterWav
				],
				renderTimeoutMs
			);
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
			renderTimeoutMs,
			'info'
		);
		const measured = parseLoudnormJson(pass1.stderr);

		// EBU R128 Pass 2: Apply exact linear mastering filter + transparent -1.5 dBFS pre-AAC brickwall ceiling
		// so lossy AAC inter-sample peaks never breach -1.0 dBTP Master QC limits.
		await runFfmpeg(
			[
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
			],
			renderTimeoutMs
		);

		// =========================================================================
		// STAGE 2: Render each V1 clip with trim, speed, beat-synced FX & captions
		// =========================================================================
		const activeVideoCodecArgs = modularPlan.useModularAssembly ? gopCodecArgs : codecArgs;
		const segSpecs: SegmentJoinSpec[] = [];
		for (let i = 0; i < timeline.videoClips.length; i++) {
			const clip = timeline.videoClips[i] as ExtendedTimelineVideoClip;
			const src = assertSafeMediaPath(clip.sourcePath);
			const { dur, trimStart, speed } = videoTiming(clip, i);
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
				await runFfmpeg(
					[
						'-loop',
						'1',
						'-i',
						src,
						'-vf',
						vf,
						'-t',
						String(dur),
						...activeVideoCodecArgs,
						'-an',
						segPath
					],
					renderTimeoutMs
				);
			} else {
				const pts = speed !== 1 ? [`setpts=PTS/${speed}`] : [];
				const vf = [
					...pts,
					`scale=${width}:${height}:force_original_aspect_ratio=increase`,
					`crop=${width}:${height}`,
					`fps=${fps}`,
					...fxExtra,
					...bt709ColorFilterTail
				].join(',');
				await runFfmpeg(
					[
						'-stream_loop',
						'-1',
						...(trimStart > 0 ? ['-ss', String(trimStart)] : []),
						'-i',
						src,
						'-t',
						String(dur),
						'-vf',
						vf,
						...activeVideoCodecArgs,
						'-an',
						segPath
					],
					renderTimeoutMs
				);
			}
			segSpecs.push({ path: segPath, durationSeconds: dur, transitionIn: clip.transitionIn });
		}

		// =========================================================================
		// STAGE 3: Join V1 track (modular 3.000s-GOP assembly OR mixed cut/xfade OR concat)
		// Eliminates double H.264 encode via GOP-aligned stream-copy and preserves
		// xfade/dissolve transitions across pre-roll, post-roll, and chapter boundaries.
		// =========================================================================
		let joinedVideo = join(scratch, 'video-joined.mp4');
		let totalDuration = plannedXfadeGraph ? plannedXfadeGraph.effectiveDuration : rawTotalDuration;
		let assemblyPlanSha256: string | null = null;
		const xfadeGraph = modularPlan.useModularAssembly ? null : buildXfadeJoinGraph(segSpecs);

		if (modularPlan.useModularAssembly) {
			const { windows: clipWindows } = computeClipTimelineWindows(timeline.videoClips);

			const assemblyParts: EncodedAssemblyPart[] = [];
			for (const segPlan of modularPlan.segments) {
				const partPath = join(scratch, `${segPlan.id}.mp4`);
				const validIndices = segPlan.clipIndices.filter((idx) => Boolean(segSpecs[idx]));
				if (validIndices.length === 1) {
					const onlyIdx = validIndices[0];
					const onlyClip = segSpecs[onlyIdx];
					const clipWin = clipWindows[onlyIdx];
					const clipStart = clipWin?.startSec ?? 0;
					const clipDur = onlyClip.durationSeconds;
					const sliceOffset = Math.max(0, Number((segPlan.startSeconds - clipStart).toFixed(3)));
					const coversWholeClip =
						sliceOffset <= 0.02 && Math.abs(segPlan.durationSeconds - clipDur) <= 0.05;
					if (coversWholeClip) {
						await runFfmpeg(
							['-i', onlyClip.path, '-c', 'copy', partPath],
							renderTimeoutMs
						);
					} else if (isGopAlignedOffset(sliceOffset)) {
						// Zero double-encode: seg-NNN.mp4 was encoded with forced 3.000s GOP keyframes.
						await runFfmpeg(
							[
								...(sliceOffset > 0 ? ['-ss', String(sliceOffset)] : []),
								'-i',
								onlyClip.path,
								'-t',
								String(segPlan.durationSeconds),
								'-c',
								'copy',
								'-avoid_negative_ts',
								'make_zero',
								partPath
							],
							renderTimeoutMs
						);
					} else {
						await runFfmpeg(
							[
								...(sliceOffset > 0 ? ['-ss', String(sliceOffset)] : []),
								'-i',
								onlyClip.path,
								'-t',
								String(segPlan.durationSeconds),
								...gopCodecArgs,
								'-an',
								partPath
							],
							renderTimeoutMs
						);
					}
				} else {
					// Multi-clip boundary segment: slice only the overlapping window of each clip
					// using xfade-aware clipWindows so total segment duration matches masterWav with zero drift.
					const partSlices: SegmentJoinSpec[] = [];
					for (let j = 0; j < validIndices.length; j++) {
						const clipIdx = validIndices[j];
						const clip = segSpecs[clipIdx];
						const clipWin = clipWindows[clipIdx];
						const clipStart = clipWin?.startSec ?? 0;
						const clipEnd = clipWin?.endSec ?? clipStart + clip.durationSeconds;
						const winStart = Math.max(clipStart, segPlan.startSeconds);
						const winEnd = Math.min(clipEnd, segPlan.endSeconds);
						const sliceDur = Math.max(0.1, Number((winEnd - winStart).toFixed(3)));
						const sliceOffset = Math.max(0, Number((winStart - clipStart).toFixed(3)));
						const coversClip =
							sliceOffset <= 0.02 && Math.abs(sliceDur - clip.durationSeconds) <= 0.05;
						if (coversClip) {
							partSlices.push({
								path: clip.path,
								durationSeconds: clip.durationSeconds,
								transitionIn: clip.transitionIn
							});
						} else {
							const slicePath = join(scratch, `${segPlan.id}-slice-${j}.mp4`);
							if (isGopAlignedOffset(sliceOffset)) {
								await runFfmpeg(
									[
										...(sliceOffset > 0 ? ['-ss', String(sliceOffset)] : []),
										'-i',
										clip.path,
										'-t',
										String(sliceDur),
										'-c',
										'copy',
										'-avoid_negative_ts',
										'make_zero',
										slicePath
									],
									renderTimeoutMs
								);
							} else {
								// Non-GOP slice offset: re-encode cleanly with GOP args (never off-GOP stream-copy).
								await runFfmpeg(
									[
										...(sliceOffset > 0 ? ['-ss', String(sliceOffset)] : []),
										'-i',
										clip.path,
										'-t',
										String(sliceDur),
										...gopCodecArgs,
										'-an',
										slicePath
									],
									renderTimeoutMs
								);
							}
							partSlices.push({
								path: slicePath,
								durationSeconds: sliceDur,
								transitionIn: clip.transitionIn
							});
						}
					}

					const partXfade = buildXfadeJoinGraph(partSlices);
					if (partXfade) {
						const partInputs: string[] = [];
						for (const sl of partSlices) partInputs.push('-i', sl.path);
						await runFfmpeg(
							[
								...partInputs,
								'-filter_complex',
								`${partXfade.filterComplex};${partXfade.outLabel}${bt709ColorFilterTail.join(',')}[vout]`,
								'-map',
								'[vout]',
								...gopCodecArgs,
								'-an',
								partPath
							],
							renderTimeoutMs
						);
					} else {
						const partConcat = join(scratch, `${segPlan.id}-concat.txt`);
						writeFileSync(
							partConcat,
							`${partSlices
								.map((s) => `file '${s.path.replace(/\\/g, '\\\\').replace(/'/g, "'\\''")}'`)
								.join('\n')}\n`,
							'utf8'
						);
						await runFfmpeg(
							[
								'-f',
								'concat',
								'-safe',
								'0',
								'-i',
								partConcat,
								'-t',
								String(segPlan.durationSeconds),
								'-c',
								'copy',
								partPath
							],
							renderTimeoutMs
						);
					}
				}

				const partSha = await streamSha256File(partPath);
				assemblyParts.push({
					id: segPlan.id,
					filePath: partPath,
					sha256: partSha,
					startFrame: segPlan.startFrame,
					endFrame: segPlan.endFrame
				});
			}

			const soundtrackSha = await streamSha256File(masterWav);
			const timelineDigest = createHash('sha256').update(JSON.stringify(timeline)).digest('hex');
			const assemblyPlan: EncodedAssemblyPlan = {
				schema: 'aimvs-dj-mix-encoded-assembly/v1',
				parentRevision: {
					projectId: project.id,
					revision: Math.max(1, timeline.revision ?? 1),
					sha256: timelineDigest
				},
				soundtrack: {
					filePath: masterWav,
					sha256: soundtrackSha
				},
				parts: assemblyParts,
				frameCount: modularPlan.totalFrames,
				fps: modularPlan.fps,
				title: project.title || project.slug
			};
			const planCheck = validateEncodedAssemblyPlan(assemblyPlan);
			if (!planCheck.ok) {
				throw new Error(`encoded_assembly_invalid:${planCheck.code}:${planCheck.message}`);
			}
			assemblyPlanSha256 = planCheck.planSha256 ?? null;

			const concatList = join(scratch, 'concat.txt');
			writeFileSync(
				concatList,
				`${assemblyParts
					.map((p) => `file '${p.filePath.replace(/\\/g, '\\\\').replace(/'/g, "'\\''")}'`)
					.join('\n')}\n`,
				'utf8'
			);
			await runFfmpeg(
				['-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', joinedVideo],
				renderTimeoutMs
			);
			buildProvenanceReceipt({
				kind: 'encoded-assembly',
				outputPath: joinedVideo,
				outputSha256: await streamSha256File(joinedVideo),
				byteLength: statSync(joinedVideo).size,
				projectId: project.id,
				projectRevision: Math.max(1, timeline.revision ?? 1),
				engine: encoder,
				inputs: assemblyParts.map((p) => ({ label: p.id, sha256: p.sha256 }))
			});
		} else if (xfadeGraph) {
			const inputArgs: string[] = [];
			for (const s of segSpecs) inputArgs.push('-i', s.path);
			await runFfmpeg(
				[
					...inputArgs,
					'-filter_complex',
					`${xfadeGraph.filterComplex};${xfadeGraph.outLabel}${bt709ColorFilterTail.join(',')}[vout]`,
					'-map',
					'[vout]',
					...codecArgs,
					'-an',
					joinedVideo
				],
				renderTimeoutMs
			);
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
			await runFfmpeg(
				['-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', joinedVideo],
				renderTimeoutMs
			);
		}

		// =========================================================================
		// STAGE 4: Optional `showfreqs` overlay, `libplacebo` shader & lower-third `drawtext`
		// =========================================================================
		const requestedShader = options?.customShaderPath?.trim() || timeline.shaderPreset?.trim() || '';
		const shaderFilter =
			requestedShader && requestedShader !== 'none' && probeLibplaceboFilter()
				? buildLibplaceboShaderFilter(requestedShader)
				: null;

		const resolvedCaptionCues = extractCaptionCuesFromTimeline(
			{
				videoClips: timeline.videoClips,
				captionCues: options?.captionCues ?? timeline.captionCues
			},
			options?.captionLanguage
		);
		const lowerThirdFilters = options?.burnLowerThirds
			? buildLowerThirdDrawtextFilters({
					chapters: resolvedChapters,
					captionCues: options?.captionCues ?? timeline.captionCues,
					width,
					height
				})
			: [];

		if (options?.visualizerOverlay || shaderFilter || lowerThirdFilters.length > 0) {
			const styledVideo = join(scratch, 'video-styled.mp4');
			const tailFilters = [
				...(shaderFilter ? [shaderFilter] : []),
				...lowerThirdFilters,
				...bt709ColorFilterTail
			].join(',');
			if (options?.visualizerOverlay) {
				const vizFilter = buildShowfreqsVisualizerFilter({ width, height, fps });
				await runFfmpeg(
					[
						'-i',
						joinedVideo,
						'-i',
						masterWav,
						'-filter_complex',
						`[1:a]${vizFilter}[viz];[0:v][viz]overlay=0:H-h-12:shortest=1,${tailFilters}[vout]`,
						'-map',
						'[vout]',
						...codecArgs,
						'-an',
						styledVideo
					],
					renderTimeoutMs
				);
			} else {
				await runFfmpeg(
					[
						'-i',
						joinedVideo,
						'-vf',
						tailFilters,
						...codecArgs,
						'-an',
						styledVideo
					],
					renderTimeoutMs
				);
			}
			joinedVideo = styledVideo;
		}

		// =========================================================================
		// STAGE 5: Mux final BT.709 MP4 + AAC 256k proxy + peaks.json + captions + C2PA 2.4
		// =========================================================================
		await runFfmpeg(
			[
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
			],
			renderTimeoutMs
		);

		await runFfmpeg(
			['-i', masterWav, '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', outM4a],
			renderTimeoutMs
		);

		const peaks = extractAudioWaveformPeaks({
			audioPath: masterWav,
			bpm,
			durationSeconds: totalDuration,
			bins: 160
		});
		writeFileAtomic(outPeaks, JSON.stringify(peaks), { encoding: 'utf8' });

		let outChapters: string | null = null;
		if (resolvedChapters.length > 0) {
			outChapters = join(outDir, `${runId}.chapters.json`);
			writeFileAtomic(outChapters, JSON.stringify(resolvedChapters, null, 2), { encoding: 'utf8' });
		}

		const captionCues = resolvedCaptionCues;
		let outVtt: string | null = null;
		let outSrt: string | null = null;
		if (captionCues.length > 0) {
			outVtt = join(outDir, `${runId}.vtt`);
			outSrt = join(outDir, `${runId}.srt`);
			writeFileAtomic(
				outVtt,
				exportCaptionsToVtt(captionCues, {
					language: options?.captionLanguage,
					title: project.title || project.slug
				}),
				{ encoding: 'utf8' }
			);
			writeFileAtomic(
				outSrt,
				exportCaptionsToSrt(captionCues, { language: options?.captionLanguage }),
				{ encoding: 'utf8' }
			);
		}

		let qc: MasterQcReport | undefined;
		const beforeQc = options?.runMasterQc ? await streamSha256File(outMp4) : null;
		if (options?.runMasterQc) {
			qc = await verifyMasterFile(outMp4, {
				targetLufs: preset.targetI,
				targetTruePeak: preset.targetTp,
				targetLra: preset.targetLra,
				...(preset.id === SPOKEN_EDU_PROFILE.id
					? { lufsTolerance: SPOKEN_EDU_PROFILE.toleranceLu, truePeakTolerance: 0 }
					: {}),
				timeoutMs: renderTimeoutMs
			});
		}

		const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
		const probe = spawnSync(
			ffprobePath,
			[
				'-v',
				'error',
				'-show_entries',
				'stream=codec_type,duration,width,height,color_range,color_space,color_transfer,color_primaries',
				'-of',
				'json',
				outMp4
			],
			{ encoding: 'utf8' }
		);
		let videoMs: number | null = null;
		let audioMs: number | null = null;
		let colorMeta = `${width}x${height} bt709 · ${preset.id} (${preset.targetI} LUFS)`;
		if (probe.status === 0) {
			try {
				const streams: Array<Record<string, string>> = JSON.parse(probe.stdout).streams;
				const s = streams.find((stream) => stream.codec_type === 'video');
				const audio = streams.find((stream) => stream.codec_type === 'audio');
				if (Number(s?.duration) > 0) videoMs = Math.round(Number(s?.duration) * 1000);
				if (Number(audio?.duration) > 0) audioMs = Math.round(Number(audio?.duration) * 1000);
				if (s) colorMeta = `${s.width}x${s.height} ${s.color_range}/${s.color_space}/${s.color_transfer}/${s.color_primaries} · ${preset.id} (${preset.targetI} LUFS)`;
			} catch {
				// keep default
			}
		}

		const sha256 = await streamSha256File(outMp4);
		if (beforeQc !== null && sha256 !== beforeQc) throw new Error('master_changed_during_qc');
		// Only expose measurements for this exact final encode. Exclude paths, source records and QC logs.
		let measurement: RenderCueSheet['measurement'];
		if (
			options?.includeCueSheet && qc?.decodeClean && qc.ptsHealthy &&
			qc.videoStream.present && qc.audioStream.present && videoMs === audioMs &&
			(videoMs === 6000 || videoMs === 15000) && Math.round(qc.durationSeconds * 1000) === videoMs
		) {
			const report = measurementReport.safeParse({
				schema: 'studio.sponsor-measurement/v1',
				master: {
					sha256, sizeBytes: statSync(outMp4).size, durationMs: videoMs,
					width: qc.videoStream.width, height: qc.videoStream.height
				},
				integratedLufs: qc.loudness.measured?.inputI ?? null,
				truePeakDbtp: qc.loudness.measured?.inputTp ?? null
			});
			if (report.success) measurement = report.data;
		}
		const finalSources = await observeSources(timeline);

		const clipIngredients: C2paOriginAttribution[] = [];
		const authorizedRoots = resolveAllAuthorizedMediaRoots();
		const { rows } = planContributions(timeline);
		for (const [index, rawClip] of timeline.videoClips.entries()) {
			const clipMeta = rawClip as unknown as {
				originAttribution?: C2paOriginAttribution | null;
				sourceStartMs?: number;
				sourceEndMs?: number;
				provenanceTier?: string;
			};
			let resolvedOrigin: C2paOriginAttribution | null = clipMeta.originAttribution ?? null;
			if (!resolvedOrigin && rawClip.sourcePath) {
				for (const rootEntry of authorizedRoots) {
					const rootPath = rootEntry.resolvedPath || rootEntry.path;
					if (!rootPath) continue;
					const sidecarRes = loadValidatedOriginSidecar(rawClip.sourcePath, rootPath);
					if (sidecarRes.found && sidecarRes.ok) {
						resolvedOrigin = sidecarRes.originAttribution;
						break;
					}
				}
			}
			if (resolvedOrigin) {
				clipIngredients.push({
					...checkedIngredient(resolvedOrigin, rows[index]),
					...(typeof clipMeta.provenanceTier === 'string' && clipMeta.provenanceTier.trim()
						? { provenanceTier: clipMeta.provenanceTier.trim() }
						: {})
				});
			}
		}
		const mergedIngredients = deduplicateC2paIngredients([
			...(options?.ingredients ?? []),
			...clipIngredients
		]);
		const c2paClaim = buildC2paDualBindingClaim({
			title: project.title || project.slug,
			format: 'video/mp4',
			assetSha256Hex: sha256,
			durationSeconds: Number(totalDuration.toFixed(2)),
			ocmeContentId: project.id,
			...(options?.originAttribution ? { originAttribution: options.originAttribution } : {}),
			...(mergedIngredients.length > 0 ? { ingredients: mergedIngredients } : {})
		});
		const outC2pa = join(outDir, `${runId}.c2pa.json`);
		writeFileAtomic(
			outC2pa,
			JSON.stringify(
				{
					specVersion: c2paClaim.specVersion,
					verificationStatus: c2paClaim.verificationStatus,
					signed: c2paClaim.signed,
					claimGenerator: c2paClaim.claimGenerator,
					instanceId: c2paClaim.instanceId,
					title: c2paClaim.title,
					format: c2paClaim.format,
					createdAt: c2paClaim.createdAt,
					claimSha256: c2paClaim.claimSha256,
					claimCborHex: c2paClaim.claimCborHex
				},
				null,
				2
			),
			{ encoding: 'utf8' }
		);

		let takeNumber = 1;
		try {
			const existingReceipts = store.listRenderReceipts(project.id);
			takeNumber =
				existingReceipts.filter((r) => r.kind === 'timeline-master').length + 1;
		} catch {
			// fallback take 1
		}
		try {
			const outStat = statSync(outMp4);
			await writeOmarchyMediaSidecarAtomicAsync(outMp4, {
				sha256,
				sizeBytes: outStat.size,
				verifiedDigest: true,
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
				// A preset is a target. Only report measurements from the encoded file.
				integratedLufs: qc?.loudness.measured?.inputI ?? null,
				truePeakDbtp: qc?.loudness.measured?.inputTp ?? null,
				bpm,
				c2paPresent: true,
				c2paManifestSha256: c2paClaim.claimSha256,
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
			elapsedSeconds: Number(((performance.now() - t0) / 1000).toFixed(2)),
			...(outVtt ? { vttPath: outVtt } : {}),
			...(outSrt ? { srtPath: outSrt } : {}),
			...(outChapters ? { chaptersPath: outChapters } : {}),
			c2paClaimSha256: c2paClaim.claimSha256,
			c2paClaimPath: outC2pa,
			...(assemblyPlanSha256 ? { assemblyPlanSha256 } : {}),
			createdAt: new Date().toISOString()
		};
		const { savedTimeline, cueSheet } = store.runTransaction(() => {
			const latestImports = contributingImports(timeline, store.listProjectAttributionWithAssets(projectId));
			const { checks, fingerprint } = reviewSources(timeline, latestImports, finalSources, initial);
			store.saveRenderReceipt(receipt);
			const saved = store.patchTimelineLastMasterPath(project.id, outMp4, timeline.revision ?? 1);
			// If an edit overtook this render, keep its receipt but never attribute it to the new cut.
			const nextRevision = (timeline.revision ?? 1) + 1;
			const current = saved.lastMasterPath === outMp4 && saved.revision === nextRevision;
			store.setMeta(
				renderTimingKey(project.id, realpathSync(outMp4)),
				current ? sourceBinding(nextRevision, sha256, fingerprint) : 'superseded'
			);
			return {
				savedTimeline: saved,
				cueSheet: options?.includeCueSheet
					? buildRenderCueSheet(timeline, latestImports, { sha256, videoMs, audioMs }, checks)
					: undefined
			};
		});
		if (cueSheet && measurement && cueSheet.plannedMs === measurement.master.durationMs) {
			cueSheet.measurement = measurement;
		}
		return { receipt, timeline: savedTimeline, qc, ...(cueSheet ? { cueSheet } : {}) };
	} finally {
		try {
			if (scratchPath) rmSync(scratchPath, { recursive: true, force: true });
		} finally {
			releaseRuntimeLock(lockName, lock.ownerId, store);
		}
	}
}

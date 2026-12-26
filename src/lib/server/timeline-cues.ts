// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import type {
	RenderCue,
	RenderCueSheet,
	SourceCheck,
	StudioTimeline,
	TimelineAudioClip,
	TimelineVideoClip
} from '$lib/studio/types';

export const MAX_MODULAR_CLIP_DURATION_SEC = 7200;

export function validateTimelineClipDurationSeconds(rawDurationSeconds: number, label = 'clip'): number {
	if (
		typeof rawDurationSeconds !== 'number' ||
		!Number.isFinite(rawDurationSeconds) ||
		rawDurationSeconds <= 0 ||
		rawDurationSeconds > MAX_MODULAR_CLIP_DURATION_SEC
	) {
		throw new Error(`timeline_clip_duration_out_of_bounds:${label}:${String(rawDurationSeconds)}`);
	}
	return Math.max(0.5, rawDurationSeconds);
}

export interface ClipTimelineWindow {
	index: number;
	startSec: number;
	endSec: number;
	durSec: number;
	xfadeOverlapInSec: number;
}

// A clip has a 500 ms editing minimum. Already-cut chapter slices can be shorter.
export function transitionOverlap(previousSec: number, nextSec: number, requestedSec: number) {
	return Math.max(0.15, Math.min(requestedSec, previousSec * 0.4, nextSec * 0.4));
}

// Index the receipt without keeping a second copy of the file name, grants or cues.
export function renderTimingKey(projectId: string, canonicalPath: string) {
	return (
		'timeline_timing_v1:' +
		createHash('sha256')
			.update(JSON.stringify([projectId, canonicalPath]))
			.digest('hex')
	);
}

/**
 * Computes exact rendered timeline placement for sequential clips accounting for
 * `xfade`/`dissolve` transition overlaps. Round boundaries only when emitting
 * them so long edits do not accumulate a rounding error per cut.
 */
export function computeClipTimelineWindows(
	videoClips: readonly (Pick<TimelineVideoClip, 'durationSeconds' | 'transitionIn'> & { id?: string })[],
	xfadeDuration = 0.45
): { windows: ClipTimelineWindow[]; effectiveDurationSec: number; xfadeBoundarySecs: number[] } {
	const windows: ClipTimelineWindow[] = [];
	const xfadeBoundarySecs: number[] = [];
	let cumulative = 0;

	for (let i = 0; i < videoClips.length; i++) {
		const clip = videoClips[i];
		const durSec = validateTimelineClipDurationSeconds(clip.durationSeconds, clip.id || `clip_${i}`);
		const transition = clip.transitionIn;
		const isXfade = i > 0 && (transition === 'xfade' || transition === 'dissolve');
		const overlap = isXfade ? transitionOverlap(cumulative, durSec, xfadeDuration) : 0;
		const startSec = Math.max(0, cumulative - overlap);
		const endSec = startSec + durSec;
		if (isXfade) {
			xfadeBoundarySecs.push(Number(startSec.toFixed(3)));
		}
		windows.push({
			index: i,
			startSec: Number(startSec.toFixed(3)),
			endSec: Number(endSec.toFixed(3)),
			durSec,
			xfadeOverlapInSec: overlap
		});
		cumulative = endSec;
	}

	return {
		windows,
		effectiveDurationSec: Number(Math.max(2, cumulative).toFixed(3)),
		xfadeBoundarySecs
	};
}

export function audioTiming(clip: TimelineAudioClip, index: number) {
	const start = Number.isFinite(clip.startSeconds) ? Math.max(0, clip.startSeconds) : 0;
	const trim = clip.trimStartSeconds ?? 0;
	return {
		delayMs: Math.round(start * 1000),
		trimStart: Number.isFinite(trim) ? Math.max(0, trim) : 0,
		dur: validateTimelineClipDurationSeconds(clip.durationSeconds, clip.id || `audio_${index}`)
	};
}

export function videoTiming(
	clip: Pick<TimelineVideoClip, 'id' | 'durationSeconds' | 'trimStartSeconds' | 'speed'>,
	index: number
) {
	return {
		trimStart: Math.max(0, clip.trimStartSeconds ?? 0),
		speed: Math.max(0.25, Math.min(4, clip.speed ?? 1)),
		dur: validateTimelineClipDurationSeconds(clip.durationSeconds, clip.id || `clip_${index}`)
	};
}

type TimelineClips = Pick<StudioTimeline, 'videoClips' | 'audioClips'>;
type Contribution = Omit<RenderCue, 'record' | 'rangeConflict' | 'sourceCheck'> & {
	clip: (TimelineVideoClip | TimelineAudioClip) & { sourceStartMs?: number; sourceEndMs?: number };
};

/** Half-open edit intervals. The mux uses -shortest, even when the audio mix is padded to two seconds. */
export function planContributions(timeline: TimelineClips) {
	const { windows } = computeClipTimelineWindows(timeline.videoClips);
	const pictureMs = windows.length ? Math.round(windows[windows.length - 1].endSec * 1000) : null;
	const rows: Contribution[] = windows.map(({ index, startSec, endSec }) => {
		const clip = timeline.videoClips[index];
		const { dur, trimStart, speed } = videoTiming(clip, index);
		const still = clip.kind === 'image';
		return {
			clip,
			index,
			lane: clip.kind,
			startMs: Math.round(startSec * 1000),
			endMs: Math.round(endSec * 1000),
			sourceStartMs: still ? null : Math.round(trimStart * 1000),
			sourceEndMs: still ? null : Math.round((trimStart + dur * speed) * 1000)
		};
	});

	for (const [index, clip] of timeline.audioClips.entries()) {
		if (clip.muted) continue;
		const { delayMs, trimStart, dur } = audioTiming(clip, index);
		const requestedEnd = delayMs + Math.round(dur * 1000);
		// Audio-only projects have no picture boundary.
		const endMs = Math.min(requestedEnd, pictureMs ?? requestedEnd);
		if (endMs <= delayMs) continue;
		const sourceStartMs = Math.round(trimStart * 1000);
		rows.push({
			clip,
			index,
			lane: clip.bus,
			startMs: delayMs,
			endMs,
			sourceStartMs,
			sourceEndMs: sourceStartMs + (endMs - delayMs)
		});
	}
	return { rows, pictureMs };
}

export function conflictsWithSource(row: Contribution, durationMs?: number | null): boolean {
	if (row.sourceStartMs === null || row.sourceEndMs === null) return false;
	const { sourceStartMs, sourceEndMs } = row.clip;
	return (
		(sourceStartMs !== undefined && sourceStartMs !== row.sourceStartMs) ||
		(sourceEndMs !== undefined && sourceEndMs !== row.sourceEndMs) ||
		(durationMs != null && durationMs > 0 && row.sourceEndMs > durationMs)
	);
}

/** Preserve origin identity but never attach a disputed interval to a provenance ingredient. */
export function checkedIngredient<T extends { sourceStartMs?: number; sourceEndMs?: number }>(
	origin: T,
	row: Contribution
): T {
	const ingredient = { ...origin };
	const start = row.clip.sourceStartMs ?? origin.sourceStartMs;
	const end = row.clip.sourceEndMs ?? origin.sourceEndMs;
	if (
		(start !== undefined && start !== row.sourceStartMs) ||
		(end !== undefined && end !== row.sourceEndMs)
	) {
		delete ingredient.sourceStartMs;
		delete ingredient.sourceEndMs;
	} else {
		if (start !== undefined) ingredient.sourceStartMs = start;
		if (end !== undefined) ingredient.sourceEndMs = end;
	}
	return ingredient;
}

type ImportRecord = { assetOutputPath: string | null; assetDurationSeconds: number | null };

/** Snapshot only, never an authorization. Keep unmatched cues, omit paths and grant details. */
export function buildRenderCueSheet(
	timeline: StudioTimeline,
	imports: readonly ImportRecord[],
	master: Pick<RenderCueSheet, 'sha256' | 'videoMs' | 'audioMs'>,
	checks: readonly SourceCheck[] = []
): RenderCueSheet {
	const { rows, pictureMs } = planContributions(timeline);
	if (pictureMs === null) throw new Error('timeline_has_no_video_clips');
	const byPath = new Map<string, ImportRecord | null>();
	for (const entry of imports) {
		const path = entry.assetOutputPath;
		if (path) byPath.set(path, byPath.has(path) ? null : entry);
	}
	const cues: RenderCue[] = rows.map((row, index) => {
		const { clip, ...cue } = row;
		const match = byPath.get(clip.sourcePath);
		return {
			...cue,
			sourceCheck: checks[index] ?? 'unavailable',
			record: match === undefined ? 'none' : match === null ? 'multiple' : 'single',
			rangeConflict: conflictsWithSource(row, Math.round((match?.assetDurationSeconds ?? 0) * 1000))
		};
	});
	// The renderer synthesizes a fallback only when there are no active inputs.
	if (timeline.audioClips.every((clip) => clip.muted)) {
		cues.push({
			lane: 'generated',
			index: 0,
			startMs: 0,
			endMs: pictureMs,
			sourceStartMs: null,
			sourceEndMs: null,
			record: 'generated',
			sourceCheck: 'generated',
			rangeConflict: false
		});
	}
	return {
		projectId: timeline.projectId,
		inputRevision: timeline.revision ?? 1,
		sha256: master.sha256,
		videoMs: master.videoMs,
		audioMs: master.audioMs,
		plannedMs: pictureMs,
		cues
	};
}

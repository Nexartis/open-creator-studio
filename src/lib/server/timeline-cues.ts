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

import {
	computeClipTimelineWindows, timelineAudioClips, validateTimelineClipDurationSeconds, videoTiming
} from '$lib/studio/timeline-windows';
export {
	MAX_MODULAR_CLIP_DURATION_SEC, computeClipTimelineWindows,
	transitionOverlap, validateTimelineClipDurationSeconds, videoTiming
} from '$lib/studio/timeline-windows';

// Index the receipt without keeping a second copy of the file name, grants or cues.
export function renderTimingKey(projectId: string, canonicalPath: string) {
	return (
		'timeline_timing_v1:' +
		createHash('sha256')
			.update(JSON.stringify([projectId, canonicalPath]))
			.digest('hex')
	);
}

function audioDelayMs(clip: TimelineAudioClip) {
	return Number.isFinite(clip.startSeconds) ? Math.round(Math.max(0, clip.startSeconds) * 1000) : 0;
}

export function startsBeforePictureEnd(clip: TimelineAudioClip, pictureMs: number | null) {
	return pictureMs === null || audioDelayMs(clip) < pictureMs;
}

export function audioTiming(clip: TimelineAudioClip, index: number) {
	const trim = clip.trimStartSeconds ?? 0;
	return {
		delayMs: audioDelayMs(clip),
		trimStart: Number.isFinite(trim) ? Math.max(0, trim) : 0,
		dur: validateTimelineClipDurationSeconds(clip.durationSeconds, clip.id || `audio_${index}`)
	};
}

type TimelineClips = Pick<StudioTimeline, 'videoClips' | 'audioClips' | 'keepClipAudio'>;
type Contribution = Omit<RenderCue, 'record' | 'rangeConflict' | 'sourceCheck'> & {
	clip: (TimelineVideoClip | TimelineAudioClip) & { sourceStartMs?: number; sourceEndMs?: number };
};

/** Half-open edit intervals. The mux uses -shortest, even when the audio mix is padded to two seconds. */
export function planContributions(timeline: TimelineClips, waveBuses?: readonly string[]) {
	const { windows } = computeClipTimelineWindows(timeline.videoClips);
	const pictureMs = windows.length ? Math.round(windows[windows.length - 1].endSec * 1000) : null;
	// A WAV retains the picture end as a trim boundary, never as a visual contribution.
	const rows: Contribution[] = waveBuses ? [] : windows.map(({ index, startSec, endSec }) => {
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

	for (const [index, clip] of timelineAudioClips(timeline).entries()) {
		if (clip.muted || (waveBuses && !waveBuses.includes(clip.bus)) || !startsBeforePictureEnd(clip, pictureMs)) continue;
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
			sourceEndMs: sourceStartMs + Math.round((endMs - delayMs) * (clip.playbackRate ?? 1))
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
	return {
		projectId: timeline.projectId,
		inputRevision: timeline.revision ?? 1,
		sha256: master.sha256,
		videoMs: master.videoMs,
		audioMs: master.audioMs,
		plannedMs: pictureMs,
		...(rows.length === timeline.videoClips.length ? { silent: true } : {}),
		cues
	};
}

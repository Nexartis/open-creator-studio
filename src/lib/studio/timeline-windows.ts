// SPDX-License-Identifier: MIT
import type { StudioTimeline, TimelineAudioClip, TimelineVideoClip } from './types';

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

interface ClipTimelineWindow {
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

type SourceWindow = { sourceStartMs?: number; sourceEndMs?: number };
export type PlannedAudioClip = TimelineAudioClip & SourceWindow & { playbackRate?: number };

/** Derive embedded sound on every edit so a trim or reorder cannot leave an old soundtrack behind. */
export function timelineAudioClips(
	timeline: Pick<StudioTimeline, 'videoClips' | 'audioClips' | 'keepClipAudio'>
): PlannedAudioClip[] {
	if (!timeline.keepClipAudio) return timeline.audioClips;
	const { windows } = computeClipTimelineWindows(timeline.videoClips);
	const clips: PlannedAudioClip[] = [...timeline.audioClips];
	for (const { index, startSec, durSec, xfadeOverlapInSec } of windows) {
		const clip: TimelineVideoClip & SourceWindow = timeline.videoClips[index];
		if (clip.kind !== 'video') continue;
		const { trimStart, speed } = videoTiming(clip, index);
		clips.push({
			id: `embedded-${clip.id}`,
			label: clip.label,
			sourcePath: clip.sourcePath,
			bus: 'music',
			startSeconds: startSec,
			durationSeconds: durSec,
			trimStartSeconds: trimStart,
			playbackRate: speed,
			...(clip.sourceStartMs !== undefined ? { sourceStartMs: clip.sourceStartMs } : {}),
			...(clip.sourceEndMs !== undefined ? { sourceEndMs: clip.sourceEndMs } : {}),
			fadeInSeconds: xfadeOverlapInSec,
			fadeOutSeconds: windows[index + 1]?.xfadeOverlapInSec ?? 0,
			gainDb: 0,
			muted: false
		});
	}
	return clips;
}

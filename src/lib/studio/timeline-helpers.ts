// SPDX-License-Identifier: MIT
import { computeClipTimelineWindows, videoTiming } from './timeline-windows';
import type { StudioTimeline, TimelineVideoClip } from '$lib/studio/types';

export interface BarBeatPosition {
	bar: number;
	beat: number;
	sub: number;
}

export interface BeatGridMarker {
	sec: number;
	ratio: number;
	isBar: boolean;
	barNumber: number;
}

export interface ActiveVideoClipFrame {
	clip: TimelineVideoClip;
	index: number;
	localOffsetSec: number;
	sourceTimeSec: number;
}

export interface ClipLayoutPercent {
	leftPct: number;
	widthPct: number;
}

export function clampBpm(bpm: number | undefined | null): number {
	if (typeof bpm !== 'number' || !Number.isFinite(bpm)) return 120;
	return Math.max(60, Math.min(200, bpm));
}

export function reflowVideoClips(clips: TimelineVideoClip[]): TimelineVideoClip[] {
	const normalized = clips.map((clip) => ({
		...clip,
		durationSeconds: Math.max(0.5, Number.isFinite(clip.durationSeconds) ? clip.durationSeconds : 3)
	}));
	const { windows } = computeClipTimelineWindows(normalized);
	return normalized.map((clip, index) => ({ ...clip, startSeconds: windows[index].startSec }));
}

export function computeTotalDuration(timeline: StudioTimeline | null): number {
	if (!timeline) return 10;
	const vEnd = computeClipTimelineWindows(timeline.videoClips).windows.at(-1)?.endSec ?? 0;
	const aEnd = timeline.audioClips.reduce(
		(acc, c) => Math.max(acc, Math.max(0, c.startSeconds) + Math.max(0, c.durationSeconds)),
		0
	);
	return Number(Math.max(8, vEnd, aEnd).toFixed(2));
}

export function computeBarBeat(playheadSec: number, bpm: number): BarBeatPosition {
	const safeBpm = clampBpm(bpm);
	const safeSec = Math.max(0, Number.isFinite(playheadSec) ? playheadSec : 0);
	const beats = safeSec * (safeBpm / 60);
	const bar = Math.floor(beats / 4) + 1;
	const beat = Math.floor(beats % 4) + 1;
	const sub = Math.floor((beats - Math.floor(beats)) * 4) + 1;
	return { bar, beat, sub };
}

export function snapSecondsToBeat(sec: number, bpm: number, subdivisions: 1 | 2 | 4 = 1): number {
	const safeBpm = clampBpm(bpm);
	const safeSec = Math.max(0, Number.isFinite(sec) ? sec : 0);
	const stepSec = 60 / safeBpm / subdivisions;
	return Number(Math.max(0, Math.round(safeSec / stepSec) * stepSec).toFixed(2));
}

export function clampClipDuration(
	rawSec: number,
	snapEnabled: boolean,
	bpm: number,
	minSec = 0.5,
	maxSec = 180
): number {
	const base = Number.isFinite(rawSec) ? rawSec : minSec;
	const snapped = snapEnabled ? snapSecondsToBeat(base, bpm) : base;
	return Number(Math.max(minSec, Math.min(maxSec, snapped)).toFixed(2));
}

export function reorderVideoClips(
	clips: TimelineVideoClip[],
	fromIndex: number,
	toIndex: number
): TimelineVideoClip[] {
	if (
		fromIndex === toIndex ||
		fromIndex < 0 ||
		toIndex < 0 ||
		fromIndex >= clips.length ||
		toIndex >= clips.length
	) {
		return reflowVideoClips(clips);
	}
	const copy = [...clips];
	const [moved] = copy.splice(fromIndex, 1);
	copy.splice(toIndex, 0, moved);
	return reflowVideoClips(copy);
}

export function generateBeatGridMarkers(totalDuration: number, bpm: number): BeatGridMarker[] {
	const safeDur = Math.max(0.5, Number.isFinite(totalDuration) ? totalDuration : 8);
	const safeBpm = clampBpm(bpm);
	const beatSec = 60 / safeBpm;
	const totalBeats = Math.floor(safeDur / beatSec);
	const barsOnly = totalBeats > 160;
	const markers: BeatGridMarker[] = [];

	for (let beatIdx = 0; beatIdx <= totalBeats; beatIdx++) {
		const isBar = beatIdx % 4 === 0;
		if (barsOnly && !isBar) continue;
		const sec = Number((beatIdx * beatSec).toFixed(3));
		if (sec > safeDur + 0.001) break;
		markers.push({
			sec,
			ratio: Math.max(0, Math.min(1, sec / safeDur)),
			isBar,
			barNumber: Math.floor(beatIdx / 4) + 1
		});
	}

	return markers;
}

export function findActiveVideoClipAt(
	clips: TimelineVideoClip[],
	playheadSec: number
): ActiveVideoClipFrame | null {
	if (clips.length === 0) return null;
	const safeSec = Math.max(0, Number.isFinite(playheadSec) ? playheadSec : 0);
	const ordered = reflowVideoClips(clips);

	// A single-frame monitor follows the incoming clip during an overlap.
	for (let i = ordered.length - 1; i >= 0; i--) {
		const clip = ordered[i];
		const clipEnd = clip.startSeconds + clip.durationSeconds;
		const isLast = i === ordered.length - 1;
		if (safeSec >= clip.startSeconds && (safeSec < clipEnd || (isLast && safeSec <= clipEnd + 0.02))) {
			const localOffsetSec = Number(Math.max(0, Math.min(clip.durationSeconds, safeSec - clip.startSeconds)).toFixed(3));
			const { speed, trimStart } = videoTiming(clip, i);
			const sourceTimeSec = Number((trimStart + localOffsetSec * speed).toFixed(3));
			return {
				clip,
				index: i,
				localOffsetSec,
				sourceTimeSec
			};
		}
	}

	return null;
}

export function computeClipLayoutPercent(
	startSeconds: number,
	durationSeconds: number,
	totalDuration: number
): ClipLayoutPercent {
	const safeTotal = Math.max(0.5, Number.isFinite(totalDuration) ? totalDuration : 8);
	const safeStart = Math.max(0, Number.isFinite(startSeconds) ? startSeconds : 0);
	const safeDur = Math.max(0.1, Number.isFinite(durationSeconds) ? durationSeconds : 0.5);

	const leftPct = Math.max(0, Math.min(98, (safeStart / safeTotal) * 100));
	const remainingPct = Math.max(2, 100 - leftPct);
	const widthPct = Math.max(2, Math.min(remainingPct, (safeDur / safeTotal) * 100));

	return {
		leftPct: Number(leftPct.toFixed(3)),
		widthPct: Number(widthPct.toFixed(3))
	};
}

export function computeWaveformPeaksFromSamples(
	samples: Float32Array | readonly number[],
	barCount = 48
): number[] {
	const count = Math.max(4, Math.min(128, Math.floor(barCount)));
	const len = samples.length;
	if (len === 0) {
		return Array.from({ length: count }, () => 0.12);
	}

	const rawRms: number[] = new Array(count);
	const bucketSize = len / count;
	let peak = 0;

	for (let i = 0; i < count; i++) {
		const start = Math.floor(i * bucketSize);
		const end = Math.max(start + 1, Math.min(len, Math.floor((i + 1) * bucketSize)));
		let sumSq = 0;
		for (let j = start; j < end; j++) {
			const v = samples[j] ?? 0;
			sumSq += v * v;
		}
		const rms = Math.sqrt(sumSq / Math.max(1, end - start));
		rawRms[i] = rms;
		if (rms > peak) peak = rms;
	}

	if (peak <= 1e-6) {
		return Array.from({ length: count }, () => 0.12);
	}

	return rawRms.map((v) => {
		const norm = v / peak;
		return Number(Math.max(0.08, Math.min(1, norm)).toFixed(3));
	});
}

// Match the renderer's linear clip fades before bus processing and mastering.
export function previewGain(clip: StudioTimeline['audioClips'][number], offset: number): number {
	if (clip.muted || offset < 0 || offset >= clip.durationSeconds) return 0;
	const fadeIn = Math.min(3, clip.fadeInSeconds ?? 0.03);
	const fadeOut = Math.min(3, clip.fadeOutSeconds ?? 0.1);
	const attack = fadeIn > 0 ? Math.min(1, offset / fadeIn) : 1;
	const release = fadeOut > 0 ? Math.min(1, (clip.durationSeconds - offset) / fadeOut) : 1;
	return Math.pow(10, clip.gainDb / 20) * attack * release;
}

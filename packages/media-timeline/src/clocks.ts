// SPDX-License-Identifier: MIT
// Dual-clock timeline domain primitives:
//   Mode A — Sequential Cue-Clock (AIMVS whole-video broadcast wheels)
//   Mode B — Master-Audio Beat-Grid (DJ Set & Video Production Studio)

export type CueKind =
	| 'music-video'
	| 'interlude-bumper'
	| 'opening'
	| 'premiere-ident'
	| 'show-signoff';

export interface SequentialCueSlot {
	id: string;
	kind: CueKind;
	title: string;
	durationSeconds: number;
}

export interface JoinCadence {
	fps: number;
	fadeOutFrames: number;
	blackFrames: number;
	fadeInFrames: number;
}

export const DEFAULT_BROADCAST_JOIN_CADENCE: JoinCadence = Object.freeze({
	fps: 30,
	fadeOutFrames: 15,
	blackFrames: 3,
	fadeInFrames: 15
});

export interface ComputedSequentialCue extends SequentialCueSlot {
	index: number;
	startSeconds: number;
	endSeconds: number;
	blackGapAfterSeconds: number;
}

export interface SequentialCueTimeline {
	mode: 'sequential-cue';
	cues: ComputedSequentialCue[];
	totalDurationSeconds: number;
	cadence: JoinCadence;
}

export function computeSequentialCueTimeline(
	slots: ReadonlyArray<SequentialCueSlot>,
	cadence: JoinCadence = DEFAULT_BROADCAST_JOIN_CADENCE
): SequentialCueTimeline {
	const blackGapSeconds = cadence.fps > 0 ? cadence.blackFrames / cadence.fps : 0;
	let cursor = 0;
	const cues: ComputedSequentialCue[] = [];

	for (let i = 0; i < slots.length; i++) {
		const slot = slots[i];
		const duration = Math.max(0, Number.isFinite(slot.durationSeconds) ? slot.durationSeconds : 0);
		const startSeconds = Number(cursor.toFixed(6));
		const endSeconds = Number((cursor + duration).toFixed(6));
		const gapAfter = i < slots.length - 1 ? blackGapSeconds : 0;
		cues.push({
			...slot,
			durationSeconds: duration,
			index: i,
			startSeconds,
			endSeconds,
			blackGapAfterSeconds: gapAfter
		});
		cursor = endSeconds + gapAfter;
	}

	return {
		mode: 'sequential-cue',
		cues,
		totalDurationSeconds: Number(cursor.toFixed(6)),
		cadence
	};
}

// ---------------------------------------------------------------------------
// Mode B — Master-Audio Beat-Grid Clock
// ---------------------------------------------------------------------------

export interface BeatGridClock {
	bpm: number;
	beatsPerBar: number;
	offsetSeconds: number;
	durationSeconds: number;
}

export interface BeatPosition {
	bar: number;
	beat: number;
	fraction: number;
	totalBeats: number;
}

export interface TimelineLayerPlacement {
	id: string;
	layer: 'video' | 'overlay' | 'motion' | 'narration' | 'text';
	startSeconds: number;
	endSeconds: number;
	enabled?: boolean;
}

export function secondsToBeatPosition(seconds: number, clock: BeatGridClock): BeatPosition {
	const bpm = clock.bpm > 0 ? clock.bpm : 120;
	const beatsPerBar = clock.beatsPerBar > 0 ? Math.floor(clock.beatsPerBar) : 4;
	const elapsed = Math.max(0, seconds - clock.offsetSeconds);
	const totalBeats = (elapsed * bpm) / 60;
	const wholeBeats = Math.floor(totalBeats);
	const fraction = Number((totalBeats - wholeBeats).toFixed(6));
	const bar = Math.floor(wholeBeats / beatsPerBar) + 1;
	const beat = (wholeBeats % beatsPerBar) + 1;
	return { bar, beat, fraction, totalBeats: Number(totalBeats.toFixed(6)) };
}

export function beatPositionToSeconds(
	pos: { bar: number; beat: number; fraction?: number },
	clock: BeatGridClock
): number {
	const bpm = clock.bpm > 0 ? clock.bpm : 120;
	const beatsPerBar = clock.beatsPerBar > 0 ? Math.floor(clock.beatsPerBar) : 4;
	const totalBeats = (Math.max(1, pos.bar) - 1) * beatsPerBar + (Math.max(1, pos.beat) - 1) + (pos.fraction ?? 0);
	return Number((clock.offsetSeconds + (totalBeats * 60) / bpm).toFixed(6));
}

export function snapTimeToBeatGrid(
	seconds: number,
	clock: BeatGridClock,
	subdivision = 1
): number {
	const bpm = clock.bpm > 0 ? clock.bpm : 120;
	const sub = subdivision > 0 ? subdivision : 1;
	const stepSeconds = 60 / (bpm * sub);
	const relative = Math.max(0, seconds - clock.offsetSeconds);
	const snapped = clock.offsetSeconds + Math.round(relative / stepSeconds) * stepSeconds;
	return Number(Math.min(clock.durationSeconds, Math.max(0, snapped)).toFixed(6));
}

export function resolveActiveLayerPlacements(
	seconds: number,
	placements: ReadonlyArray<TimelineLayerPlacement>
): TimelineLayerPlacement[] {
	return placements.filter(
		(p) => p.enabled !== false && seconds >= p.startSeconds && seconds < p.endSeconds
	);
}

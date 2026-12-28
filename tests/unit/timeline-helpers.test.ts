// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import type { StudioTimeline, TimelineVideoClip } from '../../src/lib/studio/types';
import {
	clampClipDuration,
	computeBarBeat,
	computeClipLayoutPercent,
	computeTotalDuration,
	computeWaveformPeaksFromSamples,
	findActiveVideoClipAt,
	generateBeatGridMarkers,
	reflowVideoClips,
	reorderVideoClips,
	snapSecondsToBeat
} from '../../src/lib/studio/timeline-helpers';

function makeVideoClip(overrides: Partial<TimelineVideoClip> & { id: string }): TimelineVideoClip {
	return {
		label: overrides.id,
		sourcePath: `/tmp/${overrides.id}.mp4`,
		kind: 'video',
		startSeconds: 0,
		durationSeconds: 4,
		trimStartSeconds: 0,
		speed: 1,
		fx: 'clean',
		transitionIn: 'cut',
		caption: '',
		captionStyle: 'none',
		...overrides
	};
}

describe('timeline-helpers NLE math', () => {
	it('reflowVideoClips lays clips out contiguously and clamps invalid durations', () => {
		const clips = reflowVideoClips([
			makeVideoClip({ id: 'v1', startSeconds: 99, durationSeconds: 3.5 }),
			makeVideoClip({ id: 'v2', startSeconds: 0, durationSeconds: 2.25 }),
			makeVideoClip({ id: 'v3', startSeconds: 0, durationSeconds: 0.1 })
		]);
		expect(clips.map((c) => [c.id, c.startSeconds, c.durationSeconds])).toEqual([
			['v1', 0, 3.5],
			['v2', 3.5, 2.25],
			['v3', 5.75, 0.5]
		]);
	});

	it('reorderVideoClips moves clip and reflows startSeconds cleanly', () => {
		const clips = [
			makeVideoClip({ id: 'a', durationSeconds: 2 }),
			makeVideoClip({ id: 'b', durationSeconds: 3 }),
			makeVideoClip({ id: 'c', durationSeconds: 5 })
		];
		const moved = reorderVideoClips(clips, 2, 0);
		expect(moved.map((c) => [c.id, c.startSeconds])).toEqual([
			['c', 0],
			['a', 5],
			['b', 7]
		]);
	});

	it('computeTotalDuration considers both video and audio ends with 8s minimum floor', () => {
		const tl: StudioTimeline = {
			id: 'tl-1',
			projectId: 'p1',
			bpm: 120,
			fps: 30,
			width: 1280,
			height: 720,
			targetLufs: -14,
			videoClips: [makeVideoClip({ id: 'v1', durationSeconds: 4 })],
			audioClips: [
				{
					id: 'a1',
					bus: 'music',
					label: 'Beat',
					sourcePath: '/tmp/beat.wav',
					startSeconds: 2,
					durationSeconds: 10,
					gainDb: 0,
					muted: false
				}
			],
			lastMasterPath: null,
			updatedAt: '2026-01-01T00:00:00Z'
		};
		expect(computeTotalDuration(tl)).toBe(12);
		expect(computeTotalDuration({ ...tl, audioClips: [] })).toBe(8);
	});

	it('snapSecondsToBeat and clampClipDuration align to BPM grid', () => {
		// At 120 BPM, 1 beat = 0.5s
		expect(snapSecondsToBeat(1.26, 120)).toBe(1.5);
		expect(snapSecondsToBeat(1.24, 120)).toBe(1);
		expect(clampClipDuration(1.74, true, 120)).toBe(1.5);
		expect(clampClipDuration(1.76, true, 120)).toBe(2);
		expect(clampClipDuration(1.76, false, 120)).toBe(1.76);
		expect(clampClipDuration(0.1, true, 120)).toBe(0.5);
	});

	it('computeBarBeat reports 1-indexed bar, beat, and subdivision', () => {
		expect(computeBarBeat(0, 120)).toEqual({ bar: 1, beat: 1, sub: 1 });
		expect(computeBarBeat(2.0, 120)).toEqual({ bar: 2, beat: 1, sub: 1 });
		expect(computeBarBeat(2.5, 120)).toEqual({ bar: 2, beat: 2, sub: 1 });
	});

	it('generateBeatGridMarkers emits bars and beats and switches to barsOnly on very long timelines', () => {
		const shortMarkers = generateBeatGridMarkers(8, 120); // 16 beats + 0 = 17 markers
		expect(shortMarkers.length).toBe(17);
		expect(shortMarkers.filter((m) => m.isBar).map((m) => m.barNumber)).toEqual([1, 2, 3, 4, 5]);

		const longMarkers = generateBeatGridMarkers(120, 120); // 240 beats > 160 -> bars only
		expect(longMarkers.every((m) => m.isBar)).toBe(true);
		expect(longMarkers.length).toBe(61);
	});

	it('places the incoming picture on its rendered dissolve and applies trim and speed from there', () => {
		const clips = [
			makeVideoClip({ id: 'v1' }),
			makeVideoClip({ id: 'v2', transitionIn: 'dissolve', trimStartSeconds: 1, speed: 2 }),
			makeVideoClip({ id: 'v3', transitionIn: 'xfade' })
		];
		expect(reflowVideoClips(clips).map((clip) => clip.startSeconds)).toEqual([0, 3.55, 7.1]);
		expect(findActiveVideoClipAt(clips, 3.8)).toMatchObject({ index: 1, sourceTimeSec: 1.5 });
		expect(findActiveVideoClipAt(clips, 4.8)).toMatchObject({ index: 1, sourceTimeSec: 3.5 });
		expect(findActiveVideoClipAt(clips, 8)).toMatchObject({ index: 2, sourceTimeSec: 0.9 });
	});

	it('findActiveVideoClipAt computes sourceTimeSec with trimStartSeconds and speed', () => {
		const clips = [
			makeVideoClip({ id: 'v1', durationSeconds: 4, trimStartSeconds: 1, speed: 1.5 }),
			makeVideoClip({ id: 'v2', durationSeconds: 6, trimStartSeconds: 2, speed: 0.5 })
		];
		const at1 = findActiveVideoClipAt(clips, 2);
		expect(at1?.clip.id).toBe('v1');
		expect(at1?.localOffsetSec).toBe(2);
		expect(at1?.sourceTimeSec).toBe(4); // 1 + 2 * 1.5

		const at6 = findActiveVideoClipAt(clips, 6);
		expect(at6?.clip.id).toBe('v2');
		expect(at6?.localOffsetSec).toBe(2);
		expect(at6?.sourceTimeSec).toBe(3); // 2 + 2 * 0.5

		expect(findActiveVideoClipAt(clips, 12)).toBeNull();
	});

	it('computeClipLayoutPercent clamps left and width cleanly within [0, 100]', () => {
		expect(computeClipLayoutPercent(2, 4, 16)).toEqual({ leftPct: 12.5, widthPct: 25 });
		expect(computeClipLayoutPercent(15, 5, 16)).toEqual({ leftPct: 93.75, widthPct: 6.25 });
	});

	it('computeWaveformPeaksFromSamples produces normalized RMS bars in [0.08, 1]', () => {
		const samples = new Float32Array(480);
		for (let i = 0; i < 240; i++) samples[i] = 0.25;
		for (let i = 240; i < 480; i++) samples[i] = 1.0;

		const peaks = computeWaveformPeaksFromSamples(samples, 8);
		expect(peaks).toHaveLength(8);
		expect(peaks[0]).toBeCloseTo(0.25, 2);
		expect(peaks[7]).toBe(1);

		const silent = computeWaveformPeaksFromSamples(new Float32Array(100), 6);
		expect(silent).toEqual([0.12, 0.12, 0.12, 0.12, 0.12, 0.12]);
	});
});

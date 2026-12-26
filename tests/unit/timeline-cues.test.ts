// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { buildXfadeJoinGraph } from '$lib/server/timeline-render';
import { resolveProjectAttributionLineage } from '$lib/server/creator-cubi-client';
import type { StudioStore } from '$lib/server/studio-store';
import {
	checkedIngredient,
	buildRenderCueSheet,
	planContributions,
	renderTimingKey
} from '$lib/server/timeline-cues';
import type { StudioTimeline, TimelineAudioClip, TimelineVideoClip } from '$lib/studio/types';

const picture = (id: string, startSeconds: number, durationSeconds: number): TimelineVideoClip => ({
	id,
	label: id,
	sourcePath: id,
	kind: 'video',
	startSeconds,
	durationSeconds,
	transitionIn: 'cut',
	caption: ''
});
const audio = (id: string, muted: boolean): TimelineAudioClip => ({
	id,
	label: id,
	sourcePath: id,
	bus: 'music',
	startSeconds: 0,
	trimStartSeconds: 3,
	durationSeconds: 8,
	gainDb: 0,
	muted
});
function cut(): StudioTimeline {
	return {
		id: 'timeline',
		projectId: 'project',
		revision: 8,
		updatedAt: '',
		lastMasterPath: 'master',
		bpm: 120,
		fps: 60,
		width: 320,
		height: 240,
		targetLufs: -14,
		videoClips: [{ ...picture('opener', 0, 4.2), trimStartSeconds: 12, speed: 2 }, picture('card', 4.2, 1.8)],
		audioClips: [audio('private-bed', false), audio('temp', true)]
	};
}
const measured = { sha256: 'a'.repeat(64), audioMs: 6000, videoMs: 6000 };
const paths = ['opener', 'card', 'private-bed', 'temp', 'unused'];
const records = (ids: string[]) =>
	ids.map((id) => ({
		grant: { contentDid: id },
		assetOutputPath: id,
		assetDurationSeconds: 30
	}));
function lineage(input: StudioTimeline, ids = paths, path = 'master', hash = measured.sha256) {
	return resolveProjectAttributionLineage(
		input.projectId,
		{
			getMeta: (key: string) =>
				key === renderTimingKey(input.projectId, 'master') ? '8:' + measured.sha256 : null,
			getTimeline: () => input,
			listProjectAttributionWithAssets: () => records(ids)
		} as unknown as StudioStore,
		{ canonicalPath: path, sha256: hash }
	);
}

describe('local master contribution windows', () => {
	it('rejects changed bytes and revisions, including masters without grants', () => {
		expect(() => lineage(cut(), paths, 'master', 'b'.repeat(64))).toThrow(/cut changed/);
		expect(() => lineage({ ...cut(), revision: 9 }, [])).toThrow(/cut changed/);
	});

	it('keeps external offsets, gaps and subsecond durations when another file is supplied', () => {
		const input = cut();
		input.videoClips = [picture('opener', 10, 45), picture('card', 70, 0.2)];
		input.audioClips[0].startSeconds = 50;
		input.audioClips[0].durationSeconds = 5;
		const result = resolveProjectAttributionLineage(
			input.projectId,
			{
				getMeta: () => null,
				getTimeline: () => input,
				listProjectAttributionWithAssets: () =>
					records(paths).map((r) => ({ ...r, assetDurationSeconds: 90 }))
			} as unknown as StudioStore,
			{ canonicalPath: 'supplied', sha256: measured.sha256 }
		);
		expect(result.attributionSegments.map((s) => [s.derivedStartMs, s.derivedEndMs])).toEqual([
			[10000, 55000],
			[70000, 70200],
			[50000, 55000]
		]);
	});

	it('does not inflate a chapter slice before a dissolve', () => {
		const graph = buildXfadeJoinGraph([
			{ path: 'tail', durationSeconds: 0.2, transitionIn: 'cut' },
			{ path: 'next', durationSeconds: 3, transitionIn: 'cut' },
			{ path: 'card', durationSeconds: 3, transitionIn: 'dissolve' }
		]);
		expect(graph?.filterComplex).toContain('offset=2.750');
		expect(graph?.effectiveDuration).toBe(5.75);
	});

	it('binds a six-second review to the input revision and output without disclosing paths', () => {
		const input = cut();
		const review = buildRenderCueSheet(input, records(paths), measured);
		expect(review).toMatchObject({ ...measured, plannedMs: 6000, inputRevision: 8, projectId: 'project' });
		expect(JSON.stringify(review)).not.toContain('private-bed');
		expect(review.cues.map((c) => [c.lane, c.sourceStartMs, c.sourceEndMs, c.startMs, c.endMs])).toEqual([
			['video', 12000, 20400, 0, 4200],
			['video', 0, 1800, 4200, 6000],
			['music', 3000, 9000, 0, 6000]
		]);
		const { attributionSegments, derivations } = lineage(input);
		expect(attributionSegments).toHaveLength(3);
		expect(attributionSegments[2]).toMatchObject({
			sourceStartMs: 3000,
			sourceEndMs: 9000,
			derivedStartMs: 0,
			derivedEndMs: 6000
		});
		expect(derivations[2]).toMatchObject({
			totalAudibleMs: 6000,
			metadata: { sourceRanges: [{ sourceStartMs: 3000, sourceEndMs: 9000 }] }
		});
	});

	it.each(['music', 'voice', 'sfx'] as const)('clips delayed %s and excludes the exact endpoint', (bus) => {
		const tl = cut();
		tl.audioClips[0] = { ...tl.audioClips[0], bus, startSeconds: 5.5 };
		expect(planContributions(tl).rows[2]).toMatchObject({
			lane: bus,
			sourceStartMs: 3000,
			sourceEndMs: 3500,
			startMs: 5500,
			endMs: 6000
		});
		tl.audioClips[0].startSeconds = 6;
		expect(buildRenderCueSheet(tl, [], measured).cues).toHaveLength(2);
		expect(lineage(tl, ['private-bed']).derivations).toEqual([]);
	});

	it.each(['xfade', 'dissolve'] as const)('uses both visual windows during a %s', (transitionIn) => {
		const input = cut();
		input.videoClips[1] = { ...input.videoClips[1], transitionIn, durationSeconds: 2.25 };
		const { attributionSegments } = lineage(input);
		expect(attributionSegments[0].derivedEndMs).toBe(4200);
		expect(attributionSegments[1]).toMatchObject({ derivedStartMs: 3750, derivedEndMs: 6000 });
		expect(attributionSegments[2].derivedEndMs).toBe(6000);
	});

	it('retains unmatched contributions and never substitutes unused grants', () => {
		const tl = cut();
		const sheet = buildRenderCueSheet(tl, records(['temp', 'unused']), measured);
		expect(sheet.cues.map((c) => c.record)).toEqual(['none', 'none', 'none']);
		expect(lineage(tl, ['temp', 'unused'])).toEqual({ derivations: [], attributionSegments: [] });
		expect(buildRenderCueSheet(tl, [], measured).cues).toEqual(sheet.cues);
		tl.audioClips[1].muted = false;
		expect(buildRenderCueSheet(tl, [], measured).cues).toHaveLength(4);
	});

	it('distinguishes generated audio and stills from timed media, including short cuts', () => {
		const tl = cut();
		tl.videoClips = [{ ...picture('opener', 0, 0.1), kind: 'image' }];
		tl.audioClips[0].muted = true;
		const sheet = buildRenderCueSheet(tl, [], { ...measured, audioMs: null });
		expect(sheet.plannedMs).toBe(500);
		expect(sheet.audioMs).toBeNull();
		expect(sheet.cues[0]).toMatchObject({ lane: 'image', sourceStartMs: null, sourceEndMs: null });
		expect(sheet.cues[1]).toMatchObject({ record: 'generated', startMs: 0, endMs: 500 });
		expect(lineage(tl).attributionSegments[0]).not.toHaveProperty('sourceEndMs');
	});

	it('preserves separate occurrences and gaps with the same asset', () => {
		const tl = cut();
		tl.audioClips = [
			{ ...tl.audioClips[0], durationSeconds: 1 },
			{ ...tl.audioClips[0], id: 'reprise', startSeconds: 4, trimStartSeconds: 7 }
		];
		const { derivations, attributionSegments } = lineage(tl, ['private-bed']);
		expect(attributionSegments.map((s) => [s.derivedStartMs, s.derivedEndMs])).toEqual([
			[0, 1000],
			[4000, 6000]
		]);
		expect(derivations[0].totalAudibleMs).toBe(3000);
		expect(derivations[0].metadata?.sourceRanges).toHaveLength(2);
	});

	it('holds inconsistent archive trims, loops and ambiguous matches for review', () => {
		const input = cut();
		const imports = records([...paths, 'private-bed']);
		imports[0].assetDurationSeconds = 18;
		const sheet = buildRenderCueSheet(input, imports, measured);
		expect(sheet.cues[0].rangeConflict).toBe(true);
		expect(sheet.cues[2].record).toBe('multiple');
		expect(() => lineage(input, ['private-bed', 'private-bed'])).toThrow(/Ambiguous/);
		Object.assign(input.videoClips[0], { sourceStartMs: 12000, sourceEndMs: 20100 });
		expect(buildRenderCueSheet(input, [], measured).cues[0].rangeConflict).toBe(true);
		expect(() => lineage(input)).toThrow(/explicit bounds/);
		expect(() => lineage(input, [])).toThrow(/explicit bounds/);
		const source = { originTitle: 'Archive', sourceStartMs: 12000, sourceEndMs: 20100 };
		const row = planContributions(input).rows[0];
		expect(checkedIngredient(source, row)).toEqual({ originTitle: 'Archive' });
		expect(source.sourceEndMs).toBe(20100);
		Object.assign(input.videoClips[0], { sourceEndMs: 20400 });
		expect(checkedIngredient(source, row)).toEqual({ ...source, sourceEndMs: 20400 });
	});

	it('keeps audio-only projects independent of the video mixing floor', () => {
		const tl = cut();
		tl.videoClips = [];
		expect(lineage(tl, paths, 'supplied').attributionSegments[0]).toMatchObject({
			sourceStartMs: 3000,
			sourceEndMs: 11000,
			derivedEndMs: 8000
		});
	});
});

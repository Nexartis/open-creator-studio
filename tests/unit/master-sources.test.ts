// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveProjectAttributionLineage } from '$lib/server/creator-cubi-client';
import {
	contributingImports,
	observeMasterInputs,
	observeSources,
	reviewSources,
	sourceBinding
} from '$lib/server/master-sources';
import { resolveMediaRoot, type StudioStore } from '$lib/server/studio-store';
import { buildRenderCueSheet, renderTimingKey } from '$lib/server/timeline-cues';
import type { StudioTimeline } from '$lib/studio/types';

const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const master = { canonicalPath: 'selected.mp4', sha256: hash('master') };
function fixture() {
	mkdirSync(resolveMediaRoot(), { recursive: true });
	const dir = mkdtempSync(join(resolveMediaRoot(), 'private-source-'));
	const picture = join(dir, 'picture.mp4');
	const audio = join(dir, 'bed.wav');
	writeFileSync(picture, 'frame data');
	writeFileSync(audio, 'sound data');
	const timeline: StudioTimeline = {
		id: 'tl',
		projectId: 'p',
		revision: 5,
		updatedAt: '',
		lastMasterPath: master.canonicalPath,
		bpm: 100,
		fps: 60,
		width: 320,
		height: 240,
		targetLufs: -16,
		videoClips: [
			{
				id: 'first',
				label: '',
				kind: 'video',
				sourcePath: picture,
				startSeconds: 0,
				durationSeconds: 4,
				caption: '',
				transitionIn: 'cut'
			},
			{
				id: 'again',
				label: '',
				kind: 'video',
				sourcePath: picture,
				startSeconds: 4,
				durationSeconds: 2,
				caption: '',
				transitionIn: 'cut'
			}
		],
		audioClips: [
			{
				id: 'bed',
				label: '',
				bus: 'music',
				sourcePath: audio,
				startSeconds: 0,
				trimStartSeconds: 3,
				durationSeconds: 8,
				gainDb: 0,
				muted: false
			},
			{
				id: 'muted',
				label: '',
				bus: 'voice',
				sourcePath: 'unused',
				startSeconds: 0,
				durationSeconds: 1,
				gainDb: 0,
				muted: true
			},
			{
				id: 'late',
				label: '',
				bus: 'sfx',
				sourcePath: 'past-end',
				startSeconds: 6,
				durationSeconds: 1,
				gainDb: 0,
				muted: false
			}
		]
	};
	const imports = [
		{
			assetOutputPath: audio,
			assetSha256: hash('sound data'),
			assetDurationSeconds: 30,
			grant: {
				projectId: 'p',
				assetId: 'asset-1',
				id: 'private-grant',
				contentDid: 'music',
				importedSha256: hash('sound data'),
				policyVersion: 'one'
			}
		}
	] as ReturnType<StudioStore['listProjectAttributionWithAssets']>;
	return { timeline, imports, picture, audio };
}

it('observes each contributing path once and keeps source digests, paths and grant IDs off the sheet', async () => {
	const { timeline, imports, picture, audio } = fixture();
	const initial = { imports, observations: await observeSources(timeline) };
	expect([...initial.observations.keys()]).toEqual([picture, audio]);
	expect(initial.observations.get(audio)?.digest).toBe(hash('sound data'));
	const result = reviewSources(timeline, imports, await observeSources(timeline), initial);
	expect(result.checks).toEqual(['local', 'local', 'matched']);
	const sheet = buildRenderCueSheet(
		timeline,
		imports,
		{ sha256: master.sha256, audioMs: 6000, videoMs: 6000 },
		result.checks
	);
	expect(sheet.cues.map((c) => c.sourceCheck)).toEqual(result.checks);
	const serialized = JSON.stringify(sheet);
	for (const value of [picture, audio, 'private-grant', hash('sound data'), hash('frame data')]) {
		expect(serialized).not.toContain(value);
	}
	const unrelated = { ...imports[0], assetOutputPath: 'unused' };
	expect(reviewSources(timeline, [...imports, unrelated], initial.observations).fingerprint).toBe(
		result.fingerprint
	);
});

it('holds media and grant changes during a render without removing the affected row', async () => {
	const { timeline, imports, audio } = fixture();
	const initial = { imports, observations: await observeSources(timeline) };
	const changed = structuredClone(imports);
	changed[0].grant.policyVersion = 'two';
	expect(reviewSources(timeline, changed, initial.observations, initial)).toEqual({
		checks: ['local', 'local', 'changed'],
		fingerprint: null
	});
	writeFileSync(audio, 'other data');
	const after = await observeSources(timeline);
	expect(reviewSources(timeline, imports, after, initial)).toEqual({
		checks: ['local', 'local', 'changed'],
		fingerprint: null
	});
	expect(reviewSources(timeline, imports, after)).toEqual({
		checks: ['local', 'local', 'conflict'],
		fingerprint: null
	});
});

it('requires the project, grant and local asset to agree, and rejects ambiguous or missing files', async () => {
	const { timeline, imports, audio } = fixture();
	const observed = await observeSources(timeline);
	const other = structuredClone(imports);
	other[0].grant.projectId = 'other';
	for (const records of [other, [...imports, ...imports], [{ ...imports[0], assetSha256: hash('other') }]]) {
		expect(reviewSources(timeline, records, observed).fingerprint).toBeNull();
	}
	expect(
		reviewSources(timeline, [], observed, { imports: [...imports, ...imports], observations: observed })
			.checks[2]
	).toBe('changed');
	timeline.audioClips[0].sourcePath = audio + '.missing';
	expect(reviewSources(timeline, [], await observeSources(timeline))).toEqual({
		checks: ['local', 'local', 'unavailable'],
		fingerprint: null
	});
});

it('rechecks the selected render and stops automatic attribution on later changes', async () => {
	const { timeline, imports, audio } = fixture();
	const result = reviewSources(timeline, imports, await observeSources(timeline));
	const binding = sourceBinding(5, master.sha256, result.fingerprint);
	const store = {
		getMeta: (key: string) => (key === renderTimingKey('p', master.canonicalPath) ? binding : null),
		listProjectAttributionWithAssets: () => imports,
		getTimeline: () => timeline
	} as unknown as StudioStore;
	const calculate = async () =>
		resolveProjectAttributionLineage('p', store, {
			...master,
			sources: await observeMasterInputs(store, 'p', master.canonicalPath)
		});
	expect(() => resolveProjectAttributionLineage('p', store, master)).toThrow(/Source media/);
	expect((await calculate()).attributionSegments[0].derivedEndMs).toBe(6000);
	const sources = await observeMasterInputs(store, 'p', master.canonicalPath);
	expect(() =>
		resolveProjectAttributionLineage('p', store, { ...master, sha256: hash('changed'), sources })
	).toThrow(/Source media/);
	imports[0].grant.policyVersion = 'two';
	await expect(calculate()).rejects.toThrow(/Source media/);
	imports[0].grant.policyVersion = 'one';
	timeline.videoClips[0].trimStartSeconds = 1;
	await expect(calculate()).rejects.toThrow(/Source media/);
	delete timeline.videoClips[0].trimStartSeconds;
	writeFileSync(audio, 'other data');
	await expect(calculate()).rejects.toThrow(/Source media/);
	await expect(observeMasterInputs(store, 'p', 'supplied')).resolves.toBeUndefined();
});

it('uses the same authorized alias for cue, source and attribution, keeping duplicate matches ambiguous', async () => {
	const { timeline, imports, audio } = fixture();
	const alias = audio + '.alias';
	symlinkSync(audio, alias);
	const catalog = [{ ...imports[0], assetOutputPath: alias }];
	const observations = await observeSources(timeline);
	const matched = contributingImports(timeline, catalog);
	const { checks, fingerprint } = reviewSources(timeline, matched, observations);
	expect(checks[2]).toBe('matched');
	const sheet = buildRenderCueSheet(
		timeline,
		matched,
		{ sha256: master.sha256, audioMs: 6000, videoMs: 6000 },
		checks
	);
	expect(sheet.cues[2]).toMatchObject({ record: 'single', sourceCheck: 'matched' });
	const store = {
		getMeta: () => sourceBinding(5, master.sha256, fingerprint),
		listProjectAttributionWithAssets: () => catalog,
		getTimeline: () => timeline
	} as unknown as StudioStore;
	const sources = await observeMasterInputs(store, 'p', master.canonicalPath);
	const calculate = () => resolveProjectAttributionLineage('p', store, { ...master, sources });
	expect(calculate().attributionSegments[0].sourceContentDid).toBe('music');
	const both = contributingImports(timeline, [...imports, ...catalog]);
	expect(reviewSources(timeline, both, observations).checks[2]).toBe('conflict');
	writeFileSync(audio, 'new bytes after the read');
	expect(calculate).toThrow(/Source media/);
	expect(reviewSources(timeline, matched, observations).checks[2]).toBe('changed');
});

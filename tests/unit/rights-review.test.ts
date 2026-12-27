// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { evidenceRows, reviewProgress, scopeComplete } from '$lib/studio/rights-review';
import type { RenderCue, RenderCueSheet } from '$lib/studio/types';

const scope = { client: 'Demo', platform: 'CH01', territory: 'US', from: '2098-01-01', until: '2098-12-31' };
const cue: RenderCue = {
	lane: 'video',
	index: 0,
	startMs: 0,
	endMs: 6000,
	sourceStartMs: 0,
	sourceEndMs: 6000,
	record: 'single',
	sourceCheck: 'matched',
	rangeConflict: false
};
const sheet: RenderCueSheet = {
	projectId: 'p',
	inputRevision: 2,
	sha256: '1'.repeat(64),
	plannedMs: 6000,
	videoMs: 6000,
	audioMs: 6000,
	cues: [cue, { ...cue, lane: 'music' }]
};
const notes = Object.fromEntries(
	evidenceRows(sheet).map(({ key }) => [
		key,
		{
			reference: 'ref-' + key,
			credit: 'credit-' + key,
			through: scope.until,
			noExpiry: false,
			withdrawn: false
		}
	])
);

it('checks the scope and requires a valid, non-expired term', () => {
	const today = '2098-12-31';
	expect(scopeComplete(scope, today)).toBe(true);
	for (const overrides of [
		{ client: ' ' },
		{ platform: '' },
		{ territory: '' },
		{ from: '2099-01-01' },
		{ from: '2098-02-30' },
		{ until: '2098-12-30' },
		{ until: '' }
	]) {
		expect(scopeComplete({ ...scope, ...overrides }, today)).toBe(false);
	}
});

it('holds overlong scope and evidence without treating a prefix as permission', () => {
	const exact = { ...scope, client: 'a'.repeat(60), platform: 'b'.repeat(80), territory: 'c'.repeat(60) };
	expect(scopeComplete(exact)).toBe(true);
	for (const field of ['client', 'platform', 'territory'] as const) {
		const tooLong = { ...exact, [field]: exact[field] + 'x' };
		expect(reviewProgress(sheet, notes, tooLong, true).complete).toBe(false);
	}
	const row = evidenceRows(sheet)[0];
	const note = { ...notes[row.key], reference: 'a'.repeat(80), credit: 'b'.repeat(120) };
	expect(reviewProgress(sheet, { ...notes, [row.key]: note }, exact, true).complete).toBe(true);
	for (const change of [{ reference: note.reference + 'x' }, { credit: note.credit + 'x' }, { reference: 'r'.repeat(161) }]) {
		const next = { ...notes, [row.key]: { ...note, ...change } };
		const result = reviewProgress(sheet, next, exact, true);
		expect(result.complete).toBe(false);
		expect(result.pending).toEqual([row]);
	}
});

it('requires a separate credit and permission for each picture, recording and composition', () => {
	expect(reviewProgress(sheet, notes, scope, true).complete).toBe(true);
	expect(reviewProgress(sheet, notes, scope, true, '2099-01-01').complete).toBe(false);
	expect(reviewProgress(sheet, notes, scope, false).complete).toBe(false);
	expect(reviewProgress(sheet, notes, { ...scope, client: '' }, true).complete).toBe(false);
	for (const row of evidenceRows(sheet)) {
		for (const change of [{ credit: ' ' }, { reference: '' }, { withdrawn: true }]) {
			const next = { ...notes, [row.key]: { ...notes[row.key], ...change } };
			const progress = reviewProgress(sheet, next, scope, true);
			expect(progress.complete).toBe(false);
			expect(progress.pending).toEqual([row]);
		}
	}
	const more = { ...sheet, cues: [...sheet.cues, { ...cue, lane: 'voice' as const }] };
	expect(reviewProgress(more, notes, scope, true).pending.map((p) => p.right)).toEqual([
		'Recording',
		'Composition'
	]);
});

it('holds conflicting sources, generated audio and uncertain stream lengths even with every entry filled', () => {
	for (const sourceCheck of ['generated', 'changed', 'unavailable', 'conflict'] as const) {
		const cues = [cue, { ...sheet.cues[1], sourceCheck }];
		expect(reviewProgress({ ...sheet, cues }, notes, scope, true).complete).toBe(false);
	}
	for (const overrides of [
		{ cues: [] },
		{ audioMs: 6001 },
		{ videoMs: null },
		{ cues: [{ ...cue, rangeConflict: true }] }
	]) {
		expect(reviewProgress({ ...sheet, ...overrides }, notes, scope, true).complete).toBe(false);
	}
});

it('holds an expired or missing permission even with a reference, and accepts the last covered day', () => {
	const first = evidenceRows(sheet)[0].key;
	for (const through of ['', '2098-02-30', '2098-12-30']) {
		const changed = { ...notes, [first]: { ...notes[first], through } };
		expect(reviewProgress(sheet, changed, scope, true).complete).toBe(false);
		expect(reviewProgress(sheet, changed, scope, true).pending[0].key).toBe(first);
	}
	const perpetual = { ...notes, [first]: { ...notes[first], through: '', noExpiry: true } };
	expect(reviewProgress(sheet, perpetual, scope, true).complete).toBe(true);
});

it('checks whole-file coverage without inventing source clips or importing a previous review', () => {
	const supplied = {
		cut: 'open' as const,
		version: 3,
		file: { durationMs: 6000, width: 320, height: 240, sha256: 'd'.repeat(64), sizeBytes: 1024 }
	};
	const rows = evidenceRows(supplied);
	expect(rows.map((r) => [r.right, r.startMs, r.endMs])).toEqual([
		['Picture', 0, 6000],
		['Recording', 0, 6000],
		['Composition', 0, 6000]
	]);
	expect(reviewProgress(supplied, notes, scope, true).pending).toHaveLength(3);
	const suppliedNotes = Object.fromEntries(rows.map(({ key }) => [key, notes['0-Picture']]));
	expect(reviewProgress(supplied, suppliedNotes, scope, true).complete).toBe(true);
	expect(reviewProgress({ ...supplied, cut: 'close' }, suppliedNotes, scope, true).complete).toBe(false);
});

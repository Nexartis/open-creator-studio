// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { assessMaster, readMeasurement, type SponsorMeasurement } from '$lib/studio/sponsor-measurement';
import type { SuppliedCut } from '$lib/studio/supplied-master';
import type { RenderCueSheet } from '$lib/studio/types';

const file = { sha256: '7'.repeat(64), sizeBytes: 900, durationMs: 6000, width: 320, height: 240 };
const supplied: SuppliedCut = { cut: 'open', version: 2, file };
const sheet: RenderCueSheet = {
	projectId: 'demo',
	inputRevision: 3,
	plannedMs: 6000,
	videoMs: 6000,
	audioMs: 6000,
	sha256: file.sha256,
	cues: []
};
const report: SponsorMeasurement = {
	schema: 'studio.sponsor-measurement/v1',
	master: file,
	integratedLufs: -16,
	truePeakDbtp: -1.5
};
const read = (value: unknown) => readMeasurement(new Blob([JSON.stringify(value)]), file);

it('compares each file property and rejects different revisions even at the same duration', async () => {
	expect(await read(report)).toEqual({ status: 'match', report });
	for (const change of [
		{ sha256: 'a'.repeat(64) },
		{ durationMs: 5999 },
		{ width: 321 },
		{ height: 239 },
		{ sizeBytes: 901 }
	]) {
		expect(await read({ ...report, master: { ...file, ...change } })).toEqual({ status: 'different-file' });
	}
});

it('keeps instructions, permissions, unbounded and malformed data out of the measurement', async () => {
	for (const change of [
		{ schema: 'other' },
		{ approved: true },
		{ prompt: 'do something' },
		{ master: { ...file, title: 'extra' } },
		{ master: { ...file, sizeBytes: 67108865 } },
		{ integratedLufs: '-16' },
		{ truePeakDbtp: false }
	]) {
		expect(await read({ ...report, ...change })).toEqual({ status: 'invalid' });
	}
	for (const blob of [
		new Blob(),
		new Blob([' '.repeat(16385)]),
		new Blob([Uint8Array.of(255)]),
		new Blob(['{'])
	]) {
		expect(await readMeasurement(blob, file)).toEqual({ status: 'invalid' });
	}
});

it('uses inclusive CH01 limits, without rounding or replacing unavailable measurements', () => {
	for (const subject of [sheet, supplied]) {
		for (const i of [-17, -16, -15]) {
			expect(assessMaster(subject, 'open', { ...report, integratedLufs: i }).inRange).toBe(true);
		}
		for (const i of [-17.01, -14.99, NaN, null]) {
			expect(assessMaster(subject, 'open', { ...report, integratedLufs: i }).inRange).toBe(false);
		}
		for (const tp of [-1.49, 0, -Infinity, null]) {
			expect(assessMaster(subject, 'open', { ...report, truePeakDbtp: tp }).inRange).toBe(false);
		}
		expect(assessMaster(subject, 'open')).toMatchObject({ inRange: false, loudness: null, peak: null });
		expect(assessMaster(subject, 'close', report).timing).toBe(false);
		expect(assessMaster(subject, '', report).inRange).toBe(false);
	}
});

it('binds the cut, planned and measured durations and digest to the review', () => {
	expect(assessMaster(supplied, 'wish', report).inRange).toBe(false);
	for (const change of [
		{ plannedMs: 5999 },
		{ audioMs: 6001 },
		{ videoMs: null },
		{ audioMs: null },
		{ sha256: '3'.repeat(64) }
	]) {
		expect(assessMaster({ ...sheet, ...change }, 'open', report).inRange).toBe(false);
	}
	const closing = { ...sheet, plannedMs: 15000, videoMs: 15000, audioMs: 15000 };
	expect(assessMaster(closing, 'close', report).inRange).toBe(false);
	expect(assessMaster(closing, 'close', { ...report, master: { ...file, durationMs: 15000 } }).inRange).toBe(
		true
	);
});

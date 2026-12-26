// SPDX-License-Identifier: MIT
import { expect, it, vi } from 'vitest';
import { BRIEF_BYTE_LIMIT, readLocalBrief } from '$lib/studio/local-project-brief';
import { compareSponsorCheck, inspectSuppliedMaster } from '$lib/studio/supplied-master';

const master = { sha256: 'b'.repeat(64), sizeBytes: 1234, width: 640, height: 360, durationMs: 6000 };
const report = {
	schema: 'ch01.production-brief/v1',
	channel: 'CH01',
	name: 'Example',
	cut: 'open',
	product: 'series',
	seconds: 6,
	brief: 'Private text',
	disclosure: 'Private label',
	purpose: 'local rehearsal',
	upload: false,
	approval: 'required',
	sidecarMatched: false,
	master
};
const json = (data: unknown) => new Blob([JSON.stringify(data)]);
const compare = (changes: Record<string, unknown>) =>
	compareSponsorCheck(json({ ...report, ...changes }), 'open', master);

it('compares only the matching production check and never treats it as a new project brief', async () => {
	expect(await readLocalBrief(json(report))).toBeNull();
	expect(await compare({})).toBe('match');
	expect(await compare({ sidecarMatched: true })).toBe('match');
	for (const fields of [{ cut: 'wish' }, { product: 'wish' }, { seconds: 15 }]) {
		expect(await compare(fields)).toBe('different-cut');
	}
	for (const delta of [
		{ sha256: 'a'.repeat(64) },
		{ sizeBytes: 1233 },
		{ durationMs: 6001 },
		{ width: 641 },
		{ height: 359 }
	]) {
		expect(await compare({ master: { ...master, ...delta } })).toBe('different-file');
	}
});

it('rejects malformed reports, extra instructions, asserted permission and missing measurements', async () => {
	for (const fields of [
		{ sidecarMatched: undefined },
		{ upload: true },
		{ approval: 'approved' },
		{ agent: 'send' },
		{ master: { ...master, extra: true } },
		{ master: { ...master, width: 0 } },
		{ master: { ...master, sha256: 'invalid' } },
		{ version: 3 },
		{ channel: 'CH02' }
	]) {
		expect(await compare(fields)).toBe('invalid');
	}
	for (const bad of [new Blob([]), new Blob([new Uint8Array([255])]), new Blob(['{}'])]) {
		expect(await compareSponsorCheck(bad, 'open', master)).toBe('invalid');
	}
	const arrayBuffer = vi.fn();
	expect(
		await compareSponsorCheck({ size: BRIEF_BYTE_LIMIT + 1, arrayBuffer } as unknown as Blob, 'open', master)
	).toBe('invalid');
	expect(arrayBuffer).not.toHaveBeenCalled();
});

it('bounds reads, ignores non-video content and cancels a stale selection before decoding', async () => {
	const arrayBuffer = vi.fn(async () => new ArrayBuffer(24));
	const controller = new AbortController();
	for (const file of [
		{ type: 'video/mp4', size: 64 * 1024 * 1024 + 1 },
		{ type: 'text/plain', size: 1 },
		{ type: 'video/webm', size: 0 }
	]) {
		await expect(
			inspectSuppliedMaster({ ...file, arrayBuffer } as unknown as Blob, 'open', controller.signal)
		).rejects.toThrow(/size_or_type/);
	}
	expect(arrayBuffer).not.toHaveBeenCalled();
	const playlist = new Blob(['#EXTM3U\nexample.mp4'], { type: 'video/mp4' });
	await expect(inspectSuppliedMaster(playlist, 'open', controller.signal)).rejects.toThrow(/unavailable/);
	const pending = inspectSuppliedMaster(playlist, 'open', controller.signal);
	controller.abort();
	await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});

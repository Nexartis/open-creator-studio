// SPDX-License-Identifier: MIT
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readMeasurement } from '$lib/studio/sponsor-measurement';

const script = resolve('scripts/check-sponsor-master.mjs');
const root = process.env.OPEN_CREATOR_MEDIA_ROOT!;
const scratch = process.env.OPEN_CREATOR_DATA_DIR!;
mkdirSync(root, { recursive: true });
mkdirSync(scratch, { recursive: true });

function run(path: string) {
	const result = spawnSync(process.execPath, [script, path], {
		encoding: 'utf8',
		timeout: 15000,
		env: {
			...process.env,
			OPEN_CREATOR_MEDIA_ROOTS: '',
			NEXARTIS_MEDIA_ROOTS: '',
			TMPDIR: scratch,
			TMP: scratch,
			TEMP: scratch
		}
	});
	expect(result.error).toBeUndefined();
	expect(readdirSync(scratch).filter((name) => name.startsWith('studio-measure-'))).toEqual([]);
	expect(result.stderr + result.stdout).not.toContain('private-supplier');
	return result;
}

const tone = 'sine=frequency=440:sample_rate=48000:duration=6';

function video(
	name: string,
	source?: string,
	options: {
		duplicate?: boolean;
		seconds?: number;
		codec?: 'libopus' | 'libvorbis';
		offset?: string;
	} = {}
) {
	const { duplicate, seconds = 6, codec = 'aac', offset } = options;
	const path = join(root, `private-supplier-${name}`);
	const webm = name.endsWith('.webm');
	execFileSync('ffmpeg', [
		'-v',
		'error',
		'-f',
		'lavfi',
		'-i',
		`color=c=blue:s=160x120:r=10:d=${seconds}`,
		...(offset ? ['-itsoffset', offset] : []),
		...(source ? ['-f', 'lavfi', '-i', source] : []),
		'-map',
		'0:v',
		...(source ? ['-map', '1:a', ...(duplicate ? ['-map', '1:a'] : []), '-c:a', codec] : []),
		...(offset ? ['-avoid_negative_ts', 'disabled'] : []),
		'-threads',
		'1',
		'-c:v',
		webm ? 'libvpx' : 'mpeg4',
		'-metadata',
		'title=private-supplier',
		'-metadata',
		'comment={"input_i":"-16","input_tp":"-1.5"}',
		path
	]);
	return path;
}

function reject(path: string) {
	const result = run(path);
	expect(result.status).toBe(1);
	expect(result.stdout).toBe('');
	expect(result.stderr).toContain('Cannot measure');
}

describe('local sponsor measurements', () => {
	it('binds the input reading to the bytes the browser compares, without changing the source', async () => {
		const path = video('test.mp4', tone);
		const bytes = readFileSync(path);
		const { status, stdout, stderr } = run(path);
		expect(status).toBe(0);
		expect(stderr).toBe('');
		expect(readFileSync(path).equals(bytes)).toBe(true);
		const master = {
			sha256: createHash('sha256').update(bytes).digest('hex'),
			sizeBytes: bytes.length,
			durationMs: 6000,
			width: 160,
			height: 120
		};
		const result = await readMeasurement(new Blob([stdout]), master);
		expect(result.status).toBe('match');
		if (result.status !== 'match') throw Error('Expected a matching report');
		expect(result.report.integratedLufs).toBeGreaterThan(-24);
		expect(result.report.integratedLufs).toBeLessThan(-20);
		expect(result.report.truePeakDbtp).toBeGreaterThan(-21);
		expect(result.report.truePeakDbtp).toBeLessThan(-12);
	}, 30000);

	it('keeps silent and absent audio unknown', () => {
		const silent = video('silence.mp4', 'anullsrc=r=48000:cl=stereo:d=15', { seconds: 15 });
		const picture = video(process.platform === 'linux' ? 'picture.webm' : 'picture.mp4');
		for (const [path, durationMs] of [
			[silent, 15000],
			[picture, 6000]
		] as const) {
			const { status, stdout } = run(path);
			expect(status).toBe(0);
			expect(JSON.parse(stdout)).toMatchObject({
				master: { durationMs },
				integratedLufs: null,
				truePeakDbtp: null
			});
		}
	}, 30000);

	it.runIf(process.platform === 'linux')(
		'refuses short or shifted WebM sound even under a six-second container',
		() => {
			const short = 'sine=frequency=440:sample_rate=48000:duration=5.96';
			reject(video('short-opus.webm', short, { codec: 'libopus' }));
			reject(video('short-vorbis.webm', short, { codec: 'libvorbis' }));
			reject(video('early.webm', tone, { codec: 'libopus', offset: '-0.01' }));
			reject(video('late.webm', short, { codec: 'libvorbis', offset: '0.02' }));
		},
		30000
	);

	it('refuses ambiguous audio, truncated input, oversized files, playlists and files outside media roots', () => {
		reject(video('two.mp4', tone, { duplicate: true }));
		reject(video('wrong-length.mp4', undefined, { seconds: 5 }));
		reject(video('one-frame-short.mp4', 'sine=frequency=440:sample_rate=48000:duration=5.96'));
		reject(video('short-audio.mp4', 'sine=frequency=440:sample_rate=48000:duration=2'));
		const path = video('short.mp4', tone);
		const bytes = readFileSync(path);
		const outside = join(scratch, 'private-supplier.mp4');
		writeFileSync(outside, bytes);
		reject(outside);
		truncateSync(path, Math.floor(bytes.length / 2));
		reject(path);
		truncateSync(path, 64 * 1024 * 1024 + 1);
		reject(path);
		writeFileSync(path, '#EXTM3U\n#EXTINF:6,\nprivate-supplier.mp4\n');
		reject(path);
	}, 30000);
});

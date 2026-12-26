// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	OMARCHY_MEDIA_SIDECAR_SCHEMA_V1,
	omarchyMediaSidecarPathFor,
	writeOmarchyMediaSidecarAtomic
} from '$lib/server/omarchy-media-sidecar';
import { parseLoudnormJson } from '$lib/server/master-qc';

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe('Human Creativity Studio .omarchy-media.json sidecar writer', () => {
	it('keeps absent and silent loudness readings unknown, including malformed numeric values', () => {
		for (const bad of [null, '', '  ', false, '-inf', 'NaN']) {
			expect(parseLoudnormJson(JSON.stringify({ input_i: bad, input_tp: -2 }))).toBeNull();
			expect(parseLoudnormJson(JSON.stringify({ input_i: -16, input_tp: bad }))).toBeNull();
		}
		expect(parseLoudnormJson('{"input_i":"-16.01","input_tp":"-2.42"}')).toMatchObject({
			inputI: -16.01,
			inputTp: -2.42
		});
		const dir = mkdtempSync(join(tmpdir(), 'ocs-sidecar-'));
		tempDirs.push(dir);
		const file = join(dir, 'unmeasured.mp4');
		writeFileSync(file, 'fixture');
		const { sidecar } = writeOmarchyMediaSidecarAtomic(file, {
			title: 'Local',
			durationSeconds: 6,
			projectSlug: 'local',
			tags: ['spoken-edu']
		});
		expect(sidecar.technical.integrated_lufs).toBeNull();
		expect(sidecar.technical.true_peak_dbtp).toBeNull();
	});

	it('writes valid omarchy.media-sidecar/v1 JSON atomically alongside finished renders', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-sidecar-'));
		tempDirs.push(dir);
		const mp4Path = join(dir, 'master-1700000000.mp4');
		const payload = Buffer.from('fake-mp4-master-bytes-open-creator-studio');
		writeFileSync(mp4Path, payload);
		const expectedSha = createHash('sha256').update(payload).digest('hex');

		const { sidecarPath, sidecar } = writeOmarchyMediaSidecarAtomic(mp4Path, {
			sha256: expectedSha,
			durationSeconds: 18.5,
			mimeType: 'video/mp4',
			title: 'Night Drive Master (Take 2)',
			projectSlug: 'Night Drive',
			takeGroupId: 'tg_proj_01',
			takeNumber: 2,
			width: 1920,
			height: 1080,
			fpsNum: 30,
			fpsDen: 1,
			videoCodec: 'h264',
			audioCodec: 'aac',
			integratedLufs: -14.1,
			truePeakDbtp: -1.1,
			bpm: 126,
			c2paPresent: false,
			triageState: 'needs_review',
			tags: ['timeline-master'],
			crateHints: ['open-creator-studio']
		});

		expect(sidecarPath).toBe(omarchyMediaSidecarPathFor(mp4Path));
		expect(existsSync(sidecarPath)).toBe(true);
		if (process.platform !== 'win32') {
			expect(statSync(sidecarPath).mode & 0o777).toBe(0o644);
		}
		const disk = JSON.parse(readFileSync(sidecarPath, 'utf8'));
		expect(disk).toEqual(sidecar);
		expect(disk.schema).toBe(OMARCHY_MEDIA_SIDECAR_SCHEMA_V1);
		expect(disk.v).toBe(1);
		expect(disk.asset.sha256).toBe(expectedSha);
		expect(disk.asset.size_bytes).toBe(payload.length);
		expect(disk.lineage.studio_app).toBe('open-creator-studio');
		expect(disk.lineage.project_slug).toBe('night-drive');
		expect(disk.lineage.take_group_id).toBe('tg_proj_01');
		expect(disk.lineage.take_number).toBe(2);
		expect(disk.provenance.share_with_showrunners_default).toBe(false);

		expect(() =>
			writeOmarchyMediaSidecarAtomic(mp4Path, {
				sha256: '0'.repeat(64),
				durationSeconds: 1,
				title: 'Bad Digest',
				projectSlug: 'night-drive'
			})
		).toThrow(/sha256 mismatch/i);
	});
});

// SPDX-License-Identifier: MIT
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	createLayerReviewRunner,
	LayerReviewError,
	validateLayerReviewRequest
} from '$lib/server/layer-review-service';

describe('PR 2: Packet-exact layer review request validation & path confinement', () => {
	it('validates baseline/candidate paths and rejects invalid SHA-256 digests', () => {
		expect(() => validateLayerReviewRequest(null)).toThrow();
		expect(() =>
			validateLayerReviewRequest({
				baseline: { filePath: '/tmp/a.mp4', sha256: 'not-a-sha' },
				candidate: { filePath: '/tmp/b.mp4' }
			})
		).toThrow();

		const valid = validateLayerReviewRequest({
			baseline: { filePath: '/tmp/a.mp4', sha256: 'a'.repeat(64) },
			candidate: { filePath: '/tmp/b.mp4' }
		});
		expect(valid.baseline.filePath).toBe('/tmp/a.mp4');
	});

	it('refuses paths outside configured media roots and non-mp4/mov files', async () => {
		const rootDir = mkdtempSync(join(tmpdir(), 'ocs-pr2-root-'));
		const outsideDir = mkdtempSync(join(tmpdir(), 'ocs-pr2-outside-'));
		try {
			const outsideFile = join(outsideDir, 'secret.mp4');
			writeFileSync(outsideFile, 'fake-mp4');
			const insideTxt = join(rootDir, 'notes.txt');
			writeFileSync(insideTxt, 'not-a-video');

			const runner = createLayerReviewRunner({
				roots: [{ id: 'test-root', path: rootDir, online: true }]
			});

			await expect(
				runner({
					baseline: { filePath: outsideFile },
					candidate: { filePath: outsideFile }
				})
			).rejects.toMatchObject({ code: 'review_media_refused' });

			await expect(
				runner({
					baseline: { filePath: insideTxt },
					candidate: { filePath: insideTxt }
				})
			).rejects.toBeInstanceOf(LayerReviewError);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
			rmSync(outsideDir, { recursive: true, force: true });
		}
	});
});

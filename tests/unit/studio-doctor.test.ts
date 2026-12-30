// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';

function runDoctor(probe: string) {
	const run = spawnSync(process.execPath, ['scripts/studio-doctor.mjs', '--json'], {
		env: { ...process.env, OPEN_CREATOR_FFPROBE_PATH: probe },
		encoding: 'utf8',
		timeout: 30_000
	});
	expect(run.error).toBeUndefined();
	const report = JSON.parse(run.stdout) as {
		ok: boolean;
		checks: Array<{ id: string; status: string; hint: string | null }>;
	};
	return { status: run.status, report, check: report.checks.find((item) => item.id === 'ffprobe') };
}

it('measures audio with FFprobe on the desktop search path', () => {
	expect(runDoctor('').check).toMatchObject({ status: 'pass', hint: null });
}, 35_000);

it('fails on a missing FFprobe override without leaking its path or using another probe', () => {
	const missing = join(process.cwd(), 'private-media-tools', 'missing-ffprobe');
	const result = runDoctor(missing);
	expect(result.status).toBe(1);
	expect(result.report.ok).toBe(false);
	expect(result.check).toMatchObject({ status: 'fail', hint: expect.stringContaining('OPEN_CREATOR_FFPROBE_PATH') });
	expect(JSON.stringify(result.report)).not.toContain(missing);
}, 35_000);

// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('runs the portable Node CLI through a symlinked checkout without starting a download', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ocs-packager-'));
	try {
		const link = join(dir, 'linked-scripts');
		symlinkSync(resolve('scripts'), link, process.platform === 'win32' ? 'junction' : 'dir');
		const cli = join(link, 'stage-portable-node.mjs');
		// Missing destination must reach argument validation. A no-op would ship a broken app.
		const run = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
		expect(run.status).toBe(2);
		expect(run.stderr).toContain('Usage: node scripts/stage-portable-node.mjs');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

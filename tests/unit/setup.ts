// SPDX-License-Identifier: MIT
// Global Vitest isolation harness: prevents any unit test from touching the developer's
// real SQLite database, media library, XDG config, or OS keyring.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const testSandbox = mkdtempSync(join(tmpdir(), 'ocs-vitest-sandbox-'));
process.env.OPEN_CREATOR_DATA_DIR = join(testSandbox, 'data');
process.env.OPEN_CREATOR_MEDIA_ROOT = join(testSandbox, 'media');
process.env.XDG_CONFIG_HOME = join(testSandbox, 'config');
process.env.OPEN_CREATOR_DISABLE_OS_KEYRING = '1';

afterAll(() => {
	try {
		rmSync(testSandbox, { recursive: true, force: true });
	} catch {
		// best-effort temp cleanup
	}
});

// SPDX-License-Identifier: MIT
import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

const executablePath = [
	process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
	'/usr/bin/chromium',
	'/usr/bin/google-chrome-stable',
	'/usr/bin/google-chrome'
].find((p) => p && existsSync(p));

// Reserve a separate port so tests cannot reuse the desktop runtime and its real library.
const baseURL = process.env.OPEN_CREATOR_E2E_URL || 'http://127.0.0.1:15195';
const port = new URL(baseURL).port || '15195';

export default defineConfig({
	testDir: './e2e',
	timeout: 45_000,
	fullyParallel: false,
	workers: 1,
	reporter: [['list']],
	...(process.env.OPEN_CREATOR_E2E_URL
		? {}
		: {
				webServer: {
					command: `HOST=127.0.0.1 PORT=${port} ORIGIN=${baseURL} node scripts/e2e-webserver.mjs`,
					url: `${baseURL}/api/health`,
					reuseExistingServer: false,
					timeout: 25_000
				}
			}),
	use: {
		baseURL,
		headless: true,
		launchOptions: {
			...(executablePath ? { executablePath } : {})
		},
		viewport: { width: 1440, height: 920 }
	}
});

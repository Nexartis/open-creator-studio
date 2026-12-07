// SPDX-License-Identifier: MIT
import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

const executablePath = [
	process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
	'/usr/bin/chromium',
	'/usr/bin/google-chrome-stable',
	'/usr/bin/google-chrome'
].find((p) => p && existsSync(p));

const baseURL = process.env.OPEN_CREATOR_E2E_URL || 'http://127.0.0.1:5195';
const port = new URL(baseURL).port || '5195';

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
					command: `HOST=127.0.0.1 PORT=${port} ORIGIN=${baseURL} node desktop/package/runtime/build/index.js`,
					url: `${baseURL}/api/health`,
					reuseExistingServer: true,
					timeout: 20_000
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

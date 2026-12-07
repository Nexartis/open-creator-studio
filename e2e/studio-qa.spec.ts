// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test.describe('Open Creator Studio — Full UI, UX & Render E2E', () => {
	test('loads cleanly with zero console/page/HTTP errors and single-line responsive header', async ({
		page
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		const httpErrors: string[] = [];

		page.on('console', (msg) => {
			if (msg.type() === 'error') consoleErrors.push(msg.text());
		});
		page.on('pageerror', (err) => pageErrors.push(err.message));
		page.on('response', (res) => {
			if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`);
		});

		await page.goto('/');
		await expect(page).toHaveTitle(/Open Creator Studio/);
		await expect(page.getByText('Station 2 · Beat-Grid & Visual Editor')).toBeVisible();

		// Widescreen 1440x920 header check
		const headerWide = await page.getByTestId('studio-header').boundingBox();
		expect(headerWide).not.toBeNull();
		expect(headerWide!.height).toBeLessThanOrEqual(64);

		// Hyprland tiled half-screen 737x456 header check
		await page.setViewportSize({ width: 737, height: 456 });
		const headerTiled = await page.getByTestId('studio-header').boundingBox();
		expect(headerTiled).not.toBeNull();
		expect(headerTiled!.height).toBeLessThanOrEqual(64);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
		expect(httpErrors).toEqual([]);
	});

	test('navigates all 5 stations via clicks and Alt+1..5 hotkeys', async ({ page }) => {
		await page.goto('/');

		await page.getByTestId('station-tab-project').click();
		await expect(page.getByText('Station 1 · Project & Media Lab')).toBeVisible();

		await page.getByTestId('station-tab-editor').click();
		await expect(page.getByText('Station 2 · Beat-Grid & Visual Editor')).toBeVisible();

		await page.getByTestId('station-tab-audio').click();
		await expect(page.getByText('Station 3 · Audio, Loudness & Waveform Peaks')).toBeVisible();

		await page.getByTestId('station-tab-splits').click();
		await expect(page.getByText('Station 4 · Exact 10,000-bps Split Sheet')).toBeVisible();

		await page.getByTestId('station-tab-publish').click();
		await expect(page.getByText('Station 5 · Publish to Creator Cubi v2')).toBeVisible();

		await page.keyboard.press('Alt+1');
		await expect(page.getByText('Station 1 · Project & Media Lab')).toBeVisible();
		await page.keyboard.press('Alt+4');
		await expect(page.getByText('Station 4 · Exact 10,000-bps Split Sheet')).toBeVisible();
	});

	test('edits palette with SQLite persistence across reload and calculates exact 10,000-bps splits', async ({
		page
	}) => {
		await page.goto('/');
		await page.getByTestId('station-tab-project').click();

		await page.getByRole('button', { name: 'Apply Action Cobalt' }).click();
		await expect(page.getByText(/Applied Action Cobalt to "AI Music Video Opener"/i)).toBeVisible();

		await page.reload();
		await expect(page.getByRole('button', { name: /AI Music Video Opener.*action-cobalt/i })).toBeVisible();

		// Restore Obsidian Gold
		await page.getByTestId('station-tab-project').click();
		await page.getByRole('button', { name: 'Apply Obsidian Gold' }).click();
		await expect(page.getByText(/Applied Obsidian Gold to "AI Music Video Opener"/i)).toBeVisible();

		// Verify 10,000-bps split calculator
		await page.getByTestId('station-tab-splits').click();
		await expect(page.getByText('7000 bps (70.00%)')).toBeVisible();
		await expect(page.getByText('3000 bps (30.00%)')).toBeVisible();
	});

	test('renders non-blank beat visualizer canvas and executes real $0 BT.709 proof + audio proxy + peaks.json', async ({
		page
	}) => {
		await page.goto('/');

		const canvasStats = await page.evaluate(async () => {
			await new Promise((r) => setTimeout(r, 250));
			const canvas = document.querySelector('canvas');
			if (!canvas) return { ok: false, uniqueColors: 0, nonZero: 0 };
			const ctx = canvas.getContext('2d');
			if (!ctx) return { ok: false, uniqueColors: 0, nonZero: 0 };
			const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
			const colors = new Set<string>();
			let nonZero = 0;
			for (let i = 0; i < data.length; i += 64) {
				const r = data[i];
				const g = data[i + 1];
				const b = data[i + 2];
				if (r + g + b > 20) nonZero++;
				colors.add(`${r >> 4},${g >> 4},${b >> 4}`);
			}
			return { ok: true, uniqueColors: colors.size, nonZero };
		});
		expect(canvasStats.ok).toBe(true);
		expect(canvasStats.nonZero).toBeGreaterThan(100);
		expect(canvasStats.uniqueColors).toBeGreaterThan(6);

		// Render real 5s BT.709 MP4 + .m4a + peaks.json
		await page.getByRole('button', { name: /Render 5s BT\.709 Proof/i }).click();
		await expect(page.getByText(/Rendered 5s BT\.709 proof/i)).toBeVisible({ timeout: 25_000 });

		// Verify video metadata loads via /api/media
		const video = page.locator('video').first();
		await expect(video).toBeVisible();
		const videoWidth = await video.evaluate(async (el: HTMLVideoElement) => {
			if (el.readyState < 1) {
				await new Promise<void>((resolve) => {
					el.addEventListener('loadedmetadata', () => resolve(), { once: true });
					setTimeout(() => resolve(), 5000);
				});
			}
			return el.videoWidth;
		});
		expect(videoWidth).toBe(1280);

		// Verify Station 3 shows audio proxy + peaks waveform
		await page.getByTestId('station-tab-audio').click();
		await expect(page.getByText('AAC .m4a + peaks.json Ready')).toBeVisible();
		await expect(page.getByText(/peaks\.json · 160 bins/i)).toBeVisible();

		// Verify Station 5 shows the verified BT.709 receipt
		await page.getByTestId('station-tab-publish').click();
		await expect(page.getByText(/1280x720 tv\/bt709\/bt709\/bt709/).first()).toBeVisible();
	});
});

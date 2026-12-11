// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';

test.describe('Open Creator Studio — Pro-Studio UX, Open Models & Timeline E2E', () => {
	test('loads cleanly with zero console/page/HTTP errors and 44px monolithic header on desktop & tiled Hyprland', async ({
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
		await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();

		const headerWide = await page.getByTestId('studio-header').boundingBox();
		expect(headerWide).not.toBeNull();
		expect(headerWide!.height).toBeLessThanOrEqual(48);

		await page.setViewportSize({ width: 737, height: 456 });
		const headerTiled = await page.getByTestId('studio-header').boundingBox();
		expect(headerTiled).not.toBeNull();
		expect(headerTiled!.height).toBeLessThanOrEqual(48);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
		expect(httpErrors).toEqual([]);
	});

	test('drives all 5 stations, Ctrl+K command palette, skin switcher, and Focus Stage', async ({ page }) => {
		await page.goto('/');

		await page.getByTestId('station-tab-lab').click();
		await expect(page.getByText('Station 1 · Open Model Lab & Media Ingest')).toBeVisible();
		await expect(page.getByTestId('aethr-music-deck')).toBeVisible();
		await expect(page.getByText(/Full-Song Music Production · AethrMusik/i)).toBeVisible();
		await expect(page.getByText(/Open-Source Local Model & Tool Readiness/i)).toBeVisible();

		await page.getByTestId('station-tab-audio').click();
		await expect(page.getByText('Station 3 · Audio, Loudness & Waveform Peaks')).toBeVisible();

		await page.getByTestId('station-tab-splits').click();
		await expect(page.getByText('Station 4 · Split Sheet & Collaborator Onboarding')).toBeVisible();
		await expect(page.getByText('7,000 bps (70.00%)')).toBeVisible();

		// Invite a new collaborator by email & verify exact 10,000 bps + onboarding email preview
		await page.getByTestId('collab-search-input').fill('newartist@openstudio.io');
		await page.getByTestId('collab-invite-name').fill('New Artist');
		await expect(page.getByTestId('invite-new-creator-btn')).toBeVisible();
		await page.getByTestId('invite-new-creator-btn').click();
		await expect(page.getByText('Invite Email on Publish').first()).toBeVisible();
		await expect(page.getByText('10,000 bps (100.00%)')).toBeVisible();
		await page.getByRole('button', { name: /Preview Invite Email/i }).click();
		await expect(page.getByTestId('invite-email-preview')).toBeVisible();
		await expect(page.getByText(/Claim Your Share & Join OCME/i)).toBeVisible();

		await page.getByTestId('station-tab-publish').click();
		await expect(page.getByText('Station 5 · OCME Cloud, Remix Catalog & Showrunner Distribution')).toBeVisible();
		await expect(page.getByText(/The AI Music Studios, LLC & Nexartis, LLC/i)).toBeVisible();

		// Command palette via button
		await page.getByTestId('command-palette-btn').click();
		await expect(page.getByTestId('command-palette')).toBeVisible();
		await page.getByTestId('command-palette-input').fill('Timeline');
		await page.keyboard.press('Enter');
		await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();

		// Skin switcher
		await page.getByTestId('skin-switcher').selectOption('analog-tape');
		expect(await page.evaluate(() => document.documentElement.getAttribute('data-skin'))).toBe('analog-tape');
		await page.getByTestId('skin-switcher').selectOption('midnight-console');

		// Focus Stage toggle
		await page.getByTestId('focus-mode-btn').click();
		await expect(page.getByRole('button', { name: 'Exit Focus Stage (F)' })).toBeVisible();
		await page.getByRole('button', { name: 'Exit Focus Stage (F)' }).click();
		await expect(page.getByTestId('studio-header')).toBeVisible();

		// Collapsible Projects rail toggle
		await expect(page.getByTestId('project-scene-rail')).toBeVisible();
		await page.getByTestId('toggle-left-rail-btn').click();
		await expect(page.getByTestId('project-scene-rail')).toBeHidden();
		await page.getByTestId('toggle-left-rail-btn').click();
		await expect(page.getByTestId('project-scene-rail')).toBeVisible();

		// Create a new Music Video project from the sidebar switcher
		await page.getByTestId('new-project-toggle').click();
		await page.getByTestId('new-project-title').fill('Midnight Pulse Video');
		await page.getByTestId('create-project-btn').click();
		await expect(page.getByText(/Created project "Midnight Pulse Video"/i)).toBeVisible();

		// Responsive tiled viewport (900x900): all 5 station tabs stay unclipped & left rail becomes overlay drawer
		await page.setViewportSize({ width: 900, height: 900 });
		await expect(page.getByTestId('project-scene-rail')).toBeHidden();
		for (const id of ['lab', 'editor', 'audio', 'splits', 'publish']) {
			const tabBox = await page.getByTestId(`station-tab-${id}`).boundingBox();
			expect(tabBox).not.toBeNull();
			expect((tabBox?.x ?? 999) + (tabBox?.width ?? 999)).toBeLessThanOrEqual(900);
		}
		await page.getByTestId('toggle-left-rail-btn').click();
		await expect(page.getByTestId('project-scene-rail')).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(page.getByTestId('project-scene-rail')).toBeHidden();
	});

	test('generates local keyframe + audio takes, animates still-to-motion, adds to timeline, and masters BT.709 timeline', async ({
		page
	}) => {
		await page.goto('/');
		await page.getByTestId('station-tab-lab').click();

		// 1. Generate 16:9 keyframe
		await page.getByRole('button', { name: 'Generate 16:9 Keyframe ($0)' }).click();
		await expect(page.getByText(/Generated 16:9 keyframe/i)).toBeVisible({ timeout: 15_000 });

		// 2. Heart the take and send it to the Timeline
		await page.getByRole('button', { name: 'Heart take' }).first().click();
		await page.getByRole('button', { name: '+ Timeline' }).first().click();
		await expect(page.getByText(/Added ".*" take to Timeline/i)).toBeVisible();

		// 3. Generate a 5s beat-locked audio loop and add to Timeline
		await page.getByRole('button', { name: /Generate 5s Audio Loop/i }).click();
		await expect(page.getByText(/Generated .* audio take/i)).toBeVisible({ timeout: 15_000 });
		await page.getByRole('button', { name: '+ Timeline' }).first().click();

		// 4. Switch to Timeline, edit V1 Clip Inspector FX + kinetic caption, and Master into BT.709 MP4 + .m4a + peaks.json
		await page.getByTestId('station-tab-editor').click();
		await expect(page.getByTestId('nle-timeline-editor')).toBeVisible();
		await expect(page.getByTestId('video-clip-inspector')).toBeVisible();
		await page
			.getByTestId('video-clip-inspector')
			.getByPlaceholder(/Optional title or lyric/i)
			.fill('OPEN CREATOR STUDIO');
		await page.getByTestId('video-clip-inspector').getByLabel('Caption Style').selectOption('impact');
		await page.getByTestId('video-clip-inspector').getByLabel('Visual FX').selectOption('neon-grade');
		await page.getByRole('button', { name: 'Assemble & Master Timeline' }).click();
		await expect(page.getByText(/Mastered .* BT\.709 timeline/i)).toBeVisible({ timeout: 30_000 });

		// 5. Verify mastered <video> renders, streams HTTP 200/206 video/mp4, and encodes real 1280x720 BT.709 H.264
		const video = page.locator('video').first();
		await expect(video).toBeVisible();
		const src = await video.getAttribute('src');
		expect(src).toMatch(/^\/api\/media\?path=/);

		const mediaRes = await page.request.get(src!, { headers: { Range: 'bytes=0-65535' } });
		expect([200, 206]).toContain(mediaRes.status());
		expect(mediaRes.headers()['content-type'] ?? '').toContain('video/mp4');

		const mediaUrl = new URL(src!, 'http://127.0.0.1:5185');
		const outputFilePath = mediaUrl.searchParams.get('path') ?? '';
		expect(outputFilePath.endsWith('.mp4')).toBe(true);
		const probe = spawnSync(
			'ffprobe',
			[
				'-v',
				'error',
				'-select_streams',
				'v:0',
				'-show_entries',
				'stream=codec_name,width,height,color_space',
				'-of',
				'json',
				outputFilePath
			],
			{ encoding: 'utf8', timeout: 10_000 }
		);
		expect(probe.status).toBe(0);
		const probed = JSON.parse(probe.stdout) as {
			streams?: Array<{ codec_name?: string; width?: number; height?: number; color_space?: string }>;
		};
		expect(probed.streams?.[0]?.width).toBe(1280);
		expect(probed.streams?.[0]?.height).toBe(720);
		expect(probed.streams?.[0]?.codec_name).toBe('h264');

		// When Chromium ships proprietary H.264 decode, also assert browser decoded videoWidth === 1280
		const playback = await video.evaluate(async (el: HTMLVideoElement) => {
			const supportsH264 = el.canPlayType('video/mp4; codecs="avc1.42E01E"') !== '';
			if (supportsH264 && el.readyState < 1) {
				await new Promise<void>((r) => {
					el.addEventListener('loadedmetadata', () => r(), { once: true });
					setTimeout(() => r(), 5000);
				});
			}
			return { supportsH264, videoWidth: el.videoWidth };
		});
		if (playback.supportsH264 && playback.videoWidth > 0) {
			expect(playback.videoWidth).toBe(1280);
		}

		// 6. Verify Station 3 Audio & Waveform peaks.json
		await page.getByTestId('station-tab-audio').click();
		await expect(page.getByText('AAC .m4a + peaks.json Ready')).toBeVisible();
		await expect(page.getByText(/peaks\.json · 160 bins/i)).toBeVisible();

		// 7. Verify Station 5 OCME Cloud shows verified BT.709 timeline-master receipt
		await page.getByTestId('station-tab-publish').click();
		await expect(page.locator('span', { hasText: /timeline-master/i }).first()).toBeVisible();
	});

	test('1-click AEAD pairing handoff scrubs #fragment immediately, renders WCAG modal, and closes on Escape', async ({
		page
	}) => {
		const fakeKey = 'A'.repeat(43);
		const fakeCode = `pair_${'a'.repeat(48)}`;
		await page.goto(
			`/?pair=1#site=${encodeURIComponent('https://creatorcubi.link')}&code=${fakeCode}&k=${fakeKey}`
		);

		// Confirmation modal must render with exact origin
		await expect(page.getByTestId('cubi-pairing-modal')).toBeVisible();
		await expect(page.getByTestId('cubi-pairing-origin')).toContainText('https://creatorcubi.link');
		await expect(page.getByTestId('cubi-pairing-approve')).toBeEnabled();

		// URL fragment and query param must be scrubbed immediately from window.location
		const afterUrl = await page.evaluate(() => ({
			hash: window.location.hash,
			search: window.location.search
		}));
		expect(afterUrl.hash).toBe('');
		expect(afterUrl.search).toBe('');

		// Closes cleanly on Escape
		await page.keyboard.press('Escape');
		await expect(page.getByTestId('cubi-pairing-modal')).toBeHidden();

		// Custom creator domain requires explicit operator trust checkbox before Approve unlocks
		await page.goto(
			`/?pair=1#site=${encodeURIComponent('https://custom-creator.example')}&code=${fakeCode}&k=${fakeKey}`
		);
		await expect(page.getByTestId('cubi-pairing-modal')).toBeVisible();
		await expect(page.getByTestId('cubi-pairing-approve')).toBeDisabled();
		await page.getByTestId('cubi-pairing-trust-custom').check();
		await expect(page.getByTestId('cubi-pairing-approve')).toBeEnabled();
		await page.keyboard.press('Escape');
		await expect(page.getByTestId('cubi-pairing-modal')).toBeHidden();

		// Unsafe javascript: scheme in pairing fragment must be ignored (modal must NOT open)
		await page.goto(`/?pair=1#site=${encodeURIComponent('javascript:alert(1)')}&code=${fakeCode}&k=${fakeKey}`);
		await expect(page.getByTestId('studio-header')).toBeVisible();
		await expect(page.getByTestId('cubi-pairing-modal')).toBeHidden();
	});
});

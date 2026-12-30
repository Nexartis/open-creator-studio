// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

async function openStationViaPalette(page: Page, query: string) {
	await page.keyboard.press('Control+k');
	await expect(page.getByTestId('command-palette')).toBeVisible();
	await page.getByTestId('command-palette-input').fill(query);
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('command-palette')).toHaveCount(0);
}

test.describe('Human Creativity Studio — Blank Canvas Shell, Open Models & Timeline E2E', () => {
	test('loads Blank Canvas shell cleanly with zero console/page/HTTP errors on desktop & tiled viewports', async ({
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

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/');
		await expect(page).toHaveTitle(/Human Creativity Studio/);
		await expect(page.getByTestId('blank-canvas-workflow')).toBeVisible();
		await expect(page.getByRole('heading', { name: 'Human Creativity Studio', level: 1 })).toBeVisible();
		await expect(page.getByTestId('blank-canvas-headline')).toHaveText('Human Creativity Studio');
		await expect(page.getByTestId('blank-canvas-sidebar')).toBeVisible();
		await expect(page.getByTestId('top-assets-tray-btn')).toBeVisible();
		await expect(page.getByTestId('footer-connect-site-btn')).toBeVisible();

		// Tiled viewport: sidebar collapses cleanly to a Menu trigger
		await page.setViewportSize({ width: 737, height: 456 });
		await expect(page.getByTestId('blank-canvas-sidebar')).toBeHidden();
		await expect(page.getByRole('button', { name: 'Open sidebar' })).toBeVisible();

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
		expect(httpErrors).toEqual([]);
	});

	test('drives all 5 stations via Blank Canvas Tools & Command Palette, Assets tray, and Projects drawer', async ({
		page
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/');

		// Common Workflows visible immediately on startup; prompt box appears only when needed
		await expect(page.getByTestId('workflow-presets-grid')).toBeVisible();
		await expect(page.getByTestId('workflow-prompt-input')).toHaveCount(0);
		await page.getByTestId('open-custom-prompt-btn').click();
		await expect(page.getByTestId('workflow-prompt-input')).toBeVisible();
		await page.getByTestId('back-to-workflows-btn').click();
		await expect(page.getByTestId('workflow-presets-grid')).toBeVisible();

		await page.getByTestId('top-assets-tray-btn').click();
		await expect(page.getByTestId('blank-canvas-assets-tray')).toBeVisible();
		await page.getByRole('button', { name: 'Close Assets tray' }).click();
		await expect(page.getByTestId('blank-canvas-assets-tray')).toHaveCount(0);

		// Station 1: Open Model Lab (via Command Palette)
		await openStationViaPalette(page, 'Open Model Lab');
		await expect(page.getByText('Station 1 · Open Model Lab & Media Ingest')).toBeVisible();
		await expect(page.getByTestId('aethr-music-deck')).toBeVisible();
		await expect(page.getByTestId('cloud-video-panel')).toBeVisible();
		const deck = page.getByTestId('aethr-music-deck');
		await expect(deck.getByText('Song studio')).toBeVisible();
		const local = deck.getByRole('button', { name: /ACE-Music V1 Flash/ });
		await expect(local).toHaveAttribute('aria-pressed', 'true');
		await expect(deck.getByTestId('aethr-key-input')).toHaveCount(0);
		await deck.getByRole('button', { name: /Cloud.*AethrMusik/ }).click();
		await expect(deck.getByRole('button', { name: /Get AethrMusik Quote/ })).toBeVisible();
		await local.click();
		await expect(deck.getByRole('button', { name: /Get AethrMusik Quote/ })).toHaveCount(0);
		await expect(page.getByText(/Open-Source Local Model & Tool Readiness/i)).toBeVisible();

		// Station 3: Audio & Loudness
		await openStationViaPalette(page, 'Audio & Loudness');
		await expect(page.getByText('Station 3 · Audio, Loudness & Waveform Peaks')).toBeVisible();

		// Station 4: Splits & Rights
		await openStationViaPalette(page, 'Splits & Rights');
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

		// Station 5: OCME & Cubi Cloud
		await openStationViaPalette(page, 'OCME & Cubi Cloud');
		await expect(page.getByText('Station 5 · OCME Cloud, Remix Catalog & Showrunner Distribution')).toBeVisible();
		await expect(page.getByText(/The AI Music Studios, LLC & Nexartis, LLC/i)).toBeVisible();

		// Station 2: Timeline & Visuals
		await openStationViaPalette(page, 'Timeline & Visuals');
		await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();

		// Open Projects & Scenes drawer from sidebar Tools picker & create a new project
		await page.getByTestId('sidebar-manage-tools-btn').click();
		await page.getByTestId('sidebar-tools-picker').getByRole('button', { name: /Projects & Scenes/i }).click();
		await page.getByTestId('sidebar-tool-projects').click();
		await expect(page.getByTestId('project-scene-rail')).toBeVisible();
		await page.getByTestId('new-project-toggle').click();
		await page.getByTestId('new-project-title').fill('Midnight Pulse Video');
		await page.getByTestId('create-project-btn').click();
		await expect(page.getByText(/Created project "Midnight Pulse Video"/i)).toBeVisible();

		// Responsive tiled viewport (900x900): sidebar collapses to drawer
		await page.setViewportSize({ width: 900, height: 900 });
		await expect(page.getByTestId('blank-canvas-sidebar')).toBeHidden();
	});

	test('generates local keyframe + audio takes, adds to timeline, and masters BT.709 timeline', async ({
		page
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/?station=lab');
		await expect(page.getByText('Station 1 · Open Model Lab & Media Ingest')).toBeVisible();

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
		await openStationViaPalette(page, 'Timeline & Visuals');
		await expect(page.getByTestId('nle-timeline-editor')).toBeVisible();
		await expect(page.getByTestId('video-clip-inspector')).toBeVisible();
		// The server may have committed a change before the UI receives the new revision.
		// Delay acknowledgements so rendering has to wait for all the inspector edits.
		await page.route('**/api/timeline', async (route) => {
			if (route.request().method() !== 'PUT') return route.continue();
			const response = await route.fetch();
			await new Promise((resolve) => setTimeout(resolve, 180));
			await route.fulfill({ response });
		});
		await page
			.getByTestId('video-clip-inspector')
			.getByPlaceholder(/Optional title or lyric/i)
			.fill('HUMAN CREATIVITY STUDIO');
		await page.getByTestId('video-clip-inspector').getByLabel('Caption Style').selectOption('impact');
		await page.getByTestId('video-clip-inspector').getByLabel('Visual FX').selectOption('neon-grade');
		const defaultMeasurement = page.waitForResponse(
			(r) => new URL(r.url()).pathname === '/api/timeline' && r.request().method() === 'POST'
		);
		await page.getByRole('button', { name: 'Assemble & Master Timeline' }).click();
		const initial = await defaultMeasurement;
		expect(initial.request().postDataJSON().runMasterQc).toBe(true);
		const master = await initial.json();
		// Fail on the actual render or measurement before waiting for its success notification.
		expect(master.ok, String(master.error ?? initial.status())).toBe(true);
		expect(master.qc?.ok, JSON.stringify(master.qc?.issues)).toBe(true);
		expect(master.receipt?.qcPassed).toBe(true);
		await expect(page.getByText(/Mastered .* BT\.709 timeline/i)).toBeVisible({ timeout: 30_000 });
		// Drain delayed saves before later edits can race browser teardown.
		await page.unrouteAll({ behavior: 'wait' });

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
		// The default editor export measures the final encode. The sidecar must match that result.
		expect(master.receipt.outputPath).toBe(outputFilePath);
		expect(master.qc.loudness.targetLufs).toBe(-14);
		const sidecar = JSON.parse(readFileSync(outputFilePath.replace(/\.mp4$/, '.omarchy-media.json'), 'utf8'));
		expect(sidecar.technical).toMatchObject({
			integrated_lufs: master.qc.loudness.measured.inputI,
			true_peak_dbtp: master.qc.loudness.measured.inputTp
		});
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
		expect(probed.streams?.[0]?.color_space).toBe('bt709');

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
		if (playback.supportsH264) {
			expect(playback.videoWidth).toBe(1280);
		}

		// The local review belongs to this exact master. A private draft never sends a request.
		const review = page.getByTestId('render-cue-review');
		await review.locator('summary').click();
		await expect(review.getByRole('rowheader', { name: /image 1/i })).toBeVisible();
		await expect(review.getByRole('rowheader', { name: /music 1/i })).toBeVisible();
		await expect(review.getByText('No import record').first()).toBeVisible();
		const intendedUse = review.getByLabel('Intended use');
		await expect(intendedUse).toHaveValue('private');
		await intendedUse.selectOption('advertising');
		await expect(review.getByText('Advertising rights unresolved.')).toBeVisible();
		const worksheet = review.getByTestId('cue-rights');
		await worksheet.locator('summary').click();
		await worksheet.getByLabel('Client code').fill('LOCAL-01');
		await worksheet.getByLabel('Placement').fill('CH01 spot');
		await worksheet.getByLabel('Territory', { exact: true }).fill('US');
		await worksheet.getByLabel('Start date').fill('2098-01-01');
		await worksheet.getByLabel('End date').fill('2098-02-01');
		await expect(worksheet.getByLabel('Permission reference')).toHaveCount(3);
		for (const right of [/Picture/i, /Recording/i]) {
			const entry = worksheet.getByRole('group', { name: right });
			await entry.getByLabel('Permission reference').fill('DEMO');
			await entry.getByLabel('Credit').fill('Example');
			await entry.getByLabel('Permission through').fill('2098-02-01');
		}
		await expect(worksheet.getByText(/Next check .* Composition/)).toBeVisible();
		const composition = worksheet.getByRole('group', { name: /Composition/i });
		await composition.getByLabel('Permission reference').fill('COMPOSITION');
		await composition.getByLabel('Credit').fill('Example');
		await composition.getByLabel('Permission through').fill('2098-01-31');
		await expect(composition.getByText(/before the last day/)).toBeVisible();
		await composition.getByLabel('No expiry').check();
		const checked = worksheet.getByLabel(/I checked this cut/);
		await checked.check();
		await expect(worksheet.getByText(/complete for independent review/)).toBeVisible();
		await composition.getByLabel('Credit').fill('Revised');
		await expect(checked).not.toBeChecked();
		await checked.check();
		const recording = worksheet.getByRole('group', { name: /Recording/i });
		await recording.getByLabel('Withdrawn').check();
		await expect(checked).not.toBeChecked();
		await expect(worksheet.getByText(/complete for independent review/)).toHaveCount(0);
		await expect(recording.getByLabel('Credit')).toBeDisabled();
		await recording.getByLabel('Withdrawn').uncheck();
		await expect(recording.getByLabel('Credit')).toHaveValue('');
		await expect(recording.getByLabel('Permission through')).toHaveValue('');
		await expect(recording.getByLabel('Permission reference')).toHaveValue('');
		await worksheet.getByLabel('Territory', { exact: true }).fill('CA');
		await expect(worksheet.getByText(/Use changed/)).toBeVisible();
		await expect(worksheet.getByLabel('Permission reference').first()).toHaveValue('');
		await review.getByRole('button', { name: 'Draft permission request' }).click();
		await expect(review.getByText('Local draft · Nothing sent')).toBeVisible();
		await review.getByRole('button', { name: 'Keep private' }).click();
		await expect(intendedUse).toHaveValue('private');
		await expect(review.locator('blockquote')).toHaveCount(0);
		await expect(worksheet).toHaveCount(0);
		await intendedUse.selectOption('advertising');
		await expect(worksheet.getByLabel('Client code')).toHaveValue('');
		await intendedUse.selectOption('private');

		// 6. Verify Station 3 Audio & Waveform peaks.json
		await openStationViaPalette(page, 'Audio & Loudness');
		await expect(page.getByText('AAC .m4a + peaks.json Ready')).toBeVisible();
		await expect(page.getByText(/peaks\.json · 160 bins/i)).toBeVisible();

		// 7. Verify Station 5 OCME Cloud shows verified BT.709 timeline-master receipt
		await openStationViaPalette(page, 'OCME & Cubi Cloud');
		await expect(page.locator('span', { hasText: /timeline-master/i }).first()).toBeVisible();

		await openStationViaPalette(page, 'Timeline & Visuals');
		await expect(review).toBeVisible();
		const caption = page.getByTestId('video-clip-inspector').getByPlaceholder(/Optional title or lyric/i);
		await caption.fill('A new cut');
		await caption.blur();
		await expect(review).toHaveCount(0);

		// Explicit CH01 mastering measures the new export. The download carries only technical fields.
		const duration = page.getByTestId('video-clip-inspector').getByLabel('Duration (s)');
		await duration.fill('6');
		await duration.blur();
		await page.getByLabel('Master loudness target').selectOption('-16');
		const measured = page.waitForResponse(
			(r) => new URL(r.url()).pathname === '/api/timeline' && r.request().method() === 'POST'
		);
		await page.getByRole('button', { name: 'Assemble & Master Timeline' }).click();
		const response = await measured;
		expect(response.request().postDataJSON().runMasterQc).toBe(true);
		const exported = await response.json();
		expect(exported.ok).toBe(true);
		expect(exported.qc.loudness).toMatchObject({ targetLufs: -16, targetTruePeak: -1.5 });
		const file = exported.cueSheet.measurement;
		expect(file?.master).toMatchObject({ durationMs: 6000, sha256: exported.receipt.sha256 });
		expect(file.integratedLufs).toEqual(exported.qc.loudness.measured.inputI);
		expect(file.truePeakDbtp).toEqual(exported.qc.loudness.measured.inputTp);
		await review.locator(':scope > summary').click();
		await intendedUse.selectOption('advertising');
		const checks = review.getByTestId('sponsor-check');
		await checks.locator('summary').click();
		await checks.getByLabel('CH01 placement').selectOption('close');
		await expect(checks.getByText(/needs exactly 15/)).toBeVisible();
		await checks.getByLabel('CH01 placement').selectOption('open');
		await expect(checks.getByText(/needs exactly/)).toHaveCount(0);
		const heard = checks.getByLabel(/I heard/);
		await heard.check();
		await checks.getByLabel('CH01 placement').selectOption('wish');
		await expect(heard).not.toBeChecked();
		const download = page.waitForEvent('download');
		await checks.getByRole('button', { name: 'Save measurements' }).click();
		const saved = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
		expect(saved).toEqual(file);
		expect(Object.keys(saved).sort()).toEqual(['integratedLufs', 'master', 'schema', 'truePeakDbtp']);
		expect(Object.keys(saved.master).sort()).toEqual([
			'durationMs',
			'height',
			'sha256',
			'sizeBytes',
			'width'
		]);
	});

	test('1-click AEAD pairing handoff scrubs #fragment immediately, renders WCAG modal, and closes on Escape', async ({
		page
	}) => {
		const fakeKey = 'A'.repeat(43);
		const fakeCode = `pair_${'a'.repeat(48)}`;
		await page.goto(
			`/?pair=1#site=${encodeURIComponent('https://creatorcubi.link')}&code=${fakeCode}&k=${fakeKey}`
		);

		// Confirmation modal must render with exact origin (fallback after fake code cannot auto-exchange)
		await expect(page.getByTestId('cubi-pairing-modal')).toBeVisible({ timeout: 15_000 });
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
		await expect(page.getByTestId('cubi-pairing-modal')).toBeVisible({ timeout: 15_000 });
		await expect(page.getByTestId('cubi-pairing-approve')).toBeDisabled();
		await page.getByTestId('cubi-pairing-trust-custom').check();
		await expect(page.getByTestId('cubi-pairing-approve')).toBeEnabled();
		await page.keyboard.press('Escape');
		await expect(page.getByTestId('cubi-pairing-modal')).toBeHidden();

		// Unsafe javascript: scheme in pairing fragment must be ignored (modal must NOT open)
		await page.goto(`/?pair=1#site=${encodeURIComponent('javascript:alert(1)')}&code=${fakeCode}&k=${fakeKey}`);
		await expect(page.getByTestId('blank-canvas-workflow')).toBeVisible();
		await expect(page.getByTestId('cubi-pairing-modal')).toBeHidden();
	});
});

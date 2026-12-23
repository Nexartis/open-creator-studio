// SPDX-License-Identifier: MIT
import { test, expect, type Page } from '@playwright/test';

test.beforeEach(async ({ page }) => {
	test.skip(!!process.env.OPEN_CREATOR_E2E_URL, 'Only exercise the disposable sandbox');
	await page.goto('/');
	expect(await page.evaluate(async () => (await (await fetch('/api/cloud-clips')).json()).sandbox)).toBe(
		true
	);
});

test('sandbox rejects credential writes and bootstrap exposes the same simulated catalog', async ({
	page
}) => {
	const result = await page.evaluate(async () => {
		const response = await fetch('/api/cloud-clips', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'save_key', revision: 0, key: 'fake-canary' })
		});
		const overview = await (await fetch('/api/cloud-clips')).json();
		const bootstrap = await (await fetch('/api/projects')).json();
		return {
			code: response.status,
			body: await response.text(),
			models: overview.models,
			bootstrap: bootstrap.generationModels ?? bootstrap.data?.generationModels
		};
	});
	expect(result.code).toBe(403);
	expect(result.body).not.toContain('fake-canary');
	expect(result.models).toEqual(result.bootstrap);
	expect(result.models).toContainEqual(expect.objectContaining({ provider: 'vivix', status: 'simulation' }));
});

async function openLab(page: Page) {
	await page.keyboard.press('Control+k');
	await page.getByTestId('command-palette-input').fill('Open Model Lab');
	await page.keyboard.press('Enter');
}

async function previewSample(page: Page, label: RegExp) {
	const panel = page.getByTestId('cloud-video-panel');
	const row = panel.locator('div.border-t').filter({ hasText: label }).first();
	await expect(row).toContainText('Saved to Assets', { timeout: 25000 });
	await row.getByRole('button', { name: 'View in Assets' }).click();
	const video = page.getByTestId('blank-canvas-assets-tray').locator('article.ring-2 video');
	await expect(video).toBeVisible();
	await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration)).toBeCloseTo(5, 0);
	await video.evaluate(async (v: HTMLVideoElement) => {
		await v.play();
	});
	await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
}

test('fal requires deliberate selection and a named attachment on both surfaces, then saves a sample', async ({
	page
}) => {
	const asset = await page.evaluate(async () => {
		const form = new FormData();
		const canvas = document.createElement('canvas');
		const image = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!)));
		form.append('file', image, 'approved-frame.png');
		const upload = await fetch('/api/assets', { method: 'POST', body: form });
		return (await upload.json()).asset;
	});
	await page.reload();
	const panel = page.getByTestId('cloud-video-panel');
	const prompt = page.getByTestId('workflow-prompt-input');
	await page.getByTestId('preset-generate-new-media').click();
	await expect(panel).toHaveCount(0);
	await prompt.fill('Slow camera move');
	await page.getByRole('button', { name: 'Cloud video', exact: true }).click();
	await expect(panel.getByText(/Vivix W1.2/)).toBeVisible();
	await expect(panel.locator('input[type=password]')).toHaveCount(0);
	await panel.getByRole('button', { name: 'Enable fal demo' }).click();
	const select = panel.getByLabel('Start image');
	await panel.getByRole('combobox', { name: 'Model', exact: true }).selectOption('fal-kling-o3-std');
	await expect(select).toHaveValue('');
	await expect(panel.getByTestId('cloud-video-generate-btn')).toBeDisabled();
	await select.selectOption(asset.id);
	await panel.getByTestId('cloud-video-generate-btn').click();
	const dialog = page.getByRole('dialog', { name: 'Review cloud generation' });
	await expect(dialog).toContainText('approved-frame.png');
	await expect(dialog).toContainText('Slow camera move');
	const price = await dialog.getByText(/Simulate · est/).innerText();
	await dialog.getByText('Back to draft').click();
	await expect(prompt).toHaveValue('Slow camera move');
	await openLab(page);
	await panel.getByRole('combobox', { name: 'Model', exact: true }).selectOption('fal-kling-o3-std');
	await expect(select).toHaveValue('');
	await select.selectOption(asset.id);
	await panel.getByLabel('Motion prompt').fill('Slow camera move');
	await panel.getByTestId('cloud-video-generate-btn').click();
	await expect(dialog.getByText(/Simulate · est/)).toHaveText(price);
	await dialog.getByText(/Simulate · est/).click();
	await previewSample(page, /Demo/);
});

test('Vivix prompt-only simulation through both composers, review, worker and local playback', async ({
	page
}) => {
	test.setTimeout(80000);
	const submissions: Record<string, unknown>[] = [];
	page.on('request', (req) => {
		if (
			req.url().endsWith('/api/cloud-clips') &&
			req.method() === 'POST' &&
			req.postDataJSON().action === 'submit'
		)
			submissions.push(req.postDataJSON().draft);
	});
	const panel = page.getByTestId('cloud-video-panel');
	await page.getByTestId('preset-generate-new-media').click();
	await page.getByTestId('workflow-prompt-input').fill('A lighthouse at sunset');
	await page.getByRole('button', { name: 'Cloud video', exact: true }).click();
	const admin = panel.getByRole('button', { name: 'Media providers' });
	await expect(admin).toBeVisible();
	await expect(panel.getByText(/estimated ·/).first()).toBeVisible();
	if ((await admin.getAttribute('aria-expanded')) === 'false') await admin.click();
	await panel.getByRole('button', { name: 'Check Vivix demo access' }).click();
	await expect(panel).toContainText('100 demo W credits');
	await panel.getByRole('combobox', { name: 'Model', exact: true }).selectOption('vivix/w1.2/text-to-video');
	for (const inline of [true, false]) {
		if (!inline) {
			await page.reload();
			await expect(page.getByRole('button', { name: /Vivix W1.2.*Ready in Assets/ })).toBeVisible();
			await openLab(page);
			await panel.getByLabel('Motion prompt').fill('A lighthouse at sunset');
			await panel
				.getByRole('combobox', { name: 'Model', exact: true })
				.selectOption('vivix/w1.2/text-to-video');
			await panel.getByLabel('Resolution').selectOption('1080p');
		}
		await expect(panel.getByLabel('Start image')).toHaveCount(0);
		await panel.getByTestId('cloud-video-generate-btn').click();
		const dialog = page.getByRole('dialog', { name: 'Review cloud generation' });
		await expect(dialog).toContainText('Vivix W1.2');
		await expect(dialog).toContainText('No charges');
		await expect(dialog).toContainText(inline ? '8.333 demo W' : '16.667 demo W');
		await expect(dialog).toContainText(inline ? '$0.025' : '$0.05');
		await expect(dialog).not.toContainText('fal.ai');
		expect(submissions).toHaveLength(inline ? 0 : 1);
		await dialog.getByText(/Simulate · est/).click();
		await previewSample(page, inline ? /Vivix.*\$0\.025/ : /Vivix.*\$0\.05/);
	}
	expect(submissions).toHaveLength(2);
	for (const draft of submissions) {
		expect(draft).toMatchObject({
			modelId: 'vivix/w1.2/text-to-video',
			durationSeconds: 5,
			prompt: 'A lighthouse at sunset'
		});
		expect(draft).not.toHaveProperty('startAssetId');
	}
});

test('fal pricing check requires a click and sends only the saved connection revision', async ({ page }) => {
	const requests: unknown[] = [];
	await page.route('**/api/cloud-clips*', async (route) => {
		if (route.request().method() === 'POST') {
			requests.push(route.request().postDataJSON());
			return route.fulfill({ json: { ok: true, revision: 3, checkedAt: Date.now() } });
		}
		const overview = await (await route.fetch()).json();
		overview.sandbox = false;
		overview.vivix = null;
		overview.key = { enabled: true, configured: true, source: 'vault', revision: 3 };
		overview.connections = { fal: { configured: true }, vivix: { configured: false } };
		return route.fulfill({ json: overview });
	});
	await page.getByTestId('preset-generate-new-media').click();
	await page.getByRole('button', { name: 'Cloud video', exact: true }).click();
	const panel = page.getByTestId('cloud-video-panel');
	await expect(panel.getByRole('combobox', { name: 'Model', exact: true })).toBeVisible();
	await panel.getByRole('button', { name: 'Media providers', exact: true }).click();
	await expect(panel.getByText(/Access unverified/)).toBeVisible();
	expect(requests).toEqual([]);
	await panel.getByRole('button', { name: 'Check fal access' }).click();
	await expect(panel.getByText(/Pricing access verified/)).toBeVisible();
	// The successful access check refreshes the overview. Drain its mock before closing the context.
	await page.unrouteAll({ behavior: 'wait' });
	expect(requests).toEqual([{ action: 'check_fal', revision: 3 }]);
});

// SPDX-License-Identifier: MIT
import { expect, test, type Page } from '@playwright/test';

test.beforeEach(async () => {
	test.skip(!!process.env.OPEN_CREATOR_E2E_URL, 'Disposable Studio only');
});

test('composer explains warm-up and keeps the requested engine on failure', async ({ page }) => {
	await page.goto('/?station=editor');
	let ready = true;
	await page.route('**/api/toolbox', (route) => {
		if (route.request().method() === 'GET') {
			return route.fulfill({
				json: {
					ok: true,
					capabilities: [
						{ id: 'acemusic-flash', ready, serviceState: 'warming' },
						{ id: 'acestep', ready: true }
					]
				}
			});
		}
		ready = false;
		return route.fulfill({ status: 503, json: { ok: false, error: 'private_error_detail' } });
	});
	await page.getByTestId('editor-companion').getByRole('button', { name: 'Create song' }).click();
	const dialog = page.getByTestId('song-composer');
	await expect(dialog.getByText(/will warm up/)).toBeVisible();
	await dialog.getByLabel('Song prompt').fill('Sunrise in the harbor');
	await dialog.getByRole('button', { name: 'With vocals' }).click();
	await expect(dialog.getByText(/Add lyrics for vocals/)).toBeVisible();
	await dialog.getByLabel('Lyrics').fill('Let the lights in');
	const generate = dialog.getByRole('button', { name: 'Generate song' });
	await generate.click();
	await expect(dialog.getByRole('alert')).toContainText('Could not confirm');
	await expect(dialog.getByText('Setup needed')).toBeVisible();
	await expect(dialog.getByLabel('Local song model').locator('option:checked')).toContainText(
		'ACE-Music V1 Flash'
	);
	await expect(generate).toBeDisabled();
	await expect(dialog).not.toContainText('private_error_detail');
});

async function openCloud(page: Page) {
	await page.goto('/?station=lab');
	const deck = page.getByTestId('aethr-music-deck');
	await deck.getByRole('button', { name: /Cloud.*AethrMusik/ }).click();
	await deck.getByLabel(/Song Style/).fill('Original arrangement');
	return {
		deck,
		quote: deck.getByRole('button', { name: /Get AethrMusik Quote/ }),
		approve: deck.getByRole('button', { name: /Approve & Generate/ })
	};
}

test('cloud approval needs a price, clears on key changes and cannot be replayed after a timeout', async ({
	page
}) => {
	let quotes = 0;
	const approvals: unknown[] = [];
	await page.route('**/api/aethr', (route) => {
		if (route.request().method() === 'GET')
			return route.fulfill({ json: { ok: true, configured: true, store: 'test' } });
		const body = route.request().postDataJSON();
		if (body.action === 'quote') {
			quotes++;
			return route.fulfill({
				json: {
					ok: true,
					quote: { id: `quote-${quotes}`, credits: quotes === 1 ? null : '2', raw: 'hidden_provider_detail' }
				}
			});
		}
		approvals.push(body);
		return route.abort('timedout');
	});
	const { deck, quote, approve } = await openCloud(page);
	await quote.click();
	await expect(deck.getByRole('alert')).toContainText('Could not verify');
	await expect(approve).toHaveCount(0);
	await quote.click();
	await expect(approve).toContainText('2 cr');
	await expect(deck).not.toContainText('hidden_provider_detail');
	await deck.getByRole('button', { name: 'Update Key' }).click();
	await expect(approve).toHaveCount(0);
	await expect(quote).toBeDisabled();
	await deck.getByTestId('aethr-key-input').fill('test-only');
	await deck.getByRole('button', { name: 'Hide Key' }).click();
	await expect(approve).toHaveCount(0);
	await quote.click();
	await approve.click();
	await expect(deck.getByRole('alert')).toContainText('Submission unconfirmed');
	await expect(approve).toHaveCount(0);
	expect(approvals).toEqual([{ action: 'generate', quoteId: 'quote-3' }]);
});

test('cloud checks retain the approved destination and lyrics stay in the source scene', async ({ page }) => {
	const checks: unknown[] = [];
	await page.route('**/api/aethr', (route) => {
		if (route.request().method() === 'GET')
			return route.fulfill({ json: { ok: true, configured: true, store: 'test' } });
		const body = route.request().postDataJSON();
		if (body.action === 'quote')
			return route.fulfill({ json: { ok: true, quote: { quote_id: 'fixture', credits: 2 } } });
		if (body.action === 'generate') return route.fulfill({ json: { ok: true, jobId: 'fixture-job' } });
		checks.push(body);
		return route.fulfill({ json: { ok: true, status: 'failed' } });
	});
	const { deck, quote, approve } = await openCloud(page);
	const lyrics = deck.getByLabel(/Full Song Lyrics/);
	await lyrics.fill('Only for this scene');
	await quote.click();
	await approve.click();
	const check = deck.getByRole('button', { name: /Check & Download/ });
	await expect(check).toBeVisible();
	// Leaving Model Lab unmounts the panel while the paid job is still running.
	await page.keyboard.press('Control+k');
	await page.getByTestId('command-palette-input').fill('Timeline & Visuals');
	await page.keyboard.press('Enter');
	await expect(deck).toHaveCount(0);
	await page.keyboard.press('Control+k');
	await page.getByTestId('command-palette-input').fill('Open Model Lab');
	await page.keyboard.press('Enter');
	await deck.getByRole('button', { name: /Cloud.*AethrMusik/ }).click();
	await expect(check).toBeVisible();
	await lyrics.fill('Only for this scene');
	await page.keyboard.press('Control+k');
	await page.getByTestId('command-palette-input').fill('Action Sports Reel');
	await page.keyboard.press('Enter');
	await expect(lyrics).toHaveValue('');
	await expect(deck.getByLabel(/Song Style/)).not.toHaveValue('Original arrangement');
	await check.click();
	await expect(deck.getByRole('alert')).toContainText('ended without a take');
	await expect(quote).toBeEnabled();
	expect(checks).toEqual([
		{
			action: 'poll_ingest',
			jobId: 'fixture-job',
			projectId: 'proj-creator-launch',
			sceneId: 'sc-01-music-video',
			prompt: 'Original arrangement'
		}
	]);
});

test('a missing preview cannot be added to A1', async ({ page }) => {
	await page.goto('/?station=editor');
	await page.route('**/api/toolbox', (route) => {
		if (route.request().method() === 'GET')
			return route.fulfill({ json: { ok: true, capabilities: [{ id: 'acemusic-flash', ready: true }] } });
		const { projectId, sceneId, caption } = route.request().postDataJSON();
		return route.fulfill({
			json: {
				ok: true,
				asset: {
					projectId,
					sceneId,
					id: 'missing-audio',
					kind: 'audio',
					engine: 'acemusic-v1-flash',
					prompt: caption,
					outputPath: '/missing-audio.wav',
					durationSeconds: 30,
					meta: {},
					createdAt: new Date().toISOString()
				}
			}
		});
	});
	await page.route('**/api/media?path=%2Fmissing-audio.wav', (route) =>
		route.fulfill({ status: 404, body: '' })
	);
	await page.getByTestId('editor-companion').getByRole('button', { name: 'Create song' }).click();
	const dialog = page.getByTestId('song-composer');
	await dialog.getByLabel('Song prompt').fill('Wide electric piano chords');
	await dialog.getByRole('button', { name: 'Generate song' }).click();
	await expect(dialog.getByRole('alert')).toContainText('Could not play this take');
	await expect(dialog.getByRole('button', { name: /Add to A1/ })).toBeDisabled();
	await expect(dialog.getByRole('button', { name: 'Retry preview' })).toBeVisible();
});

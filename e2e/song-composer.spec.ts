// SPDX-License-Identifier: MIT
import { expect, test, type Route } from '@playwright/test';

function previewAudio(route: Route) {
	const wav = Buffer.alloc(44 + 8 * 16000);
	wav.write('RIFF');
	wav.writeUInt32LE(wav.length - 8, 4);
	wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(8000, 24);
	wav.writeUInt32LE(16000, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write('data', 36);
	wav.writeUInt32LE(wav.length - 44, 40);
	// Use the same byte range contract as /api/media so the browser can seek into the take.
	const range = route
		.request()
		.headers()
		.range?.match(/^bytes=(\d+)-(\d*)$/);
	const start = Number(range?.[1] || 0);
	const end = Math.min(Number(range?.[2] || wav.length - 1), wav.length - 1);
	return route.fulfill({
		status: range ? 206 : 200,
		headers: {
			'accept-ranges': 'bytes',
			...(range ? { 'content-range': `bytes ${start}-${end}/${wav.length}` } : {})
		},
		body: wav.subarray(start, end + 1),
		contentType: 'audio/wav'
	});
}

test.beforeEach(async ({ page }) => {
	test.skip(!!process.env.OPEN_CREATOR_E2E_URL, 'Isolated Studio runtime only');
	await page.goto('/?station=editor');
	await expect(page.getByTestId('editor-companion')).toBeVisible();
});

test('song composer blocks unready models and rejects a take from another cut', async ({ page }) => {
	let ready = false;
	const posts: unknown[] = [];
	await page.route('**/api/toolbox', (route) => {
		if (route.request().method() === 'GET') {
			return route.fulfill({ json: { ok: true, capabilities: [{ id: 'acestep', ready }] } });
		}
		const req = route.request().postDataJSON();
		posts.push(req);
		return route.fulfill({
			json: {
				ok: true,
				asset: {
					id: 'wrong',
					projectId: 'not-this-cut',
					sceneId: req.sceneId,
					kind: 'audio',
					outputPath: '/invalid.wav',
					prompt: 'wrong cut',
					engine: 'acestep-1.5-turbo',
					durationSeconds: 10
				}
			}
		});
	});
	await page.getByTestId('editor-companion').getByRole('button', { name: 'Create song' }).click();
	const dialog = page.getByRole('dialog', { name: 'Create song' });
	await expect(dialog.getByRole('link', { name: /setup guide/ })).toBeVisible();
	const submit = dialog.getByRole('button', { name: 'Generate song' });
	await expect(submit).toBeDisabled();
	ready = true;
	await dialog.getByRole('button', { name: 'Recheck' }).click();
	await expect(dialog.getByLabel('Local song model').locator('option:checked')).toContainText('ACE-Step 1.5');
	await dialog.getByLabel('Song prompt').fill('Piano nocturne');
	await submit.click();
	await expect(dialog.getByRole('alert')).toContainText('Could not confirm');
	await expect(dialog.locator('audio')).toHaveCount(0);
	expect(posts).toEqual([
		expect.objectContaining({ action: 'acestep', lyrics: '', caption: 'Piano nocturne' })
	]);
});

test('local vocal take is previewed before explicit insertion on the music bus', async ({ page }) => {
	const posts: unknown[] = [];
	const saves: unknown[] = [];
	const paid: string[] = [];
	page.on('request', (req) => {
		if (req.method() === 'POST' && /\/api\/(aethr|cloud-clips|local\/agent-os\/chat)/.test(req.url()))
			paid.push(req.url());
	});
	await page.route('**/api/toolbox', (route) => {
		if (route.request().method() === 'GET')
			return route.fulfill({
				json: {
					ok: true,
					capabilities: [
						{ id: 'acemusic-flash', ready: true },
						{ id: 'acestep', ready: true }
					]
				}
			});
		const req = route.request().postDataJSON();
		posts.push(req);
		return route.fulfill({
			json: {
				ok: true,
				asset: {
					id: 'song1',
					projectId: req.projectId,
					sceneId: req.sceneId,
					kind: 'audio',
					engine: 'acemusic-v1-flash',
					outputPath: '/song1.wav',
					prompt: req.caption,
					durationSeconds: 45,
					meta: {},
					createdAt: new Date().toISOString()
				}
			}
		});
	});
	await page.route('**/api/media?path=%2Fsong1.wav', previewAudio);
	await page.route('**/api/timeline', (route) => {
		if (route.request().method() !== 'PUT') return route.continue();
		const { timeline } = route.request().postDataJSON();
		saves.push(timeline);
		return route.fulfill({ json: { ok: true, timeline: { ...timeline, revision: timeline.revision + 1 } } });
	});
	await page.getByTestId('editor-companion').getByRole('button', { name: 'Create song' }).click();
	const dialog = page.getByRole('dialog', { name: 'Create song' });
	await dialog.getByRole('button', { name: 'With vocals' }).click();
	await dialog.getByLabel('Song prompt').fill('Late train');
	await dialog.getByLabel('Length (seconds)').fill('45');
	const submit = dialog.getByRole('button', { name: 'Generate song' });
	await expect(submit).toBeDisabled();
	await dialog.getByLabel('Lyrics').fill('[Verse]\nHere we go');
	await submit.click();
	await expect(dialog.locator('audio')).toHaveAttribute('src', '/api/media?path=%2Fsong1.wav');
	await expect
		.poll(() => dialog.locator('audio').evaluate((audio) => (audio as HTMLAudioElement).readyState))
		.toBeGreaterThan(0);
	expect(posts).toEqual([
		expect.objectContaining({
			action: 'acemusic',
			projectId: 'proj-creator-launch',
			caption: 'Late train',
			lyrics: '[Verse]\nHere we go',
			durationSeconds: 45
		})
	]);
	expect(saves).toHaveLength(0);
	await dialog.getByRole('button', { name: /Add to A1/ }).click();
	await expect(dialog).not.toBeVisible();
	await expect.poll(() => saves.length).toBe(1);
	expect(saves[0]).toMatchObject({
		projectId: 'proj-creator-launch',
		audioClips: expect.arrayContaining([
			expect.objectContaining({ bus: 'music', sourcePath: '/song1.wav', durationSeconds: 45 })
		])
	});
	const workbench = page.getByTestId('nle-timeline-editor');
	await expect(workbench.getByText('Audio preview', { exact: true })).toBeVisible();
	await workbench.getByRole('button', { name: 'Play', exact: true }).click();
	const track = workbench.getByTestId('live-audio-clip');
	await expect.poll(() => track.evaluate((el) => (el as HTMLAudioElement).currentTime)).toBeGreaterThan(0.15);
	await workbench.getByRole('button', { name: 'Pause', exact: true }).click();
	await expect(track).toHaveCount(0);
	expect(paid).toEqual([]);
});

test('a local /song brief fills the composer and never goes to the connected chat model', async ({
	page
}) => {
	const posts: string[] = [];
	page.on('request', (req) => {
		if (req.method() === 'POST' && /\/api\/(toolbox|aethr|local\/agent-os\/chat)/.test(req.url()))
			posts.push(req.url());
	});
	const input = page.getByRole('textbox', { name: 'Ask Collab' });
	await input.fill('/song A hazy synthwave instrumental at sunrise');
	await input.press('Enter');
	const dialog = page.getByRole('dialog', { name: 'Create song' });
	await expect(dialog.getByLabel('Song prompt')).toHaveValue('A hazy synthwave instrumental at sunrise');
	await page.keyboard.press('Escape');
	await page.getByTestId('editor-companion').getByRole('button', { name: 'Create song' }).click();
	await expect(dialog.getByLabel('Song prompt')).toHaveValue('A hazy synthwave instrumental at sunrise');
	expect(posts).toEqual([]);
});

test('an edited cut stops using the old master and plays only unmuted clips from trim', async ({ page }) => {
	const faults: string[] = [];
	page.on('pageerror', (err) => faults.push(err.message));
	await page.route('**/api/timeline?projectId=*', async (route) => {
		const data = await (await route.fetch()).json();
		const clip = {
			id: 'song-trim',
			bus: 'music',
			label: 'Trimmed music',
			sourcePath: '/preview.wav',
			startSeconds: 0,
			durationSeconds: 4,
			trimStartSeconds: 1.5,
			muted: false,
			gainDb: 0
		};
		data.timeline = {
			...data.timeline,
			lastMasterPath: '/old.wav',
			audioClips: [clip, { ...clip, id: 'quiet', muted: true }]
		};
		if (data.data) data.data.timeline = data.timeline;
		await route.fulfill({ json: data });
	});
	await page.route('**/api/media?path=*wav', previewAudio);
	let saved: unknown;
	await page.route('**/api/timeline', async (route) => {
		const { timeline } = route.request().postDataJSON();
		saved = timeline;
		await route.fulfill({ json: { ok: true, timeline: { ...timeline, revision: timeline.revision + 1 } } });
	});
	await page.reload();
	const workbench = page.getByTestId('nle-timeline-editor');
	await expect(workbench.getByText(/MASTER MONITOR/)).toBeVisible();
	await workbench.getByLabel('Output frame rate').selectOption('60');
	await expect.poll(() => saved).toMatchObject({ lastMasterPath: null });
	await expect(workbench.getByText(/MASTER MONITOR/)).toHaveCount(0);
	await workbench.getByRole('button', { name: 'Play', exact: true }).click();
	const track = workbench.getByTestId('live-audio-clip');
	await expect(track).toHaveCount(1);
	await expect.poll(() => track.evaluate((el) => (el as HTMLAudioElement).currentTime)).toBeGreaterThan(1.6);
	await workbench.getByRole('button', { name: 'Pause', exact: true }).click();
	await expect(track).toHaveCount(0);
	expect(faults).toEqual([]);
});

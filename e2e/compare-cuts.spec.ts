// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

test('compare across projects with one audio source and a shared playhead without changing a cut', async ({
	page
}, testInfo) => {
	test.skip(!!process.env.OPEN_CREATOR_E2E_URL, 'Disposable Studio only');
	const file = testInfo.outputPath('clip.webm');
	execFileSync('ffmpeg', [
		'-loglevel',
		'error',
		'-f',
		'lavfi',
		'-i',
		'testsrc2=size=180x100:rate=12',
		'-f',
		'lavfi',
		'-i',
		'sine=frequency=260',
		'-t',
		'4',
		'-c:v',
		'libvpx-vp9',
		'-deadline',
		'realtime',
		'-c:a',
		'libopus',
		'-f',
		'webm',
		file
	]);
	const sample = readFileSync(file);
	await page.route('**/api/projects', async (route) => {
		const r = await route.fetch();
		const j = await r.json();
		const baseline = j.projects.find((p: { id: string }) => p.id === 'proj-creator-launch');
		j.projects.push({ ...baseline, id: 'compare-alt', title: 'Alternative' });
		j.receipts = [baseline.id, 'compare-alt'].map((projectId, i) => ({
			projectId,
			id: 'pair-' + i,
			kind: 'timeline-master',
			status: 'completed',
			durationSeconds: 4,
			sha256: '0'.repeat(64),
			createdAt: new Date().toISOString(),
			outputPath: '/fixture/compare-' + i + '.webm',
			encoder: 'vp9',
			colorMeta: 'bt709'
		}));
		if (j.data) {
			j.data.projects = j.projects;
			j.data.receipts = j.receipts;
		}
		return route.fulfill({ json: j });
	});
	await page.route('**/api/media?path=*compare-*.webm', (route) => {
		// Match the Studio media endpoint. Chromium needs byte ranges for arbitrary seeks.
		const range = route
			.request()
			.headers()
			.range?.match(/^bytes=(\d+)-(\d*)$/);
		const start = Number(range?.[1] || 0);
		const end = Math.min(Number(range?.[2] || sample.length - 1), sample.length - 1);
		return route.fulfill({
			status: range ? 206 : 200,
			headers: {
				'accept-ranges': 'bytes',
				...(range ? { 'content-range': `bytes ${start}-${end}/${sample.length}` } : {})
			},
			body: sample.subarray(start, end + 1),
			contentType: 'video/webm'
		});
	});
	let writes = 0;
	page.on('request', (r) => {
		if (r.url().endsWith('/api/timeline') && r.method() !== 'GET') writes++;
	});
	await page.goto('/?station=editor');
	await page.getByTestId('compare-cuts').click();
	const dialog = page.getByTestId('cut-comparison');
	await expect(dialog.getByLabel('Cut B', { exact: true })).toHaveValue('pair-1');
	const monitors = dialog.locator('video');
	const muted = () => monitors.evaluateAll((list) => list.map((v) => (v as HTMLVideoElement).muted));
	await dialog.getByRole('button', { name: 'Play both' }).click();
	await expect
		.poll(() => monitors.evaluateAll((list) => list.every((v) => (v as HTMLVideoElement).currentTime > 0.2)))
		.toBe(true);
	await dialog.getByRole('button', { name: 'Pause', exact: true }).click();
	expect(await muted()).toEqual([false, true]);
	await dialog.getByRole('combobox', { name: 'Comparison audio' }).selectOption('B');
	await expect.poll(muted).toEqual([true, false]);
	await dialog.getByRole('button', { name: 'Wipe', exact: true }).click();
	await dialog.getByLabel('Wipe position').fill('30');
	await dialog.getByLabel('Comparison playhead').fill('1.5');
	await expect
		.poll(() =>
			monitors.evaluateAll((list) =>
				list.every((v) => Math.abs((v as HTMLVideoElement).currentTime - 1.5) < 0.08)
			)
		)
		.toBe(true);
	await dialog.getByRole('button', { name: 'Swap cuts' }).click();
	await expect(dialog.getByLabel('Cut A', { exact: true })).toHaveValue('pair-1');
	await expect.poll(muted).toEqual([false, true]);
	await expect(dialog.getByRole('button', { name: 'Play both' })).toBeEnabled();
	await dialog.getByRole('button', { name: /Return to timeline/ }).click();
	await expect(dialog).not.toBeVisible();
	expect(writes).toBe(0);
});

test('returning to the editor finds external renders without discarding a brief', async ({ page }) => {
	test.skip(!!process.env.OPEN_CREATOR_E2E_URL, 'Disposable Studio only');
	let produced = false;
	await page.route('**/api/projects', async (route) => {
		const data = await (await route.fetch()).json();
		data.receipts = produced
			? [1, 2].map((i) => ({
					projectId: 'proj-creator-launch',
					id: 'outside-' + i,
					kind: 'timeline-master',
					status: 'completed',
					durationSeconds: 15,
					createdAt: new Date().toISOString()
				}))
			: [];
		if (data.data) data.data.receipts = data.receipts;
		await route.fulfill({ json: data });
	});
	await page.goto('/?station=editor');
	const draft = page.getByRole('textbox', { name: 'Ask Collab' });
	await draft.fill('/song New synth bass');
	await expect(page.getByTestId('compare-cuts')).toHaveCount(0);
	produced = true;
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await expect(page.getByTestId('compare-cuts')).toBeVisible();
	await expect(draft).toHaveValue('/song New synth bass');
});

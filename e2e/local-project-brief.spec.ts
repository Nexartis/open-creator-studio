// SPDX-License-Identifier: MIT
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const input = {
	schema: 'ch01.production-brief/v1',
	channel: 'CH01',
	cut: 'close',
	product: 'series',
	seconds: 15,
	name: 'Private input name',
	brief: 'Private example instruction',
	disclosure: 'Private example disclosure',
	purpose: 'local rehearsal',
	upload: false,
	approval: 'required'
};

test('a sponsor brief stays on the device and never becomes an agent instruction', async ({ page }) => {
	const outside: string[] = [];
	const sent: string[] = [];
	await page.route('**/*', (route) => {
		const req = route.request();
		if (new URL(req.url()).hostname !== '127.0.0.1') {
			outside.push(new URL(req.url()).hostname);
			return route.abort();
		}
		if (req.postData()?.includes('Private example') || req.postData()?.includes('private-input.json')) {
			sent.push(req.method());
		}
		return route.continue();
	});
	await page.goto('/');
	await expect(page.getByTestId('launch-song')).toBeEnabled();
	const brief = page.getByTestId('local-brief');
	await expect(brief).toHaveAttribute('data-oaei-ignore', 'true');
	await brief.locator('summary').click();
	await brief.getByRole('button', { name: /Birthday card/ }).click();
	await expect(brief.getByRole('heading', { name: /Birthday card · 6 seconds/ })).toBeVisible();
	const load = async (value: unknown) => {
		const [chooser] = await Promise.all([
			page.waitForEvent('filechooser'),
			brief.getByRole('button', { name: 'Open brief JSON' }).click()
		]);
		await chooser.setFiles({
			name: 'private-input.json',
			mimeType: 'application/json',
			buffer: Buffer.from(JSON.stringify(value))
		});
	};
	await load(input);
	await expect(brief.getByRole('status')).toContainText('Loaded');
	await expect(brief.getByRole('heading', { name: /Closing spot · 15 seconds/ })).toBeVisible();
	await expect(brief).not.toContainText('Private example');
	await expect(brief).not.toContainText('Private input name');
	await load({ ...input, upload: true });
	await expect(brief.getByRole('status')).toContainText('Could not open');
	await expect(brief.locator('summary')).toContainText('Closing spot');
	await brief.getByRole('button', { name: /finished master/ }).click();
	await expect(brief.getByText(/Check the finished file/)).toBeVisible();
	await page.setViewportSize({ width: 390, height: 760 });
	expect(await brief.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	await brief.getByRole('button', { name: 'Clear brief' }).click();
	await expect(brief.locator('summary')).toContainText('Local rehearsal');
	await brief.getByRole('button', { name: /Series opener/ }).click();
	await page.reload();
	await expect(page.getByTestId('launch-song')).toBeEnabled();
	await expect(brief.locator('summary')).toContainText('Local rehearsal');
	expect(outside).toEqual([]);
	expect(sent).toEqual([]);
});

test('manual cut choices follow the project in this window only', async ({ page }) => {
	await page.goto('/');
	await expect(page.getByTestId('launch-song')).toBeEnabled();
	const brief = page.getByTestId('local-brief');
	await expect(brief).toHaveAttribute('data-oaei-ignore', 'true');
	await brief.locator('summary').click();
	await brief.getByRole('button', { name: /Series opener/ }).click();
	await page.getByTestId('launch-projects').click();
	const projects = page.getByLabel('Active project', { exact: true });
	const original = await projects.inputValue();
	await page.getByTestId('new-project-toggle').click();
	await page.getByTestId('new-project-title').fill('Another local rehearsal');
	await page.getByTestId('create-project-btn').click();
	await expect(projects).not.toHaveValue(original);
	await expect(brief.locator('summary')).toContainText('Local rehearsal');
	await projects.selectOption(original);
	await expect(brief.locator('summary')).toContainText('Series opener');
	await expect(page.getByTestId('project-scene-rail')).toHaveCount(0);
	await brief.locator('summary').click();
	await brief.getByRole('button', { name: 'Open editor' }).click();
	await expect(page.getByTestId('nle-timeline-editor')).toBeVisible();
});

test('a late file read cannot change a newer manual selection', async ({ page }) => {
	await page.addInitScript(() => {
		const read = File.prototype.arrayBuffer;
		File.prototype.arrayBuffer = async function () {
			await new Promise<void>((resolve) => {
				window.addEventListener('release-brief-read', () => resolve(), { once: true });
			});
			const result = await read.call(this);
			// A task after the file promise lets both parser and component continuations run.
			setTimeout(() => {
				document.body.dataset.briefRead = 'complete';
			}, 0);
			return result;
		};
	});
	await page.goto('/');
	await expect(page.getByTestId('launch-song')).toBeEnabled();
	const brief = page.getByTestId('local-brief');
	await brief.locator('summary').click();
	await brief.locator('input').setInputFiles({
		name: 'late.json',
		mimeType: 'application/json',
		buffer: Buffer.from(JSON.stringify(input))
	});
	await expect(brief.getByRole('button', { name: 'Reading…' })).toBeDisabled();
	await brief.getByRole('button', { name: /Birthday card/ }).click();
	await page.evaluate(() => window.dispatchEvent(new Event('release-brief-read')));
	await expect(page.locator('body')).toHaveAttribute('data-brief-read', 'complete');
	await expect(brief.locator('summary')).toContainText('Birthday card');
});

test('a supplied master stays private and requires a fresh review for a new version, report or video', async ({
	page
}) => {
	const path = test.info().outputPath('synthetic.webm');
	execFileSync('ffmpeg', [
		'-nostdin',
		'-loglevel',
		'error',
		'-f',
		'lavfi',
		'-i',
		'color=c=blue:s=160x120:r=10:d=6',
		'-c:v',
		'libvpx',
		'-threads',
		'1',
		'-f',
		'webm',
		'-y',
		path
	]);
	const video = readFileSync(path);
	const sha256 = createHash('sha256').update(video).digest('hex');
	const report = {
		...input,
		cut: 'open',
		seconds: 6,
		sidecarMatched: false,
		master: { sha256, sizeBytes: video.length, durationMs: 6000, width: 160, height: 120 }
	};
	const leaked: string[] = [];
	await page.route('**/*', (route) => {
		const req = route.request();
		const url = new URL(req.url());
		const body = req.postDataBuffer();
		if (
			url.hostname !== '127.0.0.1' ||
			body?.includes(video) ||
			(url.pathname === '/api/assets' && req.method() === 'POST') ||
			[sha256, 'private-supplied', 'private-client', 'Private example'].some(
				(v) => body?.includes(v) || req.url().includes(v)
			)
		) {
			leaked.push(req.method());
			return route.abort();
		}
		return route.continue();
	});
	await page.goto('/');
	await expect(page.getByTestId('launch-song')).toBeEnabled();
	const brief = page.getByTestId('local-brief');
	await brief.locator('summary').click();
	await brief.getByRole('button', { name: /Series opener/ }).click();
	await brief.getByRole('button', { name: /finished master/ }).click();
	const panel = brief.getByTestId('supplied-master');
	const choose = panel.getByRole('button', { name: 'Choose video' });
	await choose.evaluate((el) => {
		const dataTransfer = new DataTransfer();
		dataTransfer.items.add(new File(['private-supplied'], 'private-supplied.webm', { type: 'video/webm' }));
		for (const type of ['dragover', 'drop']) {
			el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
		}
	});
	await expect(brief.getByText(/Nothing imported/)).toBeVisible();
	const attach = async (label: string, type: string, buffer: Buffer) => {
		const [picker] = await Promise.all([
			page.waitForEvent('filechooser'),
			panel.getByRole('button', { name: label }).click()
		]);
		await picker.setFiles({ name: 'private-supplied', mimeType: type, buffer });
	};
	const compare = (value: unknown) =>
		attach('Compare Sponsor check', 'application/json', Buffer.from(JSON.stringify(value)));
	await attach('Choose video', 'video/webm', video);
	await expect(panel.getByText(/Duration matches/)).toBeVisible();
	await expect(panel).not.toContainText('private-supplied');
	await compare({ ...report, cut: 'wish', product: 'wish' });
	await expect(panel.getByText(/different cut/)).toBeVisible();
	const version = panel.getByLabel('Supplier version');
	await expect(version).toHaveCount(0);
	await compare(report);
	await expect(panel.getByText(/cannot confirm the version/)).toBeVisible();
	await expect(panel).not.toContainText('Private example');
	await version.focus();
	await page.keyboard.insertText('1234567890');
	await expect(version).toHaveValue('1234567890');
	await expect(panel.getByText(/one to nine digits/)).toBeVisible();
	await expect(panel.getByTestId('cue-rights')).toHaveCount(0);
	await version.fill('123456789');
	await expect(panel.getByTestId('cue-rights')).toHaveCount(1);
	await version.fill('2');
	const master = panel.getByTestId('sponsor-check');
	const openLevels = (value: unknown) =>
		attach('Replace measurements', 'application/json', Buffer.from(JSON.stringify(value)));
	const levels = {
		schema: 'studio.sponsor-measurement/v1',
		master: report.master,
		integratedLufs: -16,
		truePeakDbtp: -1.5
	};
	await master.locator('summary').click();
	await attach('Open measurements', 'application/json', Buffer.from(JSON.stringify(report)));
	await expect(master.getByText(/Choose a Studio measurement/)).toBeVisible();
	await openLevels({ ...levels, master: { ...report.master, sizeBytes: video.length + 1 } });
	await expect(master.getByText(/another file/)).toBeVisible();
	await openLevels({ ...levels, integratedLufs: null, truePeakDbtp: null });
	await expect(master.getByText(/Missing readings/)).toBeVisible();
	await openLevels({ ...levels, truePeakDbtp: -1.49 });
	await expect(master.getByText(/Too high/)).toBeVisible();
	await openLevels(levels);
	await expect(master.getByText(/In range/)).toHaveCount(2);
	await expect(master.getByText(/reported levels/)).toBeVisible();
	const spoken = master.getByLabel(/I heard/);
	await spoken.check();
	await master.getByLabel(/I saw/).check();
	await expect(master.getByText(/Finish the playback/)).toBeVisible();
	await master.getByLabel(/I checked the captions/).check();
	await expect(master.getByText(/Complete the rights worksheet/)).toBeVisible();
	await openLevels({ ...levels, integratedLufs: -18 });
	await expect(spoken).not.toBeChecked();
	await expect(master.getByText(/Out of range/)).toBeVisible();
	const worksheet = panel.getByTestId('cue-rights');
	await worksheet.locator('summary').click();
	await worksheet.getByLabel('Client code').fill('private-client');
	await worksheet.getByLabel('Placement').fill('CH01');
	await worksheet.getByLabel('Territory').fill('US');
	await worksheet.getByLabel('Start date').fill('2098-01-01');
	await worksheet.getByLabel('End date').fill('2098-12-31');
	const permission = worksheet.getByLabel('Permission reference').first();
	const longReference = 'r'.repeat(161);
	await permission.focus();
	await page.keyboard.insertText(longReference);
	await expect(permission).toHaveValue(longReference);
	await expect(permission).toHaveAttribute('aria-invalid', 'true');
	await expect(worksheet.getByRole('alert')).toContainText('local reference of up to 80');
	await permission.fill('local-01');
	await expect(worksheet.getByRole('alert')).toHaveCount(0);
	const client = worksheet.getByLabel('Client code');
	await client.fill('c'.repeat(61));
	await expect(client).toHaveAttribute('aria-invalid', 'true');
	await expect(permission).toHaveCount(0);
	await client.fill('private-client');
	await expect(permission).toHaveValue('');
	await version.fill('3');
	await expect(master.getByText(/Out of range/)).toHaveCount(0);
	await expect(master.getByText('Unknown')).toHaveCount(2);
	await expect(worksheet.getByLabel('Client code')).toHaveValue('');
	await worksheet.locator('summary').click();
	await worksheet.getByLabel('Client code').fill('private-client');
	await compare(report);
	await expect(worksheet.getByLabel('Client code')).toHaveValue('');
	await compare({ ...report, master: { ...report.master, sha256: 'f'.repeat(64) } });
	await expect(panel.getByText(/file and report differ/)).toBeVisible();
	await expect(worksheet).toHaveCount(0);
	await attach('Replace video', 'video/webm', video);
	await expect(version).toHaveValue('');
	await expect(panel.locator('video')).toHaveCount(1);
	await version.fill('3');
	await worksheet.locator('summary').click();
	await worksheet.getByLabel('Client code').fill('private-client');
	const preview = await panel.locator('video').evaluateHandle(async (el) => {
		if (!(el instanceof HTMLVideoElement)) throw new Error('Expected a video preview');
		await el.play();
		return el;
	});
	const toggle = brief.locator(':scope > summary');
	await toggle.click();
	await expect(panel).toHaveCount(0);
	expect(await preview.evaluate((el) => el.paused)).toBe(true);
	await toggle.click();
	await brief.getByRole('button', { name: /finished master/ }).click();
	await expect(panel.locator('video')).toHaveCount(0);
	await expect(worksheet).toHaveCount(0);
	await attach('Choose video', 'video/webm', video);
	await expect(panel.getByText(/Duration matches/)).toBeVisible();
	await panel.getByRole('button', { name: 'Clear file' }).click();
	await expect(panel.locator('video')).toHaveCount(0);
	await expect(panel).not.toContainText(sha256);
	await brief.getByRole('button', { name: /Closing spot/ }).click();
	await brief.getByRole('button', { name: /finished master/ }).click();
	await attach('Choose video', 'video/webm', video);
	await expect(panel.getByText(/15-second file/)).toBeVisible();
	await expect(worksheet).toHaveCount(0);
	expect(leaked).toEqual([]);
});

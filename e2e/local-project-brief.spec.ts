// SPDX-License-Identifier: MIT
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

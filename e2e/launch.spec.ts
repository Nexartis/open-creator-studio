// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test('launch opens projects, local import, and the Collab editor directly', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.addInitScript(() => sessionStorage.setItem('ocs.launch.seen.v1', '1'));
	await page.goto('/');
	const intro = page.getByTestId('launch-motion');
	await expect(intro).toHaveText('Replay intro');
	await intro.click();
	await page.getByRole('button', { name: 'Skip intro' }).click();
	await expect(intro).toHaveText('Replay intro');
	await page.getByRole('button', { name: 'Getting started' }).click();
	await expect(page.getByText(/Choose a project using the folder/)).toBeVisible();
	await page.getByTestId('launch-projects').click();
	await expect(page.getByTestId('project-scene-rail')).toBeVisible();
	await page.getByRole('button', { name: 'Hide projects rail' }).click();
	const [chooser] = await Promise.all([
		page.waitForEvent('filechooser'),
		page.getByTestId('launch-import').click()
	]);
	expect(chooser.isMultiple()).toBe(true);
	await chooser.setFiles([]);
	await page.getByTestId('launch-collab').click();
	await expect(page.getByTestId('nle-timeline-editor')).toBeVisible();
});

test('small windows with reduced motion get a still, fully usable start page', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.setViewportSize({ width: 390, height: 760 });
	await page.goto('/');
	const launch = page.getByTestId('studio-launch');
	await expect(launch).toBeVisible();
	await expect(launch.getByTestId('launch-motion')).toHaveCount(0);
	expect(await launch.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	await page.getByTestId('open-custom-prompt-btn').click();
	await expect(page.getByTestId('workflow-prompt-input')).toBeVisible();
});

test('create song opens a local editor session without sending a prompt or requesting a quote', async ({
	page
}) => {
	const generations: string[] = [];
	page.on('request', (req) => {
		if (req.method() === 'POST' && /\/api\/(toolbox|aethr|cloud-clips)/.test(req.url()))
			generations.push(req.url());
	});
	// A fast first click must never fall through to an empty project drawer during startup.
	let releaseProjects!: () => void;
	const projectsReady = new Promise<void>((resolve) => { releaseProjects = resolve; });
	await page.route('**/api/projects', async (route) => {
		await projectsReady;
		await route.continue();
	});
	const song = page.getByTestId('launch-song');
	try {
		await page.goto('/');
		await expect(song).toBeDisabled();
	} finally {
		releaseProjects();
	}
	await song.click();
	const composer = page.getByRole('dialog', { name: 'Create song' });
	await expect(composer).toBeVisible();
	await expect(composer.getByText(/ACE-Music V1 Flash/).first()).toBeAttached();
	await page.keyboard.press('Escape');
	await expect(composer).toBeHidden();
	await expect(page.getByTestId('editor-companion')).toBeVisible();
	expect(generations).toEqual([]);
});

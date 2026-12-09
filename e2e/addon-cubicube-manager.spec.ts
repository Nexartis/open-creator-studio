// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test.describe('External Add-On Package Manager & CubiCube Full-Stack Manager Station', () => {
	test('mounts default-installed CubiCubes add-on station and supports live deactivate/reactivate via Add-Ons modal', async ({
		page
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on('console', (msg) => {
			if (msg.type() === 'error') consoleErrors.push(msg.text());
		});
		page.on('pageerror', (err) => pageErrors.push(err.message));

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/');

		// Default-installed add-on station appears in the monolithic 44px header
		const cubiTab = page.getByTestId('station-tab-cubicubes');
		await expect(cubiTab).toBeVisible();

		// Open the CubiCubes Full-Stack Manager station page
		await cubiTab.click();
		await expect(page.getByTestId('station-cubicubes-root')).toBeVisible();
		await expect(page.getByTestId('cubicubes-hydrate-btn')).toBeVisible();

		// Toggle the progressive-disclosure Full-Stack Builder panel
		await page.getByTestId('cubicubes-build-toggle').click();
		await expect(page.getByTestId('cubicubes-build-panel')).toBeVisible();

		// Open External Add-On Packages modal from header
		await page.getByTestId('open-plugins-btn').click();
		const modal = page.getByTestId('plugin-manager-modal');
		await expect(modal).toBeVisible();
		await expect(page.getByTestId('addon-row-cubicube-manager')).toBeVisible();

		// Deactivate live -> CubiCubes station tab unmounts cleanly
		await page.getByTestId('addon-toggle-cubicube-manager').click();
		await expect(page.getByTestId('station-tab-cubicubes')).toHaveCount(0);

		// Re-activate live -> CubiCubes station tab returns cleanly
		await page.getByTestId('addon-toggle-cubicube-manager').click();
		await expect(page.getByTestId('station-tab-cubicubes')).toBeVisible();

		// Close modal with Escape
		await page.keyboard.press('Escape');
		await expect(modal).toHaveCount(0);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});
});

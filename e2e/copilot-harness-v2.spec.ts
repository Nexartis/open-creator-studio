// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test.describe('Co-Drive Harness v2 UI & 12-Provider Connect Modal', () => {
	test('supports station quick actions, 2-step Clear Thread, and 12-provider Test Connection + Ollama discovery UI', async ({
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

		// Open Co-Drive rail if not already visible
		const rail = page.getByTestId('agent-codrive-rail');
		if (!(await rail.isVisible())) {
			await page.getByRole('button', { name: /Co-Drive/i }).first().click();
		}
		await expect(rail).toBeVisible();

		// Send a deterministic command via Co-Drive composer so Clear Thread appears
		const input = rail.getByRole('textbox', { name: 'Co-Drive command prompt' });
		await input.fill('open timeline');
		await input.press('Enter');
		await expect(rail.getByText(/Navigated to Timeline/i)).toBeVisible();

		// 2-step inline Clear Thread confirmation (never window.confirm)
		await rail.getByTestId('clear-thread-btn').click();
		await expect(rail.getByTestId('confirm-clear-thread-btn')).toBeVisible();
		await rail.getByTestId('confirm-clear-thread-btn').click();
		await expect(rail.getByTestId('codrive-onboarding')).toBeVisible();

		// Open Connect Agent modal from Co-Drive rail
		await rail.getByRole('button', { name: 'Connect' }).click();
		const modal = page.getByTestId('connect-agent-modal');
		await expect(modal).toBeVisible();

		// Switch to AI Providers (12) tab
		await modal.getByTestId('connect-tab-backend').click();
		const providerSelect = modal.getByTestId('backend-provider-select');
		await expect(providerSelect).toBeVisible();
		const optionCount = await providerSelect.locator('option').count();
		expect(optionCount).toBe(12);

		// Run live Test Connection on local-offline provider
		await providerSelect.selectOption('local-offline');
		await modal.getByTestId('test-connection-btn').click();
		const testResult = modal.getByTestId('backend-test-result');
		await expect(testResult).toBeVisible();
		await expect(testResult).toContainText('Connection OK');

		// Switch to Ollama -> Discover Models button renders
		await providerSelect.selectOption('ollama');
		await expect(modal.getByTestId('probe-ollama-btn')).toBeVisible();

		// Close modal cleanly via Escape
		await page.keyboard.press('Escape');
		await expect(modal).toHaveCount(0);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
	});
});

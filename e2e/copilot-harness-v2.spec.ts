// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test.describe('Co-Drive Harness v2 UI & 13-Provider Connect Modal', () => {
	test('supports station quick actions, 2-step Clear Thread, and 13-provider Test Connection + Ollama discovery UI', async ({
		page
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		page.on('console', (msg) => {
			if (msg.type() === 'error') consoleErrors.push(msg.text());
		});
		page.on('pageerror', (err) => pageErrors.push(err.message));

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/?station=editor');
		await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();

		// Open Co-Drive rail via Command Palette
		const rail = page.getByTestId('agent-codrive-rail');
		if (!(await rail.isVisible())) {
			await page.keyboard.press('Control+k');
			await expect(page.getByTestId('command-palette')).toBeVisible();
			await page.getByTestId('command-palette-input').fill('Open Co-Drive Agent Rail');
			await page.keyboard.press('Enter');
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

		// Switch to AI Providers (13) tab
		await modal.getByTestId('connect-tab-backend').click();
		const providerSelect = modal.getByTestId('backend-provider-select');
		await expect(providerSelect).toBeVisible();
		const optionCount = await providerSelect.locator('option').count();
		expect(optionCount).toBe(13);

		// Switching to the managed gateway must discard an unsaved BYOK key.
		await modal.getByTestId('backend-apikey-input').fill('synthetic-transient-value');
		await providerSelect.selectOption('nexartis-gateway');
		await expect(modal.getByTestId('gateway-setup')).toContainText('Nexartis AI Gateway');
		await expect(modal.getByTestId('backend-apikey-input')).toHaveCount(0);
		await expect(modal.getByTestId('backend-model-input')).toHaveAttribute('readonly', '');
		await providerSelect.selectOption('openai');
		await expect(modal.getByTestId('backend-apikey-input')).toHaveValue('');

		// Run live Test Connection on local-offline provider
		await providerSelect.selectOption('local-offline');
		await modal.getByTestId('test-connection-btn').click();
		const testResult = modal.getByTestId('backend-test-result');
		await expect(testResult).toBeVisible();
		await expect(testResult).toContainText(/Connection OK/i);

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

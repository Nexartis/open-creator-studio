// SPDX-License-Identifier: MIT
import { test, expect, type Page } from '@playwright/test';
import type { VivixConnection } from '../src/lib/studio/dto';

const local = '**/api/media-providers/vivix';
const initial: VivixConnection = {
	saved: false,
	enabled: false,
	replacement: false,
	revision: 0,
	pendingCleanup: false,
	checkingUntil: 0,
	retryAt: 0,
	readsAllowed: true,
	result: null
};

test.beforeEach(async ({ page }) => {
	test.skip(!!process.env.OPEN_CREATOR_E2E_URL, 'Disposable runtime only');
	await page.goto('/');
	expect(await page.evaluate(async () => (await (await fetch('/api/cloud-clips')).json()).sandbox)).toBe(
		true
	);
});
async function openPanel(page: Page, failLedger = false) {
	await page.route('**/api/cloud-clips*', async (route) => {
		if (failLedger)
			return route.fulfill({ status: 503, json: { ok: false, error: 'Spend ledger unavailable.' } });
		const res = await route.fetch();
		const overview = await res.json();
		overview.sandbox = false;
		overview.vivix = null;
		overview.connections = { fal: { configured: false }, vivix: { configured: false } };
		return route.fulfill({ json: overview });
	});
	await page.getByTestId('preset-generate-new-media').click();
	// The asynchronous tool status inserts a row above the provider controls.
	await expect(
		page.getByTestId('direct-generate-panel').getByRole('button', { name: /Model Lab/ })
	).toBeVisible();
	await page.getByTestId('workflow-prompt-input').fill('A private draft');
	await page.getByRole('button', { name: 'Cloud video', exact: true }).click();
	if (failLedger) {
		await expect(page.getByText('Spend ledger unavailable.')).toBeVisible();
		await page.getByRole('button', { name: 'Media providers', exact: true }).click();
	}
	return page.getByRole('region', { name: 'Vivix read-only connection' });
}

test('offline sandbox rejects Vivix read setup and never offers key entry', async ({ page }) => {
	const result = await page.evaluate(async () => {
		const response = await fetch('/api/media-providers/vivix', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'save', key: 'only-a-synthetic-value', revision: 0 })
		});
		return response.json();
	});
	expect(result).toMatchObject({ ok: false, connection: { readsAllowed: false, saved: false } });
});
test('operator chooses when to check, sees W evidence, and never gets a paid action', async ({ page }) => {
	const actions: string[] = [];
	const connection = { ...initial };
	await page.route(local, async (route) => {
		const req = route.request();
		if (req.method() === 'POST') {
			const data = req.postDataJSON();
			expect(data.revision).toBe(connection.revision);
			actions.push(data.action);
			if (data.action === 'save') {
				if (data.key === 'short')
					return route.fulfill({ status: 400, json: { ok: false, error: 'Check the API key format.' } });
				expect(data.key).toBe('synthetic-browser-key');
				connection.enabled = connection.saved = true;
			} else {
				expect(data).toEqual({ action: 'check', revision: connection.revision });
				connection.result = {
					checkedAt: Date.now(),
					expiresAt: Date.now() + 300000,
					model: 'base',
					availableW: 3.125,
					error: null
				};
			}
			connection.revision++;
		}
		await route.fulfill({ json: { ok: true, connection } });
	});
	const section = await openPanel(page);
	await section.getByRole('button', { name: 'Add Vivix key' }).click();
	const field = section.getByLabel('Vivix API key');
	await expect(field).toHaveAttribute('type', 'password');
	await field.fill('short');
	await section.getByRole('button', { name: 'Save Vivix key' }).click();
	await expect(field).toHaveValue('');
	await field.fill('synthetic-browser-key');
	await section.getByRole('button', { name: 'Save Vivix key' }).click();
	await expect(section).toContainText('Saved · unchecked');
	await expect(field).toHaveCount(0);
	await expect(section).not.toContainText('synthetic-browser-key');
	expect(actions).toEqual(['save', 'save']);
	await section.getByRole('button', { name: 'Check access' }).click();
	await expect(section).toContainText('Access verified');
	await expect(section).toContainText('Available W credits · 3.125');
	await expect(section).toContainText('Generation is disabled');
	await expect(page.getByTestId('cloud-video-generate-btn')).toHaveCount(0);
	await section.getByRole('button', { name: 'Refresh local status' }).click();
	await expect(page.getByTestId('workflow-prompt-input')).toHaveValue('A private draft');
	expect(actions).toEqual(['save', 'save', 'check']);
});
test('can disable and remove a saved key even if the generation ledger fails', async ({ page }) => {
	const connection = { ...initial, saved: true, enabled: true, readsAllowed: false };
	const actions: string[] = [];
	await page.route(local, async (route) => {
		if (route.request().method() === 'POST') {
			const { action } = route.request().postDataJSON();
			actions.push(action);
			connection.revision++;
			if (action === 'disable') connection.enabled = false;
			if (action === 'remove') connection.saved = false;
		}
		return route.fulfill({ json: { ok: true, connection } });
	});
	const section = await openPanel(page, true);
	await expect(section).toContainText('Checks off');
	await expect(section.getByLabel('Vivix API key')).toHaveCount(0);
	const disable = section.getByRole('button', { name: 'Disable Vivix' });
	await disable.click();
	// With checks off, the disable action disappears when its response is applied.
	await expect(disable).toHaveCount(0);
	expect(actions).toEqual(['disable']);
	page.on('dialog', (dialog) => dialog.accept());
	const remove = section.getByRole('button', { name: 'Remove from Studio' });
	await expect(remove).toBeVisible();
	await expect(remove).toBeEnabled();
	await remove.click();
	await expect(section).toContainText('Removed locally');
	expect(actions).toEqual(['disable', 'remove']);
});
test('stale and zero balances remain distinct from denied checks and throttling', async ({ page }) => {
	const connection: VivixConnection = {
		...initial,
		saved: true,
		enabled: true,
		result: {
			model: 'base',
			availableW: 4,
			checkedAt: Date.now() - 400000,
			expiresAt: Date.now() - 100000,
			error: null
		}
	};
	await page.route(local, (route) => route.fulfill({ json: { ok: true, connection } }));
	const section = await openPanel(page);
	await expect(section).toContainText('Check expired');
	await expect(section).not.toContainText('Available W credits');
	connection.result = {
		model: 'base',
		availableW: 0,
		checkedAt: Date.now(),
		expiresAt: Date.now() + 300000,
		error: null
	};
	await section.getByRole('button', { name: 'Refresh local status' }).click();
	await expect(section).toContainText('No spendable W credits');
	connection.result = { ...connection.result, error: 'denied', availableW: null };
	connection.retryAt = Date.now() + 120000;
	await section.getByRole('button', { name: 'Refresh local status' }).click();
	await expect(section).toContainText('Vivix denied access');
	await expect(section).toContainText('Available W credits · Unknown');
	await expect(section.getByRole('button', { name: 'Check access' })).toBeDisabled();
});

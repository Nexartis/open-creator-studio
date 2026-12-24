// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test('a six-site Pegasus request surfaces in Co-Drive and can be shortened, approved and revoked', async ({
	page,
	request
}) => {
	await page.goto('/?station=editor');
	await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();
	const rail = page.getByTestId('agent-codrive-rail');
	await expect(rail).toHaveCount(0);
	const init = await request.post('/api/mcp', {
		data: {
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'window-test', version: '1.0.0' }
			}
		}
	});
	const domainIds = Array.from({ length: 6 }, (_, i) => 'test-domain-' + i);
	const res = await request.post('/api/mcp', {
		headers: { 'mcp-session-id': init.headers()['mcp-session-id'] },
		data: {
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: {
				name: 'studio_codrive_request_scope',
				arguments: {
					label: 'Six QA sites',
					summary: 'Repeat a Foundation deployment on six fixtures.',
					actions: ['cubicube_deploy_stack'],
					deploymentWindow: { controlPlaneUrl: 'https://cubicube.com', domainIds },
					durationMinutes: 480,
					maxCalls: 12
				}
			}
		}
	});
	expect((await res.json()).result.isError).toBe(false);
	const card = rail.getByTestId('scope-approval-card').filter({ hasText: 'Six QA sites' });
	await expect(card).toBeVisible();
	await page.reload();
	await expect(card).toContainText('Production · Pegasus');
	await expect(card).toContainText('6 sites');
	await expect(card).not.toContainText('workspace writes');
	for (const id of domainIds) await expect(card.getByText(id, { exact: true })).toBeVisible();
	await expect(card.getByRole('button', { name: '8h', exact: true })).toHaveAttribute('aria-pressed', 'true');
	await card.getByRole('button', { name: '2h', exact: true }).click();
	await expect(card.getByRole('button', { name: 'Approve Scope (2h)' })).toBeVisible();
	await card.getByRole('button', { name: '8h', exact: true }).click();
	await card.getByRole('button', { name: 'Approve Scope (8h)' }).click();
	const active = rail.getByTestId('active-scope-pill').filter({ hasText: 'Six QA sites' });
	await expect(active).toContainText('0/12 calls');
	await expect(active).toContainText('8h');
	await active.locator('summary').click();
	await expect(active).toContainText('Production');
	await expect(active.getByText(domainIds[5], { exact: true })).toBeVisible();
	await active.getByRole('button', { name: 'Revoke' }).click();
	await expect(active).toHaveCount(0);
});

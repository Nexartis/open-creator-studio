// SPDX-License-Identifier: MIT
import { expect, test } from '@playwright/test';

test('a domain purchase prompt starts unchecked and the local operator decides on renewal separately', async ({
	page,
	request
}) => {
	await page.goto('/?station=editor');
	await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();
	const init = await request.post('/api/mcp', {
		data: {
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'renewal-test', version: '1.0.0' }
			}
		}
	});
	for (const [index, choice] of ['opt-in', 'decline', 'no-terms'].entries()) {
		const domain = choice + '.example';
		const offer = { domain, version: 'domain-renewal-v1', years: 2 };
		// The isolated runtime receives a prompt only. Never submit an approved purchase.
		await request.post('/api/mcp', {
			headers: { 'mcp-session-id': init.headers()['mcp-session-id'] },
			data: {
				jsonrpc: '2.0',
				id: index + 2,
				method: 'tools/call',
				params: {
					name: 'cubicube_purchase_domain',
					arguments: { domain, ...(choice === 'no-terms' ? {} : { renewalTerms: offer }) }
				}
			}
		});
		const card = page.getByTestId('approval-card').filter({ hasText: domain });
		await expect(card).toBeVisible();
		await expect(card).toContainText('controlPlaneUrl=https://cubicube.com');
		const checkbox = card.getByRole('checkbox', { name: /Allow automatic renewal/ });
		if (choice === 'no-terms') {
			await expect(checkbox).toHaveCount(0);
			await expect(card).toContainText('One-time registration');
		} else {
			await expect(checkbox).not.toBeChecked();
			await expect(card).toContainText('every 2 years');
			await expect(card).toContainText('24 hours');
			if (choice === 'opt-in') await checkbox.check();
		}
		const result = page.waitForResponse(
			(response) =>
				response.url().endsWith('/api/local/agent-os/mode') &&
				response.request().method() === 'POST' &&
				response.request().postDataJSON()?.action === 'decide_approval'
		);
		await card.getByRole('button', { name: 'Approve for Agent', exact: true }).click();
		const response = await result;
		expect(response.ok()).toBe(true);
		expect(response.request().postDataJSON().domainRenewalAccepted).toBe(choice === 'opt-in');
		expect((await response.json()).prompt.domainRenewalAccepted === true).toBe(choice === 'opt-in');
		await expect(card).toHaveCount(0);
		if (choice !== 'no-terms') {
			const stale = await page.request.post('/api/local/agent-os/mode', {
				headers: { origin: new URL(page.url()).origin },
				data: { ...response.request().postDataJSON(), domainRenewalAccepted: choice !== 'opt-in' }
			});
			expect(stale.status()).toBe(409);
			expect((await stale.json()).error).toBe('domain_approval_already_decided');
		}
	}
});

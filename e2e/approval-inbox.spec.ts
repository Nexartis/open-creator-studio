// SPDX-License-Identifier: MIT
import { expect, type Page, test } from '@playwright/test';

test.use({ viewport: { width: 717, height: 926 }, reducedMotion: 'reduce' });

test('Approvals is reachable from launch and the editor without opening Co-Drive chat', async ({ page }) => {
	const entry = page.getByTestId('open-approvals');
	const inbox = page.getByRole('dialog', { name: 'Approvals', exact: true });
	for (const path of ['/', '/?station=editor']) {
		await page.goto(path);
		await expect(page.getByTestId(path === '/' ? 'studio-launch' : 'nle-timeline-editor')).toBeVisible();
		await expect(entry).toContainText('Approvals');
		await expect(entry).toBeInViewport({ ratio: 1 });
		await entry.click();
		await expect(inbox).toContainText('No pending approvals');
		await page.keyboard.press('Escape');
		await expect(inbox).toBeHidden();
		await expect(entry).toBeFocused();
	}
});

test('a deployment request survives reload, opens by ID and can be rejected from a narrow inbox', async ({
	page,
	request
}) => {
	await page.setViewportSize({ width: 390, height: 760 });
	await page.goto('/');
	const entry = page.getByTestId('open-approvals');
	const inbox = page.getByTestId('approval-inbox');
	await expect(entry).toBeInViewport({ ratio: 1 });
	await entry.click();
	await expect(inbox).toContainText('No pending approvals');
	await page.keyboard.press('Escape');

	// Request review in the isolated runtime only. No deploy tool is ever called.
	const init = await request.post('/api/mcp', {
		data: {
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'inbox-test', version: '1.0.0' }
			}
		}
	});
	expect(init.ok()).toBe(true);
	const domainIds = ['inbox-fixture-one', 'inbox-fixture-two'];
	const label = 'Inbox review on two fixture sites';
	const response = await request.post('/api/mcp', {
		headers: { 'mcp-session-id': init.headers()['mcp-session-id'] },
		data: {
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: {
				name: 'studio_codrive_request_scope',
				arguments: {
					label,
					summary: 'Review a development deployment window.',
					actions: ['cubicube_deploy_stack'],
					deploymentWindow: { controlPlaneUrl: 'https://dev.cubicube.com', domainIds },
					durationMinutes: 240,
					maxCalls: 3
				}
			}
		}
	});
	const { result } = await response.json();
	expect(result.isError).toBe(false);
	const { scope, reviewUrl } = result.structuredContent.data;
	expect(scope.status).toBe('pending');
	await expect(entry).toContainText(/(?:^|\D)1(?!\d)/);
	await page.reload();
	await expect(entry).toContainText(/(?:^|\D)1(?!\d)/);
	await entry.click();
	const card = inbox.getByTestId('scope-approval-card').filter({ hasText: label });
	await expect(card).toHaveAttribute('data-approval-id', scope.id);
	await expect(card).toContainText('Development · Pegasus');
	await expect(card).toContainText('2 sites');
	await expect(card).toContainText('Up to 3 deployments total');
	for (const id of domainIds) await expect(card.getByText(id, { exact: true })).toBeVisible();
	await expect(card.getByRole('button', { name: '4h', exact: true })).toHaveAttribute('aria-pressed', 'true');
	await card.getByRole('button', { name: '2h', exact: true }).click();
	await expect(card.getByRole('button', { name: 'Approve Scope (2h)' })).toBeVisible();
	expect(await inbox.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
	await page.keyboard.press('Escape');
	await expect(entry).toBeFocused();
	await entry.click();
	await expect(card.getByRole('button', { name: '2h', exact: true })).toHaveAttribute('aria-pressed', 'true');

	// Keep the test on its own origin even when the host uses another Studio port.
	const search = new URL(reviewUrl).search;
	expect(search).toBe(`?codrive=1&approval=${scope.id}`);
	await page.goto(`/${search}`);
	await expect(card).toBeFocused();
	const rejection = page.waitForResponse(
		(res) =>
			res.url().endsWith('/api/local/agent-os/mode') &&
			res.request().method() === 'POST' &&
			res.request().postDataJSON()?.scopeId === scope.id
	);
	await card.getByRole('button', { name: 'Reject', exact: true }).click();
	const decision = await rejection;
	expect(decision.request().postDataJSON()).toMatchObject({ action: 'decide_scope', decision: 'rejected' });
	expect((await decision.json()).scope).toMatchObject({ id: scope.id, status: 'rejected' });
	await expect(card).toHaveCount(0);
	await expect(inbox).toContainText('No pending approvals');
	await expect(entry).not.toContainText(/[1-9]/);
});

async function pauseReviewStream(page: Page, path: string) {
	await page.addInitScript(() => {
		const Original = window.EventSource;
		window.EventSource = class extends Original {
			constructor(url: string | URL, init?: EventSourceInit) {
				super(url, init);
				if (!new URL(url, location.href).pathname.endsWith('/agent-os/stream')) return;
				this.addEventListener(
					'SNAPSHOT',
					(e) => {
						const frame = JSON.parse((e as MessageEvent).data);
						this.close();
						Object.assign(window, { reviewStream: this, frame });
					},
					{ once: true }
				);
			}
		};
	});
	await page.goto(path);
	await page.waitForFunction(() => 'reviewStream' in window);
}

function desktopCommand(
	page: Page,
	offset: number,
	command: 'studio.reviewApproval' | 'studio.openApprovals',
	args: Record<string, unknown>,
	sessionId?: string
) {
	return page.evaluate(
		({ offset, command, args, sessionId }) => {
			const stream: EventSource = Reflect.get(window, 'reviewStream');
			const frame = Reflect.get(window, 'frame');
			const click = {
				type: 'UI_COMMAND',
				sessionId: sessionId ?? frame.sessionId,
				seq: frame.seq + offset,
				payload: { command, args }
			};
			stream.dispatchEvent(new MessageEvent(click.type, { data: JSON.stringify(click) }));
		},
		{ offset, command, args, sessionId }
	);
}

test('desktop clicks focus only the requested pending card, even in an open inbox', async ({ page }) => {
	await page.setViewportSize({ width: 560, height: 560 });
	await pauseReviewStream(page, '/?codrive=1');
	const inbox = page.getByTestId('approval-inbox');
	await expect(inbox).toContainText('No pending approvals');
	const location = page.url();
	const writes: string[] = [];
	await page.route(/\/api\/local\/agent-os\/(mode|door|chat)$/, (route) => {
		if (route.request().method() !== 'POST') return route.continue();
		writes.push(route.request().url());
		return route.abort();
	});
	await page.evaluate(() => {
		const stream: EventSource = Reflect.get(window, 'reviewStream');
		const frame = Reflect.get(window, 'frame');
		frame.seq += 10;
		frame.payload.snapshot.pendingApprovals = Array.from({ length: 5 }, (_, i) => ({
			id: `prompt_${i}`,
			source: 'mcp',
			summary: `Render preview ${i}`,
			argsPreview: {},
			actionName: 'studio_render',
			status: 'pending',
			riskLevel: 'medium',
			expiresAt: new Date(Date.now() + 60_000).toISOString()
		}));
		stream.dispatchEvent(new MessageEvent('SNAPSHOT', { data: JSON.stringify(frame) }));
	});
	const review = (offset: number, approvalId: unknown, sessionId?: string) =>
		desktopCommand(page, offset, 'studio.reviewApproval', { approvalId }, sessionId);
	const first = inbox.locator('[data-approval-id="prompt_0"]');
	const last = inbox.locator('[data-approval-id="prompt_4"]');
	const pending = inbox.getByRole('button', { name: /Pending/ });
	const active = inbox.getByRole('button', { name: /Active scopes/ });
	await expect(first).toBeVisible();
	await expect(last).not.toBeInViewport();
	await page.keyboard.press('Escape');
	await expect(inbox).toBeHidden();
	// Snapshot replay, foreign sessions and malformed identifiers must not open the dialog.
	await review(-1, 'prompt_4');
	await review(1, 'prompt_4', 'previous_session');
	await review(2, ['prompt_4']);
	await review(3, '../prompt_4');
	await expect(inbox).toBeHidden();

	await review(4, 'prompt_4');
	await expect(last).toBeFocused();
	await expect(last).toBeInViewport({ ratio: 1 });
	await last.getByRole('button', { name: 'Approve for Agent', exact: true }).focus();
	await review(5, 'prompt_4');
	await expect(last).toBeFocused();
	await page.keyboard.press('Enter');
	await active.click();
	await review(5, 'prompt_4');
	await expect(active).toHaveAttribute('aria-pressed', 'true');
	await review(6, 'prompt_0');
	await expect(pending).toHaveAttribute('aria-pressed', 'true');
	await expect(first).toBeFocused();
	await expect(first).toBeInViewport({ ratio: 1 });
	await expect(last).toHaveCount(0);
	await inbox.getByRole('button', { name: /Show all pending requests/ }).click();
	await expect(inbox.getByTestId('approval-card')).toHaveCount(5);
	await last.getByRole('button', { name: 'Reject', exact: true }).focus();
	await review(7, 'already_decided');
	const missing = inbox.getByText(/no longer pending/);
	await expect(missing).toBeFocused();
	await expect(inbox.getByTestId('approval-card')).toHaveCount(0);
	await expect(missing).toBeInViewport({ ratio: 1 });
	await page.keyboard.press('Enter');
	await active.click();
	await desktopCommand(page, 8, 'studio.openApprovals', {});
	await expect(pending).toBeFocused();
	await expect(missing).toHaveCount(0);
	await expect(inbox.getByTestId('approval-card')).toHaveCount(5);
	await review(9, 'prompt_4');
	await expect(last).toBeFocused();
	await page.evaluate(() => {
		const stream: EventSource = Reflect.get(window, 'reviewStream');
		const frame = Reflect.get(window, 'frame');
		const type = 'APPROVAL_DECIDED';
		const event = {
			type,
			sessionId: frame.sessionId,
			seq: frame.seq + 10,
			payload: { prompt: { ...frame.payload.snapshot.pendingApprovals[4], status: 'expired' } }
		};
		stream.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(event) }));
	});
	await expect(missing).toBeFocused();
	await expect(inbox.getByTestId('approval-card')).toHaveCount(0);
	await inbox.getByRole('button', { name: /Show all pending requests/ }).click();
	await expect(inbox.getByTestId('approval-card')).toHaveCount(4);
	expect(page.url()).toBe(location);
	expect(page.context().pages()).toHaveLength(1);
	expect(writes).toEqual([]);
});

test('delegated reviews keep narrowed permissions across views and reconnects', async ({ page }) => {
	await pauseReviewStream(page, '/?codrive=1&approval=delegate_test');
	const inbox = page.getByTestId('approval-inbox');
	await expect(inbox).toContainText('no longer pending');
	const restore = () =>
		page.evaluate(() => {
			const stream: EventSource = Reflect.get(window, 'reviewStream');
			const frame = Reflect.get(window, 'frame');
			frame.seq += 10;
			const snapshot = frame.payload.snapshot;
			Object.assign(snapshot, {
				pendingApprovals: [],
				approvalScopes: [],
				delegatedApprovals: [
					{
						id: 'delegate_test',
						status: 'pending',
						actionName: 'Inspect workspace',
						peerApp: 'omarchy-rocks',
						peerAgent: 'bezz',
						summary: 'Review access to this project.',
						requestedScopes: ['inspect', 'export'],
						narrowedScopes: [],
						chainDepth: 1,
						maxOps: 1,
						gateTier: 'ExceptionGate',
						createdAt: new Date().toISOString(),
						expiresAt: new Date(Date.now() + 60000).toISOString(),
						decidedAt: null
					}
				]
			});
			stream.dispatchEvent(new MessageEvent('SNAPSHOT', { data: JSON.stringify(frame) }));
			// Replaying an older request after the snapshot must not resurrect it.
			stream.dispatchEvent(
				new MessageEvent('APPROVAL_REQUESTED', {
					data: JSON.stringify({
						type: 'APPROVAL_REQUESTED',
						seq: frame.seq - 1,
						payload: {
							prompt: {
								id: 'old_test',
								source: 'mcp',
								summary: 'Old request',
								argsPreview: {},
								actionName: 'studio_render',
								status: 'pending',
								expiresAt: new Date(Date.now() + 60000).toISOString()
							}
						}
					})
				})
			);
		});
	await restore();
	const card = inbox.getByTestId('delegated-approval-card');
	await expect(card).toBeFocused();
	await expect(inbox.getByTestId('approval-card')).toHaveCount(0);
	const permission = card.getByRole('checkbox', { name: 'export' });
	await permission.uncheck();
	await inbox.getByRole('button', { name: /Active scopes/ }).click();
	await expect(inbox).toContainText('No active scopes');
	await desktopCommand(page, 1, 'studio.reviewApproval', { approvalId: 'delegate_test' });
	await expect(card).toBeFocused();
	await expect(permission).not.toBeChecked();
	await page.evaluate(() => {
		const stream: EventSource = Reflect.get(window, 'reviewStream');
		stream.dispatchEvent(new Event('error'));
	});
	await expect(inbox).toContainText('Co-Drive disconnected');
	await expect(inbox).not.toContainText('No pending approvals');
	await expect(card).toHaveCount(0);
	await restore();
	await expect(permission).not.toBeChecked();
	await card.getByRole('checkbox', { name: 'inspect' }).uncheck();
	await expect(card.getByRole('button', { name: /Approve/ })).toBeDisabled();
	await page.keyboard.press('Escape');
	await page.getByTestId('open-approvals').click();
	await expect(card.getByRole('button', { name: /Approve/ })).toBeDisabled();
});

test('finds approvals by name in the command palette without switching tools', async ({ page }) => {
	await page.goto('/');
	await expect(page.getByTestId('open-approvals')).toBeVisible();
	await page.keyboard.press('Control+k');
	await page.keyboard.type('approvals');
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('approval-inbox')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.getByTestId('studio-launch')).toBeVisible();
});

test('a confirmed decision leaves the inbox even when the stream has not caught up', async ({ page }) => {
	await page.addInitScript(() => {
		const Original = window.EventSource;
		window.EventSource = class extends Original {
			constructor(url: string | URL, init?: EventSourceInit) {
				super(url, init);
				if (!new URL(url, location.href).pathname.endsWith('/agent-os/stream')) return;
				this.addEventListener(
					'SNAPSHOT',
					(e) => {
						const frame = JSON.parse((e as MessageEvent).data);
						this.close();
						const expiresAt = new Date(Date.now() + 60_000).toISOString();
						frame.payload.snapshot.pendingApprovals = [
							{
								id: 'prompt_demo',
								source: 'mcp',
								summary: 'Render a local preview',
								argsPreview: {},
								actionName: 'studio_render',
								status: 'pending',
								expiresAt,
								riskLevel: 'medium'
							},
							{
								id: 'local_demo',
								source: 'ui',
								summary: 'Send the selected release to two sites',
								argsPreview: {},
								actionName: 'studio_batch_publish_showrunners',
								status: 'pending',
								expiresAt,
								riskLevel: 'high'
							}
						];
						frame.payload.snapshot.approvalScopes = [
							{
								id: 'grant_demo',
								label: 'Preview access',
								allowedActions: ['studio_render'],
								maxCalls: 2,
								usedCalls: 0,
								expiresAt,
								status: 'active'
							}
						];
						setTimeout(() => {
							this.dispatchEvent(new MessageEvent('SNAPSHOT', { data: JSON.stringify(frame) }));
						}, 0);
					},
					{ once: true }
				);
			}
		};
	});
	let decisions = 0;
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route('**/api/local/agent-os/mode', async (route) => {
		const body = route.request().postDataJSON();
		if (body.promptId === 'local_demo') {
			await route.fulfill({ json: { ok: true, prompt: { id: body.promptId, status: 'approved' } } });
		} else if (body.action === 'decide_approval') {
			decisions++;
			await waiting;
			await route.fulfill({ json: { ok: true, prompt: { id: body.promptId, status: 'rejected' } } });
		} else if (body.action === 'revoke_scope') {
			await route.fulfill({ json: { ok: true, scope: { id: body.scopeId, status: 'revoked' } } });
		} else await route.abort();
	});
	// A batch can be accepted but only partially completed. No real action is run.
	await page.route('**/api/local/agent-os/chat', async (route) => {
		const body = route.request().postDataJSON();
		expect(body.approvalPromptId).toBe('local_demo');
		await route.fulfill({ json: { ok: true, data: { ok: true, succeededCount: 1, failedCount: 1 } } });
	});
	await page.goto('/?codrive=1&approval=prompt_demo');
	const inbox = page.getByTestId('approval-inbox');
	const reject = inbox
		.locator('[data-approval-id="prompt_demo"]')
		.getByRole('button', { name: 'Reject', exact: true });
	await reject.click();
	await expect(reject).toBeDisabled();
	await inbox.getByRole('button', { name: /Active scopes/ }).click();
	await inbox.getByRole('button', { name: 'Revoke' }).click();
	await expect(inbox).toContainText('No active scopes');
	await inbox.getByRole('button', { name: /Pending/ }).click();
	await expect(reject).toBeDisabled();
	release();
	await expect(reject).toHaveCount(0);
	await inbox.getByRole('button', { name: 'Approve & Run Once' }).click();
	await expect(inbox).toContainText('Check the action receipt');
	await expect(inbox).toContainText('No pending approvals');
	await page.keyboard.press('Escape');
	await page.getByTestId('open-approvals').click();
	await expect(reject).toHaveCount(0);
	expect(decisions).toBe(1);
});
test('window presence belongs to the shell through rail changes, reload and disconnect', async ({ page, context }) => {
	const endpoint = '/api/local/agent-os/door';
	const ids = async () => page.evaluate(async (url) => {
		const res = await fetch(url);
		const { status } = await res.json();
		return status.doors.map((door: { doorId: string }) => door.doorId) as string[];
	}, endpoint);
	await page.goto('/');
	await expect(page.getByTestId('open-approvals')).toBeVisible();
	await expect.poll(ids).toHaveLength(1);
	const [first] = await ids();
	expect(first).toMatch(/^[0-9a-f-]{36}$/);
	const other = await context.newPage();
	try {
		await other.goto('/?station=editor');
		await expect.poll(ids).toHaveLength(2);
		const second = (await ids()).find((id) => id !== first);
		expect(second).toBeDefined();
		await other.reload();
		await expect.poll(ids).toHaveLength(2);
		await expect.poll(ids).not.toContain(second);
		await expect.poll(ids).toContain(first);
	} finally {
		await other.close();
	}
	await expect.poll(ids).toEqual([first]);
	await page.getByTestId('open-approvals').click();
	await expect(page.getByTestId('approval-inbox')).toBeVisible();
	await expect(page.getByRole('button', { name: /Open all approvals in Voyager/ })).toHaveCount(0);
});

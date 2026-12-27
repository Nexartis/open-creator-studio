// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

test('inspect a Bezz selection on-device without loading or authorizing media', async ({ page }) => {
	const sample = JSON.parse(
		readFileSync('packages/agent-os/vectors/agent_collab_handoff_v1.json', 'utf8')
	).valid_playlist_handoff_v1;
	sample.target_app = 'open-creator-studio';
	sample.target_agent = 'co-drive';
	sample.playlist.title = 'Local review only';
	const file = () => ({
		name: 'playlist.json',
		mimeType: 'application/json',
		buffer: Buffer.from(JSON.stringify(sample))
	});
	await page.goto('/?station=editor');
	const rail = page.getByTestId('agent-codrive-rail');
	await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();
	if (!(await rail.isVisible())) {
		await page.keyboard.press('Control+k');
		await page.getByTestId('command-palette-input').fill('Open Co-Drive Agent Rail');
		await page.keyboard.press('Enter');
	}
	const panel = rail.getByTestId('playlist-review');
	await panel.locator('summary').first().click();
	const input = panel.getByLabel('Playlist JSON');
	await input.setInputFiles(file());
	await expect(panel.getByRole('status')).toContainText('without local file paths');
	for (const item of sample.playlist.items) {
		delete item.local_path;
		delete item.sidecar_path;
	}
	await input.setInputFiles(file());
	await expect(panel.getByText(sample.playlist.title)).toBeVisible();
	await expect(panel.getByRole('status')).toContainText('Unverified sender');
	await expect(panel.getByTestId('review-range')).toHaveText('00:00:00 – 00:05:27');
	await panel.getByRole('combobox').selectOption({ index: 1 });
	await expect(panel.getByTestId('review-range')).toHaveText('00:00:04 – 00:11:34');
	await panel.getByRole('button', { name: 'Clear review' }).click();
	await expect(panel.getByTestId('review-range')).toHaveCount(0);
	delete sample.cubicle_thread_id;
	delete sample.handover_uri;
	delete sample.target_destination;
	sample.specialist_intent = 'custom_review';
	const item = {
		asset_sha256: 'a'.repeat(64),
		duration_sec: 500,
		in_ms: 90000,
		media_type: 'video',
		out_ms: 150000,
		screening_verdict: 'unreviewed',
		size_bytes: 42,
		title: 'Selection 1'
	};
	const id = `pl_${createHash('sha256').update(JSON.stringify(item)).digest('hex')}`;
	sample.playlist = { id, title: 'Local review', item_count: 1, total_bytes: 42, items: [item] };
	await input.setInputFiles(file());
	await panel.getByText('Add a timecoded note').click();
	await expect(input).toHaveValue(/playlist\.json$/);
	const save = panel.getByRole('button', { name: 'Download note for Rocks' });
	await expect(save).toBeDisabled();
	await panel.getByLabel('Review note').fill('Check transition');
	await panel.getByLabel('Seconds from clip start').fill('60');
	await expect(save).toBeDisabled();
	await panel.getByLabel('Seconds from clip start').fill('0.0001');
	await expect(save).toBeDisabled();
	await panel.getByLabel('Seconds from clip start').fill('0.5');
	await expect(panel.getByText('Source time 00:01:30.500')).toBeVisible();
	const download = page.waitForEvent('download');
	await save.click();
	const reply = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
	expect(reply.playlist.id).toBe(id);
	expect(reply.playlist.items[0].screening_markers[0].position_ms).toBe(90500);
	await panel.getByRole('button', { name: 'Clear review' }).click();
	await expect(panel.getByLabel('Review note')).toHaveCount(0);
	await expect(input).toHaveValue('');
	sample.target_agent = 'nabu';
	await input.setInputFiles(file());
	await expect(panel.getByRole('status')).toContainText('addressed to Human Creativity Studio');
	await expect(panel.getByTestId('review-range')).toHaveCount(0);
});

test('MCP advertises read-only inspection and returns the same digest as local review', async ({
	request
}) => {
	const data = JSON.parse(
		readFileSync('packages/agent-os/vectors/agent_collab_handoff_v1.json', 'utf8')
	).valid_playlist_handoff_v1;
	data.target_app = 'open-creator-studio';
	data.target_agent = 'co-drive';
	const name = 'studio_inspect_playlist_handoff';
	const invoke = async (method: string, params: object) => {
		const res = await request.post('/api/mcp', { data: { jsonrpc: '2.0', id: 1, method, params } });
		expect(res.status()).toBe(200);
		return (await res.json()).result;
	};
	const { tools } = await invoke('tools/list', {});
	expect(tools.find((t: { name: string }) => t.name === name)?.annotations).toMatchObject({
		readOnlyHint: true,
		destructiveHint: false
	});
	const inspect = () => invoke('tools/call', { name, arguments: { document: JSON.stringify(data) } });
	const rejected = await inspect();
	expect(rejected.isError).toBe(true);
	expect(JSON.stringify(rejected)).not.toContain(data.playlist.items[0].local_path);
	for (const item of data.playlist.items) {
		delete item.local_path;
		delete item.sidecar_path;
	}
	const valid = await inspect();
	expect(valid.isError).toBe(false);
	const canonical = JSON.stringify(data, (_k, v) =>
		v && typeof v === 'object' && !Array.isArray(v)
			? Object.fromEntries(
					Object.keys(v)
						.sort()
						.map((k) => [k, v[k]])
				)
			: v
	);
	expect(valid.structuredContent.data).toEqual({
		status: 'inspected',
		untrusted: true,
		executed: false,
		itemCount: data.playlist.item_count,
		totalBytes: data.playlist.total_bytes,
		payloadSha256: createHash('sha256').update(canonical).digest('hex')
	});
	expect(JSON.stringify(valid)).not.toContain(data.playlist.title);
});

test('refreshes review cards on a connected desk without a reload', async ({ page }) => {
	await page.addInitScript(() => {
		const Original = window.EventSource;
		window.EventSource = class extends Original {
			constructor(url: string | URL, init?: EventSourceInit) {
				super(url, init);
				if (new URL(url, location.href).pathname.endsWith('/agent-os/stream')) {
					this.addEventListener('SNAPSHOT', () => {
						Object.assign(window, { reviewStream: this });
					});
				}
			}
		};
	});
	await page.goto('/?station=editor');
	await page.waitForFunction(() => 'reviewStream' in window);
	const rail = page.getByTestId('agent-codrive-rail');
	if (!(await rail.isVisible())) {
		await page.keyboard.press('Control+k');
		await page.getByTestId('command-palette-input').fill('Open Co-Drive Agent Rail');
		await page.keyboard.press('Enter');
	}
	const panel = rail.getByTestId('playlist-review');
	await panel.locator('summary').first().click();
	const sample = JSON.parse(
		readFileSync('packages/agent-os/vectors/agent_collab_handoff_v1.json', 'utf8')
	).valid_playlist_handoff_v1;
	sample.target_app = 'open-creator-studio';
	sample.target_agent = 'vela';
	sample.handoff_id = 'pho_' + crypto.randomUUID().replaceAll('-', '');
	sample.idempotency_key = 'idem_' + crypto.randomUUID().replaceAll('-', '');
	sample.created_at_utc = new Date().toISOString();
	sample.playlist.title = 'Connected inbox';
	for (const item of sample.playlist.items) {
		delete item.local_path;
		delete item.sidecar_path;
	}
	const lookup = async (body: Record<string, unknown>) =>
		page.evaluate(async (body) => {
			const res = await fetch('/api/local/agent-os/playlist-review', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'status', ...body })
			});
			return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
		}, body);
	const missing = {
		status: 404,
		cache: 'no-store',
		body: { ok: false, error: 'review_unavailable' }
	};
	expect(await lookup({ handoff: sample })).toEqual(missing);
	const stageStatus = await page.evaluate(async (handoff) => {
		const response = await fetch('/api/local/agent-os/playlist-review', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'stage', handoff })
		});
		return response.status;
	}, sample);
	expect(stageStatus).toBe(201);
	const pending = await lookup({ handoff: sample });
	expect(pending).toEqual({
		status: 200,
		cache: 'no-store',
		body: {
			ok: true,
			receipt: {
				schema_version: 'omarchy.playlist-review/v1',
				handoff_id: sample.handoff_id,
				payload_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
				source_app: 'omarchy-rocks',
				target_app: 'open-creator-studio',
				privacy_tier: 'standard',
				status: 'pending',
				untrusted: true,
				executed: false
			}
		}
	});
	expect(await lookup({ handoffId: sample.handoff_id })).toEqual(missing);
	expect(await lookup({ handoff: sample, principal: 'other' })).toEqual(missing);
	expect(await lookup({ handoff: { ...sample, intent_brief: 'changed' } })).toEqual(missing);
	const local = structuredClone(sample);
	local.playlist.items[0].local_path = '/private/example';
	expect(await lookup({ handoff: local })).toEqual(missing);
	const inbox = panel.getByTestId('staged-playlist-inbox');
	await expect(inbox).toContainText('Connected inbox');

	// Exercise both arrival and removal without making a real delegated request.
	const notify = (pending: boolean) => page.evaluate((pending) => {
		const stream: EventSource = Reflect.get(window, 'reviewStream');
		const type = 'DELEGATED_APPROVAL_UPDATED';
		const payload = { delegatedApprovals: pending ? [{
			id: 'fixture', status: 'pending', actionName: 'Inspect fixture', peerApp: 'omarchy-rocks',
			peerAgent: 'bezz', summary: 'Connected review', requestedScopes: ['inspect'],
			narrowedScopes: [], chainDepth: 1, maxOps: 1, gateTier: 'ExceptionGate',
			createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
			decidedAt: null
		}] : [] };
		stream.dispatchEvent(new MessageEvent(type, {
			data: JSON.stringify({ type, seq: pending ? 100000 : 100001, payload })
		}));
	}, pending);
	await notify(true);
	await expect(rail.getByTestId('delegated-approval-card')).toContainText('Connected review');
	await notify(false);
	await expect(rail.getByTestId('delegated-approval-card')).toHaveCount(0);
	await expect(inbox).toContainText('Connected inbox');

	// End the local fixture's pending state and verify the second live update.
	const decision = await page.evaluate(async (handoffId: string) => {
		const response = await fetch('/api/local/agent-os/playlist-review', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'decide', handoffId, decision: 'cancelled' })
		});
		return response.status;
	}, sample.handoff_id);
	expect(decision).toBe(200);
	expect(await lookup({ handoff: sample })).toEqual({
		...pending,
		body: { ok: true, receipt: { ...pending.body.receipt, status: 'cancelled' } }
	});
	await expect(inbox).toContainText('cancelled');
	await expect(inbox.getByPlaceholder('Optional review note…')).toHaveCount(0);
	// Picking the pathless file stays offline until the operator requests its receipt.
	const file = panel.getByLabel('Playlist JSON');
	const pick = (value: unknown) => file.setInputFiles({
		name: 'review.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value))
	});
	let lookups = 0;
	page.on('request', (r) => {
		if (r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/playlist-review')) lookups++;
	});
	await pick(sample);
	const check = panel.getByRole('button', { name: 'Check local receipt' });
	const result = panel.getByTestId('playlist-local-result');
	await expect(check).toBeVisible();
	expect(lookups).toBe(0);
	await check.click();
	await expect(result).toContainText('Last local check · cancelled');
	expect(lookups).toBe(1);
	await pick({ ...sample, intent_brief: 'changed' });
	await expect(result).toBeEmpty();
	await check.click();
	await expect(result).toContainText('No matching local result');
	await pick({ ...sample, playlist: { ...sample.playlist, title: 'Connected\u200b inbox' } });
	await expect(panel.getByText('Unverified sender', { exact: false })).toBeVisible();
	await expect(check).toHaveCount(0);
	expect(lookups).toBe(2);
	await pick(sample);
	await page.route('**/api/local/agent-os/playlist-review', route => route.fulfill({
		json: { ok: true, receipt: { ...pending.body.receipt, payload_sha256: '0'.repeat(64), status: 'approved' } }
	}));
	await check.click();
	await expect(result).toContainText('No matching local result');
	await panel.getByRole('button', {name:'Clear review'}).click();
	await expect(result).toHaveCount(0);
});

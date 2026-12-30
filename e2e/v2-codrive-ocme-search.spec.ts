// SPDX-License-Identifier: MIT
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const EXPECTED_CONNECTORS = [
	'Claude Desktop',
	'Claude Code',
	'Gemini CLI',
	'Codex CLI',
	'Cursor',
	'Antigravity',
	'Windsurf',
	'VS Code',
	'OpenCode',
	'Pi'
] as const;

const LOOPBACK_MCP_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/api\/mcp$/;

function buildSilentWavBuffer(durationSec = 0.25, sampleRate = 16_000): Buffer {
	const numSamples = Math.max(1, Math.floor(sampleRate * durationSec));
	const dataSize = numSamples * 2; // 16-bit mono PCM
	const buf = Buffer.alloc(44 + dataSize);
	buf.write('RIFF', 0, 'ascii');
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write('WAVE', 8, 'ascii');
	buf.write('fmt ', 12, 'ascii');
	buf.writeUInt32LE(16, 16); // PCM chunk size
	buf.writeUInt16LE(1, 20); // PCM format
	buf.writeUInt16LE(1, 22); // mono
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
	buf.writeUInt16LE(2, 32); // block align
	buf.writeUInt16LE(16, 34); // bits per sample
	buf.write('data', 36, 'ascii');
	buf.writeUInt32LE(dataSize, 40);
	return buf;
}

async function runPaletteCommand(page: Page, query: string) {
	await page.keyboard.press('Control+k');
	await expect(page.getByTestId('command-palette')).toBeVisible();
	await page.getByTestId('command-palette-input').fill(query);
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('command-palette')).toHaveCount(0);
}

test.describe('Human Creativity Studio — Co-Drive, MCP Connectors, Federated OCME Search & Security Guard E2E', () => {
	test('Blank Canvas Shell: loads with zero console/page errors and opens Connect Cubi & Assets tray cleanly', async ({
		page
	}) => {
		const consoleErrors: string[] = [];
		const pageErrors: string[] = [];
		const httpErrors: string[] = [];

		page.on('console', (msg) => {
			if (msg.type() === 'error') consoleErrors.push(msg.text());
		});
		page.on('pageerror', (err) => pageErrors.push(err.message));
		page.on('response', (res) => {
			if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`);
		});

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/');
		await expect(page).toHaveTitle(/Human Creativity Studio/);
		await expect(page.getByTestId('blank-canvas-workflow')).toBeVisible();
		await expect(page.getByTestId('blank-canvas-sidebar')).toBeVisible();

		await page.getByTestId('footer-connect-site-btn').click();
		await expect(page.getByTestId('connect-site-modal')).toBeVisible();
		await page.getByTestId('connect-site-modal').getByRole('button', { name: 'Done', exact: true }).click();
		await expect(page.getByTestId('connect-site-modal')).toHaveCount(0);

		expect(consoleErrors).toEqual([]);
		expect(pageErrors).toEqual([]);
		expect(httpErrors).toEqual([]);
	});

	test('MIT Agent-OS Co-Drive HUD: toggles rail, switches Observe/Co-Drive/Autopilot, locks Human Priority wheel, and keeps SSE alive when collapsed', async ({
		page,
		request
	}) => {
		// Raw loopback POST without operator nonce cookie must fail closed (anti-self-approval guard)
		const unauthModeRes = await request.post('/api/local/agent-os/mode', {
			data: { mode: 'autopilot' }
		});
		expect(unauthModeRes.status()).toBe(403);

		const unauthChatRes = await request.post('/api/local/agent-os/chat', {
			data: { message: 'autopilot mode' }
		});
		expect(unauthChatRes.status()).toBe(403);

		const unauthSelfDevRes = await request.post('/api/local/agent-os/self-dev', {
			data: { action: 'studio_dev_status' }
		});
		expect(unauthSelfDevRes.status()).toBe(403);

		// Bootstrap operator browser session cookie via GET / before resetting Agent-OS state
		const bootstrapRes = await request.get('/');
		expect(bootstrapRes.status()).toBe(200);

		const resetRes = await request.post('/api/local/agent-os/mode', {
			data: { mode: 'codrive', action: 'resume_wheel' }
		});
		expect(resetRes.status()).toBe(200);

		let streamRequestCount = 0;
		page.on('request', (req) => {
			if (new URL(req.url()).pathname === '/api/local/agent-os/stream') {
				streamRequestCount += 1;
			}
		});

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/?station=editor');
		await expect(page.getByText('Station 2 · Timeline & Visual Editor')).toBeVisible();
		await expect(page.getByTestId('agent-codrive-rail')).toHaveCount(0);

		try {
			// 1. Toggle Co-Drive rail open via Command Palette
			await runPaletteCommand(page, 'Open Co-Drive Agent Rail');

			const rail = page.getByTestId('agent-codrive-rail');
			await expect(rail).toBeVisible();

			// Wait for initial SSE connection to settle
			await expect(rail.locator('[title="Live stream active"]')).toBeVisible({ timeout: 10_000 });
			expect(streamRequestCount).toBe(1);

			// 2. Verify Observe / Co-Drive / Autopilot autonomy mode buttons
			const modeGroup = rail.getByRole('radiogroup', { name: 'Agent autonomy mode' });
			const observeRadio = modeGroup.getByRole('radio', { name: /^observe$/i });
			const codriveRadio = modeGroup.getByRole('radio', { name: /^codrive$/i });
			const autopilotRadio = modeGroup.getByRole('radio', { name: /^autopilot$/i });

			await expect(observeRadio).toBeVisible();
			await expect(codriveRadio).toBeVisible();
			await expect(autopilotRadio).toBeVisible();

			await observeRadio.click();
			await expect(observeRadio).toHaveAttribute('aria-checked', 'true');

			await autopilotRadio.click();
			await expect(autopilotRadio).toHaveAttribute('aria-checked', 'true');

			await codriveRadio.click();
			await expect(codriveRadio).toHaveAttribute('aria-checked', 'true');

			// 3. Verify "Take the Wheel" Human Priority Law toggle locks wheel and blocks agent navigation
			const wheelBtn = rail.getByTestId('take-wheel-btn');
			await expect(wheelBtn).toContainText('Take the Wheel');
			await wheelBtn.click();

			await expect(wheelBtn).toContainText('Resume Co-Drive');
			await expect(rail.locator('input[type="text"]')).toHaveAttribute(
				'placeholder',
				/Operator holds the wheel/i
			);

			const blockedCall = await request.post('/api/mcp', {
				data: {
					jsonrpc: '2.0',
					id: 101,
					method: 'tools/call',
					params: {
						name: 'studio_navigate_station',
						arguments: { station: 'audio' }
					}
				}
			});
			expect(blockedCall.status()).toBe(200);
			const blockedJson = (await blockedCall.json()) as {
				result?: { isError?: boolean; structuredContent?: { ok?: boolean; blockedBy?: string } };
			};
			expect(blockedJson.result?.isError).toBe(true);
			expect(blockedJson.result?.structuredContent?.blockedBy).toBe('human_wheel');

			// Release wheel so agent UI commands can drive the page over SSE
			await wheelBtn.click();
			await expect(wheelBtn).toContainText('Take the Wheel');

			// 4. Collapse Co-Drive rail and verify page-shell SSE stays alive (receives live UI_COMMAND without reopening stream)
			await rail.getByRole('button', { name: 'Collapse Co-Drive rail' }).click();
			await expect(rail).toHaveCount(0);

			const navCall = await request.post('/api/mcp', {
				data: {
					jsonrpc: '2.0',
					id: 102,
					method: 'tools/call',
					params: {
						name: 'studio_navigate_station',
						arguments: { station: 'audio' }
					}
				}
			});
			expect(navCall.status()).toBe(200);
			const navJson = (await navCall.json()) as {
				result?: { isError?: boolean; structuredContent?: { ok?: boolean } };
			};
			expect(navJson.result?.isError).toBe(false);
			expect(navJson.result?.structuredContent?.ok).toBe(true);

			// UI reacts live over the still-open page-shell SSE connection even while Co-Drive rail is collapsed
			await expect(page.getByText('Station 3 · Audio, Loudness & Waveform Peaks')).toBeVisible({
				timeout: 10_000
			});
			expect(streamRequestCount).toBe(1);
		} finally {
			await request.post('/api/local/agent-os/mode', {
				data: { mode: 'codrive', action: 'resume_wheel' }
			});
		}
	});

	test('Connect Agent Modal & Connectors: renders all 10 external MCP IDE connectors with loopback http:// endpoint and closes on Escape', async ({
		page,
		request
	}) => {
		const apiRes = await request.get('/api/local/agent-os/connectors');
		expect(apiRes.status()).toBe(200);
		const apiBody = (await apiRes.json()) as {
			ok: boolean;
			endpointUrl: string;
			connectors: Array<{ id: string; name: string; endpointUrl: string }>;
		};
		expect(apiBody.ok).toBe(true);
		expect(apiBody.endpointUrl).toMatch(LOOPBACK_MCP_RE);
		expect(apiBody.connectors).toHaveLength(10);
		for (const conn of apiBody.connectors) {
			expect(conn.endpointUrl).toMatch(LOOPBACK_MCP_RE);
		}

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/');
		await page.getByTestId('sidebar-connect-agent-btn').click();

		const modal = page.getByTestId('connect-agent-modal');
		await expect(modal).toBeVisible();
		await modal.getByTestId('connect-tab-connectors').click();
		await expect(modal).toContainText(apiBody.endpointUrl);

		for (const connectorName of EXPECTED_CONNECTORS) {
			await expect(modal.getByText(connectorName, { exact: true })).toBeVisible();
		}

		// Pressing Escape closes the modal immediately
		await page.keyboard.press('Escape');
		await expect(modal).toHaveCount(0);
	});

	test('Federated OCME Remix Search & Bulk Port Drawer: renders Station 1 & Station 5 search UI, queries federated catalog, and scans folder with 10,000-bps split presets', async ({
		page,
		request
	}) => {
		const targetCatalogSite =
			process.env.E2E_LIVE === '1'
				? 'https://creatorcubi.link'
				: await (async () => {
						const projRes = await request.get('/api/projects');
						const projJson = (await projRes.json()) as {
							projects?: Array<{ cubiSiteUrl?: string }>;
						};
						return projJson.projects?.[0]?.cubiSiteUrl || 'https://creatorcubi.link';
					})();

		// 1. Verify /api/publish/cubi fails closed without operator nonce cookie, then bootstrap session
		const unauthPublishRes = await request.post('/api/publish/cubi', {
			data: {
				action: 'search_remix_catalog',
				query: '',
				cubiSiteUrl: targetCatalogSite,
				mediaType: 'all',
				limit: 10
			}
		});
		expect(unauthPublishRes.status()).toBe(403);

		const bootstrapRes = await request.get('/');
		expect(bootstrapRes.status()).toBe(200);

		// Verify federated OCME remix catalog API against deterministic mock (or live creatorcubi.link when E2E_LIVE=1)
		const liveSearchRes = await request.post('/api/publish/cubi', {
			data: {
				action: 'search_remix_catalog',
				query: '',
				cubiSiteUrl: targetCatalogSite,
				mediaType: 'all',
				limit: 10
			}
		});
		expect(liveSearchRes.status()).toBe(200);
		const liveSearchJson = (await liveSearchRes.json()) as {
			ok: boolean;
			schema: string;
			succeededSites: string[];
			sitesQueried: string[];
			items: unknown[];
		};
		expect(liveSearchJson.ok).toBe(true);
		expect(liveSearchJson.schema).toBe('ocme-remix-catalog-v1');
		expect(liveSearchJson.succeededSites.length).toBeGreaterThanOrEqual(1);
		expect(liveSearchJson.succeededSites).toContain(targetCatalogSite);

		// 2. Station 1: open OCME Remix Search toggle & verify query input, media filters, and site-fleet popover
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto('/?station=lab');
		await expect(page.getByText('Station 1 · Open Model Lab & Media Ingest')).toBeVisible();

		const labRemixToggle = page.getByTestId('lab-remix-search-toggle');
		await expect(labRemixToggle).toHaveAttribute('aria-expanded', 'false');
		await labRemixToggle.click();
		await expect(labRemixToggle).toHaveAttribute('aria-expanded', 'true');

		const labSearchPanel = page.getByTestId('ocme-remix-search-panel');
		await expect(labSearchPanel).toBeVisible();
		await expect(labSearchPanel.getByTestId('remix-search-input')).toBeVisible();

		const labMediaFilter = labSearchPanel.getByRole('group', { name: 'Media type filter' });
		await expect(labMediaFilter.getByRole('button', { name: 'All', exact: true })).toBeVisible();
		await expect(labMediaFilter.getByRole('button', { name: 'Audio', exact: true })).toBeVisible();
		await expect(labMediaFilter.getByRole('button', { name: 'Video', exact: true })).toBeVisible();

		await labSearchPanel.getByTestId('remix-sites-popover-btn').click();
		const labSitesDialog = labSearchPanel.getByRole('dialog', { name: 'Federated OCME Catalog Sites' });
		await expect(labSitesDialog).toBeVisible();
		await expect(labSitesDialog.getByText('Federated CubiCube Sites')).toBeVisible();
		await labSitesDialog.getByRole('button', { name: 'Close site manager' }).click();
		await expect(labSitesDialog).toHaveCount(0);

		// 3. Station 5 (StationOcmeCloud): verify OCME Remix Search panel & live UI search
		await runPaletteCommand(page, 'OCME & Cubi Cloud');
		await expect(page.getByText(/Station 5 · OCME Cloud, Remix Catalog/i)).toBeVisible();

		const pubSearchPanel = page.getByTestId('ocme-remix-search-panel');
		await expect(pubSearchPanel).toBeVisible();
		await expect(pubSearchPanel.getByTestId('remix-search-input')).toBeVisible();

		const pubMediaFilter = pubSearchPanel.getByRole('group', { name: 'Media type filter' });
		await pubMediaFilter.getByRole('button', { name: 'Audio', exact: true }).click();
		await pubMediaFilter.getByRole('button', { name: 'Video', exact: true }).click();
		await pubMediaFilter.getByRole('button', { name: 'All', exact: true }).click();

		await pubSearchPanel.getByTestId('remix-sites-popover-btn').click();
		const pubSitesDialog = pubSearchPanel.getByRole('dialog', { name: 'Federated OCME Catalog Sites' });
		await expect(pubSitesDialog).toBeVisible();
		await pubSitesDialog.getByRole('button', { name: 'Close site manager' }).click();
		await expect(pubSitesDialog).toHaveCount(0);

		// Run live search from Station 5 UI and verify site diagnostics pill renders
		await pubSearchPanel.getByTestId('remix-search-submit').click();
		await expect(pubSearchPanel.getByText(/\d+\/\d+ sites responded/)).toBeVisible({ timeout: 15_000 });

		// 4. Open Bulk Port Drawer and verify folder-scan UI + 10,000-bps split presets render cleanly
		const healthRes = await request.get('/api/health');
		expect(healthRes.status()).toBe(200);
		const healthJson = (await healthRes.json()) as { mediaRoot?: { path?: string } };
		const mediaRootPath = healthJson.mediaRoot?.path;
		expect(mediaRootPath).toBeTruthy();

		const bulkScanDir = join(mediaRootPath!, `e2e-bulk-port-${Date.now()}`);
		mkdirSync(bulkScanDir, { recursive: true });
		writeFileSync(join(bulkScanDir, 'notes.txt'), 'Non-media fixture');

		try {
			await page.getByTestId('toggle-bulk-port-btn').click();
			const drawer = page.getByTestId('bulk-port-drawer');
			await expect(drawer).toBeVisible();
			await expect(drawer.getByTestId('bulk-port-folder-input')).toBeVisible();
			await expect(drawer.getByTestId('bulk-port-scan-btn')).toBeVisible();

			await drawer.getByTestId('bulk-port-folder-input').fill(bulkScanDir);
			await drawer.getByTestId('bulk-port-scan-btn').click();

			await expect(drawer.getByTestId('bulk-port-no-results')).toContainText('Skipped 1');
			writeFileSync(join(bulkScanDir, '01_demo_stem.wav'), buildSilentWavBuffer());
			await drawer.getByTestId('bulk-port-scan-btn').click();

			// Verify scanned preview table & 10,000-bps Split Preset controls render cleanly
			await expect(drawer.getByText(/1 of 1 selected/i)).toBeVisible({ timeout: 10_000 });
			await expect(drawer.getByTestId('bulk-port-no-results')).toHaveCount(0);
			await expect(drawer.getByText('Skipped 1 entry')).toBeVisible();
			await expect(drawer.getByText('10,000-bps Split Preset')).toBeVisible();
			await expect(drawer.getByRole('button', { name: /Project Splits/i })).toBeVisible();
			await expect(drawer.getByRole('button', { name: '100% Solo', exact: true })).toBeVisible();

			// Switch to 100% Solo split preset with a valid email and confirm 10,000 bps verification
			await drawer.getByRole('button', { name: '100% Solo', exact: true }).click();
			await drawer.getByPlaceholder('creator@domain.com').fill('artist@openstudio.example');
			await expect(drawer.getByText(/1 creator\(s\) · 10,000 bps verified/i)).toBeVisible();
		} finally {
			rmSync(bulkScanDir, { recursive: true, force: true });
		}
	});

	test('Security Guard E2E: blocks non-loopback Host (403) and completes loopback MCP initialize (200) + notifications/initialized (202)', async ({
		request
	}) => {
		// 1. DNS-rebinding Host guard MUST reject non-loopback Host with HTTP 403
		const evilHostRes = await request.get('/api/mcp', {
			headers: { Host: 'evil.example' }
		});
		expect(evilHostRes.status()).toBe(403);
		const evilHostJson = (await evilHostRes.json()) as { ok?: boolean; error?: string };
		expect(evilHostJson.ok).toBe(false);
		expect(evilHostJson.error).toBe('non_loopback_host_refused');

		// 2. Non-loopback Origin header MUST also be refused with HTTP 403
		const evilOriginRes = await request.post('/api/mcp', {
			headers: { Origin: 'https://evil.example' },
			data: {
				jsonrpc: '2.0',
				id: 1,
				method: 'ping'
			}
		});
		expect(evilOriginRes.status()).toBe(403);
		const evilOriginJson = (await evilOriginRes.json()) as { ok?: boolean; error?: string };
		expect(evilOriginJson.ok).toBe(false);
		expect(evilOriginJson.error).toBe('non_loopback_origin_refused');

		// 3. Loopback MCP Streamable HTTP handshake: initialize -> HTTP 200
		const initRes = await request.post('/api/mcp', {
			data: {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: {
						name: 'playwright-v2-e2e',
						version: '1.0.0'
					}
				}
			}
		});
		expect(initRes.status()).toBe(200);
		expect(initRes.headers()['mcp-protocol-version']).toBe('2025-06-18');
		const sessionId = initRes.headers()['mcp-session-id'];
		expect(sessionId).toBeTruthy();

		const initJson = (await initRes.json()) as {
			jsonrpc?: string;
			id?: number;
			result?: {
				protocolVersion?: string;
				serverInfo?: { name?: string };
			};
		};
		expect(initJson.jsonrpc).toBe('2.0');
		expect(initJson.id).toBe(1);
		expect(initJson.result?.protocolVersion).toBe('2025-06-18');
		expect(initJson.result?.serverInfo?.name).toBe('open-creator-studio');

		// 4. Loopback MCP notification: notifications/initialized -> HTTP 202 with empty body
		const notifRes = await request.post('/api/mcp', {
			headers: { 'mcp-session-id': sessionId! },
			data: {
				jsonrpc: '2.0',
				method: 'notifications/initialized'
			}
		});
		expect(notifRes.status()).toBe(202);
		expect(notifRes.headers()['mcp-protocol-version']).toBe('2025-06-18');
		expect(await notifRes.text()).toBe('');
	});
});

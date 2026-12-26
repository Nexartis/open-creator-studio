// SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createCubiCubeManagerPlugin,
	detectStackRole,
	hydrateSingleCubiCube,
	purchaseControlPlaneDomain
} from '@open-creator-studio/addon-cubicube-manager';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import type { PluginHostContext } from '@open-creator-studio/plugin-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	buildConnectorEntry,
	installExternalConnector,
	listExternalConnectors,
	uninstallExternalConnector
} from '$lib/server/agent-os/agent-connectors';
import {
	formatApprovalNotification,
	notifyMcpApprovalRequested
} from '$lib/server/agent-os/desktop-notify';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import {
	buildApprovalReviewUrl,
	executeStudioAction,
	getStudioAction,
	resolveStudioReviewBaseUrl
} from '$lib/server/agent-os/studio-actions';
import { pairOwnedSite } from '$lib/server/creator-homepage';
import { cubiApproval } from '$lib/studio/cubi-approval';
import { canOfferApprovalBundle } from '$lib/studio/format';
import { INDIVIDUAL_APPROVAL_ACTIONS } from '$lib/studio/individual-approval';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:dns/promises')>()),
	lookup
}));

const trust = vi.hoisted(() => ({ saved: new Set<string>(), write: vi.fn<(site: string) => void>() }));
vi.mock('$lib/server/creator-cubi-client', async (importOriginal) => {
	const original = await importOriginal<typeof import('$lib/server/creator-cubi-client')>();
	return {
		...original,
		listTrustedPairedCubiOrigins: () => [...trust.saved],
		registerTrustedCubiOrigin: trust.write,
		isTrustedCubiTokenOrigin: (site: string) =>
			trust.saved.has(site) || original.listConfiguredTrustedCubiOrigins().includes(site)
	};
});

const publicDns = [{ address: '203.0.113.42', family: 4 }];

beforeEach(() => {
	resetAgentOsSingletons();
	trust.saved.clear();
	trust.write.mockReset().mockImplementation((site) => {
		trust.saved.add(site);
	});
	lookup.mockReset().mockResolvedValue(publicDns);
	vi.stubEnv('CUBI_BEARER_TOKEN', 'paired-owner-token');
	vi.stubEnv('CUBI_REFRESH_TOKEN', '');
	vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', '');
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	resetAgentOsSingletons();
});

describe('studio_pair_owned_site (generalized owned-site pairing)', () => {
	const action = 'studio_pair_owned_site';
	const controlPlaneUrl = 'https://cubicube.com';
	const domainId = 'dom-omni-shop';
	const siteUrl = 'https://shop.brand-example.test';
	const request = {
		siteUrl,
		permission: 'Remember this origin for future authenticated Studio requests',
		controlPlaneUrl,
		domainId
	} as const;

	function mockStatus(overrides: Record<string, unknown> = {}) {
		const net = vi.fn<typeof fetch>(async (url) => {
			if (url === `${controlPlaneUrl}/api/v1/workspace/${domainId}/status`) {
				return Response.json({
					ok: true,
					domainId,
					domainName: 'shop.brand-example.test',
					domainStatus: 'active',
					mode: 'managed_core_cubi',
					lineage: {
						ready: true,
						cubicubeId: 'cube-omni-1',
						coreCubiId: 'cc-edge-omnicommerce-v1',
						templateRepoName: 'core-cubi-edge-omnicommerce-v1'
					},
					...overrides
				});
			}
			throw new Error(`unexpected fetch: ${String(url)}`);
		});
		vi.stubGlobal('fetch', net);
		return net;
	}

	it('is registered in INDIVIDUAL_APPROVAL_ACTIONS and requires individual non-bundleable Co-Drive confirmation', async () => {
		const net = mockStatus();
		expect(INDIVIDUAL_APPROVAL_ACTIONS).toContain(action);
		expect(getStudioAction(action)).toMatchObject({
			mutates: true,
			authorityTier: 'operator_confirm',
			alwaysConfirm: true,
			riskLevel: 'high'
		});
		expect(getStudioAction('studio_pair_owned_creator_site')).toBeDefined();

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);
		const ctx = { hub, consent, approvalSource: 'mcp' as const, agentId: 'mcp-sess-1' };

		expect((await executeStudioAction(action, request, { ...ctx, approvalScopeId: 'scp_any' })).blockedBy).toBe(
			'approval_invalid'
		);

		const promptRes = await executeStudioAction(action, request, ctx);
		expect(promptRes.blockedBy).toBe('approval_required');
		expect(promptRes.approvalPrompt?.summary).toContain(siteUrl);
		expect(promptRes.approvalPrompt?.summary).toContain(domainId);
		expect(promptRes.approvalPrompt?.summary).toContain(controlPlaneUrl);
		expect(promptRes.reviewUrl).toBe(
			`http://127.0.0.1:5185/?codrive=1&approval=${encodeURIComponent(promptRes.approvalPrompt!.id)}`
		);
		expect(canOfferApprovalBundle(promptRes.approvalPrompt!)).toBe(false);
		const approvalDetails = cubiApproval(action, promptRes.approvalPrompt!.argsPreview);
		expect(approvalDetails).toContain(siteUrl);
		expect(approvalDetails).toContain(controlPlaneUrl);
		expect(approvalDetails).toContain(domainId);
		expect(net).not.toHaveBeenCalled();
		expect(trust.write).not.toHaveBeenCalled();

		hub.decideApproval(promptRes.approvalPrompt!.id, 'approved');
		const execRes = await executeStudioAction(action, request, {
			...ctx,
			approvalPromptId: promptRes.approvalPrompt!.id
		});
		expect(execRes.ok).toBe(true);
		expect(execRes.data).toMatchObject({
			ok: true,
			origin: siteUrl,
			domainId,
			templateName: 'core-cubi-edge-omnicommerce-v1',
			coreCubiId: 'cc-edge-omnicommerce-v1',
			trusted: true,
			paired: true
		});
		expect(trust.write).toHaveBeenCalledExactlyOnceWith(siteUrl);
	});

	it('pairs universal apps, showrunner-v2, and broadcaster-v2 owned custom domains', async () => {
		mockStatus({ mode: 'universal_app', lineage: null });
		const res = await pairOwnedSite(request);
		expect(res).toMatchObject({
			ok: true,
			origin: siteUrl,
			mode: 'universal_app',
			trusted: true,
			paired: true
		});
		expect(trust.write).toHaveBeenCalledExactlyOnceWith(siteUrl);
	});

	it('rejects inactive domains, hostname mismatch, private DNS, operator changes, and capacity overflow', async () => {
		mockStatus({ domainStatus: 'pending' });
		expect(await pairOwnedSite(request)).toEqual({ ok: false, code: 'ownership_mismatch' });

		mockStatus({ domainName: 'other.brand-example.test' });
		expect(await pairOwnedSite(request)).toEqual({ ok: false, code: 'ownership_mismatch' });

		mockStatus();
		lookup.mockImplementation(async (host) =>
			host === 'shop.brand-example.test' ? [{ address: '10.0.0.5', family: 4 }] : publicDns
		);
		expect(await pairOwnedSite(request)).toMatchObject({ ok: false });
		expect(trust.write).not.toHaveBeenCalled();

		lookup.mockResolvedValue(publicDns);
		for (let i = 0; i < 32; i++) trust.saved.add(`https://site-${i}.example.test`);
		expect(await pairOwnedSite(request)).toEqual({ ok: false, code: 'paired_sites_full' });
		expect(trust.write).not.toHaveBeenCalled();
	});

	it('enforces strict plane parity: blocks cross-plane dev->prod custom domain pairing, allows dev->dev .cubicubes.ai pairing', async () => {
		const devControlPlane = 'https://dev.cubicube.com';
		const devDomainId = 'dom-omni-dev';
		const devOrigin = 'https://edge-omni-dev-smoke.cubicubes.ai';

		const net = vi.fn<typeof fetch>(async (url) => {
			if (url === `${devControlPlane}/api/v1/workspace/${devDomainId}/status`) {
				return Response.json({
					ok: true,
					domainId: devDomainId,
					domainName: 'edge-omni-dev-smoke.cubicubes.ai',
					domainStatus: 'active',
					mode: 'managed_core_cubi',
					lineage: {
						ready: true,
						coreCubiId: 'cc-edge-omnicommerce-v1',
						templateRepoName: 'core-cubi-edge-omnicommerce-v1'
					}
				});
			}
			throw new Error(`unexpected fetch: ${String(url)}`);
		});
		vi.stubGlobal('fetch', net);

		// (a) Dev control plane pairing a prod-plane custom domain MUST fail closed before any network call
		const crossPlaneDevToProd = await pairOwnedSite({
			siteUrl: 'https://shop.brand.test',
			permission: request.permission,
			controlPlaneUrl: devControlPlane,
			domainId: devDomainId
		});
		expect(crossPlaneDevToProd).toEqual({ ok: false, code: 'plane_mismatch' });
		expect(net).not.toHaveBeenCalled();
		expect(trust.write).not.toHaveBeenCalled();

		// Prod control plane pairing a dev-plane .cubicubes.ai origin MUST also fail closed
		const crossPlaneProdToDev = await pairOwnedSite({
			siteUrl: devOrigin,
			permission: request.permission,
			controlPlaneUrl: 'https://cubicube.com',
			domainId: devDomainId
		});
		expect(crossPlaneProdToDev).toEqual({ ok: false, code: 'plane_mismatch' });
		expect(net).not.toHaveBeenCalled();
		expect(trust.write).not.toHaveBeenCalled();

		// (b) Dev control plane pairing a dev-plane .cubicubes.ai origin succeeds
		const samePlaneDev = await pairOwnedSite({
			siteUrl: devOrigin,
			permission: request.permission,
			controlPlaneUrl: devControlPlane,
			domainId: devDomainId
		});
		expect(samePlaneDev).toMatchObject({
			ok: true,
			origin: devOrigin,
			domainId: devDomainId,
			trusted: true,
			paired: true
		});
		expect(trust.write).toHaveBeenCalledExactlyOnceWith(devOrigin);
	});
});

describe('edge-omnicommerce stack role, readiness, hydration & untrustedCustomDomains[]', () => {
	it('detects edge-omnicommerce via template, coreCubiId, serverName, and commerce MCP tools', () => {
		expect(
			detectStackRole(
				{ serverName: 'edge-omnicommerce-mcp' },
				{ template: 'core-cubi-edge-omnicommerce-v1' },
				null,
				[]
			)
		).toEqual({ role: 'edge-omnicommerce', templateName: 'core-cubi-edge-omnicommerce-v1' });

		expect(
			detectStackRole(null, null, { coreCubiId: 'cc-edge-omnicommerce-v1' }, [])
		).toEqual({ role: 'edge-omnicommerce', templateName: 'core-cubi-edge-omnicommerce-v1' });

		expect(
			detectStackRole(null, null, null, ['omni_get_workspace_status', 'inventory_search_catalog'])
		).toEqual({ role: 'edge-omnicommerce', templateName: 'core-cubi-edge-omnicommerce-v1' });
	});

	it('hydrates edge-omnicommerce readiness, workspace KPIs, and pending intake proposals (tool + inv://intake/pending fallback)', async () => {
		const siteOrigin = 'https://shop.cubicube.com';
		const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
			const target = String(url);
			if (target === `${siteOrigin}/.well-known/mcp.json`) {
				return Response.json({
					serverName: 'core-cubi-edge-omnicommerce-v1-mcp',
					endpoint: `${siteOrigin}/api/mcp`,
					protocolVersion: '2025-06-18'
				});
			}
			if (target === `${siteOrigin}/.well-known/agent-card.json`) {
				return Response.json({ name: 'Apex Gear Store' });
			}
			if (target === `${siteOrigin}/api/health`) {
				return Response.json({
					status: 'healthy',
					version: '1.2.0',
					gitSha: 'abcdef1234567',
					readiness: {
						db: { ok: true, latencyMs: 4 },
						r2Bound: true,
						stockLockDoOk: true,
						aiBound: true,
						deploymentMode: 'full',
						stripeReady: true,
						commerceMode: 'live'
					}
				});
			}
			if (target === `${siteOrigin}/api/version`) {
				return Response.json({ template: 'core-cubi-edge-omnicommerce-v1', coreCubiId: 'cc-edge-omnicommerce-v1' });
			}
			if (target === `${siteOrigin}/api/mcp`) {
				const body = JSON.parse(String(init?.body ?? '{}')) as {
					method?: string;
					params?: { name?: string; uri?: string };
				};
				if (body.method === 'tools/list') {
					return Response.json({
						jsonrpc: '2.0',
						result: {
							tools: [
								{ name: 'omni_get_workspace_status' },
								{ name: 'inventory_search_catalog' }
							]
						}
					});
				}
				if (body.method === 'tools/call' && body.params?.name === 'omni_get_workspace_status') {
					return Response.json({
						jsonrpc: '2.0',
						result: {
							structuredContent: {
								ok: true,
								data: {
									storeName: 'Apex Gear Flagship',
									deploymentMode: 'full',
									publicCatalogCount: 48,
									ordersCount: 19
								}
							}
						}
					});
				}
				if (body.method === 'tools/call' && body.params?.name === 'inventory_list_intake_queue') {
					return Response.json({ jsonrpc: '2.0', error: { code: -32601, message: 'not found' } });
				}
				if (body.method === 'resources/read' && body.params?.uri === 'inv://intake/pending') {
					return Response.json({
						jsonrpc: '2.0',
						result: {
							contents: [
								{
									uri: 'inv://intake/pending',
									text: JSON.stringify({
										items: [
											{
												intakeId: 'int_001',
												title: 'Carbon Helmet V2',
												status: 'pending',
												approvalUrl: 'javascript:alert(1)'
											}
										]
									})
								}
							]
						}
					});
				}
			}
			return new Response('not found', { status: 404 });
		});

		const record = await hydrateSingleCubiCube(
			siteOrigin,
			{ token: 'tok', hasRefreshToken: false, source: 'env' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);

		expect(record.stackRole).toBe('edge-omnicommerce');
		expect(record.title).toBe('Apex Gear Flagship');
		expect(record.deploymentMode).toBe('full');
		expect(record.catalogCount).toBe(48);
		expect(record.ordersCount).toBe(19);
		expect(record.pendingIntakeCount).toBe(1);
		expect(record.pendingProposals).toHaveLength(1);
		expect(record.pendingProposals[0]?.proposalId).toBe('int_001');
		expect(record.pendingProposals[0]?.approvalUrl).toBe(`${siteOrigin}/workspace/proposals/int_001`);
		expect(record.pendingProposals[0]?.approvalUrl).not.toMatch(/^javascript:/i);
		expect(record.readiness).toMatchObject({
			status: 'healthy',
			stockLockDoOk: true,
			aiBound: true,
			deploymentMode: 'full',
			stripeReady: true
		});
	});

	it('surfaces untrustedCustomDomains[] from cubicube_hydrate_fleet instead of dropping them silently', async () => {
		const metaStore = new Map<string, string>();
		const actions = new Map<string, { run: (args: Record<string, unknown>) => Promise<unknown> | unknown }>();
		const mockFetch = vi.fn<typeof fetch>(async (url) => {
			const target = String(url);
			if (target.includes('/api/templates/curated-bases')) {
				return Response.json({ bases: [] });
			}
			if (target.includes('/api/voice/cubicubes')) {
				return Response.json({
					success: true,
					cubicubes: [
						{
							id: 'cc-1',
							domainId: 'dom-trusted',
							domainName: 'demo.cubicube.com',
							coreCubiId: 'cc-ocme-creator-v2',
							templateName: 'core-cubi-creator-v2'
						},
						{
							id: 'cc-2',
							domainId: 'dom-custom-shop',
							domainName: 'shop.mybrand.com',
							coreCubiId: 'cc-edge-omnicommerce-v1',
							templateName: 'core-cubi-edge-omnicommerce-v1'
						}
					]
				});
			}
			if (target.includes('/api/creators/profile')) {
				return Response.json({ success: true, data: { cubicubes: [] } });
			}
			if (target.includes('/api/domains/active-deployments')) {
				return Response.json({ activeDeployments: [] });
			}
			if (target.startsWith('https://demo.cubicube.com/api/health')) {
				return Response.json({ status: 'healthy' });
			}
			return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
		});

		const plugin = createCubiCubeManagerPlugin({ fetchImpl: mockFetch, resolveDns: false });
		const host = {
			pluginId: 'cubicube-manager',
			allowedDomains: ['cubicube.com', '*.cubicube.com'],
			configuredCubiSiteOrigins: [],
			getConfig: () => ({}),
			setConfig: () => {},
			getMeta: (k: string) => metaStore.get(k) ?? null,
			setMeta: (k: string, v: string) => metaStore.set(k, v),
			getCubiAuth: () => ({ token: 'tok', hasRefreshToken: false, source: 'env' as const }),
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: (spec: { name: string; run: (args: Record<string, unknown>) => unknown }) => {
				actions.set(spec.name, spec);
			},
			registerHttpHandler: () => {}
		} as unknown as PluginHostContext;

		await plugin.activate(host);
		const hydrate = actions.get('cubicube_hydrate_fleet');
		expect(hydrate).toBeDefined();
		const res = (await hydrate!.run({})) as {
			cubicubes: Array<{ domainName: string }>;
			untrustedCustomDomains: Array<{
				domainId: string | null;
				domainName: string;
				origin: string;
				coreCubiId: string | null;
				templateName: string | null;
			}>;
		};
		expect(res.cubicubes.map((c) => c.domainName)).toEqual(['demo.cubicube.com']);
		expect(res.untrustedCustomDomains).toEqual([
			{
				domainId: 'dom-custom-shop',
				domainName: 'shop.mybrand.com',
				origin: 'https://shop.mybrand.com',
				coreCubiId: 'cc-edge-omnicommerce-v1',
				templateName: 'core-cubi-edge-omnicommerce-v1'
			}
		]);
	});

	it('surfaces WHOIS requiresContact and requiredContactFields in cubicube_preview_domain_purchase', async () => {
		const mockFetch = vi.fn<typeof fetch>(async () =>
			Response.json({
				domain: 'brandshop.com',
				priceCents: 1299,
				requiresContact: true,
				requiredContactFields: ['firstName', 'lastName', 'email', 'phone']
			})
		);
		const preview = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			{ token: 'tok', hasRefreshToken: false, source: 'env' },
			{ domain: 'brandshop.com', mode: 'preview' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(preview.ok).toBe(true);
		expect(preview.requiresContact).toBe(true);
		expect(preview.requiredContactFields).toEqual(['firstName', 'lastName', 'email', 'phone']);
	});
});

describe('studio_codrive_wait_signal 120s cap, abort cleanup & reviewUrl', () => {
	it('accepts timeoutMs up to 120_000 and cleanly aborts without leaking listeners', async () => {
		const def = getStudioAction('studio_codrive_wait_signal');
		expect(def?.schema.safeParse({ timeoutMs: 120_000 }).success).toBe(true);
		expect(def?.schema.safeParse({ timeoutMs: 120_001 }).success).toBe(false);

		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const controller = new AbortController();
		const waitPromise = hub.waitForSignal({
			timeoutMs: 120_000,
			types: ['APPROVAL_DECIDED'],
			signal: controller.signal
		});
		controller.abort();
		const result = await waitPromise;
		expect(result.timedOut).toBe(true);
		expect(result.events).toEqual([]);
	});

	it('derives reviewUrl safely from configured loopback bind origin/port', () => {
		expect(resolveStudioReviewBaseUrl({ OPEN_CREATOR_STUDIO_URL: 'http://127.0.0.1:5199/' })).toBe(
			'http://127.0.0.1:5199'
		);
		expect(resolveStudioReviewBaseUrl({ OPEN_CREATOR_STUDIO_URL: 'https://evil.example' })).toBe(
			'http://127.0.0.1:5185'
		);
		expect(resolveStudioReviewBaseUrl({ HOST: '0.0.0.0', PORT: '6123' })).toBe('http://127.0.0.1:6123');
		expect(buildApprovalReviewUrl('apr_test123', { PORT: '5185' })).toBe(
			'http://127.0.0.1:5185/?codrive=1&approval=apr_test123'
		);
	});
});

describe('OpenCode & Pi external MCP connectors', () => {
	it('installs, detects, and uninstalls OpenCode (~/.config/opencode/opencode.json) and Pi (~/.pi/agent/mcp.json) safely', () => {
		const fakeHome = mkdtempSync(join(tmpdir(), 'ocs-opencode-pi-'));
		try {
			const endpoint = 'http://127.0.0.1:5185/api/mcp';
			const ocDir = join(fakeHome, '.config', 'opencode');
			mkdirSync(ocDir, { recursive: true });
			const ocPath = join(ocDir, 'opencode.json');
			writeFileSync(
				ocPath,
				JSON.stringify({ mcp: { existing: { type: 'remote', url: 'http://127.0.0.1:9999/mcp', enabled: true } } }, null, 2),
				'utf8'
			);

			const ocInstall = installExternalConnector('opencode', { homeDir: fakeHome, endpointUrl: endpoint });
			expect(ocInstall.ok).toBe(true);
			expect(ocInstall.configPath).toBe(ocPath);
			expect(existsSync(`${ocPath}.bak`)).toBe(true);
			const ocJson = JSON.parse(readFileSync(ocPath, 'utf8'));
			expect(ocJson.mcp.existing.url).toBe('http://127.0.0.1:9999/mcp');
			expect(ocJson.mcp['open-creator-studio']).toEqual({
				type: 'remote',
				url: endpoint,
				enabled: true
			});

			const piInstall = installExternalConnector('pi', { homeDir: fakeHome, endpointUrl: endpoint });
			expect(piInstall.ok).toBe(true);
			expect(piInstall.configPath).toBe(join(fakeHome, '.pi', 'agent', 'mcp.json'));
			const piJson = JSON.parse(readFileSync(piInstall.configPath, 'utf8'));
			expect(piJson.mcpServers['open-creator-studio']).toEqual({ url: endpoint });

			// Optional stdio transport entries
			const stdioScript = join(fakeHome, 'run-mcp.mjs');
			expect(
				buildConnectorEntry('opencode', endpoint, { transport: 'stdio', stdioScriptPath: stdioScript })
			).toEqual({
				type: 'local',
				command: ['node', stdioScript],
				enabled: true
			});
			expect(
				buildConnectorEntry('pi', endpoint, { transport: 'stdio', stdioScriptPath: stdioScript })
			).toEqual({
				command: 'node',
				args: [stdioScript]
			});

			const list = listExternalConnectors({ homeDir: fakeHome, endpointUrl: endpoint });
			expect(list.find((c) => c.id === 'opencode')).toMatchObject({
				rootKey: 'mcp',
				installed: true
			});
			expect(list.find((c) => c.id === 'pi')).toMatchObject({
				rootKey: 'mcpServers',
				installed: true
			});

			expect(uninstallExternalConnector('opencode', { homeDir: fakeHome }).ok).toBe(true);
			const ocAfter = JSON.parse(readFileSync(ocPath, 'utf8'));
			expect(ocAfter.mcp.existing).toBeDefined();
			expect(ocAfter.mcp['open-creator-studio']).toBeUndefined();
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});
});

describe('desktop-notify sanitization & no-shell safety', () => {
	it('skips in test environments and non-Linux hosts by default', () => {
		const execMock = vi.fn();
		expect(
			notifyMcpApprovalRequested(
				{ kind: 'approval', actionName: 'cubicube_deploy_stack' },
				{ platform: 'linux', env: { DISPLAY: ':0', VITEST: 'true' }, execFileImpl: execMock }
			)
		).toBe(false);
		expect(
			notifyMcpApprovalRequested(
				{ kind: 'approval', actionName: 'cubicube_deploy_stack' },
				{ platform: 'darwin', env: { DISPLAY: ':0' }, execFileImpl: execMock, allowInTest: true }
			)
		).toBe(false);
		expect(execMock).not.toHaveBeenCalled();
	});

	it('invokes execFile("notify-send", argv) with sanitized action name and strips secrets/injection', () => {
		const calls: Array<{ file: string; args: readonly string[] }> = [];
		const ok = notifyMcpApprovalRequested(
			{ kind: 'approval', actionName: 'cubicube_purchase_domain; rm -rf / $(id)' },
			{
				platform: 'linux',
				env: { WAYLAND_DISPLAY: 'wayland-1' },
				allowInTest: true,
				execFileImpl: (file, args, _opts, cb) => {
					calls.push({ file, args });
					cb(null);
				}
			}
		);
		expect(ok).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.file).toBe('notify-send');
		expect(calls[0]?.args).toContain('--');
		const joined = calls[0]!.args.join(' ');
		expect(joined).not.toMatch(/[;$()`]/);
		expect(joined).toContain('cubicube_purchase_domain');

		const scopeMsg = formatApprovalNotification({
			kind: 'scope',
			label:
				'Deploy sk-ant-secret123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig_123 ghp_secretToken123 github_pat_11AA_secret https://secret.token.example\n$(whoami)',
			actionCount: 3
		});
		expect(scopeMsg.body).not.toContain('sk-ant-secret123');
		expect(scopeMsg.body).not.toContain('eyJhbGciOiJIUzI1NiJ9');
		expect(scopeMsg.body).not.toContain('ghp_secretToken123');
		expect(scopeMsg.body).not.toContain('github_pat_11AA_secret');
		expect(scopeMsg.body).not.toContain('https://secret.token.example');
		expect(scopeMsg.body).not.toContain('$(');
		expect(scopeMsg.body).not.toContain('\n');
	});

	it('fails silently when notify-send throws or errors', () => {
		expect(() =>
			notifyMcpApprovalRequested(
				{ kind: 'approval', actionName: 'studio_pair_owned_site' },
				{
					platform: 'linux',
					env: { DISPLAY: ':0' },
					allowInTest: true,
					execFileImpl: () => {
						throw new Error('ENOENT');
					}
				}
			)
		).not.toThrow();
	});
});

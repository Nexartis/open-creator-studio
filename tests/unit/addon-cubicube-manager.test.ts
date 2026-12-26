// SPDX-License-Identifier: MIT
// End-to-end unit & integration tests for External Add-On Package Management
// and the default-installed `@open-creator-studio/addon-cubicube-manager` package.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	ALLOWED_DNS_RECORD_TYPES,
	assertSafeClientOutboundUrl,
	CUBICUBE_MANAGER_MANIFEST,
	createCubiCubeManagerPlugin,
	createDomainDnsRecord,
	deleteDomainDnsRecord,
	deployFullStackCubiCube,
	domainContactSchema,
	enableDomainWww,
	fetchControlPlaneFleet,
	getControlPlaneDomainOrderStatus,
	hydrateSingleCubiCube,
	listDomainDnsRecords,
	listDomainSubdomains,
	manageDomainUrlForward,
	normalizeSafeCubiOrigin,
	parsePositiveDnsRecordId,
	prepareCustomDomainSubdomain,
	purchaseControlPlaneDomain,
	REQUIRED_DOMAIN_CONTACT_FIELDS,
	requestPrivateDev,
	searchControlPlaneDomains,
	validateDnsRecordHost
} from '@open-creator-studio/addon-cubicube-manager';
import { verifiedDevSetupUrl } from '@open-creator-studio/addon-cubicube-manager/types';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import {
	isAllowedPluginDomain,
	type PluginHostContext,
	type PluginHttpHandler,
	PluginManifestSchema
} from '@open-creator-studio/plugin-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectScopedToolsForTurn } from '../../src/lib/server/agent-os/agent-backend';
import { routeLocalDeterministicCommand } from '../../src/lib/server/agent-os/omarchy-bridge';
import {
	executeStudioAction,
	getStudioAction,
	listAllStudioActions,
	listMcpToolDefinitions
} from '../../src/lib/server/agent-os/studio-actions';
import {
	activatePlugin,
	createPluginHostContextForTests,
	deactivatePlugin,
	dispatchPluginHttpRequest,
	ensurePluginsBootstrapped,
	installLocalPluginPackage,
	listActiveCopilotSkills,
	listInstalledPlugins,
	resetPluginManagerForTests,
	uninstallPluginPackage
} from '../../src/lib/server/plugins/manager';
import { studioRegistries } from '../../src/lib/server/plugins/registry';
import { resetStudioStoreSingleton } from '../../src/lib/server/studio-store';

describe('External Add-On Package Manager & @open-creator-studio/addon-cubicube-manager', () => {
	const tempDirs: string[] = [];

	function makeTempDir(prefix: string): string {
		const dir = mkdtempSync(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(() => {
		resetPluginManagerForTests();
		resetStudioStoreSingleton();
		delete process.env.OPEN_CREATOR_DATA_DIR;
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('auto-activates the CubiCube add-on and registers its station, tools and skill', async () => {
		process.env.OPEN_CREATOR_DATA_DIR = makeTempDir('ocs-addon-data-');
		resetPluginManagerForTests();

		await ensurePluginsBootstrapped();

		const plugins = listInstalledPlugins();
		const cc = plugins.find((p) => p.id === 'cubicube-manager');
		expect(cc).toBeDefined();
		expect(cc?.enabled).toBe(true);
		expect(cc?.source).toBe('bundled');
		expect(cc?.packageName).toBe('@open-creator-studio/addon-cubicube-manager');
		expect(cc?.activeStations).toEqual(['cubicubes']);
		expect(cc?.activeSkills).toEqual(['cubicube-fullstack-builder']);
		expect(cc?.activeMcpTools).toHaveLength(CUBICUBE_MANAGER_MANIFEST.contributes?.mcpTools?.length ?? 0);
		expect(getStudioAction('cubicube_get_dev_review')?.mutates).toBe(false);

		const pluginJson = JSON.parse(
			readFileSync(resolve(process.cwd(), 'packages/addon-cubicube-manager/plugin.json'), 'utf8')
		) as { contributes: { mcpTools: string[] } };
		expect(pluginJson.contributes.mcpTools).toEqual(CUBICUBE_MANAGER_MANIFEST.contributes?.mcpTools);

		expect(getStudioAction('cubicube_list_subdomains')?.authorityTier).toBe('observe');
		expect(getStudioAction('cubicube_list_subdomains')?.mutates).toBe(false);
		expect(getStudioAction('cubicube_list_dns_records')?.authorityTier).toBe('observe');
		expect(getStudioAction('cubicube_list_dns_records')?.mutates).toBe(false);
		expect(getStudioAction('cubicube_preview_domain_purchase')?.authorityTier).toBe('observe');
		expect(getStudioAction('cubicube_preview_domain_purchase')?.mutates).toBe(false);
		for (const confirmTool of [
			'cubicube_prepare_subdomain',
			'cubicube_enable_www',
			'cubicube_purchase_domain',
			'cubicube_open_billing_portal',
			'cubicube_create_dns_record',
			'cubicube_delete_dns_record'
		]) {
			const spec = getStudioAction(confirmTool);
			expect(spec?.authorityTier).toBe('operator_confirm');
			expect(spec?.riskLevel).toBe('high');
			expect(spec?.alwaysConfirm).toBe(true);
			expect(spec?.mutates).toBe(true);
		}

		// Station registered in unified registry
		expect(studioRegistries.stations.get('cubicubes')?.componentKey).toBe('cubicube-manager');

		// MCP tools dynamically visible
		const mcpNames = new Set(listMcpToolDefinitions().map((t) => t.name));
		for (const toolName of CUBICUBE_MANAGER_MANIFEST.contributes?.mcpTools ?? []) {
			expect(mcpNames.has(toolName)).toBe(true);
		}

		// Copilot skill registered + deterministic navigation works
		expect(listActiveCopilotSkills().some((s) => s.id === 'cubicube-fullstack-builder')).toBe(true);
		const nav = routeLocalDeterministicCommand('open cubicubes');
		expect(nav.matched).toBe(true);
		if (nav.matched) {
			expect(nav.args.station).toBe('cubicubes');
		}

		// Scoped tool selection includes cubicubes tools when prompt asks about CubiCubes
		const scoped = selectScopedToolsForTurn('hydrate my cubicube full stack', listAllStudioActions(), {
			mode: 'codrive',
			station: 'cubicubes'
		});
		expect(scoped.some((t) => t.name === 'cubicube_hydrate_fleet')).toBe(true);

		// Plugin HTTP sub-route responds 200 while active
		const stateRes = await dispatchPluginHttpRequest('cubicube-manager', {
			method: 'GET',
			path: 'state',
			query: {},
			body: undefined,
			headers: {}
		});
		expect(stateRes.status).toBe(200);

		// Deactivate cleanly unmounts station, MCP tools, skill, and HTTP handler
		const deact = await deactivatePlugin('cubicube-manager');
		expect(deact.ok).toBe(true);
		expect(studioRegistries.stations.has('cubicubes')).toBe(false);
		expect(listActiveCopilotSkills().some((s) => s.id === 'cubicube-fullstack-builder')).toBe(false);
		expect(listMcpToolDefinitions().some((t) => t.name === 'cubicube_list_fleet')).toBe(false);

		const inactiveRes = await dispatchPluginHttpRequest('cubicube-manager', {
			method: 'GET',
			path: 'state',
			query: {},
			body: undefined,
			headers: {}
		});
		expect(inactiveRes.status).toBe(404);

		// Re-activate restores everything cleanly
		const react = await activatePlugin('cubicube-manager');
		expect(react.ok).toBe(true);
		expect(studioRegistries.stations.has('cubicubes')).toBe(true);
		expect(listMcpToolDefinitions().some((t) => t.name === 'cubicube_list_fleet')).toBe(true);
	});

	it('sends the private Dev decision to the control plane and preserves stale responses', async () => {
		const origin = 'https://cubicube.com';
		const auth = { token: 'test-bearer', source: 'keyring' as const, hasRefreshToken: false };
		const decision = {
			action: 'replace' as const,
			generation: 4, activity: 2, releaseId: 'release-1', candidateId: 'candidate-2',
			confirmed: true
		};
		const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
			Response.json({ ok: false, error: 'dev_conflict' }, { status: 409 })
		);
		const result = await requestPrivateDev(origin, auth, '123', decision, { fetchImpl });
		expect(result).toEqual({ status: 409, body: { ok: false, error: 'dev_conflict' } });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(fetchImpl).toHaveBeenCalledWith(`${origin}/api/v1/workspace/123/dev`, expect.objectContaining({
			method: 'POST', redirect: 'error', body: JSON.stringify(decision),
			headers: { authorization: 'Bearer test-bearer', accept: 'application/json', 'content-type': 'application/json' }
		}));
	});

	it('validates private Dev confirmations, build requests and fleet membership', async () => {
		let handle: PluginHttpHandler | undefined;
		const fetchImpl = vi.fn<typeof fetch>();
		const meta = JSON.stringify({
			controlPlaneUrl: 'https://cubicube.com', connectedControlPlane: true, cubicubes: [{ domainId: '123' }]
		});
		await createCubiCubeManagerPlugin({ fetchImpl }).activate({
			pluginId: 'cubicube-manager',
			getConfig: <T extends Record<string, unknown>>() => ({}) as T,
			setConfig: () => {},
			getMeta: () => meta,
			setMeta: () => {},
			getCubiAuth: () => ({ token: 'test-bearer', source: 'keyring', hasRefreshToken: false }),
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: () => {},
			registerHttpHandler: (h) => { handle = h; }
		});
		expect(handle).toBeDefined();
		const publish = await handle!({
			method: 'POST', path: 'dev', query: {}, headers: {},
			body: { action: 'publish', domainId: '123', releaseId: 'release-1', candidateId: null, activity: 1, generation: 2 }
		});
		expect(publish.status).toBe(400);
		const foreign = await handle!({ method: 'GET', path: 'dev', query: { domainId: '456' }, headers: {}, body: null });
		expect(foreign.status).toBe(404);
		expect(fetchImpl).not.toHaveBeenCalled();

		const state = {
			appId: 'shop', host: 'dev.bajautv.com', generation: 2, activity: 1, releaseId: 'release-1',
			candidateId: null, reviewer: null, canReplace: true, canPublish: false, canBuild: true,
			blockers: [], services: [], feedback: []
		};
		const queue = {
			method: 'POST', path: 'dev', query: {}, headers: {},
			body: { action: 'build', domainId: '123', releaseId: 'release-1', candidateId: null, activity: 1, generation: 2 }
		};
		expect((await handle!(queue)).status).toBe(400);
		expect((await handle!({ ...queue, body: { ...queue.body, requestId: 'missing-uuid' } })).status).toBe(400);
		expect(fetchImpl).not.toHaveBeenCalled();

		const requestId = 'ae1cd12b-fcf5-4ed3-a963-ae55acda671e';
		const { domainId, ...build } = queue.body;
		fetchImpl.mockResolvedValueOnce(Response.json({ ok: true, dev: state, queue: 'accepted' }, { status: 202 }));
		const queued = await handle!({
			...queue,
			body: { ...build, domainId, requestId, sourceUrl: 'https://example.com', artifact: 'unused' }
		});
		expect(queued).toEqual({ status: 202, body: { ok: true, dev: state } });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const [target, init] = fetchImpl.mock.calls[0];
		expect(target).toBe('https://cubicube.com/api/v1/workspace/123/dev');
		expect(init?.method).toBe('POST');
		expect(JSON.parse(String(init?.body))).toEqual({ ...build, requestId });
	});

	it('derives only the authorized CubiCube setup link for a fleet domain, including a plan blocker', async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		let handle: PluginHttpHandler | undefined;
		let controlPlaneUrl = 'https://dev.cubicube.com';
		let source: 'control-plane' | 'manual' = 'control-plane';
		let connectedControlPlane = true;
		const origin = 'https://tenant.cubicubes.ai';
		await createCubiCubeManagerPlugin({ fetchImpl }).activate({
			pluginId: 'cubicube-manager',
			getConfig: <T extends Record<string, unknown>>() => ({}) as T,
			setConfig: () => {},
			getMeta: () => JSON.stringify({
				controlPlaneUrl, connectedControlPlane, cubicubes: [{ domainId: 'shop_123.4', source, origin }]
			}),
			setMeta: () => {},
			getCubiAuth: () => ({ token: 'test-bearer', source: 'keyring', hasRefreshToken: false }),
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: () => {},
			registerHttpHandler: (handler) => { handle = handler; }
		});
		const read = (domainId = 'shop_123.4') => handle!({
			method: 'GET', path: 'dev', query: { domainId, controlPlaneUrl: 'https://spoof.invalid' }, headers: {}, body: null
		});
		const blocker = () => Response.json({
			error: 'DEV_PLAN_UNAVAILABLE', setupUrl: 'https://spoof.invalid/?token=untrusted'
		}, { status: 409 });
		fetchImpl.mockResolvedValueOnce(blocker());
		expect(await read()).toEqual({
			status: 409,
			body: {
				ok: false, error: 'DEV_PLAN_UNAVAILABLE',
				setupUrl: 'https://dev.cubicube.com/workspace/shop_123.4/dev/setup'
			}
		});
		expect(fetchImpl).toHaveBeenCalledWith(
			'https://dev.cubicube.com/api/v1/workspace/shop_123.4/dev', expect.objectContaining({ method: 'GET' })
		);
		source = 'manual';
		fetchImpl.mockResolvedValueOnce(blocker());
		expect((await read()).body).toEqual({ ok: false, error: 'DEV_PLAN_UNAVAILABLE' });
		source = 'control-plane';
		controlPlaneUrl = 'https://customer.cubicube.com';
		fetchImpl.mockResolvedValueOnce(blocker());
		expect((await read()).body).toEqual({ ok: false, error: 'DEV_PLAN_UNAVAILABLE' });
		connectedControlPlane = false;
		expect((await read()).body).toEqual({ ok: false, error: 'dev_app_not_in_fleet' });
		expect((await read('other-app')).body).toEqual({ ok: false, error: 'dev_app_not_in_fleet' });
	});

	it('rejects untrusted setup destinations and unsafe path segments', () => {
		const control = 'https://cubicube.com';
		const live = 'https://bajautv.example';
		expect(verifiedDevSetupUrl(control, 'baja-shop_3', live)).toBe(`${control}/workspace/baja-shop_3/dev/setup`);
		for (const target of [
			'https://sub.cubicube.com', 'http://cubicube.com', 'https://cubicube.com:8443',
			'https://cubicube.com.example', 'https://cubicube.com@bad.example', 'https://bad@cubicube.com',
			'https://cubicube.com/next', 'https://cubicube.com/?token=secret', 'https://cubicube.com/#secret'
		]) expect(verifiedDevSetupUrl(target, 'baja-shop_3', live)).toBeNull();
		for (const domainId of ['.', '..', '../elsewhere', 'a/b', 'a?token=bad', 'a%2Felsewhere', 'a#token']) {
			expect(verifiedDevSetupUrl(control, domainId, live)).toBeNull();
		}
		expect(verifiedDevSetupUrl(control, 'baja-shop_3', control)).toBeNull();
	});

	it('returns short-lived access links only for explicit access to the verified Dev host', async () => {
		const dev = {
			appId: 'shop', host: 'dev.bajautv.com', generation: 2, activity: 1, releaseId: 'release-1',
			candidateId: null, reviewer: null, canReplace: true, canPublish: false, blockers: [],
			services: [], feedback: []
		};
		const token = 'example_code_only_for_this_test';
		const accessUrl = `https://dev.bajautv.com/.well-known/cubicube-dev/session#${token}`;
		const auth = { token: 'test-bearer', source: 'keyring' as const, hasRefreshToken: false };
		const decision = { action: 'access' as const, generation: 2, activity: 1, releaseId: 'release-1', candidateId: null };
		const request = (value: string, access = true) => requestPrivateDev(
			'https://cubicube.com', auth, '123', access ? decision : undefined,
			{ fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true, dev, accessUrl: value })) }
		);
		const parsedDev = { ...dev, canBuild: false };
		expect((await request(accessUrl)).body).toEqual({ ok: true, dev: parsedDev, accessUrl });
		expect((await request(accessUrl, false)).body).toEqual({ ok: true, dev: parsedDev });
		for (const value of [
			accessUrl.replace('dev.bajautv.com', 'bajautv.com'),
			accessUrl.replace('dev.bajautv.com', 'dev.bajautv.com:8443'),
			accessUrl.replace('cubicube-dev/session', 'another-path'),
			accessUrl.replace('#', '?code=')
		]) {
			expect(await request(value)).toEqual({ status: 502, body: { ok: false, error: 'HOST_UNVERIFIED' } });
		}
	});

	it('installs, activates, and uninstalls an external user add-on package directory cleanly', async () => {
		process.env.OPEN_CREATOR_DATA_DIR = makeTempDir('ocs-ext-data-');
		resetPluginManagerForTests();
		await ensurePluginsBootstrapped();

		const externalPkgDir = makeTempDir('ocs-external-addon-');
		writeFileSync(
			join(externalPkgDir, 'plugin.json'),
			JSON.stringify(
				{
					id: 'sample-external-station',
					name: 'Sample External Pack',
					version: '1.2.0',
					apiVersion: '1.0',
					license: 'MIT',
					description: 'Third-party community station test package.',
					capabilities: ['ui:station', 'skill:register'],
					contributes: {
						stations: ['community-deck'],
						skills: ['community-helper']
					}
				},
				null,
				2
			)
		);

		const installed = await installLocalPluginPackage(externalPkgDir);
		expect(installed.ok).toBe(true);
		expect(installed.plugin?.id).toBe('sample-external-station');
		expect(installed.plugin?.source).toBe('user');
		expect(installed.plugin?.enabled).toBe(true);
		expect(studioRegistries.stations.has('community-deck')).toBe(true);
		expect(listActiveCopilotSkills().some((s) => s.id === 'community-helper')).toBe(true);

		// Bundled add-on refuses uninstall
		const denyBundled = await uninstallPluginPackage('cubicube-manager');
		expect(denyBundled.ok).toBe(false);

		// User add-on uninstalls cleanly
		const removed = await uninstallPluginPackage('sample-external-station');
		expect(removed.ok).toBe(true);
		expect(studioRegistries.stations.has('community-deck')).toBe(false);
		expect(listInstalledPlugins().some((p) => p.id === 'sample-external-station')).toBe(false);
	});

	it('hydrates full-stack Creator v2 & Showrunner v2 CubiCubes from cubicube.com control plane and queues Pegasus deploy', async () => {
		const metaStore = new Map<string, string>();
		let httpHandler: PluginHttpHandler | null = null;
		const registeredActions = new Map<string, (args: Record<string, unknown>) => unknown>();

		const mockFetch = (async (input: string | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes('cubicube.com/api/templates/curated-bases')) {
				return new Response(
					JSON.stringify({
						success: true,
						bases: [
							{
								id: 'core-cubi-creator-v2',
								slug: 'core-cubi-creator-v2',
								displayName: 'Creator Cubi v2 Full Stack',
								description: 'Worker + D1 + R2 + OCME + MCP',
								category: 'creator',
								tags: ['fullstack', 'mcp']
							}
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.includes('cubicube.com/api/voice/cubicubes')) {
				return new Response(
					JSON.stringify({
						success: true,
						cubicubes: [
							{
								id: 'cc_1',
								domainId: 'dom_1',
								domainName: 'maya.creatorcubi.link',
								cubiTitle: 'Maya Sound Lab',
								deploymentCount: 4
							},
							{
								id: 'cc_2',
								domainId: 'dom_2',
								domainName: 'nightshow.cubicube.com',
								cubiTitle: 'Night Showrunner',
								deploymentCount: 2
							}
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.includes('cubicube.com/api/creators/profile')) {
				return new Response(JSON.stringify({ success: true, data: { cubicubes: [] } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.includes('cubicube.com/api/domains/active-deployments')) {
				return new Response(JSON.stringify({ activeDeployments: [], count: 0 }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.includes('cubicube.com/api/subdomains/prepare-platform')) {
				return new Response(
					JSON.stringify({
						success: true,
						subdomainId: 'dom_new_1',
						domainName: 'synthwave.cubicube.com'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.includes('cubicube.com/api/cubicubes/deploy')) {
				const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
				expect(parsed.subdomain_name).toBeUndefined();
				return new Response(
					JSON.stringify({
						success: true,
						deployment_id: 'deploy-abc-123',
						domainStatus: 'queued',
						message: 'Queued full-stack build'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.includes('maya.creatorcubi.link/.well-known/mcp.json')) {
				return new Response(
					JSON.stringify({
						protocolVersion: '2025-06-18',
						serverName: 'core-cubi-creator-v2-mcp',
						endpoint: 'https://maya.creatorcubi.link/api/mcp'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.includes('nightshow.cubicube.com/.well-known/mcp.json')) {
				return new Response(
					JSON.stringify({
						protocolVersion: '2025-06-18',
						serverName: 'core-cubi-showrunner-v2-mcp',
						siteDid: 'did:webvh:nightshow.cubicube.com:site:main',
						endpoint: 'https://nightshow.cubicube.com/api/mcp'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/health')) {
				return new Response(
					JSON.stringify({
						status: 'healthy',
						version: '2.0.0',
						gitSha: 'aa7c6e2',
						d1LatencyMs: 6,
						readiness: { db: { ok: true, latencyMs: 6 }, r2Bound: true, commerceMode: 'stripe_connect' }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/mcp')) {
				const rpc = JSON.parse(String(init?.body ?? '{}')) as {
					method?: string;
					params?: { name?: string };
				};
				if (rpc.method === 'tools/list') {
					const tools = url.includes('nightshow')
						? [{ name: 'showrunner_get_site_info' }, { name: 'showrunner_list_channels' }]
						: [{ name: 'cubi_get_site_config' }, { name: 'cubi_get_archetype' }];
					return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools } }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
				const tool = rpc.params?.name;
				if (tool === 'cubi_get_archetype') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 2,
							result: {
								structuredContent: {
									archetypeId: 'music-dj',
									modules: { remixCatalog: true, audioPlayerBar: true }
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 3,
						result: {
							structuredContent: {
								collections: [{ id: 'c1' }],
								releases: [{ did: 'r1' }],
								channels: [{ id: 'ch1' }],
								playlists: [],
								proposals: []
							}
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response(JSON.stringify({}), { status: 404 });
		}) as unknown as typeof fetch;

		const plugin = createCubiCubeManagerPlugin({ fetchImpl: mockFetch });
		const host: PluginHostContext = {
			pluginId: 'cubicube-manager',
			getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => ({}) as T,
			setConfig: () => {},
			getMeta: (k) => metaStore.get(k) ?? null,
			setMeta: (k, v) => {
				metaStore.set(k, v);
			},
			getCubiAuth: () => ({
				token: 'sentinel-test-jwt-1234567890',
				refreshToken: 'sentinel-refresh-123456',
				email: 'maya@example.com',
				hasRefreshToken: true,
				source: 'keyring'
			}),
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: (spec) => {
				registeredActions.set(spec.name, (args) => spec.run(args as never));
			},
			registerHttpHandler: (h) => {
				httpHandler = h;
			}
		};

		await plugin.activate(host);
		expect(httpHandler).toBeTruthy();

		// Hydrate full fleet via HTTP handler
		const hydrateRes = await httpHandler!({
			method: 'POST',
			path: 'hydrate',
			query: {},
			body: { controlPlaneUrl: 'https://cubicube.com', includeActiveProject: false },
			headers: {}
		});
		expect(hydrateRes.status).toBe(200);
		const body = hydrateRes.body as {
			ok: boolean;
			state: {
				connectedControlPlane: boolean;
				templates: Array<{ id: string }>;
				cubicubes: Array<{
					domainName: string;
					stackRole: string;
					archetypeId?: string | null;
					readiness: { d1LatencyMs?: number | null };
				}>;
			};
		};
		expect(body.ok).toBe(true);
		expect(body.state.connectedControlPlane).toBe(true);
		expect(body.state.templates[0].id).toBe('core-cubi-creator-v2');
		expect(body.state.cubicubes).toHaveLength(2);

		const maya = body.state.cubicubes.find((c) => c.domainName === 'maya.creatorcubi.link');
		const showrunner = body.state.cubicubes.find((c) => c.domainName === 'nightshow.cubicube.com');
		expect(maya?.stackRole).toBe('creator-v2');
		expect(maya?.archetypeId).toBe('music-dj');
		expect(maya?.readiness.d1LatencyMs).toBe(6);
		expect(showrunner?.stackRole).toBe('showrunner-v2');

		// Queue full-stack deploy via MCP action
		const deployAction = registeredActions.get('cubicube_deploy_stack');
		expect(deployAction).toBeDefined();
		const deployResult = (await deployAction!({
			subdomainName: 'synthwave',
			platformDomain: 'cubicube.com',
			coreCubiId: 'core-cubi-creator-v2',
			aiPrompt: 'Dark studio hub'
		})) as { ok: boolean; deploymentId?: string; domainName?: string };
		expect(deployResult.ok).toBe(true);
		expect(deployResult.deploymentId).toBe('deploy-abc-123');
		expect(deployResult.domainName).toBe('synthwave.cubicube.com');
	});

	it('refuses SSRF private/metadata hosts and plaintext non-loopback HTTP in CubiCube URLs', () => {
		expect(() => normalizeSafeCubiOrigin('http://169.254.169.254')).toThrow();
		expect(() => normalizeSafeCubiOrigin('https://192.168.1.5')).toThrow();
		expect(() => normalizeSafeCubiOrigin('http://evil.example.com')).toThrow();
		expect(normalizeSafeCubiOrigin('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
		expect(normalizeSafeCubiOrigin('maya.creatorcubi.link')).toBe('https://maya.creatorcubi.link');
	});

	it('persists rotated Sentinel access & refresh tokens via onTokenRotated on 401 refresh', async () => {
		const persisted: Array<{ token: string; refreshToken?: string | null }> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/.well-known/mcp.json')) {
				return new Response(JSON.stringify({ tools: [{ name: 'broadcaster_get_channel_info' }] }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/api/health')) {
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/api/version')) {
				return new Response(JSON.stringify({ tag: '2.0.0', template: 'core-cubi-broadcaster-v2' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/api/auth/refresh')) {
				return new Response(
					JSON.stringify({
						access_token: 'rotated-access-token-123456',
						refresh_token: 'rotated-refresh-token-123456'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/mcp')) {
				const authHdr = new Headers(init?.headers).get('authorization');
				if (authHdr === 'Bearer stale-access-token-123456') {
					return new Response(JSON.stringify({ error: 'expired' }), { status: 401 });
				}
				const rpc = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
				if (rpc.method === 'tools/list') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: { tools: [{ name: 'broadcaster_get_channel_info' }] }
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 2,
						result: { structuredContent: { name: 'E/ACC TV', items: [], proposals: [] } }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 404 });
		}) as unknown as typeof fetch;

		const record = await hydrateSingleCubiCube(
			'https://eacc.tv',
			{
				token: 'stale-access-token-123456',
				refreshToken: 'initial-refresh-token-123456',
				hasRefreshToken: true,
				source: 'keyring',
				onTokenRotated: (next) => {
					persisted.push(next);
				}
			},
			{ fetchImpl: mockFetch }
		);

		expect(record.title).toBe('E/ACC TV');
		expect(persisted.length).toBeGreaterThanOrEqual(1);
		expect(persisted[0]).toEqual({
			token: 'rotated-access-token-123456',
			refreshToken: 'rotated-refresh-token-123456'
		});
	});

	it('resolves templateSlug via curated-bases with auth + buildFlowSessionId and forwards on deployFullStackCubiCube', async () => {
		const postedPayloads: Array<Record<string, unknown>> = [];
		const templateRequestAuthHeaders: Array<string | null> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.includes('/api/templates/curated-bases')) {
				const headers = new Headers(init?.headers);
				templateRequestAuthHeaders.push(headers.get('authorization'));
				return new Response(
					JSON.stringify({
						success: true,
						bases: [
							{
								id: 'cc-broadcaster-uuid',
								slug: 'core-cubi-broadcaster-v2',
								displayName: 'Broadcaster v2'
							}
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/cubicubes/deploy')) {
				postedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
				return new Response(
					JSON.stringify({
						success: true,
						deployment_id: 'dep-broadcaster-7',
						domainStatus: 'queued'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 404 });
		}) as unknown as typeof fetch;

		const okRes = await deployFullStackCubiCube(
			'https://cubicube.com',
			{ token: 'sentinel-jwt-1234567890', source: 'keyring', hasRefreshToken: false },
			{
				domainId: 'domain-eacc-tv',
				domainName: 'eacc.tv',
				templateSlug: 'core-cubi-broadcaster-v2',
				buildFlowSessionId: 'bfs_invite_ch7'
			},
			{ fetchImpl: mockFetch }
		);

		expect(okRes.ok).toBe(true);
		expect(okRes.deploymentId).toBe('dep-broadcaster-7');
		expect(templateRequestAuthHeaders[0]).toBe('Bearer sentinel-jwt-1234567890');
		expect(postedPayloads).toHaveLength(1);
		expect(postedPayloads[0]).toMatchObject({
			domain_id: 'domain-eacc-tv',
			domain_name: 'eacc.tv',
			core_cubi_id: 'cc-broadcaster-uuid',
			build_flow_session_id: 'bfs_invite_ch7'
		});

		const unknownSlugRes = await deployFullStackCubiCube(
			'https://cubicube.com',
			{ token: 'sentinel-jwt-1234567890', source: 'keyring', hasRefreshToken: false },
			{ domainName: 'eacc.tv', templateSlug: 'nonexistent-template' },
			{ fetchImpl: mockFetch }
		);
		expect(unknownSlugRes.ok).toBe(false);
		expect(unknownSlugRes.error).toBe('unknown_template_slug:nonexistent-template');
		expect(postedPayloads).toHaveLength(1);

		const missingRes = await deployFullStackCubiCube(
			'https://cubicube.com',
			{ token: 'sentinel-jwt-1234567890', source: 'keyring', hasRefreshToken: false },
			{ domainName: 'eacc.tv' },
			{ fetchImpl: mockFetch }
		);
		expect(missingRes.ok).toBe(false);
		expect(missingRes.error).toBe('core_cubi_id_or_template_slug_required');

		const objStatusFetch = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith('/api/cubicubes/deploy')) {
				return new Response(
					JSON.stringify({
						success: true,
						deployment_id: 'dep-obj-status',
						domainStatus: { id: 'dom_1', status: 'pending' }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 404 });
		}) as unknown as typeof fetch;

		const objStatusRes = await deployFullStackCubiCube(
			'https://cubicube.com',
			{ token: 'sentinel-jwt-1234567890', source: 'keyring', hasRefreshToken: false },
			{ domainId: 'domain-obj', domainName: 'eacctv.com', coreCubiId: 'cc-broadcaster-uuid' },
			{ fetchImpl: objStatusFetch }
		);
		expect(objStatusRes.ok).toBe(true);
		expect(objStatusRes.status).toBe('pending');
		expect(objStatusRes.status).not.toBe('[object Object]');
	});

	it('hardens token origin trust, avoids refresh_token cookie leakage, and exposes HITL url-forward tool', async () => {
		const { isTrustedCubiTokenOrigin } = await import('../../src/lib/server/creator-cubi-client');
		const { manageDomainUrlForward } = await import('@open-creator-studio/addon-cubicube-manager');
		expect(isTrustedCubiTokenOrigin('https://cubicube.com')).toBe(true);
		expect(isTrustedCubiTokenOrigin('https://dev.cubicube.com')).toBe(true);
		expect(isTrustedCubiTokenOrigin('https://evil--preview.cubicube.com')).toBe(false);
		expect(isTrustedCubiTokenOrigin('https://tenant.creatorcubi.link')).toBe(false);
		expect(isTrustedCubiTokenOrigin('https://tenant.cubicube.com')).toBe(false);

		const seenCookies: Array<string | null> = [];
		const previewCallFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			seenCookies.push(new Headers(init?.headers).get('cookie'));
			return new Response('{}', { status: 401 });
		}) as unknown as typeof fetch;

		const blockedPreview = await manageDomainUrlForward(
			'https://evil--preview.cubicube.com',
			{ token: 'sentinel-jwt-1234567890', refreshToken: 'ref-123', hasRefreshToken: true, source: 'keyring' },
			{ domainId: 'dom-1', operation: 'list' },
			{ fetchImpl: previewCallFetch }
		);
		expect(blockedPreview.ok).toBe(false);
		expect(seenCookies).toHaveLength(0);

		const rotated: Array<{ token: string; refreshToken?: string | null }> = [];
		const urlFwdFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/api/auth/refresh')) {
				const h = new Headers(init?.headers);
				expect(h.get('authorization')).toBeNull();
				return new Response(
					JSON.stringify({ access_token: 'new-jwt-1234567890', refresh_token: 'new-ref-123' }),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/dom-eacctv/url-forwards')) {
				const authHdr = new Headers(init?.headers).get('authorization');
				if (authHdr === 'Bearer stale-jwt-1234567890') {
					return new Response('{}', { status: 401 });
				}
				expect(authHdr).toBe('Bearer new-jwt-1234567890');
				return new Response(
					JSON.stringify({
						success: true,
						forward: { id: 'fwd-1', host: '*', forwardsTo: 'https://eacc.tv/', redirectType: '301' },
						wwwProvisioning: { attempted: true, dnsEnsured: true, hostnameEnsured: true }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 404 });
		}) as unknown as typeof fetch;

		const upsertRes = await manageDomainUrlForward(
			'https://cubicube.com',
			{
				token: 'stale-jwt-1234567890',
				refreshToken: 'ref-123',
				hasRefreshToken: true,
				source: 'keyring',
				onTokenRotated: (next) => rotated.push(next)
			},
			{
				domainId: 'dom-eacctv',
				operation: 'upsert',
				host: '*',
				forwardsTo: 'https://eacc.tv',
				redirectType: '301'
			},
			{ fetchImpl: urlFwdFetch }
		);
		expect(upsertRes.ok).toBe(true);
		expect(upsertRes.forward?.forwardsTo).toBe('https://eacc.tv/');
		expect(rotated).toHaveLength(1);

		const controlPlaneCookies: Array<string | null> = [];
		const cookieNoRefreshFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input).includes('/api/domains/')) {
				controlPlaneCookies.push(new Headers(init?.headers).get('cookie'));
			}
			return new Response('{}', { status: 401 });
		}) as unknown as typeof fetch;
		await manageDomainUrlForward(
			'https://cubicube.com',
			{ token: 'jwt-only', refreshToken: 'secret-refresh-token', hasRefreshToken: true, source: 'keyring' },
			{ domainId: 'dom-eacctv', operation: 'list' },
			{ fetchImpl: cookieNoRefreshFetch }
		);
		expect(controlPlaneCookies.length).toBeGreaterThanOrEqual(1);
		for (const ck of controlPlaneCookies) {
			if (ck) expect(ck).not.toContain('refresh_token=');
		}
	});

	it('requires operator nonce on POST /api/publish/cubi when enforced', async () => {
		const { POST: publishCubiPost } = await import('../../src/routes/api/publish/cubi/+server');
		const spoofedReq = new Request('http://127.0.0.1:5185/api/publish/cubi', {
			method: 'POST',
			headers: {
				host: '127.0.0.1:5185',
				origin: 'http://127.0.0.1:5185',
				'x-studio-operator-nonce': 'forged-nonce',
				'content-type': 'application/json'
			},
			body: JSON.stringify({ action: 'disconnect' })
		});
		const blocked = await publishCubiPost({ request: spoofedReq } as never);
		expect(blocked.status).toBe(403);
	});

	it('handles replaceConfirmed, flowSlug gating/advance, domain search, and purchase flows safely', async () => {
		const {
			listControlPlaneFlowSessions,
			startControlPlaneFlowSession,
			searchControlPlaneDomains,
			purchaseControlPlaneDomain,
			getControlPlaneDomainOrderStatus,
			pollCubiCubeDeployment
		} = await import('@open-creator-studio/addon-cubicube-manager');

		const auth = {
			token: 'sentinel-agent-jwt-123456',
			refreshToken: null,
			email: 'creator@example.com',
			hasRefreshToken: false,
			source: 'keyring' as const
		};

		// SSRF guard on new client functions
		await expect(listControlPlaneFlowSessions('http://169.254.169.254', auth)).rejects.toThrow();
		await expect(
			purchaseControlPlaneDomain('http://10.0.0.5', auth, { domain: 'eacc.tv' })
		).rejects.toThrow();

		const deployedPayloads: Array<Record<string, unknown>> = [];
		const advanceCalls: string[] = [];
		const registeredOrders: Array<Record<string, unknown>> = [];

		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

			if (url.endsWith('/api/flow/sessions') && (!init?.method || init.method === 'GET')) {
				return new Response(
					JSON.stringify({
						success: true,
						sessions: [{ id: 'bfsess-1', slug: 'broadcaster-v2-beta' }],
						invitedFlows: [{ flowSlug: 'showrunner-v2-beta' }]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/flow/sessions') && init?.method === 'POST') {
				if (body.slug === 'needs-eula') {
					return new Response(
						JSON.stringify({
							success: true,
							session: {
								id: 'bfsess-eula',
								buildFlowId: 'bf-eula',
								slug: 'needs-eula',
								status: 'active',
								currentStageId: 's-welcome',
								currentStageType: 'welcome',
								programId: 'prog-1',
								programParticipantId: 'pp-1'
							},
							stages: [
								{ id: 's-welcome', stageType: 'welcome', stageOrder: 1 },
								{ id: 's-agree', stageType: 'agreement', stageOrder: 2 },
								{ id: 's-build', stageType: 'building', stageOrder: 3 }
							],
							agreementRequired: true,
							agreement: { title: 'EULA', version: '2026-06-24', acceptPath: '/start/needs-eula' },
							commerceRequired: false
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				return new Response(
					JSON.stringify({
						success: true,
						session: {
							id: 'bfsess-ready',
							buildFlowId: 'bf-ocme-broadcaster-v2-beta',
							slug: 'broadcaster-v2-beta',
							status: 'active',
							currentStageId: 's-welcome',
							currentStageType: 'welcome',
							programId: 'prog_ocme_broadcastcubi',
							programParticipantId: 'pp-1'
						},
						stages: [
							{ id: 's-welcome', stageType: 'welcome', stageOrder: 1 },
							{ id: 's-domain', stageType: 'domain_search', stageOrder: 2 },
							{ id: 's-reg', stageType: 'registration', stageOrder: 3 },
							{ id: 's-build', stageType: 'building', stageOrder: 4 }
						],
						agreementRequired: false,
						commerceRequired: false
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/flow/advance')) {
				advanceCalls.push(String(body.nextStageId));
				const target = body.nextStageId === 's-domain' ? 's-domain' : 's-build';
				return new Response(
					JSON.stringify({
						success: true,
						session: { id: body.sessionId, currentStageId: target, status: 'active' },
						skippedStageIds: target === 's-build' ? ['s-reg'] : []
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/cubicubes/deploy')) {
				deployedPayloads.push(body);
				return new Response(
					JSON.stringify({
						success: true,
						deployment_id: 'deploy-bc-1',
						domainStatus: 'queued',
						message: 'Queued Broadcaster v2 replacement'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.includes('/api/deployments/deploy-bc-1/status')) {
				return new Response(
					JSON.stringify({
						deployment_id: 'deploy-bc-1',
						domain: 'eacctv.com',
						retry_count: 0,
						status: 'completed',
						worker_url: 'https://eacctv.com'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/check')) {
				return new Response(
					JSON.stringify({
						domain: body.domain,
						purchasable: true,
						purchasePrice: body.domain === 'eacc.tv' ? 46.93 : 244.84
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/suggest')) {
				return new Response(
					JSON.stringify({
						success: true,
						suggestions: [{ domain: 'futureshow.tv', purchasePrice: 46.93 }]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/checkout/preview')) {
				return new Response(
					JSON.stringify({
						domain: body.domain,
						priceCents: 4693,
						creditsApplicableCents: 250,
						amountDueCents: 4443,
						hasDefaultContact: true
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/checkout')) {
				if (body.domain === 'free-promo.link') {
					return new Response(
						JSON.stringify({
							requiresPayment: false,
							orderId: 'order-free-1',
							creditsCoverFull: true
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				return new Response(
					JSON.stringify({
						requiresPayment: true,
						url: 'https://checkout.stripe.com/c/pay/cs_test_123',
						orderId: 'order-paid-1',
						amount: 44.43,
						creditApplied: 2.5
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/register')) {
				registeredOrders.push(body);
				return new Response(
					JSON.stringify({
						success: true,
						orderId: body.orderId,
						registrarOrderId: '991122',
						setupStatus: 'healthy',
						registration: { domainId: 'dom-free-1', domainName: body.domain }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/orders/order-paid-1/status')) {
				return new Response(
					JSON.stringify({
						status: 'completed',
						domainName: 'eacc.tv',
						domainId: 'dom-eacc-tv',
						amountCents: 4443
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response(JSON.stringify({ error: 'unexpected_url' }), { status: 404 });
		}) as unknown as typeof fetch;

		// 1. Flow session listing & start
		const listRes = await listControlPlaneFlowSessions('https://cubicube.com', auth, {
			fetchImpl: mockFetch
		});
		expect(listRes.ok).toBe(true);
		expect(listRes.sessions).toHaveLength(1);

		const startRes = await startControlPlaneFlowSession(
			'https://cubicube.com',
			auth,
			{ slug: 'broadcaster-v2-beta', domainId: 'dom-eacctv' },
			{ fetchImpl: mockFetch }
		);
		expect(startRes.ok).toBe(true);

		// 2. Fail closed if agreement acceptance is required
		const eulaBlocked = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{
				domainId: 'dom-eacctv',
				coreCubiId: 'cc-ocme-broadcaster-v2',
				flowSlug: 'needs-eula',
				replaceConfirmed: true
			},
			{ fetchImpl: mockFetch }
		);
		expect(eulaBlocked.ok).toBe(false);
		expect(eulaBlocked.code).toBe('AGREEMENT_REQUIRED');
		expect(deployedPayloads).toHaveLength(0);

		// 3. Omit replace_confirmed by default, advance flowSlug cleanly when ready, and send replace_confirmed when true
		const defaultDeploy = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-1', coreCubiId: 'cc-ocme-creator-v2' },
			{ fetchImpl: mockFetch }
		);
		expect(defaultDeploy.ok).toBe(true);
		expect(Object.hasOwn(deployedPayloads[0], 'replace_confirmed')).toBe(false);

		const replaceDeploy = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{
				domainId: 'dom-eacctv',
				coreCubiId: 'cc-ocme-broadcaster-v2',
				flowSlug: 'broadcaster-v2-beta',
				replaceConfirmed: true
			},
			{ fetchImpl: mockFetch }
		);
		expect(replaceDeploy.ok).toBe(true);
		expect(replaceDeploy.buildFlowSessionId).toBe('bfsess-ready');
		expect(advanceCalls).toEqual(['s-domain', 's-reg']);
		expect(deployedPayloads[1].replace_confirmed).toBe(true);
		expect(deployedPayloads[1].build_flow_session_id).toBe('bfsess-ready');

		const depStatus = await pollCubiCubeDeployment('https://cubicube.com', auth, 'deploy-bc-1', {
			fetchImpl: mockFetch
		});
		expect(depStatus.ok).toBe(true);
		expect(depStatus.deployment?.workerUrl).toBe('https://eacctv.com');
		expect(depStatus.deployment?.retryCount).toBe(0);

		// 4. Domain search + invalid domain rejection
		const badSearch = await searchControlPlaneDomains(
			'https://cubicube.com',
			auth,
			{ domains: ['not_a_domain'] },
			{ fetchImpl: mockFetch }
		);
		expect(badSearch.ok).toBe(false);

		const goodSearch = await searchControlPlaneDomains(
			'https://cubicube.com',
			auth,
			{ domains: ['EACC.TV', 'futureshow.ai'], query: 'futureshow', includeSuggestions: true },
			{ fetchImpl: mockFetch }
		);
		expect(goodSearch.ok).toBe(true);
		expect(goodSearch.results).toHaveLength(2);
		expect(goodSearch.suggestions).toHaveLength(1);

		// 5. Domain purchase: preview, Stripe checkout URL, and creditsCoverFull auto-register
		const previewRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{ domain: 'eacc.tv', mode: 'preview' },
			{ fetchImpl: mockFetch }
		);
		expect(previewRes.ok).toBe(true);
		expect(previewRes.status).toBe('preview');
		expect(previewRes.preview?.amountDueCents).toBe(4443);

		const checkoutRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{ domain: 'eacc.tv', mode: 'checkout', returnUrl: 'https://cubicube.com/cubicubes' },
			{ fetchImpl: mockFetch }
		);
		expect(checkoutRes.ok).toBe(true);
		expect(checkoutRes.status).toBe('checkout_required');
		expect(checkoutRes.checkoutUrl).toBe('https://checkout.stripe.com/c/pay/cs_test_123');
		expect(checkoutRes.orderId).toBe('order-paid-1');

		const freeRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{ domain: 'free-promo.link', mode: 'checkout' },
			{ fetchImpl: mockFetch }
		);
		expect(freeRes.ok).toBe(true);
		expect(freeRes.status).toBe('registered');
		expect(freeRes.domainId).toBe('dom-free-1');
		expect(registeredOrders).toEqual([{ orderId: 'order-free-1', domain: 'free-promo.link' }]);

		const orderStatusRes = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			auth,
			'order-paid-1',
			{ fetchImpl: mockFetch }
		);
		expect(orderStatusRes.ok).toBe(true);
		expect(orderStatusRes.domainId).toBe('dom-eacc-tv');

		// 6. Verify subdomainName omits subdomain_name, aiPrompt saves via session-data, stalled advance & unsafe checkout URL fail closed
		const savedPrompts: Array<Record<string, unknown>> = [];
		const edgeCaseFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			if (url.endsWith('/api/subdomains/prepare-platform')) {
				return new Response(
					JSON.stringify({ success: true, subdomainId: 'dom-sub-1', domainName: 'eacc.cubicube.com' }),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/flow/sessions') && init?.method === 'POST') {
				if (body.slug === 'stalled-flow') {
					return new Response(
						JSON.stringify({
							success: true,
							session: {
								id: 'bfsess-stalled',
								buildFlowId: 'bf-stalled',
								slug: 'stalled-flow',
								status: 'active',
								currentStageId: 's-welcome',
								currentStageType: 'welcome',
								programId: null,
								programParticipantId: null
							},
							stages: [
								{ id: 's-welcome', stageType: 'welcome', stageOrder: 1 },
								{ id: 's-build', stageType: 'building', stageOrder: 2 }
							],
							agreementRequired: false,
							commerceRequired: false
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				return new Response(
					JSON.stringify({
						success: true,
						session: {
							id: 'bfsess-ai',
							buildFlowId: 'bf-ai',
							slug: 'ai-flow',
							status: 'active',
							currentStageId: 's-ai',
							currentStageType: 'ai_prompt',
							programId: 'prog-1',
							programParticipantId: 'pp-1'
						},
						stages: [
							{ id: 's-ai', stageType: 'ai_prompt', stageOrder: 1 },
							{ id: 's-build', stageType: 'building', stageOrder: 2 }
						],
						agreementRequired: false,
						commerceRequired: false
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/flow/session-data')) {
				savedPrompts.push(body);
				return new Response(JSON.stringify({ success: true, currentStageId: 's-ai' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/api/flow/advance')) {
				const target = body.sessionId === 'bfsess-stalled' ? 's-welcome' : 's-build';
				return new Response(
					JSON.stringify({
						success: true,
						session: { id: body.sessionId, currentStageId: target, status: 'active' }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/cubicubes/deploy')) {
				expect(Object.hasOwn(body, 'subdomain_name')).toBe(false);
				return new Response(
					JSON.stringify({ success: true, deployment_id: 'deploy-ai-1', domainStatus: 'queued' }),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/checkout')) {
				return new Response(
					JSON.stringify({
						requiresPayment: true,
						url: 'javascript:alert(1)',
						orderId: 'order-bad-url'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 404 });
		}) as unknown as typeof fetch;

		const aiFlowDeploy = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{
				subdomainName: 'eacc',
				platformDomain: 'cubicube.com',
				coreCubiId: 'cc-ocme-broadcaster-v2',
				flowSlug: 'ai-flow',
				aiPrompt: 'Launch Channel 7'
			},
			{ fetchImpl: edgeCaseFetch }
		);
		expect(aiFlowDeploy.ok).toBe(true);
		expect(savedPrompts).toEqual([
			{ sessionId: 'bfsess-ai', stageId: 's-ai', data: { aiPrompt: 'Launch Channel 7' } }
		]);

		const stalledDeploy = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-1', coreCubiId: 'cc-ocme-broadcaster-v2', flowSlug: 'stalled-flow' },
			{ fetchImpl: edgeCaseFetch }
		);
		expect(stalledDeploy.ok).toBe(false);
		expect(stalledDeploy.code).toBe('FLOW_ADVANCE_STALLED');

		const unsafeCheckout = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{ domain: 'eacc.tv', mode: 'checkout' },
			{ fetchImpl: edgeCaseFetch }
		);
		expect(unsafeCheckout.ok).toBe(false);
		expect(unsafeCheckout.error).toBe('domain_checkout_unsafe_url');

		// 7. Strict HTTP sub-route input validation
		let subRouteHandler: PluginHttpHandler | null = null;
		const validationPlugin = createCubiCubeManagerPlugin({ fetchImpl: edgeCaseFetch });
		await validationPlugin.activate({
			pluginId: 'cubicube-manager',
			getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => ({}) as T,
			setConfig: () => {},
			getMeta: () => null,
			setMeta: () => {},
			getCubiAuth: () => auth,
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: () => {},
			registerHttpHandler: (h) => {
				subRouteHandler = h;
			}
		});
		const badModeRes = await subRouteHandler!({
			method: 'POST',
			path: 'domains/purchase',
			query: {},
			body: { domain: 'eacc.tv', mode: 'dry_run' },
			headers: {}
		});
		expect(badModeRes.status).toBe(400);

		const badPlatformRes = await subRouteHandler!({
			method: 'POST',
			path: 'deploy',
			query: {},
			body: { coreCubiId: 'cc-ocme-creator-v2', subdomainName: 'x', platformDomain: 'evil.com' },
			headers: {}
		});
		expect(badPlatformRes.status).toBe(400);

		const tooManyDomainsRes = await subRouteHandler!({
			method: 'POST',
			path: 'domains/search',
			query: {},
			body: { domains: Array.from({ length: 21 }, (_, i) => `d${i}.com`) },
			headers: {}
		});
		expect(tooManyDomainsRes.status).toBe(400);
	});

	it('supports custom domain subdomains, enable-www, single-label url-forward aliases, and flattened domain check results', async () => {
		const auth = {
			token: 'sentinel-sub-jwt-123456',
			refreshToken: null,
			email: 'creator@example.com',
			hasRefreshToken: false,
			source: 'keyring' as const
		};

		const deployedPayloads: Array<Record<string, unknown>> = [];
		const forwardPayloads: Array<Record<string, unknown>> = [];
		const preparedPayloads: Array<Record<string, unknown>> = [];
		let ownedDomainsMode: 'single' | 'ambiguous' | 'empty' = 'single';

		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

			if (url.endsWith('/api/subdomains/prepare')) {
				preparedPayloads.push(body);
				return new Response(
					JSON.stringify({
						success: true,
						subdomainId: 'dom-sub-channel',
						domainName: `${body.subdomainName}.eacc.tv`,
						parentDomainId: body.parentDomainId,
						dnsEnsured: true
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/dom-eacc-tv/subdomains')) {
				return new Response(
					JSON.stringify({
						success: true,
						domainId: 'dom-eacc-tv',
						domainName: 'eacc.tv',
						subdomains: [{ id: 'dom-sub-channel', domainName: 'channel.eacc.tv', status: 'active' }]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/dom-eacc-tv/enable-www')) {
				return new Response(
					JSON.stringify({
						success: true,
						domainId: 'dom-eacc-tv',
						domainName: 'eacc.tv',
						wwwDomain: 'www.eacc.tv',
						dnsEnsured: true,
						hostnameEnsured: true
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/flow/owned-domains')) {
				if (ownedDomainsMode === 'ambiguous') {
					return new Response(
						JSON.stringify({
							success: true,
							domains: [
								{ id: 'dom-1', domainName: 'eacc.tv' },
								{ id: 'dom-2', domainName: 'eacc.tv' }
							]
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				if (ownedDomainsMode === 'empty') {
					return new Response(JSON.stringify({ success: true, domains: [] }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
				return new Response(
					JSON.stringify({
						success: true,
						domains: [{ domainId: 'dom-eacc-tv', domainName: 'eacc.tv' }]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.includes('/api/templates/curated-bases')) {
				return new Response(JSON.stringify({ success: true, bases: [] }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.includes('/api/voice/cubicubes')) {
				return new Response(JSON.stringify({ success: true, cubicubes: [] }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.includes('/api/creators/profile')) {
				return new Response(JSON.stringify({ success: true, data: { cubicubes: [] } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.includes('/api/domains/active-deployments')) {
				return new Response(JSON.stringify({ activeDeployments: [] }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/api/flow/sessions') && init?.method === 'POST') {
				if (body.slug === 'needs-eula') {
					return new Response(
						JSON.stringify({
							success: true,
							session: {
								id: 'bfsess-eula',
								buildFlowId: 'bf-eula',
								slug: 'needs-eula',
								status: 'active',
								currentStageId: 's-welcome',
								currentStageType: 'welcome',
								programId: null,
								programParticipantId: null
							},
							stages: [{ id: 's-welcome', stageType: 'welcome', stageOrder: 1 }],
							agreementRequired: true,
							commerceRequired: false
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				return new Response(
					JSON.stringify({
						success: true,
						session: {
							id: 'bfsess-custom',
							buildFlowId: 'bf-custom',
							slug: 'broadcaster-v2-beta',
							status: 'active',
							currentStageId: 's-build',
							currentStageType: 'building',
							programId: null,
							programParticipantId: null
						},
						stages: [{ id: 's-build', stageType: 'building', stageOrder: 1 }],
						agreementRequired: false,
						commerceRequired: false
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/cubicubes/deploy')) {
				deployedPayloads.push(body);
				return new Response(
					JSON.stringify({
						success: true,
						deployment_id: `dep-${deployedPayloads.length}`,
						domainStatus: 'queued'
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/dom-eacc-tv/url-forwards') && init?.method === 'PUT') {
				forwardPayloads.push(body);
				return new Response(
					JSON.stringify({
						success: true,
						forward: { id: 'fwd-alias-1', ...body }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/domains/check')) {
				return new Response(
					JSON.stringify({
						success: true,
						results: [
							{
								domainName: 'eacc.tv',
								purchasable: true,
								purchasePrice: 46.93,
								isPremium: false,
								promoEligible: true,
								purchaseType: 'registration',
								reason: null,
								message: 'Domain is available',
								minRegistrationYears: 1
							}
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 404 });
		}) as unknown as typeof fetch;

		// Security guards on new client helpers
		await expect(
			prepareCustomDomainSubdomain('http://169.254.169.254', auth, {
				parentDomainId: 'dom-eacc-tv',
				subdomainName: 'channel'
			})
		).rejects.toThrow();
		const previewPrep = await prepareCustomDomainSubdomain(
			'https://evil--preview.cubicube.com',
			auth,
			{ parentDomainId: 'dom-eacc-tv', subdomainName: 'channel' },
			{ fetchImpl: mockFetch }
		);
		expect(previewPrep.ok).toBe(false);
		expect(previewPrep.error).toBe('preview_origin_credential_blocked');

		const badLabelPrep = await prepareCustomDomainSubdomain(
			'https://cubicube.com',
			auth,
			{ parentDomainId: 'dom-eacc-tv', subdomainName: '---' },
			{ fetchImpl: mockFetch }
		);
		expect(badLabelPrep.ok).toBe(false);
		expect(badLabelPrep.error).toBe('invalid_subdomain_name');

		// Direct prepare, list, and enable-www calls
		const directPrep = await prepareCustomDomainSubdomain(
			'https://cubicube.com',
			auth,
			{ parentDomainId: 'dom-eacc-tv', subdomainName: 'Watch Live!' },
			{ fetchImpl: mockFetch }
		);
		expect(directPrep.ok).toBe(true);
		expect(directPrep.subdomainId).toBe('dom-sub-channel');
		expect(directPrep.domainName).toBe('watch-live.eacc.tv');

		const listSubs = await listDomainSubdomains(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-eacc-tv' },
			{ fetchImpl: mockFetch }
		);
		expect(listSubs.ok).toBe(true);
		expect(listSubs.subdomains).toHaveLength(1);

		const wwwRes = await enableDomainWww(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-eacc-tv' },
			{ fetchImpl: mockFetch }
		);
		expect(wwwRes.ok).toBe(true);
		expect(wwwRes.wwwDomain).toBe('www.eacc.tv');

		// flowSlug preflight still runs BEFORE prepareCustomDomainSubdomain
		const prepCountBeforePreflight = preparedPayloads.length;
		const eulaBlocked = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{
				parentDomainId: 'dom-eacc-tv',
				subdomainName: 'channel',
				coreCubiId: 'cc-broadcaster-v2',
				flowSlug: 'needs-eula'
			},
			{ fetchImpl: mockFetch }
		);
		expect(eulaBlocked.ok).toBe(false);
		expect(eulaBlocked.code).toBe('AGREEMENT_REQUIRED');
		expect(preparedPayloads).toHaveLength(prepCountBeforePreflight);

		// Deploy with parentDomainName resolves parentDomainId, calls /api/subdomains/prepare, omits subdomain_name
		const customDeploy = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{
				parentDomainName: 'EACC.TV',
				subdomainName: 'channel',
				coreCubiId: 'cc-broadcaster-v2',
				flowSlug: 'broadcaster-v2-beta'
			},
			{ fetchImpl: mockFetch }
		);
		expect(customDeploy.ok).toBe(true);
		expect(customDeploy.domainName).toBe('channel.eacc.tv');
		expect(deployedPayloads[0]).toMatchObject({
			domain_id: 'dom-sub-channel',
			domain_name: 'channel.eacc.tv',
			build_flow_session_id: 'bfsess-custom'
		});
		expect(Object.hasOwn(deployedPayloads[0], 'subdomain_name')).toBe(false);

		// Ambiguous or missing parentDomainName fails closed
		ownedDomainsMode = 'ambiguous';
		const ambigDeploy = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{ parentDomainName: 'eacc.tv', subdomainName: 'channel', coreCubiId: 'cc-broadcaster-v2' },
			{ fetchImpl: mockFetch }
		);
		expect(ambigDeploy.ok).toBe(false);
		expect(ambigDeploy.code).toBe('AMBIGUOUS_PARENT_DOMAIN');

		ownedDomainsMode = 'empty';
		const missingParentDeploy = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{ parentDomainName: 'missing.tv', subdomainName: 'channel', coreCubiId: 'cc-broadcaster-v2' },
			{ fetchImpl: mockFetch }
		);
		expect(missingParentDeploy.ok).toBe(false);
		expect(missingParentDeploy.code).toBe('PARENT_DOMAIN_NOT_FOUND');

		// manageDomainUrlForward accepts single-label alias hosts (normalized lowercase) and rejects invalid hosts
		const aliasFwd = await manageDomainUrlForward(
			'https://cubicube.com',
			auth,
			{
				domainId: 'dom-eacc-tv',
				operation: 'upsert',
				host: 'Watch',
				forwardsTo: 'https://channel.eacc.tv',
				redirectType: '301'
			},
			{ fetchImpl: mockFetch }
		);
		expect(aliasFwd.ok).toBe(true);
		expect(forwardPayloads[0].host).toBe('watch');

		const invalidAlias = await manageDomainUrlForward(
			'https://cubicube.com',
			auth,
			{
				domainId: 'dom-eacc-tv',
				operation: 'upsert',
				host: 'bad.host',
				forwardsTo: 'https://channel.eacc.tv'
			},
			{ fetchImpl: mockFetch }
		);
		expect(invalidAlias.ok).toBe(false);
		expect(invalidAlias.error).toBe('invalid_url_forward_host');

		// searchControlPlaneDomains flattens wrapped results[i].results[0]
		const flatSearch = await searchControlPlaneDomains(
			'https://cubicube.com',
			auth,
			{ domains: ['eacc.tv'] },
			{ fetchImpl: mockFetch }
		);
		expect(flatSearch.ok).toBe(true);
		expect(flatSearch.results).toHaveLength(1);
		expect(flatSearch.results[0]).toMatchObject({
			domain: 'eacc.tv',
			domainName: 'eacc.tv',
			available: true,
			purchasable: true,
			purchasePrice: 46.93,
			isPremium: false,
			promoEligible: true,
			purchaseType: 'registration',
			message: 'Domain is available',
			minRegistrationYears: 1
		});
		expect(Object.hasOwn(flatSearch.results[0], 'results')).toBe(false);

		// Plugin HTTP sub-routes + MCP actions wire through cleanly
		let subHandler: PluginHttpHandler | null = null;
		const registeredActions = new Map<string, (args: Record<string, unknown>) => unknown>();
		const plugin = createCubiCubeManagerPlugin({ fetchImpl: mockFetch });
		await plugin.activate({
			pluginId: 'cubicube-manager',
			getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => ({}) as T,
			setConfig: () => {},
			getMeta: () => null,
			setMeta: () => {},
			getCubiAuth: () => auth,
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: (spec) => {
				registeredActions.set(spec.name, (args) => spec.run(args as never));
			},
			registerHttpHandler: (h) => {
				subHandler = h;
			}
		});

		const aliasHttp = await subHandler!({
			method: 'POST',
			path: 'url-forwards',
			query: {},
			body: {
				domainId: 'dom-eacc-tv',
				operation: 'upsert',
				host: 'Channel',
				forwardsTo: 'https://eacc.tv'
			},
			headers: {}
		});
		expect(aliasHttp.status).toBe(200);
		expect(forwardPayloads[1].host).toBe('channel');

		const badAliasHttp = await subHandler!({
			method: 'POST',
			path: 'url-forwards',
			query: {},
			body: {
				domainId: 'dom-eacc-tv',
				operation: 'upsert',
				host: 'bad.host',
				forwardsTo: 'https://eacc.tv'
			},
			headers: {}
		});
		expect(badAliasHttp.status).toBe(400);

		const listSubHttp = await subHandler!({
			method: 'GET',
			path: 'subdomains',
			query: { domainId: 'dom-eacc-tv' },
			body: undefined,
			headers: {}
		});
		expect(listSubHttp.status).toBe(200);

		const prepSubHttp = await subHandler!({
			method: 'POST',
			path: 'subdomains/prepare',
			query: {},
			body: { parentDomainId: 'dom-eacc-tv', subdomainName: 'tv' },
			headers: {}
		});
		expect(prepSubHttp.status).toBe(200);

		const enableWwwHttp = await subHandler!({
			method: 'POST',
			path: 'domains/enable-www',
			query: {},
			body: { domainId: 'dom-eacc-tv' },
			headers: {}
		});
		expect(enableWwwHttp.status).toBe(200);

		const listSubAction = await registeredActions.get('cubicube_list_subdomains')?.({
			domainId: 'dom-eacc-tv'
		});
		expect((listSubAction as { ok: boolean }).ok).toBe(true);
	});

	it('blocks DNS-rebinding SSRF targets in addon-cubicube-manager client before any fetch', async () => {
		const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
		const auth = {
			token: 'sentinel-jwt-test-123456',
			refreshToken: null,
			hasRefreshToken: false,
			source: 'keyring' as const
		};

		for (const privateIp of ['169.254.169.254', '10.0.0.5', '127.0.0.1', '192.168.1.10', 'fc00::1']) {
			const rebindingLookup = async () => [{ address: privateIp, family: privateIp.includes(':') ? 6 : 4 }];
			await expect(
				assertSafeClientOutboundUrl('https://rebind.cubicube.com/api/health', {
					resolveDns: true,
					lookupImpl: rebindingLookup
				})
			).rejects.toThrow(/outbound_url_dns_private_ip_refused/);

			await expect(
				hydrateSingleCubiCube('https://rebind.creatorcubi.link', auth, {
					fetchImpl: fetchSpy as unknown as typeof fetch,
					resolveDns: true,
					lookupImpl: rebindingLookup
				})
			).rejects.toThrow(/outbound_url_dns_private_ip_refused/);

			await expect(
				fetchControlPlaneFleet('https://cubicube.com', auth, {
					fetchImpl: fetchSpy as unknown as typeof fetch,
					resolveDns: true,
					lookupImpl: rebindingLookup
				})
			).rejects.toThrow(/outbound_url_dns_private_ip_refused/);

			await expect(
				deployFullStackCubiCube(
					'https://cubicube.com',
					auth,
					{ domainId: 'dom-1', coreCubiId: 'cc-1' },
					{
						fetchImpl: fetchSpy as unknown as typeof fetch,
						resolveDns: true,
						lookupImpl: rebindingLookup
					}
				)
			).rejects.toThrow(/outbound_url_dns_private_ip_refused/);
		}
		expect(fetchSpy).not.toHaveBeenCalled();

		// Public DNS resolution and local dev loopback pass safely
		const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
		const safePublic = await assertSafeClientOutboundUrl('https://cubicube.com/api/health', {
			resolveDns: true,
			lookupImpl: publicLookup
		});
		expect(safePublic.origin).toBe('https://cubicube.com');

		const safeLoopback = await assertSafeClientOutboundUrl('http://127.0.0.1:8787/api/health', {
			resolveDns: true,
			lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }]
		});
		expect(safeLoopback.origin).toBe('http://127.0.0.1:8787');
	});

	it('allows a configured exact Cubi origin for site reads without granting control-plane access', async () => {
		const origin = 'https://managed-store.example.org';
		vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', origin);
		vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-token');
		vi.stubEnv('CUBI_REFRESH_TOKEN', 'fixture-refresh');
		const manager = createPluginHostContextForTests(CUBICUBE_MANAGER_MANIFEST);
		const unrelated = createPluginHostContextForTests({
			...CUBICUBE_MANAGER_MANIFEST,
			id: 'unrelated-plugin'
		});
		const noCapability = createPluginHostContextForTests({
			...CUBICUBE_MANAGER_MANIFEST,
			capabilities: []
		});
		const fetchSpy = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(String(input));
			if (url.hostname === 'cubicube.com') {
				return Response.json({ ok: true, cubicubes: [] });
			}
			return Response.json({ service: 'showrunner' });
		});
		const actions = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
		let handler: PluginHttpHandler | undefined;
		let state: string | null = null;
		const plugin = createCubiCubeManagerPlugin({ fetchImpl: fetchSpy, resolveDns: false });
		try {
			await plugin.activate({
				...manager.host,
				getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => ({}) as T,
				getMeta: () => state,
				setMeta: (_key, value) => {
					state = value;
				},
				getCubiAuth: () => ({ token: null, hasRefreshToken: false, source: 'none' }),
				getActiveCubiSiteUrl: () => origin,
				registerStation: () => {},
				registerSkill: () => {},
				registerAction: (spec) => {
					actions.set(spec.name, async (args) => spec.run(args as never));
				},
				registerHttpHandler: (value) => {
					handler = value;
				}
			});
			const assertSite = { allowConfiguredCubiSite: true, resolveDns: false };
			for (const rejected of [`${origin}:8443`, 'https://sub.managed-store.example.org']) {
				await expect(actions.get('cubicube_connect_site')!({ siteUrl: rejected })).rejects.toThrow(
					/plugin_domain_not_allowed/
				);
			}
			await expect(actions.get('cubicube_hydrate_fleet')!({ controlPlaneUrl: origin })).rejects.toThrow(
				/plugin_domain_not_allowed/
			);
			await expect(unrelated.host.assertAllowedDomain!(origin, assertSite)).rejects.toThrow(
				/plugin_domain_not_allowed/
			);
			await expect(noCapability.host.assertAllowedDomain!(origin, assertSite)).rejects.toThrow(
				/plugin_capability_denied/
			);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(manager.host.getCubiAuth(origin).token).toBe('fixture-token');
			expect(manager.host.getCubiAuth(`${origin}:8443`).token).toBeNull();

			await expect(actions.get('cubicube_inspect_stack')!({ siteUrl: origin })).resolves.toMatchObject({
				origin,
				stackRole: 'showrunner-v2'
			});
			await expect(actions.get('cubicube_connect_site')!({ siteUrl: origin })).resolves.toMatchObject({
				record: { origin }
			});
			await expect(
				handler!({ method: 'POST', path: 'connect', query: {}, body: { siteUrl: origin }, headers: {} })
			).resolves.toMatchObject({ status: 200, body: { record: { origin } } });
			await expect(actions.get('cubicube_hydrate_fleet')!({})).resolves.toMatchObject({
				cubicubes: [{ origin }]
			});

			await expect(
				assertSafeClientOutboundUrl(origin, {
					allowedDomains: [],
					approvedSiteOrigin: origin,
					resolveDns: true,
					lookupImpl: async () => [{ address: '192.168.1.2', family: 4 }]
				})
			).rejects.toThrow(/outbound_url_dns_private_ip_refused/);
			expect(fetchSpy.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
		} finally {
			manager.cleanup();
			unrelated.cleanup();
			noCapability.cleanup();
			vi.unstubAllEnvs();
		}
	});

	it('enforces plugin allowedDomains and network:domain capability at runtime in PluginHostContext and cubicube-manager', async () => {
		const restrictedManifest = PluginManifestSchema.parse({
			id: 'domain-guarded-plugin',
			name: 'Domain Guarded Plugin',
			version: '1.0.0',
			apiVersion: '1.0',
			license: 'MIT',
			description: 'Tests runtime allowedDomains enforcement.',
			capabilities: ['network:domain'],
			allowedDomains: ['cubicube.com', '*.creatorcubi.link', '*.com']
		});
		const noNetManifest = PluginManifestSchema.parse({
			id: 'no-net-plugin',
			name: 'No Network Plugin',
			version: '1.0.0',
			apiVersion: '1.0',
			license: 'MIT',
			description: 'Lacks network:domain capability.',
			capabilities: [],
			allowedDomains: ['cubicube.com']
		});

		const guardedCtx = createPluginHostContextForTests(restrictedManifest);
		const noNetCtx = createPluginHostContextForTests(noNetManifest);
		try {
			// Exact, wildcard, and local dev loopback allowed
			await expect(
				guardedCtx.host.assertAllowedDomain!('https://cubicube.com/api/health', { resolveDns: false })
			).resolves.toBeInstanceOf(URL);
			await expect(
				guardedCtx.host.assertAllowedDomain!('https://maya.creatorcubi.link/api/mcp', {
					resolveDns: false
				})
			).resolves.toBeInstanceOf(URL);
			await expect(
				guardedCtx.host.assertAllowedDomain!('http://127.0.0.1:8787/api/health', { resolveDns: false })
			).resolves.toBeInstanceOf(URL);
			await expect(
				guardedCtx.host.assertAllowedDomain!('http://localhost:5173/api/health', { resolveDns: false })
			).resolves.toBeInstanceOf(URL);

			// Unlisted domain, suffix spoofing, overly broad wildcard (`*.com`), non-loopback http, and loopback=false denied
			await expect(
				guardedCtx.host.assertAllowedDomain!('https://evil.example.org/steal', { resolveDns: false })
			).rejects.toThrow(/plugin_domain_not_allowed:domain-guarded-plugin:evil\.example\.org/);
			await expect(
				guardedCtx.host.assertAllowedDomain!('https://evilcubicube.com/steal', { resolveDns: false })
			).rejects.toThrow(/plugin_domain_not_allowed/);
			await expect(
				guardedCtx.host.assertAllowedDomain!('http://cubicube.com/api/health', { resolveDns: false })
			).rejects.toThrow(/plugin_domain_not_allowed/);
			await expect(
				guardedCtx.host.assertAllowedDomain!('http://127.0.0.1:8787', {
					allowLoopback: false,
					resolveDns: false
				})
			).rejects.toThrow(/plugin_domain_not_allowed/);

			// Missing network:domain capability fails closed even for listed domains and loopback
			await expect(
				noNetCtx.host.assertAllowedDomain!('https://cubicube.com', { resolveDns: false })
			).rejects.toThrow(/plugin_capability_denied:no-net-plugin:network:domain/);
			await expect(
				noNetCtx.host.assertAllowedDomain!('http://127.0.0.1:8787', { resolveDns: false })
			).rejects.toThrow(/plugin_capability_denied:no-net-plugin:network:domain/);
			expect(noNetCtx.host.getCubiAuth('https://cubicube.com')).toEqual({
				token: null,
				hasRefreshToken: false,
				source: 'none'
			});
			expect(guardedCtx.host.getCubiAuth('https://evil.example.org')).toEqual({
				token: null,
				hasRefreshToken: false,
				source: 'none'
			});
		} finally {
			guardedCtx.cleanup();
			noNetCtx.cleanup();
		}

		// End-to-end enforcement inside createCubiCubeManagerPlugin MCP actions + HTTP sub-routes
		const fetchSpy = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith('/api/health')) {
				return new Response(JSON.stringify({ status: 'healthy' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({ success: true, bases: [], cubicubes: [] }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});

		const managerHostCtx = createPluginHostContextForTests(CUBICUBE_MANAGER_MANIFEST);
		const actions = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
		let subHandler: PluginHttpHandler | null = null;
		const plugin = createCubiCubeManagerPlugin({ fetchImpl: fetchSpy as unknown as typeof fetch });
		try {
			await plugin.activate({
				...managerHostCtx.host,
				getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => ({}) as T,
				setConfig: () => {},
				getMeta: () => null,
				setMeta: () => {},
				getCubiAuth: () => ({
					token: 'sentinel-jwt-123456',
					refreshToken: null,
					hasRefreshToken: false,
					source: 'keyring'
				}),
				getActiveCubiSiteUrl: () => '',
				registerStation: () => {},
				registerSkill: () => {},
				registerAction: (spec) => {
					actions.set(spec.name, async (args) => spec.run(args as never));
				},
				registerHttpHandler: (h) => {
					subHandler = h;
				}
			});

			await expect(
				actions.get('cubicube_connect_site')!({ siteUrl: 'https://evil.example.org' })
			).rejects.toThrow(/plugin_domain_not_allowed:cubicube-manager:evil\.example\.org/);
			await expect(
				actions.get('cubicube_inspect_stack')!({ siteUrl: 'https://evilcreatorcubi.link' })
			).rejects.toThrow(/plugin_domain_not_allowed/);
			await expect(
				actions.get('cubicube_hydrate_fleet')!({ controlPlaneUrl: 'https://attacker.tld' })
			).rejects.toThrow(/plugin_domain_not_allowed/);
			await expect(
				actions.get('cubicube_list_templates')!({ controlPlaneUrl: 'https://attacker.tld' })
			).rejects.toThrow(/plugin_domain_not_allowed/);
			await expect(
				actions.get('cubicube_set_archetype')!({
					siteUrl: 'https://attacker.tld',
					archetypeId: 'music-dj'
				})
			).rejects.toThrow(/plugin_domain_not_allowed/);

			const blockedConnectHttp = await subHandler!({
				method: 'POST',
				path: 'connect',
				query: {},
				body: { siteUrl: 'https://evil.example.org' },
				headers: {}
			});
			expect(blockedConnectHttp.status).toBe(400);
			expect(String((blockedConnectHttp.body as { error?: string }).error)).toMatch(
				/plugin_domain_not_allowed/
			);

			const blockedTemplatesHttp = await subHandler!({
				method: 'GET',
				path: 'templates',
				query: { controlPlaneUrl: 'https://evil.example.org' },
				body: undefined,
				headers: {}
			});
			expect(blockedTemplatesHttp.status).toBe(400);
			expect(fetchSpy).not.toHaveBeenCalled();

			// Allowed wildcard domain & local dev loopback succeed
			const allowedSite = (await actions.get('cubicube_inspect_stack')!({
				siteUrl: 'https://maya.creatorcubi.link'
			})) as { origin: string };
			expect(allowedSite.origin).toBe('https://maya.creatorcubi.link');

			const allowedLoopback = (await actions.get('cubicube_inspect_stack')!({
				siteUrl: 'http://127.0.0.1:8787'
			})) as { origin: string };
			expect(allowedLoopback.origin).toBe('http://127.0.0.1:8787');
		} finally {
			managerHostCtx.cleanup();
		}
	});

	it('manages CubiCube Name.com DNS records with strict validation, reserved-host rejection, Bearer-only auth, and operator_confirm gates', async () => {
		// Verify gateway.cubisync.link & gateway-dev.cubisync.link are covered by allowedDomains
		expect(
			isAllowedPluginDomain('https://gateway.cubisync.link', CUBICUBE_MANAGER_MANIFEST.allowedDomains)
		).toBe(true);
		expect(
			isAllowedPluginDomain('https://gateway-dev.cubisync.link', CUBICUBE_MANAGER_MANIFEST.allowedDomains)
		).toBe(true);

		// Unit validation checks for DNS hosts & record IDs
		for (const validHost of [
			'@',
			'*',
			'*.staging',
			'mail',
			'api.v1',
			'_dmarc',
			'selector1._domainkey',
			'_sip._tcp',
			'_atproto'
		]) {
			expect(validateDnsRecordHost(validHost), validHost).toEqual({
				ok: true,
				host: validHost.toLowerCase()
			});
		}

		for (const reservedHost of [
			'_acme-challenge',
			'_ACME-CHALLENGE',
			'_acme-challenge.',
			'_acme-challenge.www',
			'sub._acme-challenge',
			'_cf-custom-hostname',
			'_cf-custom-hostname.',
			'_cf-custom-hostname.api',
			'sub._cf-custom-hostname'
		]) {
			const res = validateDnsRecordHost(reservedHost);
			expect(res.ok, reservedHost).toBe(false);
			if (!res.ok) expect(res.error).toMatch(/^reserved_dns_host:/);
		}

		for (const invalidHost of [
			'',
			'   ',
			'-bad',
			'bad-',
			'foo..bar',
			'.foo',
			'foo.',
			'sub.*',
			'bad host',
			'bad/host',
			'../etc',
			'a'.repeat(64)
		]) {
			const res = validateDnsRecordHost(invalidHost);
			expect(res.ok, invalidHost).toBe(false);
		}

		expect(parsePositiveDnsRecordId(12345)).toBe(12345);
		expect(parsePositiveDnsRecordId('67890')).toBe(67890);
		for (const badId of [0, -1, 1.5, Number.NaN, '', '0', '-5', '12abc', '1.2']) {
			expect(parsePositiveDnsRecordId(badId), String(badId)).toBeNull();
		}

		const auth = {
			token: 'sentinel-dns-jwt-123456',
			refreshToken: null,
			email: 'creator@example.com',
			hasRefreshToken: false,
			source: 'keyring' as const
		};

		const recordedCalls: Array<{
			method: string;
			url: string;
			auth: string | null;
			cookie: string | null;
			redirect?: RequestRedirect;
			body?: unknown;
		}> = [];

		const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? 'GET';
			const headers = new Headers(init?.headers);
			const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
			recordedCalls.push({
				method,
				url,
				auth: headers.get('authorization'),
				cookie: headers.get('cookie'),
				redirect: init?.redirect,
				body: parsedBody
			});

			if (method === 'GET' && url === 'https://cubicube.com/api/domains/dom-dns-1/dns-records') {
				return new Response(
					JSON.stringify({
						success: true,
						domainId: 'dom-dns-1',
						domainName: 'eacc.tv',
						hasLegacyApexCname: false,
						autoUpgradedApexAname: false,
						records: [
							{
								id: 101,
								host: '@',
								fqdn: 'eacc.tv.',
								type: 'ANAME',
								answer: 'fallback.cubicube.com',
								ttl: 300,
								priority: null,
								managed: true
							},
							{
								id: 202,
								host: '_dmarc',
								fqdn: '_dmarc.eacc.tv.',
								type: 'TXT',
								answer: 'v=DMARC1; p=none;',
								ttl: 300,
								priority: null,
								managed: false
							}
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}

			if (method === 'POST' && url === 'https://cubicube.com/api/domains/dom-dns-1/dns-records') {
				return new Response(
					JSON.stringify({
						success: true,
						record: {
							id: 303,
							host: parsedBody.host,
							fqdn: `${parsedBody.host === '@' ? '' : `${parsedBody.host}.`}eacc.tv.`,
							type: parsedBody.type,
							answer: parsedBody.answer,
							ttl: parsedBody.ttl ?? 300,
							priority: parsedBody.priority ?? null,
							managed: false
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}

			if (method === 'DELETE' && url === 'https://cubicube.com/api/domains/dom-dns-1/dns-records') {
				return new Response(
					JSON.stringify({
						success: true,
						deletedRecordId: parsedBody.recordId
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}

			return new Response(JSON.stringify({ success: false, error: 'not_found' }), {
				status: 404,
				headers: { 'content-type': 'application/json' }
			});
		});

		// Security & fail-closed validation BEFORE any network fetch
		await expect(
			listDomainDnsRecords('http://169.254.169.254', auth, { domainId: 'dom-dns-1' })
		).rejects.toThrow();

		const previewBlocked = await listDomainDnsRecords(
			'https://evil--preview.cubicube.com',
			auth,
			{ domainId: 'dom-dns-1' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(previewBlocked).toEqual({ ok: false, error: 'preview_origin_credential_blocked' });

		const noToken = await listDomainDnsRecords(
			'https://cubicube.com',
			{ token: null, hasRefreshToken: false, source: 'none' },
			{ domainId: 'dom-dns-1' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(noToken).toEqual({ ok: false, error: 'missing_sentinel_bearer_token' });

		const reservedCreate = await createDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', type: 'TXT', host: '_acme-challenge', answer: 'token' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(reservedCreate.ok).toBe(false);
		expect(reservedCreate.error).toMatch(/^reserved_dns_host:/);

		const reservedCfCreate = await createDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', type: 'TXT', host: '_cf-custom-hostname.www', answer: 'token' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(reservedCfCreate.ok).toBe(false);
		expect(reservedCfCreate.error).toMatch(/^reserved_dns_host:/);

		const badTypeCreate = await createDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', type: 'NS' as never, host: 'sub', answer: 'ns1.evil.tld' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(badTypeCreate).toEqual({ ok: false, error: 'invalid_dns_record_type' });

		const missingPriorityMx = await createDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', type: 'MX', host: '@', answer: 'mx.example.com' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(missingPriorityMx).toEqual({ ok: false, error: 'dns_priority_required_for_mx_srv' });

		const badTtl = await createDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', type: 'TXT', host: '@', answer: 'v=spf1 ~all', ttl: 60 },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(badTtl).toEqual({ ok: false, error: 'invalid_dns_ttl' });

		const badDeleteId = await deleteDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', recordId: 0 },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(badDeleteId).toEqual({ ok: false, error: 'invalid_dns_record_id' });

		// Strict domainId path-segment validation rejects traversal & invalid chars before fetch
		for (const badDomainId of ['.', '..', '../admin', 'dom/sub', 'dom?x=1', 'dom#frag', 'a..b', 'bad id']) {
			expect(
				await listDomainDnsRecords(
					'https://cubicube.com',
					auth,
					{ domainId: badDomainId },
					{ fetchImpl: mockFetch as unknown as typeof fetch }
				)
			).toEqual({ ok: false, error: 'invalid_domain_id' });
			expect(
				await createDomainDnsRecord(
					'https://cubicube.com',
					auth,
					{ domainId: badDomainId, type: 'TXT', host: '_dmarc', answer: 'v=DMARC1; p=none;' },
					{ fetchImpl: mockFetch as unknown as typeof fetch }
				)
			).toEqual({ ok: false, error: 'invalid_domain_id' });
			expect(
				await deleteDomainDnsRecord(
					'https://cubicube.com',
					auth,
					{ domainId: badDomainId, recordId: 202 },
					{ fetchImpl: mockFetch as unknown as typeof fetch }
				)
			).toEqual({ ok: false, error: 'invalid_domain_id' });
		}

		// Managed apex (@) and www routing records block A/AAAA/CNAME, while allowing TXT/MX/SRV
		for (const protectedHost of ['@', 'www', 'WWW']) {
			for (const blockedType of ['A', 'AAAA', 'CNAME'] as const) {
				const blockedRes = await createDomainDnsRecord(
					'https://cubicube.com',
					auth,
					{ domainId: 'dom-dns-1', type: blockedType, host: protectedHost, answer: '203.0.113.10' },
					{ fetchImpl: mockFetch as unknown as typeof fetch }
				);
				expect(blockedRes).toEqual({
					ok: false,
					error: `protected_dns_host:${protectedHost.toLowerCase()}:${blockedType}`
				});
			}
		}

		// Control characters in DNS answer are rejected before fetch
		for (const badAnswer of ['v=spf1\r\ninclude:evil.tld', 'v=spf1\n~all', 'v=spf1\0~all']) {
			const ctrlRes = await createDomainDnsRecord(
				'https://cubicube.com',
				auth,
				{ domainId: 'dom-dns-1', type: 'TXT', host: '@', answer: badAnswer },
				{ fetchImpl: mockFetch as unknown as typeof fetch }
			);
			expect(ctrlRes).toEqual({ ok: false, error: 'invalid_dns_answer' });
		}

		expect(mockFetch).not.toHaveBeenCalled();

		// 401 on DNS endpoints MUST NOT replay with Cookie: access_token=... fallback
		const dns401Cookies: Array<string | null> = [];
		const dns401Fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			dns401Cookies.push(new Headers(init?.headers).get('cookie'));
			return new Response(JSON.stringify({ success: false, error: 'unauthorized' }), {
				status: 401,
				headers: { 'content-type': 'application/json' }
			});
		});
		const list401 = await listDomainDnsRecords(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1' },
			{ fetchImpl: dns401Fetch as unknown as typeof fetch }
		);
		expect(list401.ok).toBe(false);
		const create401 = await createDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', type: 'TXT', host: '_dmarc', answer: 'v=DMARC1; p=none;' },
			{ fetchImpl: dns401Fetch as unknown as typeof fetch }
		);
		expect(create401.ok).toBe(false);
		const delete401 = await deleteDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', recordId: 202 },
			{ fetchImpl: dns401Fetch as unknown as typeof fetch }
		);
		expect(delete401.ok).toBe(false);
		expect(dns401Fetch).toHaveBeenCalledTimes(3);
		expect(dns401Cookies).toEqual([null, null, null]);

		// Valid GET, POST (all allowed types checked), DELETE
		const listed = await listDomainDnsRecords(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(listed.ok).toBe(true);
		expect(listed.domainName).toBe('eacc.tv');
		expect(listed.hasLegacyApexCname).toBe(false);
		expect(listed.records).toHaveLength(2);
		expect(listed.records?.[0]).toMatchObject({ id: 101, managed: true });

		for (const recType of ALLOWED_DNS_RECORD_TYPES) {
			const created = await createDomainDnsRecord(
				'https://cubicube.com',
				auth,
				{
					domainId: 'dom-dns-1',
					type: recType,
					host: recType === 'SRV' ? '_sip._tcp' : recType === 'TXT' ? '@' : 'app',
					answer:
						recType === 'A' ? '203.0.113.10' : recType === 'AAAA' ? '2001:db8::1' : 'target.example.com',
					ttl: 600,
					...(recType === 'MX' || recType === 'SRV' ? { priority: 10 } : {})
				},
				{ fetchImpl: mockFetch as unknown as typeof fetch }
			);
			expect(created.ok, recType).toBe(true);
			expect(created.record?.type).toBe(recType);
		}

		const deleted = await deleteDomainDnsRecord(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom-dns-1', recordId: '202' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(deleted).toEqual({ ok: true, domainId: 'dom-dns-1', deletedRecordId: 202 });

		// Verify wire contract: Bearer JWT only (NO Cookie header) and redirect: 'error'
		expect(recordedCalls.length).toBe(8);
		for (const call of recordedCalls) {
			expect(call.auth).toBe('Bearer sentinel-dns-jwt-123456');
			expect(call.cookie).toBeNull();
			expect(call.redirect).toBe('error');
		}
		expect(recordedCalls[7].method).toBe('DELETE');
		expect(recordedCalls[7].body).toEqual({ recordId: 202 });

		// Plugin HTTP sub-routes + MCP action approval enforcement
		let subHandler: PluginHttpHandler | null = null;
		const plugin = createCubiCubeManagerPlugin({ fetchImpl: mockFetch as unknown as typeof fetch });
		const managerHostCtx = createPluginHostContextForTests(CUBICUBE_MANAGER_MANIFEST);
		try {
			await plugin.activate({
				...managerHostCtx.host,
				getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => ({}) as T,
				setConfig: () => {},
				getMeta: () => null,
				setMeta: () => {},
				getCubiAuth: () => auth,
				getActiveCubiSiteUrl: () => '',
				registerStation: () => {},
				registerSkill: () => {},
				registerAction: () => {},
				registerHttpHandler: (h) => {
					subHandler = h;
				}
			});

			const listHttp = await subHandler!({
				method: 'GET',
				path: 'dns-records',
				query: { domainId: 'dom-dns-1' },
				body: undefined,
				headers: {}
			});
			expect(listHttp.status).toBe(200);

			const badHostHttp = await subHandler!({
				method: 'POST',
				path: 'dns-records',
				query: {},
				body: { domainId: 'dom-dns-1', type: 'TXT', host: '_acme-challenge', answer: 'bad' },
				headers: {}
			});
			expect(badHostHttp.status).toBe(400);

			const delHttp = await subHandler!({
				method: 'DELETE',
				path: 'dns-records',
				query: {},
				body: { domainId: 'dom-dns-1', recordId: 202 },
				headers: {}
			});
			expect(delHttp.status).toBe(200);
		} finally {
			managerHostCtx.cleanup();
		}

		// End-to-end Agent OS Studio action gate: autopilot still demands operator_confirm for DNS mutations
		process.env.OPEN_CREATOR_DATA_DIR = makeTempDir('ocs-dns-gate-');
		resetPluginManagerForTests();
		await ensurePluginsBootstrapped();

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);

		const invalidReservedAction = await executeStudioAction(
			'cubicube_create_dns_record',
			{ domainId: 'dom-dns-1', type: 'TXT', host: '_cf-custom-hostname', answer: 'bad' },
			{ hub, consent }
		);
		expect(invalidReservedAction.ok).toBe(false);
		expect(invalidReservedAction.blockedBy).toBe('validation_error');

		const invalidProtectedApexAction = await executeStudioAction(
			'cubicube_create_dns_record',
			{ domainId: 'dom-dns-1', type: 'A', host: '@', answer: '203.0.113.10' },
			{ hub, consent }
		);
		expect(invalidProtectedApexAction.ok).toBe(false);
		expect(invalidProtectedApexAction.blockedBy).toBe('validation_error');

		const invalidControlCharAnswerAction = await executeStudioAction(
			'cubicube_create_dns_record',
			{ domainId: 'dom-dns-1', type: 'TXT', host: '@', answer: 'line1\nline2' },
			{ hub, consent }
		);
		expect(invalidControlCharAnswerAction.ok).toBe(false);
		expect(invalidControlCharAnswerAction.blockedBy).toBe('validation_error');

		const invalidTraversalDomainAction = await executeStudioAction(
			'cubicube_list_dns_records',
			{ domainId: '../admin' },
			{ hub, consent }
		);
		expect(invalidTraversalDomainAction.ok).toBe(false);
		expect(invalidTraversalDomainAction.blockedBy).toBe('validation_error');

		const createBlocked = await executeStudioAction(
			'cubicube_create_dns_record',
			{ domainId: 'dom-dns-1', type: 'TXT', host: '_dmarc', answer: 'v=DMARC1; p=none;' },
			{ hub, consent }
		);
		expect(createBlocked.ok).toBe(false);
		expect(createBlocked.blockedBy).toBe('approval_required');
		expect(createBlocked.approvalPrompt?.id).toBeTruthy();

		const deleteBlocked = await executeStudioAction(
			'cubicube_delete_dns_record',
			{ domainId: 'dom-dns-1', recordId: 202 },
			{ hub, consent }
		);
		expect(deleteBlocked.ok).toBe(false);
		expect(deleteBlocked.blockedBy).toBe('approval_required');
		expect(deleteBlocked.approvalPrompt?.id).toBeTruthy();
	});
});

describe('Pegasus incremental deployments', () => {
	const controlPlaneUrl = 'https://cubicube.com';
	const domainId = 'domain-1';
	const clientOperationId = 'f598d47a-b267-4e70-b0bf-ccb54c7598bb';
	const deploymentId = 'deploy-55552222-ffff-4aaa-bbbb-cccccccccccc';
	const args = { controlPlaneUrl, domainId, incremental: true, clientOperationId };
	const identity = { cubicubeId: 'cubicube-1', coreCubiId: 'core-cubi-creator-v2' };
	const workerName = 'site-cubicube-com';
	const done = { deploymentId: 'deploy-prior', status: 'completed', workerName };
	const queued = {
		success: true,
		deployment_id: deploymentId,
		cubicube_id: identity.cubicubeId,
		deploymentQueued: true
	};

	async function setup(domainName = 'site.cubicube.com') {
		let run!: (input: Record<string, unknown>) => Promise<unknown>;
		let http!: PluginHttpHandler;
		const auth = {
			token: 'operator-fixture',
			email: 'operator@example.test',
			source: 'keyring' as const,
			hasRefreshToken: true,
			refreshToken: 'rotation-fixture'
		};
		const site = { domainId, domainName, ...identity, status: 'active' };
		const responses = {
			inventory: { ok: true, email: auth.email, domains: [site], nextOffset: null },
			workspace: {
				ok: true,
				domainId,
				domainName,
				domainStatus: 'active',
				mode: 'managed_core_cubi',
				lineage: { ...identity, ready: true, workerName, branchName: 'site-branch' }
			},
			history: { items: [{ ...done }] },
			receipt: { ...queued } as Record<string, unknown>,
			httpStatus: 200
		};
		const net = vi.fn<typeof fetch>(async (url) => {
			switch (new URL(String(url)).pathname) {
				case '/api/v1/workspace/inventory':
					return Response.json(responses.inventory);
				case '/api/v1/workspace/domain-1/status':
					return Response.json(responses.workspace);
				case '/api/domains/domain-1/deployments':
					return Response.json(responses.history);
				case '/api/cubicubes/deploy':
					return Response.json(responses.receipt, { status: responses.httpStatus });
				default:
					return new Response(null, { status: 404 });
			}
		});
		await createCubiCubeManagerPlugin({ fetchImpl: net }).activate({
			pluginId: 'cubicube-manager',
			getConfig: () => ({}) as never,
			getMeta: () => null,
			setConfig: () => {},
			setMeta: () => {},
			getActiveCubiSiteUrl: () => '',
			getCubiAuth: () => auth,
			registerStation: () => {},
			registerSkill: () => {},
			registerHttpHandler: (handler) => {
				http = handler;
			},
			registerAction: (spec) => {
				if (spec.name !== 'cubicube_deploy_stack') return;
				run = async (input) => {
					const result = spec.schema.safeParse(input);
					return result.success ? spec.run(result.data) : { ok: false, error: 'invalid_schema' };
				};
			}
		});
		const posts = () => net.mock.calls.filter(([, init]) => init?.method === 'POST');
		return { run, http, auth, net, responses, posts };
	}

	it.each([undefined, '   ', '  Add a link  '])(
		'continues the installed application with prompt %j',
		async (aiPrompt) => {
			const { run, net, posts } = await setup();
			const request = aiPrompt === undefined ? args : { ...args, aiPrompt };
			expect(await run(request)).toMatchObject({ ok: true, ...identity, deploymentId, status: 'queued' });
			await run(request);
			expect(posts()).toHaveLength(2);
			for (const [url, init] of posts()) {
				expect(url).toBe(`${controlPlaneUrl}/api/cubicubes/deploy`);
				expect(JSON.parse(String(init?.body))).toEqual({
					domain_id: domainId,
					client_operation_id: `ocs_incremental_${clientOperationId}`,
					...(aiPrompt?.trim() ? { ai_prompt: 'Add a link' } : {})
				});
			}
			for (const [url, init] of net.mock.calls) {
				expect(new URL(String(url)).origin).toBe(controlPlaneUrl);
				expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
				expect(new Headers(init?.headers).has('authorization')).toBe(true);
				expect(new Headers(init?.headers).has('cookie')).toBe(false);
			}
		}
	);

	it('requires an explicit environment, target and operation and disallows provisioning parameters', async () => {
		const { run, http, net } = await setup();
		for (const patch of [
			{ incremental: undefined, coreCubiId: 'core' },
			{ clientOperationId: undefined },
			{ clientOperationId: 'invalid' },
			{ domainId: undefined },
			{ domainId: '../other' },
			{ domainId: 'domain-1 ' },
			{ controlPlaneUrl: undefined },
			{ controlPlaneUrl: `${controlPlaneUrl}/` },
			{ controlPlaneUrl: 'https://site.cubicube.com' },
			{ domainName: 'site.cubicube.com' },
			{ addonCubeIds: [] },
			{ coreCubiId: identity.coreCubiId },
			{ templateSlug: 'core' },
			{ flowSlug: 'flow' },
			{ buildFlowSessionId: 'bfs' },
			{ replaceConfirmed: true },
			{ replaceConfirmed: false },
			{ parentDomainId: 'parent' },
			{ parentDomainName: 'example.test' },
			{ platformDomain: 'cubicube.com' },
			{ subdomainName: 'site' },
			{ base_ref: 'main' },
			{ aiPrompt: 'a'.repeat(4001) }
		])
			expect(await run({ ...args, ...patch })).toMatchObject({ ok: false, error: 'invalid_schema' });
		expect(
			(
				await http({
					method: 'POST',
					path: 'deploy',
					headers: {},
					query: {},
					body: { ...args, replaceConfirmed: true, coreCubiId: 'core' }
				})
			).status
		).toBe(400);
		expect(net).not.toHaveBeenCalled();
	});

	it('checks the signed-in operator across every inventory page and before submission', async () => {
		const { run, auth, responses, net, posts } = await setup();
		net.mockResolvedValueOnce(
			Response.json({
				...responses.inventory,
				domains: [{ ...responses.inventory.domains[0], domainId: 'other' }],
				nextOffset: 1
			})
		);
		expect(await run(args)).toMatchObject({ ok: true });
		expect(String(net.mock.calls[1][0])).toContain('offset=1');
		net.mockImplementationOnce(async () => {
			auth.token = 'different-operator-fixture';
			return Response.json(responses.inventory);
		});
		expect(await run(args)).toMatchObject({ ok: false, error: 'cubicube_account_changed' });
		auth.token = '';
		expect(await run(args)).toMatchObject({ ok: false, error: 'cubicube_sign_in_required' });
		expect(posts()).toHaveLength(1);
	});

	it('rejects production hostname correction and accepts the same sandbox name on dev', async () => {
		const { run, net, posts } = await setup('site.cubicubes.ai');
		expect(await run(args)).toMatchObject({ ok: false, error: 'cubicube_invalid_deployment_host' });
		expect(posts()).toHaveLength(0);
		net.mockClear();
		const dev = 'https://dev.cubicube.com';
		expect(await run({ ...args, controlPlaneUrl: dev })).toMatchObject({ ok: true });
		expect(net.mock.calls.every(([url]) => new URL(String(url)).origin === dev)).toBe(true);
	});

	it('fails closed on missing or ambiguous ownership, changed lineage, preview-only or active history', async () => {
		for (const mutate of [
			(r) => {
				r.inventory.email = 'other@example.test';
			},
			(r) => {
				r.inventory.domains = [];
			},
			(r) => {
				r.inventory.domains.push(r.inventory.domains[0]);
			},
			(r) => {
				r.inventory.domains[0].status = 'pending';
			},
			(r) => {
				r.workspace.lineage.ready = false;
			},
			(r) => {
				r.workspace.lineage.coreCubiId = 'different';
			},
			(r) => {
				r.workspace.lineage.cubicubeId = 'different';
			},
			(r) => {
				r.workspace.domainId = 'different';
			},
			(r) => {
				r.workspace.domainName = 'different.example.test';
			},
			(r) => {
				r.workspace.mode = 'universal_app';
			},
			(r) => {
				r.history.items.unshift({ ...done, status: 'failed' });
			},
			(r) => {
				r.history.items.unshift({ ...done, workerName: 'another' });
			},
			(r) => {
				r.history.items = [];
			},
			(r) => {
				r.history.items[0].workerName += '--preview';
			},
			(r) => {
				r.history.items[0].status = 'failed';
			},
			(r) => {
				r.history.items.push({ ...done, status: 'queued' });
			},
			(r) => {
				r.history.items.push({ ...done, status: 'in_progress' });
			}
		] satisfies Array<(r: Awaited<ReturnType<typeof setup>>['responses']) => void>) {
			const { run, responses, posts } = await setup();
			mutate(responses);
			expect(await run(args)).toMatchObject({ ok: false });
			expect(posts()).toHaveLength(0);
		}
	});

	it('serializes submissions for the same target and releases it after a refusal', async () => {
		const { run, responses, posts } = await setup();
		responses.httpStatus = 409;
		responses.receipt = { success: false, existing_deployment_id: deploymentId };
		const first = run(args);
		expect(await run(args)).toMatchObject({ ok: false, error: 'cubicube_deployment_active' });
		expect(await first).toMatchObject({ ok: false, error: 'deploy_http_409' });
		responses.httpStatus = 401;
		expect(await run(args)).toMatchObject({ ok: false, error: 'deploy_http_401' });
		expect(posts()).toHaveLength(2);
	});

	it('preserves a replayed job ID without reporting a new queue submission', async () => {
		const { run, responses } = await setup();
		responses.receipt = { ...queued, operation_replayed: true };
		responses.history.items.push({ ...done, deploymentId, status: 'failed' });
		expect(await run(args)).toMatchObject({ ok: false, status: 'operation_replayed', deploymentId });
	});

	it('distinguishes a held reservation and malformed receipts from a confirmed queue handoff', async () => {
		const { run, responses } = await setup();
		responses.receipt = { ...queued, deploymentQueued: false, maintenanceDeferred: true };
		expect(await run(args)).toMatchObject({ ok: false, status: 'held_for_maintenance', deploymentId });
		for (const patch of [
			{ deploymentQueued: false },
			{ deploymentQueued: undefined },
			{ maintenanceDeferred: true },
			{ success: 'true' },
			{ deployment_id: '' },
			{ cubicube_id: 'different' }
		]) {
			responses.receipt = { ...queued, ...patch };
			expect(await run(args)).toMatchObject({ ok: false, error: 'cubicube_deployment_unconfirmed' });
		}
	});

	it('leaves the result unconfirmed after a lost response and never replays the POST', async () => {
		const { run, net, posts } = await setup();
		const normal = net.getMockImplementation()!;
		net.mockImplementation(async (url, init) => {
			if (init?.method === 'POST') throw new Error('connection closed');
			return normal(url, init);
		});
		expect(await run(args)).toMatchObject({
			ok: false,
			clientOperationId,
			error: 'cubicube_deployment_unconfirmed'
		});
		expect(posts()).toHaveLength(1);
	});

	it('enriches 409 hosting capacity refusals on incremental deployments with hostingRequired, plans, and manageHostingUrl', async () => {
		const { run, responses } = await setup();
		responses.httpStatus = 409;
		responses.receipt = {
			success: false,
			code: 'HOSTING_REQUIRED',
			error: 'No hosting places are available for this account.',
			errorId: 'err_host_409',
			checkoutUrl: 'https://cubicube.com/billing/hosting',
			checkoutIntentEndpoint: '/api/billing/checkout-intent',
			plans: [{ id: 'plan-creator-5', places: 5, priceCents: 1900 }]
		};
		const result = await run(args);
		expect(result).toMatchObject({
			ok: false,
			code: 'HOSTING_REQUIRED',
			httpStatus: 409,
			errorId: 'err_host_409',
			hostingRequired: true,
			manageHostingUrl: `${controlPlaneUrl}/pricing`,
			checkoutUrl: 'https://cubicube.com/billing/hosting',
			checkoutIntentEndpoint: '/api/billing/checkout-intent',
			plans: [{ id: 'plan-creator-5', places: 5, priceCents: 1900 }]
		});
	});
});

describe('Phase 1 MCP Payment Flow UX & addon-cubicube-manager hardening', () => {
	const auth = {
		token: 'sentinel-phase1-jwt-123456',
		refreshToken: null,
		email: 'operator@example.com',
		hasRefreshToken: false,
		source: 'keyring' as const
	};

	const validContact = {
		firstName: '  Jane ',
		lastName: ' Creator ',
		email: '  JANE@Example.COM ',
		phone: ' +1 (555) 123-4567 ',
		address1: ' 123 Studio Way ',
		address2: ' Suite 4B ',
		city: ' Austin ',
		state: ' TX ',
		zip: ' 78701 ',
		country: ' us '
	};

	it('strictly validates domainContactSchema (accepts state/zip, rejects stateProvince/postalCode/organization)', () => {
		const parsed = domainContactSchema.safeParse(validContact);
		expect(parsed.success).toBe(true);
		if (parsed.success) {
			expect(parsed.data).toEqual({
				firstName: 'Jane',
				lastName: 'Creator',
				email: 'jane@example.com',
				phone: '+1 (555) 123-4567',
				address1: '123 Studio Way',
				address2: 'Suite 4B',
				city: 'Austin',
				state: 'TX',
				zip: '78701',
				country: 'US'
			});
		}

		for (const bad of [
			{ ...validContact, stateProvince: 'TX' },
			{ ...validContact, postalCode: '78701' },
			{ ...validContact, organization: 'Acme LLC' },
			{ ...validContact, country: 'USA' },
			{ ...validContact, phone: 'abc' },
			{ ...validContact, email: 'not-an-email' }
		]) {
			expect(domainContactSchema.safeParse(bad).success).toBe(false);
		}
	});

	it('validates contact & returnUrl origin before fetch, never leaks contact to preview, and surfaces requiresContact, sessionId, and allowance/promo fields', async () => {
		const recorded: Array<{ url: string; body: Record<string, unknown> }> = [];
		const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			recorded.push({ url, body });

			if (url.endsWith('/api/domains/checkout/preview')) {
				return Response.json({
					domain: body.domain,
					priceCents: 1299,
					amountDueCents: 1299,
					hasDefaultContact: false
				});
			}
			if (url.endsWith('/api/domains/checkout')) {
				if (body.domain === 'needs-contact.tv') {
					return Response.json(
						{
							error: 'Contact information is required before domain checkout.',
							code: 'CONTACT_REQUIRED',
							requiresContact: true,
							errorId: 'err_contact_1'
						},
						{ status: 400 }
					);
				}
				if (body.domain === 'allowance.tv') {
					return Response.json({
						requiresPayment: false,
						orderId: 'ord_allow_1',
						creditsCoverFull: false,
						creditApplied: 0,
						allowanceApplied: true,
						domainAllowanceBalance: 2,
						promoApplied: { code: 'LAUNCH26', discountCents: 500 },
						message: 'Covered by domain allowance.'
					});
				}
				return Response.json({
					requiresPayment: true,
					url: 'https://checkout.stripe.com/c/pay/cs_live_xyz',
					sessionId: 'cs_live_xyz',
					orderId: 'ord_stripe_1',
					amount: 14.99,
					creditApplied: 1.0,
					pricing: { retailCents: 1599, dueCents: 1499 }
				});
			}
			return new Response(null, { status: 404 });
		});

		// Invalid contact rejected before any network call
		const badContactRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{
				domain: 'creator.tv',
				mode: 'checkout',
				contact: { ...validContact, postalCode: '78701' } as never
			},
			{ fetchImpl: mockFetch }
		);
		expect(badContactRes).toMatchObject({
			ok: false,
			code: 'VALIDATION_ERROR',
			httpStatus: 400
		});

		// Mismatched returnUrl origin rejected before any network call
		const badReturnUrlRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{
				domain: 'creator.tv',
				mode: 'checkout',
				returnUrl: 'https://evil.example/callback'
			},
			{ fetchImpl: mockFetch }
		);
		expect(badReturnUrlRes).toMatchObject({
			ok: false,
			code: 'VALIDATION_ERROR',
			httpStatus: 400
		});
		expect(mockFetch).not.toHaveBeenCalled();

		// Preview mode NEVER includes contact in request payload
		const previewRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{ domain: 'creator.tv', mode: 'preview', contact: validContact },
			{ fetchImpl: mockFetch }
		);
		expect(previewRes.ok).toBe(true);
		expect(Object.hasOwn(recorded[0].body, 'contact')).toBe(false);

		// 400 CONTACT_REQUIRED enriches requiresContact + requiredContactFields
		const contactReqRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{ domain: 'needs-contact.tv', mode: 'checkout' },
			{ fetchImpl: mockFetch }
		);
		expect(contactReqRes).toMatchObject({
			ok: false,
			code: 'CONTACT_REQUIRED',
			httpStatus: 400,
			errorId: 'err_contact_1',
			requiresContact: true,
			requiredContactFields: [...REQUIRED_DOMAIN_CONTACT_FIELDS]
		});

		// Checkout with valid contact forwards normalized contact and preserves sessionId
		const checkoutRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{
				domain: 'creator.tv',
				mode: 'checkout',
				returnUrl: 'https://cubicube.com/cubicubes',
				contact: validContact
			},
			{ fetchImpl: mockFetch }
		);
		expect(checkoutRes).toMatchObject({
			ok: true,
			status: 'checkout_required',
			orderId: 'ord_stripe_1',
			sessionId: 'cs_live_xyz',
			checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_live_xyz',
			amount: 14.99,
			creditApplied: 1.0
		});
		expect(recorded[2].body.contact).toEqual({
			firstName: 'Jane',
			lastName: 'Creator',
			email: 'jane@example.com',
			phone: '+1 (555) 123-4567',
			address1: '123 Studio Way',
			address2: 'Suite 4B',
			city: 'Austin',
			state: 'TX',
			zip: '78701',
			country: 'US'
		});

		// ready_to_register preserves allowanceApplied, domainAllowanceBalance, promoApplied
		const readyRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{
				domain: 'allowance.tv',
				mode: 'checkout',
				autoRegisterIfCoveredByCredits: false
			},
			{ fetchImpl: mockFetch }
		);
		expect(readyRes).toMatchObject({
			ok: true,
			status: 'ready_to_register',
			orderId: 'ord_allow_1',
			allowanceApplied: true,
			domainAllowanceBalance: 2,
			promoApplied: { code: 'LAUNCH26', discountCents: 500 }
		});
	});

	it('forwards orderError, refundedCard, creditsRestored, and invoice on getControlPlaneDomainOrderStatus', async () => {
		const mockFetch = vi.fn<typeof fetch>(async (input) => {
			const url = String(input);
			if (url.endsWith('/api/domains/orders/ord_failed_1/status')) {
				return Response.json({
					status: 'registration_failed_refunded',
					domainName: 'taken.tv',
					domainId: null,
					amountCents: 4443,
					error: 'Registrar rejected domain: already taken',
					refundedCard: true,
					creditsRestored: true,
					invoice: {
						number: 'INV-2026-0042',
						hostedInvoiceUrl: 'https://invoice.stripe.com/i/acct_1/inv_42',
						invoicePdf: 'https://pay.stripe.com/invoice/acct_1/inv_42/pdf'
					}
				});
			}
			return new Response('Upstream registrar gateway timed out', {
				status: 502,
				headers: { 'content-type': 'text/plain' }
			});
		});

		const statusRes = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			auth,
			'ord_failed_1',
			{ fetchImpl: mockFetch }
		);
		expect(statusRes).toEqual({
			ok: true,
			orderId: 'ord_failed_1',
			status: 'registration_failed_refunded',
			domainName: 'taken.tv',
			domainId: null,
			amountCents: 4443,
			orderError: 'Registrar rejected domain: already taken',
			refundedCard: true,
			creditsRestored: true,
			invoice: {
				number: 'INV-2026-0042',
				hostedInvoiceUrl: 'https://invoice.stripe.com/i/acct_1/inv_42',
				invoicePdf: 'https://pay.stripe.com/invoice/acct_1/inv_42/pdf'
			}
		});

		// Non-HTML plain-text fallback on !res.ok
		const textErrRes = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			auth,
			'ord_502',
			{ fetchImpl: mockFetch }
		);
		expect(textErrRes).toMatchObject({
			ok: false,
			httpStatus: 502,
			error: 'Upstream registrar gateway timed out'
		});
	});

	it('surfaces 409 hosting capacity and COMMERCE_REQUIRED resumeUrl on deployFullStackCubiCube', async () => {
		const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			if (url.endsWith('/api/cubicubes/deploy')) {
				return Response.json(
					{
						success: false,
						error: 'No hosting places are available on your plan.',
						details: {
							code: 'HOSTING_REQUIRED',
							plans: [{ id: 'pro-10', places: 10 }],
							checkoutUrl: 'https://cubicube.com/billing/upgrade',
							checkoutIntentEndpoint: '/api/billing/checkout-intent'
						}
					},
					{ status: 409 }
				);
			}
			if (url.endsWith('/api/flow/sessions') && init?.method === 'POST') {
				return Response.json({
					success: true,
					session: {
						id: 'bfsess_comm_99',
						buildFlowId: 'bf_paid',
						slug: body.slug,
						status: 'active',
						currentStageId: 's_plan',
						currentStageType: 'plan_selection',
						programId: null,
						programParticipantId: null
					},
					stages: [
						{ id: 's_plan', stageType: 'plan_selection', stageOrder: 1 },
						{ id: 's_build', stageType: 'building', stageOrder: 2 }
					],
					agreementRequired: false,
					commerceRequired: true
				});
			}
			return new Response(null, { status: 404 });
		});

		const hostingRes = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom_host_1', coreCubiId: 'core-cubi-creator-v2' },
			{ fetchImpl: mockFetch }
		);
		expect(hostingRes).toMatchObject({
			ok: false,
			code: 'HOSTING_REQUIRED',
			httpStatus: 409,
			hostingRequired: true,
			manageHostingUrl: 'https://cubicube.com/pricing',
			checkoutUrl: 'https://cubicube.com/billing/upgrade',
			checkoutIntentEndpoint: '/api/billing/checkout-intent',
			plans: [{ id: 'pro-10', places: 10 }]
		});

		const commerceRes = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom_host_1', coreCubiId: 'core-cubi-creator-v2', flowSlug: 'creator-pro' },
			{ fetchImpl: mockFetch }
		);
		expect(commerceRes).toMatchObject({
			ok: false,
			code: 'COMMERCE_REQUIRED',
			buildFlowSessionId: 'bfsess_comm_99',
			resumeUrl: 'https://cubicube.com/start/creator-pro?session=bfsess_comm_99'
		});
	});

	it('runs domain search with bounded concurrency (<=4), preserves order, supports partial errors, and fails fast on 429 with retryAfterSeconds', async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const checkedOrder: string[] = [];

		const concurrentFetch = vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			if (url.endsWith('/api/domains/check')) {
				const dom = String(body.domain);
				checkedOrder.push(dom);
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((r) => setTimeout(r, dom === 'd1.tv' ? 25 : 5));
				inFlight -= 1;
				if (dom === 'bad.unsupported') {
					return Response.json(
						{ error: 'Unsupported TLD .unsupported', code: 'UNSUPPORTED_TLD' },
						{ status: 400 }
					);
				}
				return Response.json({ domain: dom, purchasable: true, purchasePrice: 19.99 });
			}
			if (url.endsWith('/api/domains/suggest')) {
				return Response.json({
					success: true,
					suggestions: [{ domain: 'd-alt.tv', purchasePrice: 19.99 }]
				});
			}
			return new Response(null, { status: 404 });
		});

		const domains = ['d1.tv', 'd2.tv', 'bad.unsupported', 'd4.tv', 'd5.tv', 'd6.tv'];
		const partialRes = await searchControlPlaneDomains(
			'https://cubicube.com',
			auth,
			{ domains, includeSuggestions: true },
			{ fetchImpl: concurrentFetch }
		);
		expect(partialRes.ok).toBe(true);
		expect(maxInFlight).toBeLessThanOrEqual(4);
		expect(maxInFlight).toBeGreaterThanOrEqual(2);
		expect(partialRes.results.map((r) => r.domain)).toEqual(domains);
		expect(partialRes.results[2]).toMatchObject({
			domain: 'bad.unsupported',
			domainName: 'bad.unsupported',
			available: false,
			purchasable: false,
			code: 'UNSUPPORTED_TLD',
			httpStatus: 400
		});
		expect(partialRes.partialErrors).toHaveLength(1);
		expect(partialRes.partialErrors?.[0]).toMatchObject({
			domain: 'bad.unsupported',
			code: 'UNSUPPORTED_TLD',
			httpStatus: 400
		});
		expect(partialRes.suggestions).toHaveLength(1);

		// Single-domain failure still returns ok: false
		const singleFail = await searchControlPlaneDomains(
			'https://cubicube.com',
			auth,
			{ domains: ['bad.unsupported'] },
			{ fetchImpl: concurrentFetch }
		);
		expect(singleFail).toMatchObject({
			ok: false,
			code: 'UNSUPPORTED_TLD',
			httpStatus: 400,
			results: []
		});

		// 429 fail-fast stops new checks and preserves retryAfterSeconds
		const rateLimitedDomains: string[] = [];
		const rateLimitFetch = vi.fn<typeof fetch>(async (_input, init) => {
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			rateLimitedDomains.push(String(body.domain));
			await new Promise((r) => setTimeout(r, 10));
			return new Response(
				JSON.stringify({ error: 'Rate limit exceeded', code: 'RATE_LIMITED' }),
				{
					status: 429,
					headers: { 'content-type': 'application/json', 'retry-after': '42' }
				}
			);
		});

		const rlRes = await searchControlPlaneDomains(
			'https://cubicube.com',
			auth,
			{
				domains: Array.from({ length: 12 }, (_, i) => `rl${i}.tv`)
			},
			{ fetchImpl: rateLimitFetch }
		);
		expect(rlRes).toMatchObject({
			ok: false,
			code: 'RATE_LIMITED',
			httpStatus: 429,
			retryAfterSeconds: 42
		});
		expect(rateLimitedDomains.length).toBeLessThanOrEqual(4);
	});

	it('preserves upstream httpStatus on plugin HTTP domain routes, forwards validated contact, and sets 45s defaultTimeoutMs on cubicube_search_domains', async () => {
		const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			if (url.endsWith('/api/domains/check')) {
				return new Response(JSON.stringify({ error: 'Rate limited', code: 'RATE_LIMITED' }), {
					status: 429,
					headers: { 'content-type': 'application/json', 'retry-after': '15' }
				});
			}
			if (url.endsWith('/api/domains/checkout/preview')) {
				return new Response('<html><body>502 Bad Gateway</body></html>', {
					status: 502,
					headers: { 'content-type': 'text/html' }
				});
			}
			if (url.endsWith('/api/domains/checkout')) {
				const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
				expect(parsed.contact).toBeDefined();
				return Response.json({
					requiresPayment: true,
					url: 'https://checkout.stripe.com/c/pay/cs_http_1',
					sessionId: 'cs_http_1',
					orderId: 'ord_http_1'
				});
			}
			if (url.includes('/api/domains/orders/')) {
				return Response.json({ error: 'Order not found', code: 'NOT_FOUND' }, { status: 404 });
			}
			return new Response(null, { status: 404 });
		});

		let handler: PluginHttpHandler | undefined;
		let searchTimeoutMs: number | undefined;
		await createCubiCubeManagerPlugin({ fetchImpl: mockFetch }).activate({
			pluginId: 'cubicube-manager',
			getConfig: <T extends Record<string, unknown>>() => ({}) as T,
			setConfig: () => {},
			getMeta: () => null,
			setMeta: () => {},
			getCubiAuth: () => auth,
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: (spec) => {
				if (spec.name === 'cubicube_search_domains') {
					searchTimeoutMs = spec.defaultTimeoutMs;
				}
			},
			registerHttpHandler: (h) => {
				handler = h;
			}
		});

		expect(searchTimeoutMs).toBe(45_000);
		expect(handler).toBeDefined();

		const search429 = await handler!({
			method: 'POST',
			path: 'domains/search',
			query: {},
			body: { domains: ['a.tv'] },
			headers: {}
		});
		expect(search429.status).toBe(429);
		expect(search429.body).toMatchObject({ ok: false, httpStatus: 429, retryAfterSeconds: 15 });

		// HTML 502 body does not leak raw HTML; upstream 502 status preserved
		const preview502 = await handler!({
			method: 'POST',
			path: 'domains/preview',
			query: {},
			body: { domain: 'a.tv' },
			headers: {}
		});
		expect(preview502.status).toBe(502);
		expect((preview502.body as { error?: string }).error).toBe('domain_preview_http_502');

		const order404 = await handler!({
			method: 'GET',
			path: 'domains/order-status',
			query: { orderId: 'ord_missing' },
			body: undefined,
			headers: {}
		});
		expect(order404.status).toBe(404);

		// Validated contact forwarded on POST domains/purchase
		const purchaseOk = await handler!({
			method: 'POST',
			path: 'domains/purchase',
			query: {},
			body: { domain: 'a.tv', mode: 'checkout', contact: validContact },
			headers: {}
		});
		expect(purchaseOk.status).toBe(200);
		expect(purchaseOk.body).toMatchObject({ ok: true, sessionId: 'cs_http_1' });

		// Mistyped contact key rejected with 400 VALIDATION_ERROR
		const purchaseBadContact = await handler!({
			method: 'POST',
			path: 'domains/purchase',
			query: {},
			body: { domain: 'a.tv', mode: 'checkout', contact: { ...validContact, stateProvince: 'TX' } },
			headers: {}
		});
		expect(purchaseBadContact.status).toBe(400);
		expect(purchaseBadContact.body).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
	});

	it('hardens returnUrl userinfo, strict metadata URL allowlists, SVG/XML/oversized error bodies, and POST deploy HTTP status preservation', async () => {
		const fetchSpy = vi.fn<typeof fetch>();

		// 1. returnUrl with embedded userinfo is rejected before fetch
		const userinfoReturn = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			auth,
			{ domain: 'creator.tv', mode: 'checkout', returnUrl: 'https://evil.com@cubicube.com/cb' },
			{ fetchImpl: fetchSpy }
		);
		expect(userinfoReturn).toMatchObject({
			ok: false,
			code: 'VALIDATION_ERROR',
			httpStatus: 400
		});
		expect(fetchSpy).not.toHaveBeenCalled();

		// 2. Metadata URLs reject java\tscript:, file://, //evil.com, and userinfo on checkoutUrl, checkoutIntentEndpoint, and invoice
		const hostileMetaFetch = vi.fn<typeof fetch>(async (input) => {
			const url = String(input);
			if (url.endsWith('/api/cubicubes/deploy')) {
				return Response.json(
					{
						success: false,
						code: 'HOSTING_REQUIRED',
						error: 'No hosting places are available.',
						checkoutUrl: 'java\tscript:alert(1)',
						checkoutIntentEndpoint: '//evil.com/steal',
						httpStatus: 409.5
					},
					{ status: 409 }
				);
			}
			if (url.endsWith('/api/domains/orders/ord_hostile_inv/status')) {
				return Response.json({
					status: 'completed',
					domainName: 'creator.tv',
					domainId: 'dom_1',
					amountCents: 1999,
					invoice: {
						number: 'INV-1',
						hostedInvoiceUrl: 'file:///etc/passwd',
						invoicePdf: 'java\tscript:alert(1)'
					}
				});
			}
			if (url.endsWith('/api/domains/orders/ord_svg/status')) {
				return new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
					status: 502,
					headers: { 'content-type': 'image/svg+xml' }
				});
			}
			if (url.endsWith('/api/domains/orders/ord_xml/status')) {
				return new Response('<?xml version="1.0"?><error>bad gateway</error>', {
					status: 502,
					headers: { 'content-type': 'application/xml' }
				});
			}
			if (url.endsWith('/api/domains/orders/ord_huge_text/status')) {
				return new Response(`Registrar error: ${'A'.repeat(200_000)}`, {
					status: 503,
					headers: { 'content-type': 'text/plain' }
				});
			}
			return new Response(null, { status: 404 });
		});

		const deployHostile = await deployFullStackCubiCube(
			'https://cubicube.com',
			auth,
			{ domainId: 'dom_1', coreCubiId: 'core-cubi-creator-v2' },
			{ fetchImpl: hostileMetaFetch }
		);
		expect(deployHostile).toMatchObject({
			ok: false,
			code: 'HOSTING_REQUIRED',
			httpStatus: 409,
			hostingRequired: true,
			manageHostingUrl: 'https://cubicube.com/pricing'
		});
		expect(deployHostile.checkoutUrl).toBeUndefined();
		expect(deployHostile.checkoutIntentEndpoint).toBeUndefined();

		const invHostile = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			auth,
			'ord_hostile_inv',
			{ fetchImpl: hostileMetaFetch }
		);
		expect(invHostile.ok).toBe(true);
		expect(invHostile.invoice).toEqual({
			number: 'INV-1',
			hostedInvoiceUrl: null,
			invoicePdf: null
		});

		// 3. SVG & XML error bodies rejected; oversized plain-text error body bounded to <=500 chars
		const svgErr = await getControlPlaneDomainOrderStatus('https://cubicube.com', auth, 'ord_svg', {
			fetchImpl: hostileMetaFetch
		});
		expect(svgErr).toMatchObject({ ok: false, httpStatus: 502, error: 'domain_order_status_http_502' });

		const xmlErr = await getControlPlaneDomainOrderStatus('https://cubicube.com', auth, 'ord_xml', {
			fetchImpl: hostileMetaFetch
		});
		expect(xmlErr).toMatchObject({ ok: false, httpStatus: 502, error: 'domain_order_status_http_502' });

		const hugeErr = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			auth,
			'ord_huge_text',
			{ fetchImpl: hostileMetaFetch }
		);
		expect(hugeErr.ok).toBe(false);
		expect(hugeErr.httpStatus).toBe(503);
		expect(hugeErr.error?.startsWith('Registrar error: A')).toBe(true);
		expect(hugeErr.error!.length).toBeLessThanOrEqual(500);

		// 4. POST deploy plugin HTTP route preserves upstream 409 status
		let handler: PluginHttpHandler | undefined;
		await createCubiCubeManagerPlugin({ fetchImpl: hostileMetaFetch }).activate({
			pluginId: 'cubicube-manager',
			getConfig: <T extends Record<string, unknown>>() => ({}) as T,
			setConfig: () => {},
			getMeta: () => null,
			setMeta: () => {},
			getCubiAuth: () => auth,
			getActiveCubiSiteUrl: () => '',
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: () => {},
			registerHttpHandler: (h) => {
				handler = h;
			}
		});
		const deployHttp = await handler!({
			method: 'POST',
			path: 'deploy',
			query: {},
			body: { domainId: 'dom_1', coreCubiId: 'core-cubi-creator-v2' },
			headers: {}
		});
		expect(deployHttp.status).toBe(409);
		expect(deployHttp.body).toMatchObject({ ok: false, code: 'HOSTING_REQUIRED', hostingRequired: true });
	});

	it('sanitizes invalid NaN/<=0/Infinity plugin defaultTimeoutMs and maxTimeoutMs in PluginHostContext', async () => {
		const manifest = PluginManifestSchema.parse({
			id: 'timeout-sanitization-test',
			name: 'Timeout Sanitization Test',
			version: '1.0.0',
			apiVersion: '1.0',
			license: 'MIT',
			description: 'Tests plugin timeout sanitization',
			capabilities: ['mcp:tool'],
			contributes: {
				mcpTools: ['test_bad_timeout_action', 'test_clamped_timeout_action']
			}
		});
		const ctx = createPluginHostContextForTests(manifest);
		const { z } = await import('zod');
		try {
			ctx.host.registerAction({
				name: 'test_bad_timeout_action',
				description: 'Non-finite timeout action',
				category: 'plugin',
				mutates: false,
				authorityTier: 'observe',
				riskLevel: 'low',
				defaultTimeoutMs: Number.NaN,
				maxTimeoutMs: Number.POSITIVE_INFINITY,
				schema: z.object({}),
				run: () => ({ ok: true })
			});
			ctx.host.registerAction({
				name: 'test_clamped_timeout_action',
				description: 'Clamped timeout action',
				category: 'plugin',
				mutates: false,
				authorityTier: 'observe',
				riskLevel: 'low',
				defaultTimeoutMs: 50_000,
				maxTimeoutMs: 10_000,
				schema: z.object({}),
				run: () => ({ ok: true })
			});

			const badSpec = getStudioAction('test_bad_timeout_action');
			expect(badSpec?.defaultTimeoutMs).toBeUndefined();
			expect(badSpec?.maxTimeoutMs).toBeUndefined();

			const clampedSpec = getStudioAction('test_clamped_timeout_action');
			expect(clampedSpec?.defaultTimeoutMs).toBe(50_000);
			expect(clampedSpec?.maxTimeoutMs).toBe(50_000);

			// executeStudioAction also guards non-finite options.timeoutMs safely
			const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
			const consent = new AgentOsConsentStore(null);
			const res = await executeStudioAction(
				'test_bad_timeout_action',
				{},
				{ hub, consent, timeoutMs: Number.NaN }
			);
			expect(res.ok).toBe(true);
		} finally {
			ctx.cleanup();
		}
	});
});

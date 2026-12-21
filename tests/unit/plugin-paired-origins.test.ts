// SPDX-License-Identifier: MIT
import {
	CUBICUBE_MANAGER_MANIFEST,
	createCubiCubeManagerPlugin
} from '@open-creator-studio/addon-cubicube-manager';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPluginHostContextForTests } from '$lib/server/plugins/manager';

const fixture = vi.hoisted(() => ({
	paired: new Set<string>(),
	dns: vi.fn(),
	auth: vi.fn(() => ({
		token: 'fixture-only',
		status: { configured: true, source: 'env', hasRefreshToken: true }
	})),
	refresh: vi.fn(() => 'unused')
}));
vi.mock('node:dns/promises', async (original) => ({
	...(await original<typeof import('node:dns/promises')>()),
	lookup: fixture.dns
}));
vi.mock('$lib/server/creator-cubi-client', async (original) => ({
	...(await original<typeof import('$lib/server/creator-cubi-client')>()),
	listConfiguredTrustedCubiOrigins: () => [],
	listTrustedPairedCubiOrigins: () => [...fixture.paired],
	resolveCubiBearerToken: fixture.auth,
	resolveCubiRefreshToken: fixture.refresh
}));

const site = 'https://starter.example.test';
const inspect = 'cubicube_inspect_stack';
const allowed = { allowConfiguredCubiSite: true, resolveDns: true };

async function setup() {
	const { host } = createPluginHostContextForTests(CUBICUBE_MANAGER_MANIFEST);
	const actions = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
	host.getConfig = <T extends Record<string, unknown>>() => ({}) as T;
	host.getMeta = () => null;
	host.registerStation = () => {};
	host.registerSkill = () => {};
	host.registerHttpHandler = () => {};
	host.registerAction = (spec) => {
		actions.set(spec.name, async (input) => spec.run(input as never));
	};
	const net = vi.fn<typeof fetch>(async (input, init) => {
		const { pathname } = new URL(String(input));
		if (pathname === '/.well-known/mcp.json')
			return Response.json({ serverName: 'core-cubi-creator-v2-mcp' });
		if (pathname === '/api/health') return Response.json({ status: 'healthy' });
		if (pathname === '/api/mcp' && init?.method === 'POST') return new Response(null, { status: 401 });
		return Response.json({});
	});
	await createCubiCubeManagerPlugin({ fetchImpl: net, resolveDns: true }).activate(host);
	return { net, host, run: actions.get(inspect)!, hydrate: actions.get('cubicube_hydrate_fleet')! };
}

describe('CubiCube Manager paired custom sites', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		fixture.paired.clear();
		fixture.dns.mockReset().mockResolvedValue([{ address: '203.0.113.7', family: 4 }]);
	});

	it('honors new and removed pairings during an active session for exact site reads only', async () => {
		const { net, host, run, hydrate } = await setup();
		await expect(run({ siteUrl: site })).rejects.toThrow(/plugin_domain_not_allowed/);
		fixture.paired.add(site);
		for (const other of ['https://child.starter.example.test', site + ':8443', site + '.example.org']) {
			await expect(run({ siteUrl: other })).rejects.toThrow(/plugin_domain_not_allowed/);
			expect(host.getCubiAuth(other).token).toBeNull();
		}
		await expect(hydrate({ controlPlaneUrl: site })).rejects.toThrow(/plugin_domain_not_allowed/);
		expect(net).not.toHaveBeenCalled();
		expect(fixture.auth).not.toHaveBeenCalled();

		await expect(run({ siteUrl: site })).resolves.toMatchObject({
			origin: site,
			stackRole: 'creator-v2',
			hydrationError: null,
			mcpTools: []
		});
		expect(net.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(4);
		for (const [url, init] of net.mock.calls) {
			expect(new URL(String(url)).origin).toBe(site);
			expect(init?.redirect).toBe('error');
			if (init?.method === 'GET') {
				expect(new Headers(init.headers).has('authorization')).toBe(false);
			} else {
				expect(url).toBe(site + '/api/mcp');
			}
		}
		expect(fixture.auth).toHaveBeenCalledWith(site);
		expect(fixture.refresh).not.toHaveBeenCalled();
		expect(host.getCubiAuth(site)).toMatchObject({ hasRefreshToken: false });
		expect(host.getCubiAuth(site).onTokenRotated).toBeUndefined();
		fixture.paired.clear();
		net.mockClear();
		await expect(run({ siteUrl: site })).rejects.toThrow(/plugin_domain_not_allowed/);
		expect(host.getCubiAuth(site).token).toBeNull();
		expect(net).not.toHaveBeenCalled();
	});

	it('does not extend site trust to other plugins or accept noncanonical paired origins', async () => {
		const { host } = await setup();
		for (const raw of [
			'bad',
			'http://insecure.example.test',
			'https://user@embedded.example.test',
			'https://dev--preview.example.test',
			'https://localhost',
			'https://127.0.0.1',
			'https://private.internal',
			'https://*.example.test',
			site + '/path',
			site + ':8443'
		]) {
			fixture.paired.add(raw);
		}
		fixture.paired.add(site);
		expect(host.configuredCubiSiteOrigins).toEqual([site]);
		const other = createPluginHostContextForTests({ ...CUBICUBE_MANAGER_MANIFEST, id: 'other' }).host;
		const offline = createPluginHostContextForTests({ ...CUBICUBE_MANAGER_MANIFEST, capabilities: [] }).host;
		await expect(other.assertAllowedDomain!(site, allowed)).rejects.toThrow(/plugin_domain_not_allowed/);
		await expect(offline.assertAllowedDomain!(site, allowed)).rejects.toThrow(/plugin_capability_denied/);
		expect(other.getCubiAuth(site).token).toBeNull();
		expect(offline.getCubiAuth(site).token).toBeNull();
		expect(fixture.auth).not.toHaveBeenCalled();
	});

	it('fails closed before hydration when the paired site DNS is private or unavailable', async () => {
		const { net, run } = await setup();
		fixture.paired.add(site);
		fixture.dns.mockResolvedValueOnce([{ address: '192.168.1.8', family: 4 }]);
		await expect(run({ siteUrl: site })).rejects.toThrow(/outbound_url_dns_private_ip_refused/);
		fixture.dns.mockRejectedValueOnce(Object.assign(new Error('unresolved'), { code: 'ENOTFOUND' }));
		await expect(run({ siteUrl: site })).rejects.toThrow(/outbound_url_dns_lookup_failed/);
		expect(fixture.auth).not.toHaveBeenCalled();
		expect(net).not.toHaveBeenCalled();
	});
});

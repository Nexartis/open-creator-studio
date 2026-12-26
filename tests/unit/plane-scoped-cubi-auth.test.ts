// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	CUBICUBE_MANAGER_MANIFEST,
	deployIncrementalCubiCube,
	fetchControlPlaneFleet,
	fetchControlPlaneJson,
	hydrateSingleCubiCube,
	listControlPlaneFlowSessions
} from '@open-creator-studio/addon-cubicube-manager';
import type { PluginCubiAuthContext } from '@open-creator-studio/plugin-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPluginHostContextForTests } from '$lib/server/plugins/manager';
import { POST as publishCubiPost } from '../../src/routes/api/publish/cubi/+server';

const fixture = vi.hoisted(() => ({
	paired: new Set<string>(),
	auth: vi.fn((_siteUrl?: string) => ({
		token: null as string | null,
		status: {
			configured: false,
			source: 'none' as 'none' | 'keyring' | 'env' | 'cubi-bridge-session',
			hasRefreshToken: true
		}
	})),
	refresh: vi.fn((_siteUrl?: string) => 'refresh-tok-fixture'),
	saveBearer: vi.fn((_token: string, _siteUrl?: string) => ({ ok: true, backend: 'keyring' })),
	saveRefresh: vi.fn((_token: string, _siteUrl?: string) => ({ ok: true, backend: 'keyring' })),
	registerTrusted: vi.fn((_origin: string) => {})
}));

vi.mock('$lib/server/creator-cubi-client', async (original) => ({
	...(await original<typeof import('$lib/server/creator-cubi-client')>()),
	listConfiguredTrustedCubiOrigins: () => [],
	listTrustedPairedCubiOrigins: () => [...fixture.paired],
	registerTrustedCubiOrigin: fixture.registerTrusted,
	resolveCubiBearerToken: fixture.auth,
	resolveCubiRefreshToken: fixture.refresh,
	saveCubiBearerToken: fixture.saveBearer,
	saveCubiRefreshToken: fixture.saveRefresh
}));

function makeLoopbackPost(body: Record<string, unknown>) {
	const req = new Request('http://127.0.0.1:5185/api/publish/cubi', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: 'http://127.0.0.1:5185',
			host: '127.0.0.1:5185',
			'sec-fetch-site': 'same-origin'
		},
		body: JSON.stringify(body)
	});
	return {
		request: req,
		url: new URL(req.url),
		getClientAddress: () => '127.0.0.1'
	} as never;
}

describe('Plane-scoped CubiCube authentication & silent refresh', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		fixture.paired.clear();
		fixture.auth.mockReturnValue({
			token: null,
			status: { configured: false, source: 'none', hasRefreshToken: true }
		});
		fixture.refresh.mockReturnValue('refresh-tok-fixture');
	});

	it('scopes onTokenRotated and saveCubiAuth keyring writes to the exact plane siteUrl', () => {
		const { host } = createPluginHostContextForTests(CUBICUBE_MANAGER_MANIFEST);

		const devAuth = host.getCubiAuth('https://dev.cubicube.com');
		expect(devAuth.refreshToken).toBe('refresh-tok-fixture');
		expect(devAuth.hasRefreshToken).toBe(true);
		expect(typeof devAuth.onTokenRotated).toBe('function');

		devAuth.onTokenRotated?.({
			token: 'dev-access-jwt-1234567890',
			refreshToken: 'dev-refresh-1234567890'
		});
		expect(fixture.saveBearer).toHaveBeenCalledWith('dev-access-jwt-1234567890', 'https://dev.cubicube.com');
		expect(fixture.saveRefresh).toHaveBeenCalledWith('dev-refresh-1234567890', 'https://dev.cubicube.com');

		host.saveCubiAuth?.({
			token: 'dev-saved-jwt-1234567890',
			refreshToken: 'dev-saved-refresh-1234',
			siteUrl: 'https://dev.cubicube.com'
		});
		expect(fixture.saveBearer).toHaveBeenCalledWith('dev-saved-jwt-1234567890', 'https://dev.cubicube.com');
		expect(fixture.saveRefresh).toHaveBeenCalledWith('dev-saved-refresh-1234', 'https://dev.cubicube.com');
	});

	it('preserves non-refreshable paired-only custom site isolation', () => {
		const customSite = 'https://custom-store.example.test';
		fixture.paired.add(customSite);
		fixture.auth.mockReturnValue({
			token: 'paired-read-token-123456',
			status: { configured: true, source: 'keyring', hasRefreshToken: true }
		});

		const { host } = createPluginHostContextForTests(CUBICUBE_MANAGER_MANIFEST);
		const pairedAuth = host.getCubiAuth(customSite);
		expect(pairedAuth.token).toBe('paired-read-token-123456');
		expect(pairedAuth.hasRefreshToken).toBe(false);
		expect(pairedAuth.refreshToken).toBeUndefined();
		expect(pairedAuth.onTokenRotated).toBeUndefined();
	});

	it('silently refreshes an expired (null) access token when refreshToken is present', async () => {
		const rotatedSpy = vi.fn();
		const auth: PluginCubiAuthContext = {
			token: null,
			refreshToken: 'dev-refresh-token-valid',
			hasRefreshToken: true,
			source: 'cubi-bridge-session',
			onTokenRotated: rotatedSpy
		};

		const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			const pathname = new URL(url).pathname;
			if (pathname === '/api/auth/refresh' && init?.method === 'POST') {
				return Response.json({
					access_token: 'rotated-dev-access-jwt',
					refresh_token: 'rotated-dev-refresh-token'
				});
			}
			if (pathname === '/api/templates/curated-bases') {
				return Response.json({ templates: [] });
			}
			if (pathname === '/api/voice/cubicubes') {
				expect(new Headers(init?.headers).get('authorization')).toBe('Bearer rotated-dev-access-jwt');
				return Response.json({
					cubicubes: [
						{
							domainId: 'dom-dev-smoke',
							domainName: 'smoke.cubicubes.ai',
							liveUrl: 'https://smoke.cubicubes.ai'
						}
					]
				});
			}
			if (pathname === '/api/creators/profile') {
				return Response.json({ email: 'operator@example.com' });
			}
			if (pathname === '/api/domains/active-deployments') {
				return Response.json({ deployments: [] });
			}
			if (pathname === '/api/flow/sessions') {
				expect(new Headers(init?.headers).get('authorization')).toBe('Bearer rotated-dev-access-jwt');
				return Response.json({ success: true, sessions: [], invitedFlows: [] });
			}
			return Response.json({});
		});

		const fleet = await fetchControlPlaneFleet('https://dev.cubicube.com', auth, {
			fetchImpl: fetchMock,
			resolveDns: false
		});
		expect(fleet.connected).toBe(true);
		expect(fleet.cubicubes).toHaveLength(1);
		expect(fleet.cubicubes[0]?.domainId).toBe('dom-dev-smoke');
		expect(auth.token).toBe('rotated-dev-access-jwt');
		expect(auth.refreshToken).toBe('rotated-dev-refresh-token');
		expect(rotatedSpy).toHaveBeenCalledWith({
			token: 'rotated-dev-access-jwt',
			refreshToken: 'rotated-dev-refresh-token'
		});

		const flowAuth: PluginCubiAuthContext = {
			token: null,
			refreshToken: 'dev-refresh-token-valid',
			hasRefreshToken: true,
			source: 'cubi-bridge-session'
		};
		const flows = await listControlPlaneFlowSessions('https://dev.cubicube.com', flowAuth, {
			fetchImpl: fetchMock,
			resolveDns: false
		});
		expect(flows.ok).toBe(true);
		expect(flowAuth.token).toBe('rotated-dev-access-jwt');
	});

	it('silently refreshes during hydrateSingleCubiCube when token is null and refreshToken is present', async () => {
		const rotatedSpy = vi.fn();
		const auth: PluginCubiAuthContext = {
			token: null,
			refreshToken: 'dev-refresh-token-valid',
			hasRefreshToken: true,
			source: 'cubi-bridge-session',
			onTokenRotated: rotatedSpy
		};

		const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
			const pathname = new URL(String(input)).pathname;
			if (pathname === '/.well-known/mcp.json') {
				return Response.json({ serverName: 'core-cubi-edge-omnicommerce-v1-mcp' });
			}
			if (pathname === '/api/health') {
				return Response.json({
					status: 'healthy',
					bindings: { db: true, r2: true, stockLockDo: true, ai: true }
				});
			}
			if (pathname === '/api/auth/refresh' && init?.method === 'POST') {
				return Response.json({ access_token: 'rotated-site-jwt', refresh_token: 'rotated-site-refresh' });
			}
			if (pathname === '/api/mcp' && init?.method === 'POST') {
				expect(new Headers(init.headers).get('authorization')).toBe('Bearer rotated-site-jwt');
				return Response.json({
					jsonrpc: '2.0',
					id: '1',
					result: { tools: [{ name: 'omni_get_workspace_status', description: 'Status' }] }
				});
			}
			return Response.json({});
		});

		const hydrated = await hydrateSingleCubiCube('https://smoke.cubicubes.ai', auth, {
			fetchImpl: fetchMock,
			resolveDns: false
		});
		expect(hydrated.stackRole).toBe('edge-omnicommerce');
		expect(hydrated.mcpTools.map((t) => t.name)).toContain('omni_get_workspace_status');
		expect(rotatedSpy).toHaveBeenCalledWith({
			token: 'rotated-site-jwt',
			refreshToken: 'rotated-site-refresh'
		});
	});

	it('validates outbound URL before refresh and attempts at most one refresh per call', async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
		const auth: PluginCubiAuthContext = {
			token: null,
			refreshToken: 'should-not-fire',
			hasRefreshToken: true,
			source: 'keyring'
		};

		await expect(
			fetchControlPlaneJson(
				'https://dev.cubicube.com/api/flow/sessions',
				{ method: 'GET' },
				auth,
				fetchMock,
				5000,
				{
					resolveDns: true,
					lookupImpl: (async () => [{ address: '169.254.169.254', family: 4 }]) as never
				}
			)
		).rejects.toThrow();
		expect(fetchMock).not.toHaveBeenCalled();

		// When refresh fails (401), fetchControlPlaneJson must not retry refresh a second time or send unauth
		const failedRefreshFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
		const failedRes = await fetchControlPlaneJson(
			'https://dev.cubicube.com/api/flow/sessions',
			{ method: 'GET' },
			auth,
			failedRefreshFetch,
			5000,
			{ resolveDns: false }
		);
		expect(failedRes.status).toBe(401);
		expect(failedRefreshFetch).toHaveBeenCalledTimes(1);
		expect(new URL(String(failedRefreshFetch.mock.calls[0]?.[0])).pathname).toBe('/api/auth/refresh');
	});

	it('fails closed without refreshing on preview origins and preserves deployIncrementalCubiCube no-refresh guard', async () => {
		const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
		const previewAuth: PluginCubiAuthContext = {
			token: null,
			refreshToken: 'should-never-be-sent',
			hasRefreshToken: true,
			source: 'keyring'
		};

		const previewRes = await fetchControlPlaneJson(
			'https://smoke--preview.cubicubes.ai/api/flow/sessions',
			{ method: 'GET' },
			previewAuth,
			fetchMock,
			5000,
			{ resolveDns: false }
		);
		expect(previewRes.status).toBe(403);
		expect(fetchMock).not.toHaveBeenCalled();

		const incRes = await deployIncrementalCubiCube(
			{
				incremental: true,
				controlPlaneUrl: 'https://dev.cubicube.com',
				domainId: 'domain-1234',
				clientOperationId: '11111111-1111-4111-8111-111111111111'
			},
			() => previewAuth,
			{ fetchImpl: fetchMock, resolveDns: false },
			performance.now() + 10_000
		);
		expect(incRes.ok).toBe(false);
		expect(incRes.error).toBe('cubicube_sign_in_required');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('forwards siteUrl on save_token and checks matching plane on trust_paired_site', async () => {
		const saveRes = await publishCubiPost(
			makeLoopbackPost({
				action: 'save_token',
				token: 'manual-dev-jwt-1234567890',
				siteUrl: 'https://dev.cubicube.com'
			})
		);
		expect(saveRes.status).toBe(200);
		expect(fixture.saveBearer).toHaveBeenCalledWith('manual-dev-jwt-1234567890', 'https://dev.cubicube.com');

		// Dev-only auth succeeds for trusting a dev .cubicubes.ai site while rejecting prod-only check failure
		fixture.auth.mockImplementation((siteUrl?: string) =>
			siteUrl === 'https://dev.cubicube.com'
				? {
						token: 'dev-jwt-123456',
						status: { configured: true, source: 'keyring' as const, hasRefreshToken: true }
					}
				: { token: null, status: { configured: false, source: 'none' as const, hasRefreshToken: false } }
		);
		const trustDevRes = await publishCubiPost(
			makeLoopbackPost({
				action: 'trust_paired_site',
				siteUrl: 'https://smoke.cubicubes.ai'
			})
		);
		expect(trustDevRes.status).toBe(200);
		expect(fixture.auth).toHaveBeenCalledWith('https://dev.cubicube.com');
		expect(fixture.registerTrusted).toHaveBeenCalledWith('https://smoke.cubicubes.ai');

		// Preview origin is rejected before trusting
		const trustPreviewRes = await publishCubiPost(
			makeLoopbackPost({
				action: 'trust_paired_site',
				siteUrl: 'https://smoke--preview.cubicubes.ai'
			})
		);
		expect(trustPreviewRes.status).toBe(400);

		// Prod custom site fails 401 when only dev is authenticated
		const trustProdRes = await publishCubiPost(
			makeLoopbackPost({
				action: 'trust_paired_site',
				siteUrl: 'https://example-shop.com'
			})
		);
		expect(trustProdRes.status).toBe(401);
	});

	it('keeps ConnectSiteModal plane-aware for Prod/Dev Sentinel auth checks and manual tokens', () => {
		const modalSrc = readFileSync(join(process.cwd(), 'src/lib/components/ConnectSiteModal.svelte'), 'utf8');
		expect(modalSrc).toMatch(/\/api\/publish\/cubi\?siteUrl=.*encodeURIComponent\(targetPlane\)/);
		expect(modalSrc).toContain("action: 'save_token', token: tok, siteUrl: targetPlane");
		expect(modalSrc).toContain('data-testid="connect-site-plane-toggle"');
		expect(modalSrc).toContain('effectiveAuthStatus');
		expect(modalSrc).toContain('fleetLoadSeq');
	});
});

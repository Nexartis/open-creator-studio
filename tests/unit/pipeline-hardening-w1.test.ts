// SPDX-License-Identifier: MIT

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const storeMetaMock = new Map<string, string>();
const isolatedDataDir = mkdtempSync(join(tmpdir(), 'ocs-w1-store-'));
vi.mock('$lib/server/studio-store', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../src/lib/server/studio-store')>();
	return {
		...actual,
		resolveStudioDataDir: () => isolatedDataDir,
		resolveMediaRoot: () => tmpdir(),
		getStudioStore: () => ({
			...actual.getStudioStore(),
			getMeta: (key: string) => storeMetaMock.get(key) ?? null,
			setMeta: (key: string, value: string) => {
				if (value === '') storeMetaMock.delete(key);
				else storeMetaMock.set(key, value);
			}
		})
	};
});

vi.mock('$lib/server/keyring', () => ({
	getKeyringSecret: () => ({ ok: false, secret: null, store: 'none' }),
	setKeyringSecret: () => ({ ok: true, store: 'memory' }),
	deleteKeyringSecret: () => ({ ok: true })
}));

import { POST as mcpPost } from '../../src/routes/api/mcp/+server';
import {
	probeCreatorCubiSite,
	resolveCubiBearerToken,
	resolveCubiPlane
} from '../../src/lib/server/creator-cubi-client';
import { inspectDossierExplicitStatus } from '../../src/lib/server/archive-service';
import { isSafeOriginHttpsUrl } from '../../src/lib/server/origin-attribution';

const tempDirs: string[] = [];
const originalXdg = process.env.XDG_CONFIG_HOME;
const originalBearer = process.env.CUBI_BEARER_TOKEN;
const originalRefresh = process.env.CUBI_REFRESH_TOKEN;

afterEach(() => {
	storeMetaMock.clear();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
	if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = originalXdg;
	if (originalBearer === undefined) delete process.env.CUBI_BEARER_TOKEN;
	else process.env.CUBI_BEARER_TOKEN = originalBearer;
	if (originalRefresh === undefined) delete process.env.CUBI_REFRESH_TOKEN;
	else process.env.CUBI_REFRESH_TOKEN = originalRefresh;
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe('OCS Wave 1 hardening', () => {
	it('returns HTTP 404 on unknown non-empty Mcp-Session-Id across all post-init methods while preserving headerless discovery', async () => {
		for (const method of ['ping', 'tools/list', 'resources/list', 'tools/call']) {
			const res = await mcpPost({
				request: new Request('http://127.0.0.1:5185/api/mcp', {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						host: '127.0.0.1:5185',
						'mcp-session-id': 'ocs_mcp_stale_or_unknown_123'
					},
					body: JSON.stringify({
						jsonrpc: '2.0',
						id: method,
						method,
						params: method === 'tools/call' ? { name: 'studio_codrive_get_state', arguments: {} } : {}
					})
				})
			} as never);

			expect(res.status, `expected 404 for unknown session on ${method}`).toBe(404);
			const body = (await res.json()) as { error?: { data?: { code?: string } } };
			expect(body.error?.data?.code).toBe('mcp_session_required');
		}

		const headerlessList = await mcpPost({
			request: new Request('http://127.0.0.1:5185/api/mcp', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					host: '127.0.0.1:5185'
				},
				body: JSON.stringify({ jsonrpc: '2.0', id: 'list-ok', method: 'tools/list', params: {} })
			})
		} as never);
		expect(headerlessList.status).toBe(200);
	});

	it('probeCreatorCubiSite fails closed when siteOwnerConfigured is false and retries once after 401 refresh', async () => {
		const unconfigured = await probeCreatorCubiSite('https://creatorcubi.link', {
			fetchImpl: (async (input: string | URL | Request) => {
				const url = typeof input === 'string' ? input : input.toString();
				if (url.endsWith('/api/health')) {
					return new Response(JSON.stringify({ ok: true, readiness: { siteOwnerConfigured: false } }), {
						status: 200
					});
				}
				return new Response(JSON.stringify({ mcp: true }), { status: 200 });
			}) as typeof fetch
		});
		expect(unconfigured.ok).toBe(false);
		expect(unconfigured.ready).toBe(false);
		expect(unconfigured.siteOwnerConfigured).toBe(false);
		expect(unconfigured.readinessIssues).toContain('site_owner_unconfigured');

		process.env.CUBI_BEARER_TOKEN = 'expired-jwt-token-0123456789abcdef';
		process.env.CUBI_REFRESH_TOKEN = 'valid-refresh-token-0123456789abcdef';
		let mcpCalls = 0;
		const refreshedProbe = await probeCreatorCubiSite('https://creatorcubi.link', {
			allowTokenProbe: true,
			fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
				const url = typeof input === 'string' ? input : input.toString();
				const ua = (init?.headers as Record<string, string> | undefined)?.['user-agent'];
				expect(ua).toContain('OpenCreatorStudio/');
				if (url.endsWith('/api/health')) {
					return new Response(JSON.stringify({ ok: true, readiness: { siteOwnerConfigured: true } }), {
						status: 200
					});
				}
				if (url.endsWith('/api/auth/refresh')) {
					return new Response(
						JSON.stringify({
							access_token: 'fresh-jwt-token-0123456789abcdef',
							refresh_token: 'fresh-refresh-0123456789'
						}),
						{ status: 200 }
					);
				}
				if (url.endsWith('/api/mcp')) {
					mcpCalls += 1;
					if (mcpCalls === 1) {
						return new Response(JSON.stringify({ error: 'expired' }), { status: 401 });
					}
					return new Response(
						JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'cubi_list_content' }] } }),
						{ status: 200 }
					);
				}
				return new Response('{}', { status: 200 });
			}) as typeof fetch
		});
		expect(refreshedProbe.ok).toBe(true);
		expect(refreshedProbe.mcpAuthStatus).toBe('authenticated');
		expect(refreshedProbe.mcpTools).toHaveLength(1);
	});

	it('enforces cubi-bridge plane isolation, 0600 permissions, symlink rejection, and explicit flag checks', async () => {
		delete process.env.CUBI_BEARER_TOKEN;
		delete process.env.CUBI_REFRESH_TOKEN;

		const xdg = makeTempDir('ocs-bridge-hardening-');
		const bridgeDir = join(xdg, 'nexartis-cubi-bridge');
		mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
		process.env.XDG_CONFIG_HOME = xdg;

		// Cross-plane leak check: session-dev.json MUST NOT be used for prod site
		const devSessionPath = join(bridgeDir, 'session-dev.json');
		writeFileSync(
			devSessionPath,
			JSON.stringify({ accessToken: 'dev-only-token-0123456789', plane: 'dev' }),
			{ mode: 0o600 }
		);
		chmodSync(devSessionPath, 0o600);

		expect(resolveCubiBearerToken('https://creatorcubi.link').token).toBeNull();
		expect(resolveCubiBearerToken('http://127.0.0.1:8787').token).toBe('dev-only-token-0123456789');

		// World-readable prod file must be rejected (POSIX permissions)
		if (process.platform !== 'win32') {
			const prodSessionPath = join(bridgeDir, 'session-prod.json');
			writeFileSync(prodSessionPath, JSON.stringify({ accessToken: 'loose-prod-token-0123456789' }), {
				mode: 0o644
			});
			chmodSync(prodSessionPath, 0o644);
			expect(resolveCubiBearerToken('https://creatorcubi.link').token).toBeNull();
		}

		// Symlink session.json must be rejected
		const targetFile = join(xdg, 'outside.json');
		writeFileSync(targetFile, JSON.stringify({ accessToken: 'sym-token-0123456789' }), {
			mode: 0o600
		});
		try {
			symlinkSync(targetFile, join(bridgeDir, 'session.json'));
			expect(resolveCubiBearerToken('https://creatorcubi.link').token).toBeNull();
		} catch (err) {
			if (process.platform !== 'win32') throw err;
		}

		// Explicit flag & net-guard SSRF consolidation checks + hostname plane classification + fail-closed health readiness
		expect(resolveCubiPlane('https://mydev.com')).toBe('prod');
		expect(resolveCubiPlane('https://webdev.studio/dev.')).toBe('prod');
		expect(resolveCubiPlane('https://localhost.attacker.example')).toBe('prod');
		expect(resolveCubiPlane('https://dev.creatorcubi.link')).toBe('dev');

		const health503 = await probeCreatorCubiSite('https://creatorcubi.link', {
			fetchImpl: (async (input: string | URL | Request) => {
				const url = typeof input === 'string' ? input : input.toString();
				if (url.endsWith('/api/health')) {
					return new Response(JSON.stringify({ ok: false }), { status: 503 });
				}
				return new Response(JSON.stringify({ mcp: true }), { status: 200 });
			}) as typeof fetch
		});
		expect(health503.ok).toBe(false);
		expect(health503.ready).toBe(false);
		expect(health503.readinessIssues).toContain('health_unreachable');

		expect(inspectDossierExplicitStatus(null)).toBe('clean');
		expect(inspectDossierExplicitStatus(JSON.stringify({ explicitFlag: 'viewer_discretion' }))).toBe(
			'viewer_discretion'
		);
		expect(inspectDossierExplicitStatus('{broken-json')).toBe('corrupted');
		expect(isSafeOriginHttpsUrl('https://[::ffff:127.0.0.1]/a', 200)).toBe(false);
		expect(isSafeOriginHttpsUrl('https://[2001::1]/a', 200)).toBe(false);
		expect(isSafeOriginHttpsUrl('https://archive.org/details/apollo', 200)).toBe(true);
	});
});

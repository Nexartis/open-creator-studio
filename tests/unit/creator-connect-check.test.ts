// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkCreatorConnect, creatorConnectCheckSchema } from '$lib/server/creator-connect-check';

const mocks = vi.hoisted(() => ({
	lookup: vi.fn(),
	paired: vi.fn<() => string[]>(),
	token: vi.fn<(origin: string) => { token: string | null }>(),
	trusted: vi.fn<(origin: string) => boolean>()
}));
vi.mock('node:dns/promises', async (load) => ({
	...(await load<typeof import('node:dns/promises')>()),
	lookup: mocks.lookup
}));
vi.mock('$lib/server/creator-cubi-client', async (load) => ({
	...(await load<typeof import('$lib/server/creator-cubi-client')>()),
	listTrustedPairedCubiOrigins: mocks.paired,
	resolveCubiBearerToken: mocks.token,
	isTrustedCubiTokenOrigin: mocks.trusted
}));

const domainName = 'owner.example.test';
const siteUrl = `https://${domainName}`;
const controlPlaneUrl = 'https://cubicube.com';
const domainId = 'dom-creator';
const input = { controlPlaneUrl, domainId, siteUrl } as const;
const workspace = `${controlPlaneUrl}/api/v1/workspace/${domainId}`;
const refresh = `${siteUrl}/api/workspace/commerce/connect?refresh=1`;
const lineage = {
	ready: true,
	cubicubeId: 'cube-creator',
	coreCubiId: 'cc-ocme-creator-v2',
	templateRepoOwner: 'Nexartis',
	templateRepoName: 'core-cubi-creator-v2',
	baseCommitSha: 'a'.repeat(40)
};
const status = { ok: true, domainId, domainName, domainStatus: 'active', mode: 'managed_core_cubi', lineage };
const owner = {
	ok: true,
	domainId,
	cubicubeId: lineage.cubicubeId,
	coreCubiId: lineage.coreCubiId,
	deployedTemplate: lineage.templateRepoName,
	deploymentId: 'job-owner',
	commitSha: lineage.baseCommitSha
};
const account = { stripeAccountId: 'acct_cached', updatedAt: new Date().toISOString() };
const broker = {
	mode: 'broker',
	stripeConfigured: true,
	localMockEnabled: false,
	account: null,
	ownerAccounts: [
		{
			accountId: 'acct_private',
			accountType: 'standard',
			status: 'active',
			chargesEnabled: true,
			payoutsEnabled: true
		}
	],
	publishableKey: 'private-fixture'
};
const net = vi.fn<typeof fetch>();
function fixture(
	response = () => Response.json(broker),
	listing: Record<string, unknown> = {},
	state: Record<string, unknown> = {}
) {
	net.mockImplementation(async (url) => {
		if (url === `${workspace}/status`) return Response.json({ ...status, ...state });
		if (url === `${workspace}/evolvable`) return Response.json({ ...owner, ...listing });
		if (url === refresh) return response();
		throw new Error('Unexpected request');
	});
}
beforeEach(() => {
	vi.stubGlobal('fetch', net.mockReset());
	mocks.lookup.mockReset().mockResolvedValue([{ address: '203.0.113.28', family: 4 }]);
	mocks.paired.mockReset().mockReturnValue([siteUrl]);
	mocks.trusted.mockReset().mockReturnValue(true);
	mocks.token.mockReset().mockReturnValue({ token: 'owner-fixture' });
	fixture();
});
afterEach(() => vi.unstubAllGlobals());

describe('Creator Connect refresh', () => {
	it('verifies owner, deployment and pairing before a single bounded refresh', async () => {
		const result = await checkCreatorConnect(input);
		expect(result).toEqual({
			ok: true,
			registration: 'authenticated',
			evidence: 'live_owner_accounts',
			siteConnection: 'not_attached',
			accountSnapshot: 'absent'
		});
		expect(mocks.lookup).toHaveBeenCalledWith(domainName, { all: true });
		expect(net).toHaveBeenCalledTimes(3);
		expect(net.mock.calls[2][0]).toBe(refresh);
		for (const [url, init] of net.mock.calls) {
			expect(init?.method ?? 'GET').toBe('GET');
			expect(init?.body).toBeUndefined();
			expect(init?.redirect).toBe('error');
			if (url === refresh) {
				expect(init?.credentials).toBe('omit');
				expect(init?.cache).toBe('no-store');
				expect(init?.signal).toBeInstanceOf(AbortSignal);
				expect(init?.headers).toEqual({ accept: 'application/json', authorization: 'Bearer owner-fixture' });
			}
		}
	});
	it('cannot prove that the owner connected a cached account to this particular site', async () => {
		fixture(() => Response.json({ ...broker, account }));
		const result = await checkCreatorConnect(input);
		expect(result).toMatchObject({
			registration: 'authenticated',
			siteConnection: 'unconfirmed',
			accountSnapshot: 'present'
		});
		expect(JSON.stringify(result)).not.toMatch(/acct_|fixture|chargesEnabled|payoutsEnabled/);
	});
	it.each([null, account])('marks empty live results as unknown even for a recent cache %#', async (row) => {
		fixture(() => Response.json({ ...broker, account: row, ownerAccounts: [] }));
		expect(await checkCreatorConnect(input)).toMatchObject({
			ok: false,
			registration: 'unknown',
			evidence: 'none',
			siteConnection: 'unconfirmed',
			code: 'no_live_evidence'
		});
	});
	it.each([
		{ siteUrl: 'https://owner.example.test/' },
		{ siteUrl: 'http://owner.example.test' },
		{ siteUrl: 'https://owner--preview.example.test' },
		{ siteUrl: 'https://owner.example.test?refresh=1' },
		{ siteUrl: 'https://owner.example.test:443' },
		{ siteUrl: 'https://dev.owner.example.test' },
		{ controlPlaneUrl: 'https://dev.cubicube.com' },
		{ domainId: '../another' },
		{ agentToken: 'ignored' },
		{ action: 'attach' },
		{ path: '/api/other' }
	])('refuses alternate targets or operations before any request %#', async (override) => {
		const args = { ...input, ...override };
		if (args.siteUrl !== 'https://dev.owner.example.test') {
			expect(creatorConnectCheckSchema.safeParse(args).success).toBe(false);
		}
		expect((await checkCreatorConnect(args as typeof input)).ok).toBe(false);
		expect(net).not.toHaveBeenCalled();
	});
	it('requires explicit site pairing even if the origin is otherwise trusted', async () => {
		mocks.paired.mockReturnValue(['https://another.example.test']);
		expect((await checkCreatorConnect(input)).ok).toBe(false);
		expect(net).not.toHaveBeenCalled();
	});
	it('stops on an untrusted origin, missing owner or aborted caller', async () => {
		mocks.trusted.mockReturnValueOnce(false);
		expect((await checkCreatorConnect(input)).ok).toBe(false);
		mocks.token.mockReturnValueOnce({ token: null });
		expect((await checkCreatorConnect(input)).ok).toBe(false);
		expect(await checkCreatorConnect(input, AbortSignal.abort())).toMatchObject({ code: 'cancelled' });
		expect(net).not.toHaveBeenCalled();
	});
	it.each(['unpaired', 'new owner', 'unresolved', 'private', 'commit', 'domain'])(
		'does not reach the tenant after a changed or invalid prerequisite %s',
		async (issue) => {
			if (issue === 'unpaired') mocks.paired.mockReturnValueOnce([siteUrl]).mockReturnValue([]);
			if (issue === 'new owner') {
				mocks.token.mockImplementation((url) => ({ token: url === siteUrl ? 'different' : 'owner-fixture' }));
			}
			if (issue === 'unresolved' || issue === 'private') {
				mocks.lookup.mockImplementation(async (host) => {
					if (host === domainName && issue === 'unresolved') throw new Error('DNS');
					return [{ address: host === domainName ? '127.0.0.1' : '203.0.113.28', family: 4 }];
				});
			}
			if (issue === 'commit') fixture(undefined, { commitSha: 'b'.repeat(40) });
			if (issue === 'domain') fixture(undefined, {}, { domainName: 'other.example.test' });
			expect((await checkCreatorConnect(input)).ok).toBe(false);
			expect(net.mock.calls.every(([url]) => String(url).startsWith(workspace))).toBe(true);
		}
	);
	it.each([
		{ mode: 'live' },
		{ localMockEnabled: true },
		{ stripeConfigured: false },
		{ ownerAccounts: [{}] },
		{ ownerAccounts: [{ ...broker.ownerAccounts[0], status: 'revoked' }] },
		{ ownerAccounts: Array(21).fill(broker.ownerAccounts[0]) },
		{ account: {} },
		{ error: 'private-fixture' }
	])('requires an unambiguous broker response %#', async (overrides) => {
		fixture(() => Response.json({ ...broker, ...overrides }));
		const result = await checkCreatorConnect(input);
		expect(result).toMatchObject({ ok: false, registration: 'unknown' });
		expect(JSON.stringify(result)).not.toMatch(/acct_|fixture/);
	});
	it.each([
		() => Response.json(broker, { status: 401 }),
		() => Response.json(broker, { status: 403 }),
		() => Response.json(broker, { headers: { age: '600' } }),
		() => Response.json(broker, { headers: { 'cf-cache-status': 'HIT' } }),
		() => Response.redirect('https://other.example.test'),
		() => new Response(JSON.stringify(broker), { headers: { 'content-type': 'text/html' } }),
		() => Response.json({ ...broker, padding: 'x'.repeat(1024 * 1024) }),
		() => Response.json(broker, { headers: { 'content-length': '1048577' } }),
		() => {
			throw new Error('private-fixture');
		}
	])('never retries or echoes failed or oversized responses %#', async (response) => {
		fixture(response);
		const result = await checkCreatorConnect(input);
		expect(net).toHaveBeenCalledTimes(3);
		expect(result).toMatchObject({ ok: false, registration: 'unknown' });
		expect(JSON.stringify(result)).not.toMatch(/acct_|fixture/);
	});
});

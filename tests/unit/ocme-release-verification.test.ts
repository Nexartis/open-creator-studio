// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import {
	executeStudioAction,
	getStudioAction,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import { verifyOcmeRelease } from '$lib/server/ocme-release-verification';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:dns/promises')>()),
	lookup
}));

const tool = 'studio_verify_ocme_release';
const siteUrl = 'https://studio.example.test';
const gateway = 'https://gateway.theric.link';
const did = 'did:webvh:prod.ocmeregistry.com:content:work-1';
const creator = 'did:webvh:prod.ocmeregistry.com:creator:account-1';
const hash = 'a'.repeat(64);
const args = { siteUrl, contentDid: did, expectedCreatorDid: creator };
const visibilityArgs = { ...args, checkPrivateVisibility: true };
const release = {
	did,
	isOwner: true,
	isPublic: true,
	status: 'active',
	c2paStatus: 'verified',
	fileHash: hash
};
const allocation = {
	creatorDid: creator,
	rightsSide: 'master',
	role: 'primary',
	creatorEmail: 'private@example.test'
};

function fixture() {
	const tenant = {
		cubi_list_releases: {
			releases: [{ ...release, did: 'did:example:draft', isPublic: false }, { ...release }]
		},
		cubi_audit_split_sheet: {
			contentDid: did,
			status: 'active',
			c2paStatus: 'verified',
			splitSheet: {
				valid: true,
				hasAllocations: true,
				shareScale: 10000,
				totalBps: 10000,
				allocations: [{ ...allocation, sharesBps: 10000 }]
			}
		},
		cubi_get_media_provenance: {
			record: {
				contentDid: did,
				fileHash: hash,
				c2paPresent: true,
				c2paValid: true,
				rawMetadataJson: 'private-note'
			}
		}
	};
	const profile = { did: creator, email: allocation.creatorEmail };
	const work = {
		did,
		isOwner: true,
		creatorDid: creator,
		status: 'active',
		mediaFiles: [{ fileHash: hash, thumbnailKey: 'private-signed-url' }],
		splitSheet: { shareScale: 100, allocations: [{ ...allocation, shares: 100 }] }
	};
	const showcase = {
		provider_url: siteUrl,
		version: '1.0',
		type: 'rich',
		html: `<iframe src="${siteUrl}/embed/${hash}" width="640"></iframe>`
	};
	const net = vi.fn<typeof fetch>(async (url, init) => {
		const address = new URL(String(url));
		if (address.origin === siteUrl && address.pathname === '/api/mcp') {
			const { params } = JSON.parse(String(init?.body));
			const data = tenant[params.name as keyof typeof tenant];
			return Response.json({ result: { structuredContent: { ok: true, mode: 'executed', data } } });
		}
		if (address.origin === siteUrl && address.pathname === '/api/oembed') return Response.json(showcase);
		if (address.href === `${gateway}/api/profile`) return Response.json({ success: true, data: profile });
		if (address.href === `${gateway}/api/content/${encodeURIComponent(did)}`)
			return Response.json({ success: true, data: work });
		throw new Error('Unexpected request');
	});
	vi.stubGlobal('fetch', net);
	return { net, tenant, profile, work, showcase };
}

function visibilityFixture() {
	const base = fixture();
	base.tenant.cubi_list_releases.releases = [{ ...release }];
	const hidden = {
		...release,
		did: `${did}-secret`,
		fileHash: 'b'.repeat(64),
		status: 'draft',
		isPublic: false
	};
	const ownerRows: Record<string, unknown>[] = [{ ...release }, hidden];
	const embed = vi.fn(async () => new Response(null, { status: 404 }));
	const original = base.net.getMockImplementation()!;
	base.net.mockImplementation(async (url, init) => {
		const address = new URL(String(url));
		if (address.origin === siteUrl && address.pathname === '/api/mcp') {
			const { params } = JSON.parse(String(init?.body));
			if (params.name === 'cubi_list_releases' && params.arguments.onlyPublic === false) {
				return Response.json({
					result: {
						structuredContent: {
							ok: true,
							mode: 'executed',
							data: { releases: ownerRows, count: ownerRows.length }
						}
					}
				});
			}
		}
		if (
			address.origin === siteUrl &&
			address.pathname === '/api/oembed' &&
			address.searchParams.get('url') === `${siteUrl}/showcase/${encodeURIComponent(hidden.did)}`
		)
			return embed();
		return original(url, init);
	});
	return { ...base, hidden, ownerRows, embed };
}

beforeEach(() => {
	resetAgentOsSingletons();
	lookup.mockReset().mockResolvedValue([{ address: '203.0.113.7', family: 4 }]);
	vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', siteUrl);
	vi.stubEnv('CUBI_BEARER_TOKEN', 'unit-fixture');
	vi.stubEnv('CUBI_REFRESH_TOKEN', '');
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	resetAgentOsSingletons();
});

describe(tool, () => {
	it('keeps private visibility opt-in, with a strict boolean and the original seven checks', async () => {
		const { net, embed } = visibilityFixture();
		expect(getStudioAction(tool)?.schema.safeParse({ ...args, checkPrivateVisibility: 'yes' }).success).toBe(
			false
		);
		const result = await verifyOcmeRelease({ ...args, checkPrivateVisibility: false });
		expect(result.ok).toBe(true);
		expect(result).not.toHaveProperty('privateVisibility');
		expect('checks' in result && Object.keys(result.checks)).toHaveLength(7);
		expect(net).toHaveBeenCalledTimes(6);
		expect(embed).not.toHaveBeenCalled();
	});
	it('uses an authenticated owner sample and a matched public control with two anonymous probes', async () => {
		const { net, hidden, embed } = visibilityFixture();
		const result = await executeStudioAction(tool, visibilityArgs);
		expect(result.data).toMatchObject({ ok: true, scope: 'metadata_only', privateVisibility: 'hidden' });
		expect(JSON.stringify(result)).not.toContain(hidden.did);
		expect(JSON.stringify(result)).not.toContain(hidden.fileHash);
		expect(embed).toHaveBeenCalledTimes(1);
		const targets = [];
		for (const [url, init] of net.mock.calls) {
			const address = new URL(String(url));
			if (address.pathname !== '/api/oembed') {
				expect(decodeURIComponent(address.href)).not.toContain(hidden.did);
				expect(String(init?.body)).not.toContain(hidden.did);
				continue;
			}
			expect(address.origin).toBe(siteUrl);
			expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
			expect(new Headers(init?.headers).has('authorization')).toBe(false);
			targets.push(address.searchParams.get('url'));
		}
		expect(targets).toEqual([did, hidden.did].map((key) => `${siteUrl}/showcase/${encodeURIComponent(key)}`));
	});
	it.each([
		[200, 'exposed'],
		[302, 'unavailable'],
		[401, 'unavailable'],
		[403, 'unavailable'],
		[500, 'unavailable']
	] as const)('rejects a private probe returning %i', async (status, privateVisibility) => {
		const { embed } = visibilityFixture();
		embed.mockResolvedValueOnce(new Response('do not echo', { status }));
		const result = await verifyOcmeRelease(visibilityArgs);
		expect(result).toMatchObject({ ok: false, privateVisibility, checks: { publicShowcase: 'matched' } });
		expect(JSON.stringify(result)).not.toContain('do not echo');
	});
	it('rejects a timed out probe and stops on caller cancellation', async () => {
		const { embed } = visibilityFixture();
		embed.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'unavailable'
		});
		const caller = new AbortController();
		embed.mockImplementationOnce(async () => {
			caller.abort();
			return new Response(null, { status: 404 });
		});
		expect(await verifyOcmeRelease(visibilityArgs, caller.signal)).toMatchObject({
			ok: false,
			error: 'cancelled'
		});
	});
	it('requires a valid public control even if a private work would return 404', async () => {
		const { showcase, embed, tenant } = visibilityFixture();
		showcase.provider_url = 'https://unrelated.example.test';
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'public_control_unavailable',
			checks: { publicShowcase: 'mismatch' }
		});
		tenant.cubi_list_releases.releases = [];
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'public_control_unavailable',
			checks: { tenantRelease: 'no_eligible_public_work' }
		});
		expect(embed).not.toHaveBeenCalled();
	});
	it.each([
		{ isOwner: false },
		{ isPublic: null },
		{ isPublic: 'false' },
		{ status: 'archived' },
		{ deletedAt: 1 },
		{ fileHash: null },
		{ fileHash: 'bad' },
		{ did: creator },
		{ did: did.replace('prod.', 'dev.') },
		{ did: `${did}%2Fbad` },
		{ did: `${did}:..` }
	])('skips ineligible private samples %j', async (patch) => {
		const { hidden, embed } = visibilityFixture();
		Object.assign(hidden, patch);
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'no_private_sample'
		});
		expect(embed).not.toHaveBeenCalled();
	});
	it('reports a missing private sample and rejects inconsistent or ambiguous owner records', async () => {
		const { ownerRows, hidden, tenant, embed } = visibilityFixture();
		ownerRows.pop();
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'no_private_sample'
		});
		ownerRows.push(hidden);
		for (const rows of [
			[release, hidden, hidden],
			[release, { ...hidden, fileHash: hash }],
			[{ ...release, fileHash: 'e'.repeat(64) }, hidden],
			[{ ...release, isPublic: false }, hidden]
		]) {
			ownerRows.splice(0, ownerRows.length, ...rows);
			expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
				ok: false,
				privateVisibility: 'conflicting_evidence'
			});
		}
		ownerRows.splice(0, ownerRows.length, release, hidden);
		tenant.cubi_list_releases.releases.push({ ...hidden, isPublic: true });
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'conflicting_evidence'
		});
		expect(embed).not.toHaveBeenCalled();
	});
	it('fails closed on malformed authenticated lists without contacting a private showcase', async () => {
		const { tenant, ownerRows, embed } = visibilityFixture();
		Object.assign(tenant.cubi_list_releases, { count: 4 });
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'unavailable'
		});
		Object.assign(tenant.cubi_list_releases, { count: 1 });
		ownerRows.push(...Array(200).fill(release));
		expect(await verifyOcmeRelease(visibilityArgs)).toMatchObject({
			ok: false,
			privateVisibility: 'unavailable'
		});
		expect(embed).not.toHaveBeenCalled();
	});
	it('registers a strict observe-only action and returns only the metadata comparison', async () => {
		const { net } = fixture();
		const action = getStudioAction(tool);
		expect(action).toMatchObject({ mutates: false, authorityTier: 'observe' });
		expect(action?.schema.safeParse({ ...args, gatewayUrl: siteUrl, token: 'unused' }).success).toBe(false);
		expect(listMcpToolDefinitions().find((def) => def.name === tool)?.annotations).toMatchObject({
			readOnlyHint: true,
			destructiveHint: false,
			openWorldHint: true
		});
		const result = await executeStudioAction(tool, { siteUrl });
		expect(result.data).toMatchObject({
			ok: true,
			scope: 'metadata_only',
			contentDid: did,
			creatorDid: creator,
			fileHash: hash,
			c2paStatus: 'verified'
		});
		expect(JSON.stringify(result)).not.toMatch(/private|unit-fixture|@example|iframe|thumbnailKey/);
		expect(net).toHaveBeenCalledTimes(6);
		const calls = [];
		for (const [url, init] of net.mock.calls) {
			const request = new URL(String(url));
			expect(init?.redirect).toBe('error');
			const auth = new Headers(init?.headers).get('authorization');
			if (request.pathname === '/api/oembed') {
				expect(auth).toBeNull();
				expect(init?.credentials).toBe('omit');
				expect(request.searchParams.get('url')).toBe(`${siteUrl}/showcase/${encodeURIComponent(did)}`);
			} else {
				expect(auth).toBe('Bearer unit-fixture');
				if (request.origin === siteUrl) calls.push(JSON.parse(String(init?.body)).params);
				else expect(request.origin).toBe(gateway);
			}
		}
		expect(calls).toEqual([
			{ name: 'cubi_list_releases', arguments: { onlyPublic: true, limit: 200 } },
			{ name: 'cubi_audit_split_sheet', arguments: { contentDid: did } },
			{ name: 'cubi_get_media_provenance', arguments: { contentDid: did } }
		]);
	});
	it('checks separate rights pools even when gateway order differs', async () => {
		const { tenant, work } = fixture();
		tenant.cubi_audit_split_sheet.splitSheet.allocations.push({
			...allocation,
			rightsSide: 'composition',
			sharesBps: 10000
		});
		work.splitSheet.allocations.unshift({ ...allocation, rightsSide: 'composition', shares: 100 });
		expect(await verifyOcmeRelease(args)).toMatchObject({ ok: true });
		work.splitSheet.allocations[0].creatorDid = `${creator}-other`;
		expect(await verifyOcmeRelease(args)).toMatchObject({ ok: false, checks: { gatewaySplits: 'mismatch' } });
	});
	it('keeps tenant evidence independent when the paired gateway cannot be resolved', async () => {
		const { net } = fixture();
		lookup.mockImplementation(async (host) => [
			{ address: host === 'gateway.theric.link' ? '127.0.0.1' : '203.0.113.7', family: 4 }
		]);
		expect(await verifyOcmeRelease(args)).toMatchObject({
			ok: false,
			creatorDid: null,
			checks: {
				gatewayCreator: 'unavailable',
				gatewayWork: 'unavailable',
				tenantSplits: 'matched',
				provenance: 'matched',
				publicShowcase: 'matched'
			}
		});
		expect(net.mock.calls.every(([url]) => new URL(String(url)).origin === siteUrl)).toBe(true);
	});
	it('keeps profile lookup in the selected environment even without a public work', async () => {
		const { net } = fixture();
		const dev = 'https://dev.studio.example.test';
		vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', dev);
		const profileDid = `did:webvh:${'A'.repeat(46)}:dev.ocmeregistry.com:creator:fixture`;
		net.mockResolvedValueOnce(
			Response.json({
				result: { structuredContent: { ok: true, mode: 'executed', data: { releases: [] } } }
			})
		);
		net.mockResolvedValueOnce(Response.json({ success: true, data: { did: profileDid } }));
		expect(await verifyOcmeRelease({ siteUrl: dev, expectedCreatorDid: profileDid })).toMatchObject({
			ok: false,
			creatorDid: profileDid,
			checks: { gatewayCreator: 'matched', tenantRelease: 'no_eligible_public_work' }
		});
		expect(net.mock.calls.map(([url]) => url)).toEqual([
			`${dev}/api/mcp`,
			'https://gateway-dev.theric.link/api/profile'
		]);
	});
	it('rejects duplicates, changed source bytes and inconsistent C2PA records', async () => {
		const { tenant, work } = fixture();
		work.mediaFiles[0].fileHash = 'b'.repeat(64);
		expect(await verifyOcmeRelease(args)).toMatchObject({ ok: false, checks: { gatewayWork: 'mismatch' } });
		work.mediaFiles[0].fileHash = hash;
		tenant.cubi_get_media_provenance.record.c2paPresent = false;
		expect(await verifyOcmeRelease(args)).toMatchObject({ ok: false, checks: { provenance: 'mismatch' } });
		tenant.cubi_list_releases.releases.push({ ...release });
		expect(await verifyOcmeRelease(args)).toMatchObject({ ok: false, error: 'ambiguous_tenant_work' });
	});
	it('does not accept a public page when its embed URL points to another origin', async () => {
		const { showcase } = fixture();
		showcase.html = showcase.html.replace(siteUrl, 'https://untrusted.example.test');
		expect(await verifyOcmeRelease(args)).toMatchObject({
			ok: false,
			checks: { publicShowcase: 'mismatch' }
		});
	});
	it('reports the paired profile but never audits a private, unrelated or inactive work', async () => {
		const { net, tenant } = fixture();
		tenant.cubi_list_releases.releases = [
			{ ...release, isPublic: false },
			{ ...release, status: 'archived' },
			{ ...release, isOwner: false },
			{ ...release, did: `${did}-other` }
		];
		expect(await verifyOcmeRelease(args)).toMatchObject({
			ok: false,
			creatorDid: creator,
			contentDid: null,
			checks: { tenantRelease: 'no_eligible_public_work' }
		});
		expect(net.mock.calls.map(([url]) => url)).toEqual([`${siteUrl}/api/mcp`, `${gateway}/api/profile`]);
	});
	it('rejects fallback allocations, hash drift, conflicting account and incomplete provenance', async () => {
		const { tenant, profile, work, showcase } = fixture();
		tenant.cubi_audit_split_sheet.splitSheet.hasAllocations = false;
		tenant.cubi_get_media_provenance.record.c2paValid = false;
		profile.did = `${creator}-other`;
		work.mediaFiles[0].fileHash = 'b'.repeat(64);
		showcase.provider_url = 'https://untrusted.example.test';
		expect(await verifyOcmeRelease(args)).toMatchObject({
			ok: false,
			checks: {
				publicShowcase: 'mismatch',
				gatewayCreator: 'mismatch',
				gatewayWork: 'mismatch',
				tenantSplits: 'invalid_or_unbound',
				provenance: 'mismatch'
			}
		});
	});
	it('refuses unsafe origins and cross-plane identifiers before outbound calls', async () => {
		const { net } = fixture();
		for (const target of [
			'https://untrusted.example.test',
			'https://127.0.0.1',
			'https://creatorcubi.link:444',
			`${siteUrl}/path`,
			`${siteUrl}?host=elsewhere`
		]) {
			expect(await verifyOcmeRelease({ siteUrl: target })).toMatchObject({ ok: false });
		}
		expect(await verifyOcmeRelease({ ...args, contentDid: did.replace('prod.', 'dev.') })).toMatchObject({
			ok: false
		});
		expect(await verifyOcmeRelease({ ...args, contentDid: `${did}%2Fprivate` })).toMatchObject({ ok: false });
		expect(await verifyOcmeRelease(args, AbortSignal.abort())).toMatchObject({ ok: false });
		lookup.mockResolvedValue([{ address: '10.0.0.1', family: 4 }]);
		expect(await verifyOcmeRelease(args)).toMatchObject({ ok: false });
		expect(net).not.toHaveBeenCalled();
	});
	it('stops at authentication failure without echoing tenant responses or forwarding credentials', async () => {
		const { net } = fixture();
		net.mockResolvedValueOnce(Response.json({ error: 'private-message' }, { status: 401 }));
		const result = await verifyOcmeRelease(args);
		expect(result).toMatchObject({ ok: false, error: 'authenticated_release_list_unavailable' });
		expect(JSON.stringify(result)).not.toContain('private-message');
		expect(net).toHaveBeenCalledTimes(1);
		vi.stubEnv('CUBI_BEARER_TOKEN', '');
		expect(await verifyOcmeRelease(args)).toMatchObject({ ok: false });
		expect(net).toHaveBeenCalledTimes(1);
	});
});

describe('optional OCME tenant evidence', () => {
	const request = {
		siteUrl,
		expectedCreatorDid: creator,
		checkPrivateVisibility: true,
		includeTenantEvidence: true
	};
	function tenantFixture() {
		const { net } = fixture(),
			original = net.getMockImplementation()!;
		const rows: Record<string, unknown>[] = [];
		const inventory = { releases: rows, count: 0 };
		const projection = [
			{ id: 'sample-0@example.invalid#0', sharesBps: 3334, sharesInt100: 33 },
			{ id: 'sample-1@example.invalid#1', sharesBps: 6666, sharesInt100: 67 }
		];
		const config = { id: 'singleton', siteTitle: 'private-title', revision: 1, supportedLocales: ['en'] };
		const validation = { valid: true, issues: [], projections: { master: projection } };
		const rejection = {
			valid: false,
			issues: ['Rights side "master" sums to 9999 bps (must equal exactly 10000)']
		};
		const recent = { count: 0, records: [] };
		const flags = { failed: false, proposed: false };
		const executed: string[] = [];
		net.mockImplementation(async (url, init) => {
			if (String(url) !== `${siteUrl}/api/mcp`) return original(url, init);
			const {
				params: { name, arguments: input }
			} = JSON.parse(String(init?.body));
			executed.push(name);
			let data: unknown;
			if (name === 'cubi_list_releases') {
				if (input.onlyPublic === false && flags.failed)
					return Response.json({ error: { message: 'unavailable' } }, { status: 503 });
				data = input.onlyPublic ? { count: 0, releases: [] } : inventory;
			} else if (name === 'cubi_get_site_config') data = config;
			else if (name === 'cubi_get_media_provenance' && input.limit === 1) data = recent;
			else if (name === 'cubi_validate_split_sheet_10k')
				data = input.allocations[1].sharesBps === 6666 ? validation : rejection;
			else throw Error('unexpected action');
			const mode = flags.proposed && name === 'cubi_validate_split_sheet_10k' ? 'proposed' : 'executed';
			return Response.json({ result: { structuredContent: { ok: true, mode, data } } });
		});
		return { inventory, flags, executed, validation, rejection, config, recent };
	}
	it('confirms empty executed lists without certifying a work or disclosing raw metadata', async () => {
		const { executed } = tenantFixture();
		const result = await executeStudioAction(tool, request);
		expect(result.data).toMatchObject({
			ok: false,
			privateVisibility: 'public_control_unavailable',
			checks: { tenantRelease: 'no_eligible_public_work', gatewayCreator: 'matched' },
			tenantEvidence: {
				configRead: true,
				balancedSplit: true,
				shortSplitRejected: true,
				recentProvenanceReturned: 0,
				inventory: {
					consistent: true,
					empty: true,
					publicReturned: 0,
					returned: 0,
					ownerPrivateReturned: 0,
					atLimit: false
				}
			}
		});
		expect(JSON.stringify(result.data)).not.toMatch(/private-title|example.invalid/);
		expect(executed.sort()).toEqual([
			'cubi_get_media_provenance',
			'cubi_get_site_config',
			'cubi_list_releases',
			'cubi_list_releases',
			'cubi_validate_split_sheet_10k',
			'cubi_validate_split_sheet_10k'
		]);
	});
	it('does not call diagnostics by default', async () => {
		const { executed } = tenantFixture();
		expect(await verifyOcmeRelease({ siteUrl })).not.toHaveProperty('tenantEvidence');
		expect(executed).toEqual(['cubi_list_releases']);
		expect(
			getStudioAction(tool)?.schema.safeParse({ ...request, includeTenantEvidence: 'true' }).success
		).toBe(false);
	});
	it.each(['failure', 'missing-row', 'not-an-owner-flag', 'duplicate'])(
		'refuses inconclusive owner lists for %s',
		async (kind) => {
			const { flags, inventory } = tenantFixture();
			if (kind === 'failure') flags.failed = true;
			else if (kind === 'missing-row') inventory.count = 1;
			else if (kind === 'not-an-owner-flag') {
				inventory.count = 1;
				inventory.releases.push({ ...release, isOwner: 1 });
			} else {
				inventory.count = 2;
				inventory.releases.push(release, release);
			}
			expect(await verifyOcmeRelease(request)).toMatchObject({
				ok: false,
				tenantEvidence: { inventory: null }
			});
		}
	);
	it('distinguishes a private sample from public-list drift without exposing either DID', async () => {
		const { inventory } = tenantFixture();
		inventory.count = 1;
		inventory.releases.push({ ...release, isPublic: false });
		const result = await verifyOcmeRelease(request);
		expect(result).toMatchObject({
			ok: false,
			tenantEvidence: { inventory: { consistent: true, empty: false, ownerPrivateReturned: 1 } }
		});
		expect(JSON.stringify(result)).not.toContain(did);
		inventory.releases[0].isPublic = true;
		expect(await verifyOcmeRelease(request)).toMatchObject({
			tenantEvidence: { inventory: { consistent: false, empty: false } }
		});
	});
	it('requires executed validators, never a queued proposal', async () => {
		tenantFixture().flags.proposed = true;
		expect(await verifyOcmeRelease(request)).toMatchObject({
			tenantEvidence: { balancedSplit: false, shortSplitRejected: false }
		});
	});
	it('checks the exact share projection, failure reason, configuration and count', async () => {
		const { validation, rejection, config, recent } = tenantFixture();
		validation.projections.master[1].sharesInt100 = 66;
		rejection.issues = ['unknown'];
		config.id = 'unknown';
		recent.count = 1;
		expect(await verifyOcmeRelease(request)).toMatchObject({
			tenantEvidence: {
				configRead: false,
				recentProvenanceReturned: null,
				balancedSplit: false,
				shortSplitRejected: false
			}
		});
	});
});

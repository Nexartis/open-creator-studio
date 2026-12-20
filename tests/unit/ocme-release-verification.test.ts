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

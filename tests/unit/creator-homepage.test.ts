// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import {
	executeStudioAction,
	getStudioAction,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import {
	checkOwnedCreatorFork,
	pairOwnedCreatorFork,
	pairOwnedCreatorSite,
	verifyCreatorHomepage,
	verifyReservedSubdomain
} from '$lib/server/creator-homepage';
import { canOfferApprovalBundle } from '$lib/studio/format';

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

const name = 'cubi_code_verify_homepage';
const controlPlaneUrl = 'https://cubicube.com';
const domainId = 'dom-creator';
const domainName = 'creator.example.test';
const page = `https://${domainName}/`;
const route = `${controlPlaneUrl}/api/v1/workspace/${domainId}`;
const args = { domainId, expectedHostname: domainName, expectedLiterals: ['Signal lab', 'Tools ↗'] };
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
	deploymentId: 'job-live',
	commitSha: lineage.baseCommitSha
};
const html = '<h1>Signal lab</h1><span>Tools ↗</span><!-- hidden remark -->';
const headers = { 'content-type': 'text/html; charset=utf-8' };
const publicDns = [{ address: '203.0.113.19', family: 4 }];

function fixture(
	overrides: {
		state?: Record<string, unknown>;
		listing?: Record<string, unknown>;
		homepage?: () => Response;
	} = {}
) {
	const net = vi.fn<typeof fetch>(async (url) => {
		if (url === `${route}/status`) return Response.json({ ...status, ...overrides.state });
		if (url === `${route}/evolvable`) return Response.json({ ...owner, ...overrides.listing });
		if (url === page) return overrides.homepage?.() ?? new Response(html, { headers });
		throw new Error('Unexpected request');
	});
	vi.stubGlobal('fetch', net);
	return net;
}

beforeEach(() => {
	resetAgentOsSingletons();
	lookup.mockReset().mockResolvedValue(publicDns);
	vi.stubEnv('CUBI_BEARER_TOKEN', 'paired-fixture');
	vi.stubEnv('CUBICUBE_AGENT_TOKEN', 'unrelated-agent-fixture');
	vi.stubEnv('CUBI_REFRESH_TOKEN', '');
	vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', '');
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	resetAgentOsSingletons();
});

describe(name, () => {
	it('binds to an authenticated owner and checks only the exact anonymous homepage', async () => {
		const net = fixture();
		expect(getStudioAction(name)).toMatchObject({ mutates: false, authorityTier: 'observe' });
		expect(listMcpToolDefinitions().find((t) => t.name === name)?.annotations).toMatchObject({
			readOnlyHint: true,
			destructiveHint: false,
			openWorldHint: true
		});
		const result = await executeStudioAction(name, { ...args, controlPlaneUrl });
		expect(result.data).toEqual({
			ok: true,
			deploymentVerified: true,
			matches: [true, true],
			byteCount: Buffer.byteLength(html),
			htmlSha256: createHash('sha256').update(html).digest('hex')
		});
		expect(JSON.stringify(result)).not.toMatch(/paired-fixture|hidden remark|<h1>/);
		expect(lookup).toHaveBeenCalledWith(domainName, { all: true });
		expect(net).toHaveBeenCalledTimes(3);
		for (const [url, init] of net.mock.calls) {
			expect(init?.redirect).toBe('error');
			expect(init?.signal).toBeInstanceOf(AbortSignal);
			expect(init?.method ?? 'GET').toBe('GET');
			if (url === page) {
				expect(init?.credentials).toBe('omit');
				expect(init?.cache).toBe('no-store');
				expect(init?.headers).toEqual({ accept: 'text/html' });
			} else {
				expect(new Headers(init?.headers).get('authorization')).toBe('Bearer paired-fixture');
			}
		}
	});
	it('matches exact literals rather than patterns and joins response chunks', async () => {
		fixture({
			homepage: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							const raw = Buffer.from(html);
							controller.enqueue(raw.subarray(0, 7));
							controller.enqueue(raw.subarray(7));
							controller.close();
						}
					}),
					{ headers }
				)
		});
		expect(
			await verifyCreatorHomepage({ ...args, expectedLiterals: ['Signal lab', 'Signal.*', 'signal lab'] })
		).toMatchObject({ ok: false, matches: [true, false, false] });
	});
	it.each([
		{ controlPlaneUrl: 'https://dev.cubicube.com' },
		{ agentToken: 'arbitrary' },
		{ path: '/path' },
		{ domainId: '../dom' },
		{ expectedHostname: 'user@creator.example.test' },
		{ expectedHostname: 'creator.example.test:443' },
		{ expectedHostname: '127.0.0.1' },
		{ expectedHostname: 'creator--preview.example.test' },
		{ expectedHostname: 'creator.example.test/path' },
		{ expectedLiterals: [] },
		{ expectedLiterals: [' '] },
		{ expectedLiterals: ['x'.repeat(161)] },
		{ expectedLiterals: Array(7).fill('x') }
	])('rejects unbounded or alternate targets %# before any request', async (input) => {
		const net = fixture();
		expect(getStudioAction(name)?.schema.safeParse({ ...args, ...input }).success).toBe(false);
		expect(net).not.toHaveBeenCalled();
	});
	it.each([
		{ state: { domainId: 'another' } },
		{ state: { domainName: 'wrong.example.test' } },
		{ state: { domainStatus: 'pending' } },
		{ state: { mode: 'universal_app' } },
		{ state: { lineage: { ...lineage, ready: false } } },
		{ state: { lineage: { ...lineage, templateRepoName: 'another' } } },
		{ listing: { ok: false } },
		{ listing: { cubicubeId: 'other' } },
		{ listing: { deployedTemplate: 'another' } },
		{ listing: { deploymentId: null } },
		{ listing: { commitSha: 'b'.repeat(40) } }
	])('requires matching ownership and deployed Creator v2 lineage %#', async (change) => {
		const net = fixture(change);
		expect(await verifyCreatorHomepage(args)).toMatchObject({ ok: false, deploymentVerified: false });
		expect(net).toHaveBeenCalledTimes(2);
	});
	it('refuses a missing owner session even if workspace agent access exists', async () => {
		vi.stubEnv('CUBI_BEARER_TOKEN', '');
		const net = fixture();
		expect(await verifyCreatorHomepage(args)).toMatchObject({ ok: false });
		expect(net).not.toHaveBeenCalled();
	});
	it.each(['private', 'unresolved'])('rejects %s DNS before contacting the site', async (kind) => {
		const net = fixture();
		lookup.mockImplementation(async (host) => {
			if (host !== domainName) return publicDns;
			if (kind === 'unresolved') throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
			return [...publicDns, { address: '10.0.0.1', family: 4 }];
		});
		expect(await verifyCreatorHomepage(args)).toMatchObject({ ok: false, deploymentVerified: true });
		expect(net).toHaveBeenCalledTimes(2);
	});
	it.each([
		() => Response.redirect('https://elsewhere.example.test'),
		() => new Response(html, { headers, status: 404 }),
		() => new Response(html),
		() => new Response(html, { headers: { ...headers, 'content-length': '1048577' } }),
		() => new Response('x'.repeat(1048577), { headers: { ...headers, 'content-length': '1' } }),
		() => {
			throw new Error('hidden remark');
		}
	])('fails without leaking an invalid response or remote error %#', async (homepage) => {
		fixture({ homepage });
		expect(await verifyCreatorHomepage(args)).toEqual({
			ok: false,
			deploymentVerified: true,
			cancelled: false
		});
	});
	it('respects cancellation before dispatch', async () => {
		const net = fixture();
		expect(await verifyCreatorHomepage(args, AbortSignal.abort())).toMatchObject({
			ok: false,
			cancelled: true
		});
		expect(net).not.toHaveBeenCalled();
	});
});

describe('studio_pair_owned_creator_site', () => {
	const action = 'studio_pair_owned_creator_site';
	const siteUrl = `https://${domainName}`;
	const artifactSha256 = 'c'.repeat(64);
	const request = {
		siteUrl,
		permission: 'Remember this origin for future authenticated Studio requests',
		controlPlaneUrl,
		domainId,
		expectedCommitSha: owner.commitSha,
		artifactSha256
	} as const;
	const release = {
		status: 'active',
		id: 'release',
		deploymentId: owner.deploymentId,
		gitCommitSha: owner.commitSha,
		artifactSha256
	};
	const health = { status: 'healthy', readiness: { siteOwnerConfigured: true, sentinelConfigured: true } };
	function setup(
		options: {
			release?: Record<string, unknown>;
			owner?: Record<string, unknown>;
			health?: unknown;
			discovery?: unknown;
		} = {}
	) {
		const net = vi.fn<typeof fetch>(async (url) => {
			if (url === `${route}/status`)
				return Response.json({ ...status, activeRelease: { ...release, ...options.release } });
			if (url === `${route}/evolvable`)
				return Response.json({
					...owner,
					hasCreatorDid: true,
					requiredCubesActive: true,
					artifactSha256,
					...options.owner
				});
			if (url === `${page}api/health`) return Response.json(options.health ?? health);
			if (url === `${page}.well-known/mcp.json`)
				return Response.json(options.discovery ?? { protocolVersion: '2025-06-18' });
			throw Error('unexpected');
		});
		vi.stubGlobal('fetch', net);
		return net;
	}
	beforeEach(() => {
		trust.saved.clear();
		trust.write.mockReset().mockImplementation((site) => {
			trust.saved.add(site);
		});
	});
	it('requires an individual prompt, including in autopilot', async () => {
		const net = setup();
		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);
		const context = { hub, consent, approvalSource: 'mcp' as const, agentId: 'fixture' };
		expect(getStudioAction(action)).toMatchObject({
			mutates: true,
			authorityTier: 'operator_confirm',
			alwaysConfirm: true,
			riskLevel: 'high'
		});
		expect(
			(await executeStudioAction(action, request, { ...context, approvalScopeId: 'other' })).blockedBy
		).toBe('approval_invalid');
		const result = await executeStudioAction(action, request, context);
		expect(result.blockedBy).toBe('approval_required');
		expect(result.approvalPrompt?.argsPreview).toMatchObject({ siteUrl, permission: request.permission });
		expect(canOfferApprovalBundle(result.approvalPrompt!)).toBe(false);
		expect(net).not.toHaveBeenCalled();
		expect(trust.write).not.toHaveBeenCalled();
	});
	it('reads the pinned production deployment and checks health and discovery anonymously before pairing one origin', async () => {
		const net = setup();
		expect(await pairOwnedCreatorSite(request)).toEqual({
			ok: true,
			origin: siteUrl,
			trusted: true,
			paired: true
		});
		expect(net).toHaveBeenCalledTimes(4);
		for (const [, init] of net.mock.calls.slice(2)) {
			expect(init?.headers).toEqual({ accept: 'application/json' });
			expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' });
		}
		expect(trust.write).toHaveBeenCalledExactlyOnceWith(siteUrl);
		expect(await pairOwnedCreatorSite(request)).toMatchObject({ ok: true });
		expect(trust.write).toHaveBeenCalledTimes(1);
	});
	it('requires saved membership even when the release origin is trusted by configuration', async () => {
		setup();
		vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', siteUrl);
		trust.write.mockImplementationOnce(() => {});
		expect(await pairOwnedCreatorSite(request)).toEqual({ ok: false, code: 'trust_not_saved' });
		expect(await pairOwnedCreatorSite(request)).toMatchObject({ ok: true, paired: true });
		expect([...trust.saved]).toEqual([siteUrl]);
	});
	it.each([
		{ siteUrl: `${siteUrl}/` },
		{ siteUrl: `${page}x` },
		{ siteUrl: `http://${domainName}` },
		{ siteUrl: 'https://0.0.0.0' },
		{ siteUrl: `https://user@${domainName}` },
		{ siteUrl: 'https://*.example.test' },
		{ siteUrl: 'https://creator--preview.example.test' },
		{ permission: '' },
		{ agentToken: 'x' },
		{ controlPlaneUrl: siteUrl }
	])('rejects alternate targets or credentials %#', async (change) => {
		const net = setup();
		expect(getStudioAction(action)?.schema.safeParse({ ...request, ...change }).success).toBe(false);
		expect(net).not.toHaveBeenCalled();
	});
	it.each([
		{ release: { deploymentId: 'different' } },
		{ release: { gitCommitSha: 'd'.repeat(40) } },
		{ release: { status: 'rolled_back' } },
		{ release: { artifactSha256: null } },
		{ owner: { hasCreatorDid: false } },
		{ owner: { requiredCubesActive: false } },
		{ owner: { artifactSha256: 'b'.repeat(64) } },
		{ owner: { commitSha: 'b'.repeat(40) } },
		{ health: {} },
		{ discovery: {} }
	])('leaves trust unchanged on a mismatch %#', async (opts) => {
		setup(opts);
		expect(await pairOwnedCreatorSite(request)).toMatchObject({ ok: false });
		expect(trust.write).not.toHaveBeenCalled();
	});
	it('does not evict existing sites and checks persistence', async () => {
		setup();
		for (let i = 0; i < 32; i++) trust.saved.add(`https://${i}.example.test`);
		expect(await pairOwnedCreatorSite(request)).toMatchObject({ ok: false, code: 'paired_sites_full' });
		expect(trust.write).not.toHaveBeenCalled();
		trust.saved.clear();
		trust.write.mockImplementation(() => {});
		expect(await pairOwnedCreatorSite(request)).toMatchObject({ ok: false, code: 'trust_not_saved' });
	});
	it('refuses cancellation and non-public site addresses', async () => {
		const net = setup();
		expect(await pairOwnedCreatorSite(request, AbortSignal.abort())).toMatchObject({ ok: false });
		expect(net).not.toHaveBeenCalled();
		lookup.mockImplementation(async (host) =>
			host === domainName ? [{ address: '127.0.0.1', family: 4 }] : publicDns
		);
		expect(await pairOwnedCreatorSite(request)).toMatchObject({ ok: false });
		expect(net).toHaveBeenCalledTimes(2);
		expect(trust.write).not.toHaveBeenCalled();
	});
});

describe('first Creator fork pairing', () => {
	const check = 'studio_check_owned_creator_fork';
	const pair = 'studio_pair_owned_creator_fork';
	const siteUrl = `https://${domainName}`;
	const request = {
		controlPlaneUrl,
		domainId,
		siteUrl,
		permission: 'Remember this origin for future authenticated Studio requests',
		cubicubeId: 'cubicube-fork',
		deploymentId: 'deploy-00000000-aaaa-4abc-8000-000000000001',
		expectedCommitSha: lineage.baseCommitSha,
		parentListingId: 'cubicube-source',
		parentCommitSha: 'b'.repeat(40)
	} as const;
	const { cubicubeId, deploymentId, parentCommitSha, parentListingId } = request;
	const branchName = 'creator-example-test';
	const forkLineage = { ...lineage, cubicubeId, branchName, templateRepoRef: parentCommitSha };
	const jobUrl = `${controlPlaneUrl}/api/deployments/${deploymentId}/status?phases=false&logs=false&artifacts=false`;
	const inventory = `${controlPlaneUrl}/api/voice/cubicubes?limit=100&offset=`;
	const health = `${siteUrl}/api/health`;
	const discovery = `${siteUrl}/.well-known/mcp.json`;
	type Changes = Partial<
		Record<'state' | 'listing' | 'base' | 'job' | 'app' | 'health' | 'discovery', Record<string, unknown>>
	>;
	function setup(change: Changes = {}, paginated = false) {
		const app = {
			id: cubicubeId,
			domainId,
			domainName,
			deploymentCount: 1,
			lastDeployment: { id: deploymentId, status: 'completed' },
			...change.app
		};
		const net = vi.fn<typeof fetch>(async (url) => {
			switch (url) {
				case `${route}/status`:
					return Response.json({
						...status,
						lineage: forkLineage,
						workerUrl: siteUrl,
						activeRelease: null,
						rollbackTarget: null,
						latestPreview: null,
						latestPromotedPreviewId: null,
						recentReleases: [],
						recentPreviews: [],
						...change.state
					});
				case `${route}/evolvable`:
					return Response.json({
						...owner,
						cubicubeId,
						deploymentId,
						artifactSha256: null,
						requiredCubesActive: true,
						hasCreatorDid: true,
						...change.listing
					});
				case `${controlPlaneUrl}/api/cubicubes/${cubicubeId}/forkable`:
					return Response.json({
						success: true,
						base: {
							id: cubicubeId,
							domain: domainName,
							branchName,
							workerUrl: siteUrl,
							repoUrl: 'Nexartis/core-cubi-creator-v2',
							parentCubicubeId: parentListingId,
							...change.base
						}
					});
				case jobUrl:
					return Response.json({
						deployment_id: deploymentId,
						status: 'completed',
						deployment_status: 'completed',
						branch_name: branchName,
						worker_url: siteUrl,
						domain: domainName,
						error_message: null,
						...change.job
					});
				case `${inventory}0`:
					return Response.json({
						success: true,
						cubicubes: paginated ? Array.from({ length: 100 }, (_, i) => ({ id: `other-${i}` })) : [app]
					});
				case `${inventory}100`:
					return Response.json({ success: true, cubicubes: [app] });
				case health:
					return Response.json({
						status: 'healthy',
						environment: 'production',
						readiness: { sentinelConfigured: true, siteOwnerConfigured: true },
						...change.health
					});
				case discovery:
					return Response.json({
						serverName: 'core-cubi-creator-v2-mcp',
						endpoint: `${siteUrl}/api/mcp`,
						protocolVersion: '2025-06-18',
						...change.discovery
					});
				default:
					throw Error('Unexpected request');
			}
		});
		vi.stubGlobal('fetch', net);
		return net;
	}
	beforeEach(() => {
		trust.saved.clear();
		trust.write.mockReset().mockImplementation((origin) => {
			trust.saved.add(origin);
		});
	});
	it('advertises a read-only MCP preflight that verifies the first completed job without persisting trust', async () => {
		const net = setup({}, true);
		const tools = listMcpToolDefinitions();
		expect(tools.find((t) => t.name === check)?.annotations).toMatchObject({ readOnlyHint: true });
		expect(tools.find((t) => t.name === pair)?.annotations).toMatchObject({ readOnlyHint: false });
		const result = await executeStudioAction(check, request);
		expect(result.data).toEqual({ ok: true, eligible: true, origin: siteUrl, trusted: false, paired: false });
		expect(net.mock.calls.map(([url]) => url)).toContain(`${inventory}100`);
		expect(trust.saved.size).toBe(0);
		expect(trust.write).not.toHaveBeenCalled();
		expect(net.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
	});
	it('requires one individual confirmation bound to the exact buyer and parent, even in autopilot', async () => {
		const net = setup();
		vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', siteUrl);
		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);
		const context = { hub, consent, approvalSource: 'mcp' as const, agentId: 'fixture' };
		expect(getStudioAction(pair)).toMatchObject({
			authorityTier: 'operator_confirm',
			mutates: true,
			alwaysConfirm: true,
			riskLevel: 'high'
		});
		expect(
			(await executeStudioAction(pair, request, { ...context, approvalScopeId: 'bundle' })).blockedBy
		).toBe('approval_invalid');
		const prompt = await executeStudioAction(pair, request, context);
		expect(prompt.blockedBy).toBe('approval_required');
		expect(prompt.approvalPrompt?.argsPreview).toMatchObject(request);
		expect(canOfferApprovalBundle(prompt.approvalPrompt!)).toBe(false);
		const approvalPromptId = prompt.approvalPrompt!.id;
		hub.decideApproval(approvalPromptId, 'approved');
		const approved = { ...context, approvalPromptId };
		for (const change of [
			{ parentCommitSha: 'c'.repeat(40) },
			{ expectedCommitSha: parentCommitSha },
			{ parentListingId: 'cubicube-other' },
			{ siteUrl: 'https://other.example.test' }
		]) {
			expect((await executeStudioAction(pair, { ...request, ...change }, approved)).blockedBy).toBe(
				'approval_invalid'
			);
		}
		expect(net).not.toHaveBeenCalled();
		expect(trust.write).not.toHaveBeenCalled();
		expect((await executeStudioAction(pair, request, approved)).data).toEqual({
			ok: true,
			origin: siteUrl,
			trusted: true,
			paired: true
		});
		expect((await executeStudioAction(pair, request, approved)).blockedBy).toBe('approval_invalid');
		expect(trust.write).toHaveBeenCalledExactlyOnceWith(siteUrl);
	});
	it('distinguishes configured trust from a saved fork pairing without changing preflight state', async () => {
		setup();
		vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', siteUrl);
		const other = 'https://other.example.test';
		trust.saved.add(other);
		expect(await checkOwnedCreatorFork(request)).toMatchObject({
			eligible: true,
			trusted: true,
			paired: false
		});
		expect(trust.write).not.toHaveBeenCalled();
		trust.write.mockImplementationOnce(() => {});
		expect(await pairOwnedCreatorFork(request)).toEqual({ ok: false, code: 'trust_not_saved' });
		expect([...trust.saved]).toEqual([other]);
		expect(await pairOwnedCreatorFork(request)).toMatchObject({ ok: true, paired: true });
		vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', '');
		expect(await checkOwnedCreatorFork(request)).toMatchObject({ trusted: true, paired: true });
		expect([...trust.saved]).toEqual([other, siteUrl]);
		expect(trust.write).toHaveBeenCalledTimes(2);
	});
	it('preserves existing approvals at capacity when a configured fork needs pairing', async () => {
		setup();
		vi.stubEnv('OPEN_CREATOR_TRUSTED_CUBI_ORIGINS', siteUrl);
		for (let i = 0; i < 32; i++) trust.saved.add(`https://${i}.example.test`);
		expect(await pairOwnedCreatorFork(request)).toEqual({ ok: false, code: 'paired_sites_full' });
		trust.saved.delete('https://0.example.test');
		trust.saved.add(siteUrl);
		expect(await pairOwnedCreatorFork(request)).toMatchObject({ ok: true, paired: true });
		expect(trust.write).not.toHaveBeenCalled();
	});
	it('keeps health and discovery anonymous before and after the exact origin is paired', async () => {
		const net = setup();
		expect(await pairOwnedCreatorFork(request)).toMatchObject({ ok: true, trusted: true });
		expect(await checkOwnedCreatorFork(request)).toMatchObject({ eligible: true, trusted: true });
		expect(await pairOwnedCreatorFork(request)).toMatchObject({ ok: true, trusted: true });
		expect(trust.write).toHaveBeenCalledExactlyOnceWith(siteUrl);
		for (const [url, init] of net.mock.calls) {
			expect(init?.method ?? 'GET').toBe('GET');
			expect(init?.redirect).toBe('error');
			if (url === health || url === discovery) {
				expect(init?.headers).toEqual({ accept: 'application/json' });
				expect(init?.credentials).toBe('omit');
				expect(init?.cache).toBe('no-store');
			} else {
				expect(new URL(String(url)).origin).toBe(controlPlaneUrl);
				expect(new Headers(init?.headers).get('authorization')).toBe('Bearer paired-fixture');
			}
		}
	});
	it.each([
		{ permission: '' },
		{ deploymentId: 'dep_ws_preview' },
		{ parentListingId: cubicubeId },
		{ parentCommitSha: 'prod' },
		{ expectedCommitSha: 'f'.repeat(39) },
		{ artifactSha256: 'a'.repeat(64) },
		{ agentToken: 'ignored' },
		{ siteUrl: 'https://fork--preview.example.test' }
	])('refuses incomplete or mixed pin types before lookup %#', async (change) => {
		const net = setup();
		const altered = { ...request, ...change };
		expect(await checkOwnedCreatorFork(altered as typeof request)).toMatchObject({ ok: false });
		expect(await pairOwnedCreatorFork(altered as typeof request)).toMatchObject({ ok: false });
		expect(net).not.toHaveBeenCalled();
		expect(trust.write).not.toHaveBeenCalled();
	});
	it.each([
		{ state: { activeRelease: { id: 'release' } } },
		{ state: { recentReleases: [{ id: 'release' }] } },
		{ state: { recentPreviews: [{ id: 'preview' }] } },
		{ state: { latestPreview: { id: 'pending' } } },
		{ state: { latestPromotedPreviewId: 'promoted' } },
		{ state: { rollbackTarget: { id: 'release' } } },
		{ state: { workerUrl: 'https://other.example.test' } },
		{ state: { lineage: { ...forkLineage, templateRepoRef: owner.commitSha } } },
		{ listing: { commitSha: parentCommitSha } },
		{ listing: { deploymentId: 'other' } },
		{ listing: { artifactSha256: 'f'.repeat(64) } },
		{ listing: { artifactSha256: undefined } },
		{ listing: { requiredCubesActive: false } },
		{ listing: { hasCreatorDid: false } },
		{ base: { parentCubicubeId: 'cubicube-other' } },
		{ base: { repoUrl: 'Nexartis/other' } },
		{ base: { branchName: 'other' } },
		{ base: { workerUrl: null } },
		{ job: { deployment_id: 'other' } },
		{ job: { status: 'failed' } },
		{ job: { deployment_status: 'in_progress' } },
		{ job: { worker_url: null } },
		{ job: { branch_name: 'other' } },
		{ job: { error_message: 'failed' } },
		{ app: { domainId: 'other' } },
		{ app: { deploymentCount: 2 } },
		{ app: { lastDeployment: { id: 'other', status: 'completed' } } },
		{ app: { lastDeployment: { id: deploymentId, status: 'failed' } } }
	])('rejects changed ownership, history or deployment before contacting the tenant %#', async (change) => {
		const net = setup(change);
		expect(await checkOwnedCreatorFork(request)).toMatchObject({ ok: false });
		expect(await pairOwnedCreatorFork(request)).toMatchObject({ ok: false });
		expect(net.mock.calls.every(([url]) => new URL(String(url)).origin === controlPlaneUrl)).toBe(true);
		expect(trust.write).not.toHaveBeenCalled();
	});
	it.each([
		{ health: { environment: 'development' } },
		{ health: { readiness: { sentinelConfigured: false, siteOwnerConfigured: true } } },
		{ discovery: { protocolVersion: '' } },
		{ discovery: { serverName: 'different' } },
		{ discovery: { endpoint: 'https://elsewhere.example.test/api/mcp' } }
	])('keeps an inconsistent public site unpaired %#', async (change) => {
		setup(change);
		expect(await pairOwnedCreatorFork(request)).toMatchObject({ ok: false });
		expect(trust.write).not.toHaveBeenCalled();
	});
	it('checks current ownership again when pairing after a successful preflight', async () => {
		setup();
		expect(await checkOwnedCreatorFork(request)).toMatchObject({ ok: true, eligible: true });
		setup({ app: { deploymentCount: 2 } });
		expect(await pairOwnedCreatorFork(request)).toMatchObject({ ok: false });
		expect(trust.write).not.toHaveBeenCalled();
	});
	it('does not save trust if the operator changes during anonymous discovery', async () => {
		const net = setup();
		const response = net.getMockImplementation()!;
		net.mockImplementation(async (url, init) => {
			if (url === discovery) vi.stubEnv('CUBI_BEARER_TOKEN', 'changed-fixture');
			return response(url, init);
		});
		expect(await pairOwnedCreatorFork(request)).toEqual({ ok: false, code: 'operator_changed' });
		expect(trust.write).not.toHaveBeenCalled();
	});
});

describe('cubicube_verify_reserved_subdomain', () => {
	const action = 'cubicube_verify_reserved_subdomain';
	const args = {
		domainId,
		domainName,
		controlPlaneUrl,
		permission: 'Refresh DNS and certificate validation and activate this unused hostname if ready'
	} as const;
	const child = {
		id: domainId,
		domainName,
		status: 'pending',
		cubicubeId: null,
		workerUrl: null,
		workerScriptName: domainName.replaceAll('.', '-')
	};
	const inventory = {
		success: true,
		isSubdomain: true,
		parentDomainId: 'parent',
		parentDomainName: 'example.test',
		subdomains: [child]
	};
	const result = {
		success: true,
		domainId,
		domainName,
		isValidated: true,
		status: 'active',
		cloudflare: { hostnameStatus: 'active', sslStatus: 'active', validationRecords: ['unneeded'] }
	};
	function setup(changes: Record<string, unknown> = {}, override: Record<string, unknown> = {}) {
		const net = vi.fn<typeof fetch>(async (url, init) => {
			expect(init?.redirect).toBe('error');
			expect(init?.credentials).toBe('omit');
			expect(new Headers(init?.headers).get('authorization')).toBe('Bearer paired-fixture');
			if (url === `${controlPlaneUrl}/api/domains/${domainId}/subdomains` && init?.method === 'GET')
				return Response.json({ ...inventory, ...changes });
			if (url === `${controlPlaneUrl}/api/domains/${domainId}/verify` && init?.method === 'POST')
				return Response.json({ ...result, ...override });
			throw Error('unexpected');
		});
		vi.stubGlobal('fetch', net);
		return net;
	}
	it('uses a fresh individual approval for this hostname', async () => {
		const net = setup();
		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);
		const context = { hub, consent, approvalSource: 'mcp' as const, agentId: 'fixture' };
		expect(
			(await executeStudioAction(action, args, { ...context, approvalScopeId: 'other' })).blockedBy
		).toBe('approval_invalid');
		const prompt = await executeStudioAction(action, args, context);
		expect(prompt.blockedBy).toBe('approval_required');
		expect(prompt.approvalPrompt?.argsPreview).toMatchObject({ domainName });
		expect(canOfferApprovalBundle(prompt.approvalPrompt!)).toBe(false);
		expect(net).not.toHaveBeenCalled();
	});
	it('refreshes just the reserved child and returns only validation flags', async () => {
		const net = setup();
		expect(await verifyReservedSubdomain(args)).toEqual({
			ok: true,
			domainName,
			validated: true,
			certificateActive: true
		});
		expect(net).toHaveBeenCalledTimes(2);
	});
	it('reports a pending certificate separately', async () => {
		setup({}, { cloudflare: { hostnameStatus: 'active', sslStatus: 'pending_issuance' } });
		expect(await verifyReservedSubdomain(args)).toEqual({
			ok: true,
			domainName,
			validated: true,
			certificateActive: false
		});
	});
	it.each([
		{ isSubdomain: false },
		{ parentDomainId: domainId },
		{ parentDomainName: 'wrong.test' },
		{ subdomains: [child, child] },
		...[
			{ workerUrl: 'live' },
			{ workerScriptName: 'installed' },
			{ workerScriptName: null },
			{ workerUrl: undefined },
			{ cubicubeId: 'other' },
			{ status: 'active' },
			{ domainName: 'wrong' },
			{ id: 'other' }
		].map((change) => ({ subdomains: [{ ...child, ...change }] }))
	])('refuses an unavailable destination %#', async (change) => {
		const net = setup(change);
		expect(await verifyReservedSubdomain(args)).toMatchObject({ ok: false });
		expect(net).toHaveBeenCalledTimes(1);
	});
	it('refuses a mismatched receipt and never retries the mutation', async () => {
		const net = setup({}, { domainId: 'other' });
		expect(await verifyReservedSubdomain(args)).toEqual({ ok: false, code: 'refresh_not_confirmed' });
		expect(net).toHaveBeenCalledTimes(2);
	});
});

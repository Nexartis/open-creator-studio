// SPDX-License-Identifier: MIT
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { CUBICUBE_MANAGER_MANIFEST } from '@open-creator-studio/addon-cubicube-manager';
import { buildOaeiReceipt } from '@open-creator-studio/agent-os';
import { selectScopedToolsForTurn } from '$lib/server/agent-os/agent-backend';
import * as auth from '$lib/server/creator-cubi-client';
import { getAgentOsHub, resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import {
	executeStudioAction,
	getStudioAction,
	isIndividualConfirmationForced,
	listAllStudioActions,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import { ensurePluginsBootstrapped, resetPluginManagerForTests } from '$lib/server/plugins/manager';
import { resetStudioStoreSingleton } from '$lib/server/studio-store';
import { canOfferApprovalBundle } from '$lib/studio/format';
import { POST } from '../../src/routes/api/mcp/+server';

const origin = 'https://cubicube.com';
const domainId = 'domain-1';
const listingId = 'cubicube-1';
const email = 'operator@example.test';
const revision = 'a'.repeat(64);
const workspace = `${origin}/api/v1/workspace/${domainId}`;
const inbox = `${workspace}/storefront/inbox`;
const target = { domainId, listingId, id: 'thread-1' };
const reply = { ...target, kind: 'chat', body: 'Thanks for your question.', clientId: 'client-123' };
const decision = { ...target, action: 'accept' };
const listing = {
	domainId,
	expectedRevision: revision,
	title: 'Example',
	description: 'A custom space for independent creators.',
	category: 'portfolio'
};
const selection = { listingId, domainName: 'fork.example.test' };
const prepare = 'cubicube_prepare_platform_subdomain';
const destination = { controlPlaneUrl: origin, domainName: 'studio-fork.cubicube.com' };
const fork = {
	...selection,
	domainId,
	expectedCommitSha: 'c'.repeat(40),
	expectedSameOwner: true,
	clientOperationId: 'f598d47a-b267-4e70-b0bf-ccb54c7598bb'
};
const publish = 'cubicube_publish_owned_evolvable';
const connect = 'cubicube_get_creator_connect_registration';
const review = 'cubicube_review_domain_renewal';
const reviewArgs = { controlPlaneUrl: origin, domainId };
const mismatch = {
	domainId,
	domainName: 'renew.example.test',
	status: 'expired',
	paidThrough: '2026-12-20T05:00:00.000Z',
	reactivationDeadline: '2027-01-27T05:00:00.000Z',
	registrarExpiresAt: '2027-12-20T05:00:00.000Z',
	registrarAutoRenew: true,
	billing: 'open',
	decision: 'billing_review',
	reason: 'term_mismatch',
	checkedAt: '2026-12-28T05:00:00.000Z'
};
const connectArgs = { controlPlaneUrl: origin, domainId };
const registration = {
	ok: true,
	domainId,
	cubicubeId: listingId,
	domainName: 'creator.example.test',
	deploymentId: 'deploy-fork-1',
	commitSha: 'e'.repeat(40),
	registered: true,
	domainMatches: true,
	callbackMatches: true,
	registeredAt: '2026-12-11T01:00:00.000Z',
	rotatedAt: '2026-12-18T01:15:00+00:00',
	authenticatedAt: null
};
const retry = 'cubicube_retry_evolvable_fork';
const retryArgs = {
	controlPlaneUrl: origin,
	sourceDomainId: 'source-1',
	listingId,
	domainId,
	domainName: selection.domainName,
	cubicubeId: 'copy-1',
	deploymentId: 'deploy-55552222-ffff-4aaa-bbbb-cccccccccccc',
	expectedCommitSha: fork.expectedCommitSha,
	expectedRetryCount: 0,
	clientOperationId: '55553333-ffff-4aaa-bbbb-cccccccccccc'
};
const publication = {
	controlPlaneUrl: origin,
	domainId,
	listingId,
	submissionId: 'sub-1',
	expectedRevision: revision,
	expectedCommitSha: fork.expectedCommitSha,
	policy: 'admin_owner_v1'
};
const published = {
	ok: true,
	domainId,
	cubicubeId: listingId,
	submissionId: publication.submissionId,
	approvedCommitSha: publication.expectedCommitSha,
	status: 'approved',
	policy: publication.policy
};
const read = [
	review,
	connect,
	'cubicube_check_evolvable_fork_retry',
	'cubicube_preview_evolvable_fork',
	'cubicube_account_inventory',
	'cubicube_get_evolvable',
	'cubicube_store_inbox',
	'cubicube_store_summary'
];
const writes = [
	{ name: prepare, args: destination },
	{ name: 'cubicube_fork_evolvable', args: fork },
	{ name: retry, args: retryArgs },
	{ name: 'cubicube_submit_evolvable', args: listing },
	{ name: publish, args: publication },
	{ name: 'cubicube_store_request', args: decision },
	{ name: 'cubicube_store_reply', args: reply }
];
const net = vi.fn<typeof fetch>();
const jobPath = `/api/deployments/${retryArgs.deploymentId}`;
const retryPath = `${origin}${jobPath}/retry`;
function mockFailedFork(override?: (records: ReturnType<typeof failedForkRecords>) => void) {
	const records = failedForkRecords();
	override?.(records);
	net.mockImplementation(async (url) => {
		switch (String(url).slice(origin.length)) {
			case `/api/v1/workspace/${retryArgs.sourceDomainId}/evolvable`:
				return Response.json(records.source);
			case `/api/v1/workspace/${domainId}/status`:
				return Response.json(records.target);
			case `/api/cubicubes/${retryArgs.cubicubeId}/forkable`:
				return Response.json({ success: true, base: records.base });
			case '/api/voice/cubicubes?limit=100&offset=0':
				return Response.json({ success: true, cubicubes: [records.owned] });
			case `${jobPath}/status?phases=false&logs=false&artifacts=false`:
				return Response.json(records.job);
			case `${jobPath}/retry`:
				return records.response();
			default:
				throw new Error('unexpected endpoint');
		}
	});
}
function failedForkRecords() {
	const { sourceDomainId, cubicubeId, domainName, deploymentId, expectedCommitSha } = retryArgs;
	const branchName = 'fork-example-test';
	const creator = 'core-cubi-creator-v2';
	const coreCubiId = 'creator-2';
	return {
		source: {
			ok: true,
			domainId: sourceDomainId,
			cubicubeId: listingId,
			coreCubiId,
			deployedTemplate: creator,
			commitSha: expectedCommitSha,
			latestSubmission: { status: 'approved', commitSha: expectedCommitSha },
			listing: {
				storeStatus: 'approved',
				priceUsdCents: null as number | null,
				commerceStatus: 'none',
				isEvolvable: true,
				visibility: 'public',
				approvedCommitSha: expectedCommitSha
			}
		},
		target: {
			ok: true,
			domainId,
			domainName,
			domainStatus: 'pending',
			mode: 'managed_core_cubi',
			activeRelease: null,
			workerUrl: null as string | null,
			recentReleases: [] as object[],
			recentPreviews: [] as object[],
			lineage: {
				ready: true,
				coreCubiId,
				cubicubeId,
				templateRepoOwner: 'Nexartis',
				templateRepoName: creator,
				templateRepoRef: expectedCommitSha,
				branchName,
				baseCommitSha: null as string | null
			}
		},
		base: {
			id: cubicubeId,
			domain: domainName,
			branchName,
			repoUrl: `Nexartis/${creator}`,
			parentCubicubeId: listingId,
			workerUrl: null,
			priceUsdCents: null
		},
		owned: {
			id: cubicubeId,
			domainId,
			domainName,
			deploymentCount: 1,
			lastDeployment: { id: deploymentId, status: 'failed' }
		},
		job: {
			deployment_id: deploymentId,
			domain: domainName,
			branch_name: branchName,
			status: 'failed',
			deployment_status: 'failed',
			retry_count: 0,
			error_code: 'CUBE_INSTALL'
		},
		response: () =>
			Response.json({ success: true, deploymentId, retryCount: 1, retriesRemaining: 2, message: 'omit' })
	};
}
const caller = { agentId: 'mcp-storefront', approvalSource: 'mcp' as const };
const run = (name: string, args: Record<string, unknown> = {}, approvalPromptId?: string) =>
	executeStudioAction(name, args, { ...caller, approvalPromptId });

async function approve(name: string, args: Record<string, unknown>) {
	const pending = await run(name, args);
	expect(pending.blockedBy).toBe('approval_required');
	const id = pending.approvalPrompt!.id;
	getAgentOsHub().decideApproval(id, 'approved');
	return id;
}

async function rpc(method: string, params: object, sessionId?: string) {
	return POST({
		request: new Request('http://127.0.0.1:5185/api/mcp', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: 'http://127.0.0.1:5185',
				...(sessionId ? { 'mcp-session-id': sessionId } : {})
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
		})
	} as never);
}

beforeEach(async () => {
	vi.stubGlobal('fetch', net);
	vi.spyOn(auth, 'resolveCubiBearerToken').mockReturnValue({
		token: 'fixture-operator',
		status: { configured: true, source: 'keyring', email }
	});
	vi.spyOn(auth, 'resolveCubiRefreshToken').mockReturnValue(null);
	resetAgentOsSingletons().hub.setMode('autopilot');
	await ensurePluginsBootstrapped();
});

afterEach(() => {
	resetPluginManagerForTests();
	resetStudioStoreSingleton();
	net.mockReset();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('CubiCube Operator MCP', () => {
	it('advertises the same storefront tools through the manifest and MCP, without credential inputs', () => {
		const tools = listMcpToolDefinitions();
		for (const name of [...read, ...writes.map((w) => w.name)]) {
			expect(CUBICUBE_MANAGER_MANIFEST.contributes?.mcpTools).toContain(name);
			const tool = tools.find((t) => t.name === name)!;
			expect(tool.annotations).toMatchObject({ readOnlyHint: read.includes(name), openWorldHint: true });
			expect(tool.inputSchema.properties).toHaveProperty('controlPlaneUrl');
			if (name === publish || name === retry) {
				expect(tool.inputSchema.required).toEqual(
					expect.arrayContaining(Object.keys(name === publish ? publication : retryArgs))
				);
				expect(tool.inputSchema.properties).toHaveProperty('_approvalPromptId');
			} else if (name === 'cubicube_check_evolvable_fork_retry') {
				expect(tool.inputSchema.required).toEqual(expect.arrayContaining(Object.keys(retryArgs)));
			} else if (name === connect || name === review) {
				expect(tool.inputSchema.required).toEqual(['controlPlaneUrl', 'domainId']);
				expect(tool.inputSchema.additionalProperties).toBe(false);
			} else expect(tool.inputSchema.required ?? []).not.toContain('controlPlaneUrl');
			if (name === 'cubicube_account_inventory') expect(tool.inputSchema.required ?? []).toEqual([]);
			if (name === 'cubicube_store_reply') {
				expect(tool.inputSchema.required).toEqual(
					expect.arrayContaining(['domainId', 'listingId', 'kind', 'id', 'clientId', 'body'])
				);
				expect(tool.inputSchema.properties).toHaveProperty('_approvalPromptId');
			}
			expect(JSON.stringify(tool.inputSchema.properties)).not.toMatch(/token|cookie|bearer/i);
		}
	});

	it('finds seller tools from an Evolvables prompt outside the manager and keeps Observe read-only', () => {
		const all = listAllStudioActions();
		for (const prompt of [
			'Check my Evolvables',
			'Check my Evolveables',
			'Check my storefront',
			'Test my buyer fork'
		]) {
			const available = selectScopedToolsForTurn(prompt, all, { station: 'editor', mode: 'observe' }).map(
				(t) => t.name
			);
			expect(available).toEqual(expect.arrayContaining(read));
			expect(available).not.toContain('cubicube_store_reply');
			expect(available).not.toContain(publish);
		}
		expect(
			selectScopedToolsForTurn('Check my project', all, { station: 'editor' }).some(
				(t) => t.name === 'cubicube_store_inbox'
			)
		).toBe(false);
	});

	it('excludes workspace credentials from approval previews and retry instructions without changing the approved arguments', async () => {
		const { hub, consent } = resetAgentOsSingletons();
		consent.setConsent('safe_local_writes', true);
		const args = { domainId, agentToken: 'fixture-private-value' };
		const name = 'cubi_code_pull';
		const pending = await run(name, args);
		expect(pending.blockedBy).toBe('approval_required');
		expect(JSON.stringify(pending)).not.toContain('fixture-private-value');
		const prompt = pending.approvalPrompt!;
		expect(prompt.argsPreview).toMatchObject({ domainId });
		expect(JSON.stringify(hub.getSnapshot().pendingApprovals)).not.toContain('fixture-private-value');
		hub.decideApproval(prompt.id, 'approved');
		expect(
			hub.consumeApprovedPrompt(prompt.id, name, { ...args, agentToken: 'changed' }, caller.agentId).ok
		).toBe(false);
		expect(hub.consumeApprovedPrompt(prompt.id, name, args, caller.agentId).ok).toBe(true);
	});

	it.each(['cubi_code_pull', 'cubicube_store_inbox', 'cubicube_store_reply'])(
		'keeps sensitive input and output out of L3 receipts for %s',
		(actionName) => {
			const receipt = buildOaeiReceipt({
				actionName,
				depth: 'L3',
				mode: 'codrive',
				ok: true,
				durationMs: 1,
				summary: 'Done',
				input: { agentToken: 'private-token' },
				output: { body: 'private-message' }
			});
			expect(receipt.rawTrace).toEqual({ redacted: true });
			expect(JSON.stringify(receipt)).not.toMatch(/private-token|private-message/);
			expect(receipt.inputDigest).not.toEqual(receipt.outputDigest);
		}
	);

	it('offers only the renewal review and account inventory for a domain renewal outside the manager', () => {
		for (const prompt of [
			'Renew my domain',
			'Review a domain renewal',
			'Reactivate my domain',
			'When does my domain expire?',
			'Review domain renewals',
			'My domain renews next week',
			'example.test expires next week',
			'Show expiring domains'
		]) {
			const available = selectScopedToolsForTurn(prompt, listAllStudioActions(), {
				mode: 'codrive',
				station: 'editor'
			}).filter((action) => action.category === 'cubicubes');
			expect(available.map((action) => action.name).sort()).toEqual(['cubicube_account_inventory', review]);
			expect(available.every((action) => !action.mutates)).toBe(true);
		}
		const media = selectScopedToolsForTurn(
			'Does my license for footage.mov expire?',
			listAllStudioActions(),
			{
				mode: 'codrive',
				station: 'editor'
			}
		);
		expect(media.some((action) => action.category === 'cubicubes')).toBe(false);
	});

	it.each([origin, 'https://dev.cubicube.com'])(
		'shows the renewal mismatch through MCP with trusted %s links',
		async (controlPlaneUrl) => {
			getAgentOsHub().setMode('observe');
			net.mockResolvedValueOnce(
				Response.json({
					...mismatch,
					supportUrl: 'https://untrusted.example',
					hostedInvoiceUrl: 'private-placeholder',
					ownerEmail: email
				})
			);
			const result = await (
				await rpc('tools/call', { name: review, arguments: { controlPlaneUrl, domainId } })
			).json();
			expect(result.result.isError).toBe(false);
			expect(result.result.structuredContent.data).toEqual({
				ok: true,
				...mismatch,
				accountUrl: `${controlPlaneUrl}/account/domains/${domainId}`,
				supportUrl:
					`${controlPlaneUrl}/support?category=billing&domain=renew.example.test&subject=Domain+renewal+review+for+renew.example.test&open=1`
			});
			expect(JSON.stringify(result)).not.toMatch(/untrusted|private-placeholder|operator@example/);
			expect(net).toHaveBeenCalledTimes(1);
			expect(net).toHaveBeenCalledWith(
				`${controlPlaneUrl}/api/domains/${domainId}/renewal-review`,
				expect.objectContaining({
					method: 'GET',
					credentials: 'omit',
					cache: 'no-store',
					redirect: 'error',
					headers: { accept: 'application/json', authorization: 'Bearer fixture-operator' }
				})
			);
			expect(getAgentOsHub().listPendingApprovals()).toEqual([]);
		}
	);

	it('keeps owner decisions in CubiCube, including an existing manual payment and an inconclusive lookup', async () => {
		const matched = {
			...mismatch,
			registrarExpiresAt: '2026-12-20T05:00:00.999Z',
			registrarAutoRenew: false,
			decision: 'owner_review'
		};
		for (const row of [
			{ ...matched, reason: 'matched', billing: 'clear' },
			{ ...matched, reason: 'manual_payment', billing: 'open' },
			{
				...mismatch,
				registrarExpiresAt: null,
				registrarAutoRenew: null,
				decision: 'retry',
				reason: 'registrar_unavailable'
			}
		]) {
			net.mockResolvedValueOnce(Response.json(row));
			expect((await run(review, reviewArgs)).data).toEqual({
				ok: true,
				...row,
				accountUrl: `${origin}/account/domains/${domainId}`
			});
		}
	});

	it('routes a closed window, registrar auto-renew or unsettled billing to native support', async () => {
		const sameTerm = { ...mismatch, registrarExpiresAt: mismatch.paidThrough };
		for (const row of [
			{ ...mismatch, reason: 'window_closed', reactivationDeadline: mismatch.checkedAt },
			{ ...sameTerm, reason: 'registrar_renewal' },
			{ ...sameTerm, reason: 'billing_pending', registrarAutoRenew: false, billing: 'paid' }
		]) {
			net.mockResolvedValueOnce(Response.json(row));
			expect((await run(review, reviewArgs)).data).toMatchObject({
				...row,
				supportUrl: expect.stringMatching(/^https:\/\/cubicube\.com\/support\?category=billing&/)
			});
		}
	});

	it('rejects untrusted renewal targets, mutation inputs and missing authentication before sending a request', async () => {
		for (const args of [
			{ domainId },
			{ controlPlaneUrl: origin },
			{ ...reviewArgs, domainId: '../other' },
			{ ...reviewArgs, controlPlaneUrl: origin + '/path' },
			{ ...reviewArgs, controlPlaneUrl: 'https://tenant.cubicube.com' },
			{ ...reviewArgs, agentToken: 'untrusted' },
			{ ...reviewArgs, charge: true }
		])
			expect((await run(review, args)).blockedBy).toBe('validation_error');
		vi.mocked(auth.resolveCubiBearerToken).mockReturnValue({
			token: null,
			status: { configured: false, source: 'none' }
		});
		expect((await run(review, reviewArgs)).error).toBe('cubicube_sign_in_required');
		expect(net).not.toHaveBeenCalled();
	});

	it('fails closed on a changed identity, malformed response or contradictory renewal permission', async () => {
		const valid = {
			...mismatch,
			registrarExpiresAt: mismatch.paidThrough,
			registrarAutoRenew: false,
			decision: 'owner_review',
			reason: 'matched',
			billing: 'clear'
		};
		for (const wrong of [
			{ domainId: 'another-id' },
			{ domainName: 'owner.example.test/injected' },
			{ status: 'deleted' },
			{ ok: false },
			{ billing: 'unknown' },
			{ decision: 'billing_review', reason: 'term_mismatch' },
			{ decision: 'retry', reason: 'registrar_unavailable' },
			{ reason: 'term_mismatch' },
			{ registrarExpiresAt: null },
			{ registrarAutoRenew: true },
			{ checkedAt: 'not-a-date' },
			{ paidThrough: '2026-12-20T05:00:00.000+00:00' },
			{ reactivationDeadline: null },
			{ reactivationDeadline: mismatch.checkedAt },
			{ status: 'active' },
			{ status: 'parked', reactivationDeadline: '2026-12-01T00:00:00.000Z' },
			{ registrarExpiresAt: mismatch.registrarExpiresAt },
			{ billing: 'pending' },
			{ reason: 'manual_payment' }
		]) {
			net.mockResolvedValueOnce(Response.json({ ...valid, ...wrong }));
			expect((await run(review, reviewArgs)).error).toBe('cubicube_invalid_renewal_review');
		}
		net.mockImplementationOnce(async () => {
			vi.mocked(auth.resolveCubiBearerToken).mockReturnValue({
				token: 'different-session',
				status: { configured: true, source: 'keyring' }
			});
			return Response.json(mismatch);
		});
		expect((await run(review, reviewArgs)).error).toBe('cubicube_account_changed');
	});

	it('does not refresh, fall back to cookies, or relay upstream renewal errors', async () => {
		vi.mocked(auth.resolveCubiRefreshToken).mockReturnValue('fixture-refresh');
		net.mockResolvedValue(Response.json({ error: 'private-placeholder' }, { status: 401 }));
		const result = await run(review, reviewArgs);
		expect(result.ok).toBe(false);
		expect(result.error).toBe('cubicube_401_renewal_review_unavailable');
		expect(JSON.stringify(result)).not.toContain('private-placeholder');
		expect(net).toHaveBeenCalledTimes(1);
	});

	it('reads the owned Connect registration once and exposes only the selected fields', async () => {
		getAgentOsHub().setMode('observe');
		net.mockResolvedValueOnce(Response.json({ ...registration, extra: 'omit', ownerEmail: email }));
		const result = await run(connect, connectArgs);
		expect(result.ok).toBe(true);
		expect(result.data).toEqual(registration);
		expect(net).toHaveBeenCalledTimes(1);
		expect(net).toHaveBeenCalledWith(
			`${workspace}/connect-registration`,
			expect.objectContaining({
				method: 'GET',
				credentials: 'omit',
				cache: 'no-store',
				redirect: 'error',
				headers: { accept: 'application/json', authorization: 'Bearer fixture-operator' }
			})
		);
		expect(getAgentOsHub().listPendingApprovals()).toEqual([]);
	});

	it('distinguishes a missing registration from a known mismatch and preserves authentication time', async () => {
		const absent = {
			...registration,
			registered: false,
			domainMatches: null,
			callbackMatches: null,
			registeredAt: null,
			rotatedAt: null
		};
		const mismatch = { ...registration, callbackMatches: false, authenticatedAt: '2026-12-19T01:00:00Z' };
		const dev = 'https://dev.cubicube.com';
		net.mockResolvedValueOnce(Response.json(absent)).mockResolvedValueOnce(Response.json(mismatch));
		expect((await run(connect, { controlPlaneUrl: dev, domainId })).data).toEqual(absent);
		expect(net.mock.calls[0][0]).toBe(`${dev}/api/v1/workspace/${domainId}/connect-registration`);
		expect((await run(connect, connectArgs)).data).toEqual(mismatch);
		expect(net).toHaveBeenCalledTimes(2);
	});

	it('rejects invalid Connect targets and requires an authenticated owner session', async () => {
		for (const args of [
			{ domainId },
			{ controlPlaneUrl: origin },
			{ ...connectArgs, domainId: '../site' },
			{ ...connectArgs, controlPlaneUrl: 'https://creator.example.test' },
			{ ...connectArgs, agentToken: 'untrusted' },
			{ ...connectArgs, repair: true }
		])
			expect((await run(connect, args)).blockedBy).toBe('validation_error');
		vi.mocked(auth.resolveCubiBearerToken).mockReturnValue({
			token: null,
			status: { configured: false, source: 'none' }
		});
		expect((await run(connect, connectArgs)).error).toBe('cubicube_sign_in_required');
		expect(net).not.toHaveBeenCalled();
	});

	it('rejects partial, inconsistent and cross-domain Connect evidence', async () => {
		for (const invalid of [
			{ domainId: 'another-domain' },
			{ domainName: 'https://creator.example.test' },
			{ cubicubeId: null },
			{ deploymentId: '' },
			{ commitSha: 'dev' },
			{ registered: false },
			{ callbackMatches: null },
			{ domainMatches: null },
			{
				registered: false,
				callbackMatches: null,
				domainMatches: null,
				authenticatedAt: '2026-12-19T11:00:00Z'
			},
			{ callbackMatches: 1 },
			{ domainMatches: 'true' },
			{ registeredAt: 'yesterday' },
			{ rotatedAt: 123 },
			{ authenticatedAt: undefined }
		]) {
			net.mockResolvedValueOnce(Response.json({ ...registration, ...invalid }));
			expect((await run(connect, connectArgs)).error).toBe('cubicube_invalid_connect_registration');
		}
	});

	it('never retries Connect reads, falls back to cookies, or exposes backend error details', async () => {
		vi.mocked(auth.resolveCubiRefreshToken).mockReturnValue('fixture-refresh');
		net.mockResolvedValue(Response.json({ ok: false, error: 'private' }, { status: 401 }));
		expect((await run(connect, connectArgs)).error).toBe('cubicube_401_connect_registration_unavailable');
		expect(net).toHaveBeenCalledTimes(1);
		expect(net.mock.calls[0][0]).toBe(`${workspace}/connect-registration`);
		expect(new Headers(net.mock.calls[0][1]?.headers).has('cookie')).toBe(false);
	});

	it('uses the paginated owner inventory, checks account identity, and never contacts tenants', async () => {
		const row = {
			domainId,
			domainName: 'site.example.test',
			cubicubeId: listingId,
			coreCubiId: 'creator-v2',
			status: 'active'
		};
		const data = { ok: true, email, domains: [row], nextOffset: 100 };
		net
			.mockResolvedValueOnce(Response.json({ ...data, privateFields: 'omit' }))
			.mockResolvedValueOnce(Response.json({ ...data, email: 'different@example.test' }))
			.mockResolvedValueOnce(Response.json({ ...data, domains: [{}] }));
		expect((await run('cubicube_account_inventory', { offset: 50 })).data).toEqual({
			...data,
			source: 'inventory'
		});
		expect(net).toHaveBeenCalledWith(
			`${origin}/api/v1/workspace/inventory?offset=50`,
			expect.objectContaining({
				method: 'GET',
				redirect: 'error',
				headers: { accept: 'application/json', authorization: 'Bearer fixture-operator' }
			})
		);
		expect((await run('cubicube_account_inventory')).error).toBe('cubicube_account_changed');
		expect((await run('cubicube_account_inventory')).error).toBe('cubicube_invalid_inventory');
		expect(net).toHaveBeenCalledTimes(3);
	});

	it('uses legacy discovery only when selected and joins app and template by domain ID', async () => {
		const site = {
			id: listingId,
			domainId,
			domainName: 'site.example.test',
			status: 'active',
			cubiDescription: 'private copy'
		};
		const sites = Array.from({ length: 100 }, (_, i) => ({
			...site,
			domainId: `domain-${i}`,
			id: `cubicube-${i}`
		}));
		let userId = 'owner';
		net.mockImplementation(async (url) => {
			const path = String(url).slice(origin.length);
			if (path === '/api/creators/profile')
				return Response.json({ success: true, data: { creator: { local: { id: 'owner', email } } } });
			if (path === '/api/voice/cubicubes?limit=100&offset=100')
				return Response.json({ success: true, userId, cubicubes: sites });
			if (path === '/api/flow/owned-domains')
				return Response.json({
					success: true,
					domains: [
						{ id: domainId, hasCubiCube: true, existingCoreCubiId: 'creator-v2' },
						{ id: 'domain-0', hasCubiCube: false, existingCoreCubiId: 'unassigned' }
					]
				});
			throw new Error('unexpected endpoint');
		});
		const args = { source: 'creator_profile', offset: 100 };
		const result = await run('cubicube_account_inventory', args);
		expect(result.data).toMatchObject({
			source: 'creator_profile',
			email,
			nextOffset: 200,
			domains: expect.arrayContaining([
				expect.objectContaining({ domainId, cubicubeId: listingId, coreCubiId: 'creator-v2' })
			])
		});
		expect(JSON.stringify(result.data)).not.toMatch(/private copy|unassigned/);
		expect(net).toHaveBeenCalledTimes(3);
		userId = 'other';
		expect((await run('cubicube_account_inventory', args)).error).toBe('cubicube_invalid_inventory_page');
	});

	it('never falls back to cookies, other endpoints or customer-controlled errors', async () => {
		net.mockResolvedValueOnce(Response.json({ error: 'private user detail' }, { status: 401 }));
		const refused = await run('cubicube_account_inventory');
		expect(refused.ok).toBe(false);
		expect(JSON.stringify(refused)).not.toMatch(/private user detail|fixture-operator/);
		vi.mocked(auth.resolveCubiBearerToken).mockReturnValue({
			token: null,
			status: { source: 'none', configured: false }
		});
		expect((await run('cubicube_store_inbox', { domainId, listingId, kind: 'chat' })).error).toBe(
			'cubicube_sign_in_required'
		);
		expect(net).toHaveBeenCalledTimes(1);
	});

	it('separates account-level counts from listing messages and omits customer identities', async () => {
		const feedback = { id: 'fb', cubicubeId: listingId, status: 'new' };
		const submission = { id: 's', cubicubeId: listingId, status: 'pending', submissionType: 'store_listing' };
		const accountChat = { allowRequests: true, canReceiveRequests: true, unreadCount: 5, requestCount: 1 };
		net.mockImplementation(async (url) => {
			switch (new URL(String(url)).pathname) {
				case '/api/developer/cubi/feedback':
					return Response.json({
						success: true,
						feedback: [{ ...feedback, senderEmail: 'private@example.test', message: 'private' }]
					});
				case '/api/developer/cubi/submissions':
					return Response.json({
						success: true,
						submissions: [
							{ ...submission, reviewNotes: 'private' },
							{ ...submission, submissionType: 'other' }
						]
					});
				case '/api/member-chat':
					return Response.json({ ...accountChat, threads: [{ body: 'private' }] });
				default:
					throw new Error('unexpected endpoint');
			}
		});
		expect((await run('cubicube_store_summary')).data).toEqual({
			ok: true,
			accountChat,
			feedback: [feedback],
			submissions: [submission],
			possiblyTruncated: false
		});
	});

	it('rejects malformed targets, reply arguments and listing revisions before approval', async () => {
		for (const [name, args] of [
			['cubicube_account_inventory', { offset: -1 }],
			['cubicube_account_inventory', { offset: 1_000_000_000 }],
			['cubicube_get_evolvable', { domainId, controlPlaneUrl: 'https://tenant.cubicube.com' }],
			['cubicube_get_evolvable', { domainId: '../other' }],
			['cubicube_submit_evolvable', { ...listing, expectedRevision: 'bad' }],
			['cubicube_submit_evolvable', { ...listing, title: 'New\nline' }],
			['cubicube_submit_evolvable', { ...listing, priceUsdCents: 2000 }],
			['cubicube_submit_evolvable', { ...listing, showPromptHistory: true }],
			['cubicube_store_request', { ...decision, action: 'block' }],
			['cubicube_store_reply', { ...reply, clientId: 'short' }],
			['cubicube_store_reply', { ...reply, body: ' '.repeat(100) }],
			['cubicube_store_reply', { ...reply, body: 'a'.repeat(2001) }],
			['cubicube_store_reply', { ...reply, body: 'Thanks\u202e' }],
			['cubicube_store_reply', { ...reply, action: 'accept' }]
		] as const)
			expect((await run(name, args)).blockedBy).toBe('validation_error');
		for (const args of [
			{ ...target, kind: 'feedback' },
			{ ...target, kind: 'chat', cursor: '1.abc' },
			{ domainId, listingId, kind: 'chat', before: 5 }
		])
			expect((await run('cubicube_store_inbox', args)).ok).toBe(false);
		expect(net).not.toHaveBeenCalled();
		expect(getAgentOsHub().listPendingApprovals()).toEqual([]);
	});

	it.each(writes)(
		'requires individual approval in autopilot for $name, even with a matching grant',
		async ({ name, args }) => {
			expect(getStudioAction(name)).toMatchObject({
				alwaysConfirm: true,
				riskLevel: 'high',
				mutates: true,
				authorityTier: 'operator_confirm'
			});
			expect(isIndividualConfirmationForced(name, args)).toBe(true);
			const hub = getAgentOsHub();
			const grant = hub.grantScopeDirect({
				label: 'Scope',
				summary: 'Scope',
				allowedActions: [name],
				target: { domainId },
				maxRiskLevel: 'high',
				includesHighRisk: true,
				source: 'mcp',
				agentId: caller.agentId
			});
			expect(
				(await executeStudioAction(name, args, { ...caller, approvalScopeId: grant.id })).blockedBy
			).toBe('approval_invalid');
			expect((await run(name, args)).blockedBy).toBe('approval_required');
			hub.setMode('observe');
			expect((await run(name, args)).blockedBy).toBe('observe_mode');
			expect(net).not.toHaveBeenCalled();
		}
	);

	it('discovers platform preparation in Agent OS and keeps it out of Observe', () => {
		const actions = listAllStudioActions();
		for (const prompt of ['Prepare a platform subdomain', 'Set up my fork destination']) {
			expect(selectScopedToolsForTurn(prompt, actions).some((tool) => tool.name === prepare)).toBe(true);
			expect(
				selectScopedToolsForTurn(prompt, actions, { mode: 'observe' }).some((tool) => tool.name === prepare)
			).toBe(false);
		}
	});

	it('discovers a failed fork retry outside the station, and only accepts specific pinned targets', async () => {
		const all = listAllStudioActions();
		for (const prompt of ['Retry my fork', 'Check the failed fork']) {
			expect(selectScopedToolsForTurn(prompt, all).some((tool) => tool.name === retry)).toBe(true);
			expect(
				selectScopedToolsForTurn(prompt, all, { mode: 'observe' }).some((tool) => tool.name === retry)
			).toBe(false);
		}
		for (const change of [
			...Object.keys(retryArgs).map((key) => ({ [key]: undefined })),
			{ controlPlaneUrl: 'https://subscriber.cubicube.com' },
			{ deploymentId: 'dep_ws_preview' },
			{ domainId: '../another' },
			{ domainName: 'https://my.cubicube.com' },
			{ sourceDomainId: domainId },
			{ expectedCommitSha: 'prod' },
			{ cubicubeId: listingId },
			{ clientOperationId: 'bad-id' },
			{ expectedRetryCount: 3 },
			{ expectedRetryCount: -1 },
			{ expectedRetryCount: 1.5 },
			{ force: true },
			{ replace_confirmed: true },
			{ agentToken: 'untrusted' }
		])
			expect((await run(retry, { ...retryArgs, ...change })).blockedBy).toBe('validation_error');
		expect(getAgentOsHub().listPendingApprovals()).toEqual([]);
		expect(net).not.toHaveBeenCalled();
	});

	it('preflights an existing fork without issuing a POST or prompting', async () => {
		mockFailedFork();
		const result = await run('cubicube_check_evolvable_fork_retry', retryArgs);
		expect(result.ok).toBe(true);
		expect(result.data).toMatchObject({ eligible: true, expectedRetryCount: 0 });
		expect(net.mock.calls.length).toBeGreaterThan(0);
		expect(net.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
		expect(getAgentOsHub().listPendingApprovals()).toEqual([]);
	});

	it('requeues only the same failed job on one Co-Drive approval, with no replacement or credentials in the payload', async () => {
		mockFailedFork();
		const hub = getAgentOsHub();
		hub.setMode('codrive');
		const init = async () =>
			(await rpc('initialize', { protocolVersion: '2025-06-18' })).headers.get('mcp-session-id')!;
		const call = async (session: string, args: object) =>
			(await rpc('tools/call', { name: retry, arguments: args }, session)).json();
		const session = await init();
		expect(await call(session, retryArgs)).toMatchObject({
			result: { structuredContent: { blockedBy: 'approval_required' } }
		});
		const prompt = hub.listPendingApprovals()[0];
		expect(prompt.argsPreview).toMatchObject(retryArgs);
		expect(canOfferApprovalBundle(prompt)).toBe(false);
		hub.decideApproval(prompt.id, 'approved');
		const approved = { ...retryArgs, _approvalPromptId: prompt.id };
		const invalid = { result: { structuredContent: { blockedBy: 'approval_invalid' } } };
		expect(await call(await init(), approved)).toMatchObject(invalid);
		for (const change of [
			{ controlPlaneUrl: 'https://dev.cubicube.com' },
			{ sourceDomainId: 'other' },
			{ listingId: 'other' },
			{ domainName: 'other.example.test' },
			{ domainId: 'other' },
			{ cubicubeId: 'other' },
			{ deploymentId: 'deploy-55552222-ffff-4aaa-bbbb-cccccccccccd' },
			{ expectedRetryCount: 1 },
			{ expectedCommitSha: 'a'.repeat(40) },
			{ clientOperationId: fork.clientOperationId }
		])
			expect(await call(session, { ...approved, ...change })).toMatchObject(invalid);
		expect(net).not.toHaveBeenCalled();
		expect((await call(session, approved)).result.structuredContent.data).toEqual({
			ok: true,
			deploymentId: retryArgs.deploymentId,
			domainId,
			domainName: retryArgs.domainName,
			listingId,
			cubicubeId: retryArgs.cubicubeId,
			approvedCommitSha: retryArgs.expectedCommitSha,
			sameOwner: true,
			retryCount: 1,
			retriesRemaining: 2
		});
		expect(await call(session, approved)).toMatchObject(invalid);
		expect(net).toHaveBeenCalledTimes(6);
		for (const [url, options] of net.mock.calls) {
			expect(new URL(String(url)).origin).toBe(origin);
			const headers = new Headers(options?.headers);
			expect(headers.get('authorization')).toBe('Bearer fixture-operator');
			expect(headers.has('cookie')).toBe(false);
			expect(options?.redirect).toBe('error');
		}
		const posts = net.mock.calls.filter(([, init]) => init?.method === 'POST');
		expect(posts).toHaveLength(1);
		expect(posts[0][0]).toBe(retryPath);
		expect(JSON.parse(String(posts[0][1]?.body))).toEqual({
			client_operation_id: retryArgs.clientOperationId
		});
	});

	it('stops before POST on any mismatch between the owner, reviewed listing, fork, workspace or latest failure', async () => {
		const changes: Array<(r: ReturnType<typeof failedForkRecords>) => void> = [
			(r) => (r.source.domainId = 'other'),
			(r) => (r.source.cubicubeId = 'other'),
			(r) => (r.source.commitSha = 'a'.repeat(40)),
			(r) => (r.source.latestSubmission.status = 'pending'),
			(r) => (r.source.listing.storeStatus = 'rejected'),
			(r) => (r.source.listing.approvedCommitSha = 'b'.repeat(40)),
			(r) => (r.source.listing.priceUsdCents = 100),
			(r) => (r.source.listing.commerceStatus = 'suspended'),
			(r) => (r.source.listing.visibility = 'private'),
			(r) => (r.target.lineage.coreCubiId = 'other'),
			(r) => (r.target.lineage.cubicubeId = 'other'),
			(r) => (r.target.lineage.templateRepoRef = 'prod'),
			(r) => (r.target.lineage.baseCommitSha = 'c'.repeat(40)),
			(r) => (r.target.domainName = 'other.example.test'),
			(r) => r.target.recentReleases.push({}),
			(r) => r.target.recentPreviews.push({}),
			(r) => (r.target.workerUrl = 'https://previous.example.test'),
			(r) => (r.base.parentCubicubeId = 'other'),
			(r) => (r.base.branchName = 'prod'),
			(r) => (r.owned.id = 'other'),
			(r) => (r.owned.deploymentCount = 2),
			(r) => (r.owned.lastDeployment.id = 'other'),
			(r) => (r.job.deployment_id = 'other'),
			(r) => (r.job.domain = 'other.example.test'),
			(r) => (r.job.branch_name = 'prod'),
			(r) => (r.job.status = 'completed'),
			(r) => (r.job.deployment_status = 'in_progress'),
			(r) => (r.job.retry_count = 1),
			(r) => (r.job.error_code = 'INSUFFICIENT_BUILD_CREDITS')
		];
		for (const change of changes) {
			mockFailedFork(change);
			const result = await run(retry, retryArgs, await approve(retry, retryArgs));
			expect(result.ok).toBe(false);
			expect(result.data).toBeUndefined();
		}
		expect(net.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
	});

	it('never replays a retry after a lost connection, authorization error or mismatched receipt', async () => {
		vi.mocked(auth.resolveCubiRefreshToken).mockReturnValue('fixture-refresh');
		const receipt = {
			success: true,
			deploymentId: retryArgs.deploymentId,
			retryCount: 1,
			retriesRemaining: 2
		};
		for (const response of [
			() => {
				throw new Error('connection lost');
			},
			() => Response.json({ error: 'private details' }, { status: 401 }),
			() => Response.json({ ...receipt, deploymentId: 'other' }),
			() => Response.json({ ...receipt, retryCount: 2 }),
			() => Response.json({ ...receipt, retriesRemaining: 1 }),
			() => Response.json({ ...receipt, success: false })
		]) {
			net.mockClear();
			mockFailedFork((r) => (r.response = response));
			const approval = await approve(retry, retryArgs);
			expect((await run(retry, retryArgs, approval)).error).toBe('cubicube_check_fork_deployment_status');
			expect((await run(retry, retryArgs, approval)).blockedBy).toBe('approval_invalid');
			expect(net).toHaveBeenCalledTimes(6);
			expect(net.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
		}
	});

	it.each([
		{ ...destination, alreadyExists: false, suffix: 'cubicube.com' },
		{
			controlPlaneUrl: 'https://dev.cubicube.com',
			domainName: 'studio-fork.cubicubes.ai',
			alreadyExists: true,
			suffix: 'cubicubes.ai'
		}
	])(
		'prepares only the approved hostname on $controlPlaneUrl',
		async ({ domainName, controlPlaneUrl, alreadyExists, suffix }) => {
			const args = { domainName, controlPlaneUrl };
			net.mockResolvedValueOnce(
				Response.json({
					success: true,
					subdomainId: domainId,
					domainName,
					...(alreadyExists && { alreadyExists }),
					extra: 'omit'
				})
			);
			const approval = await approve(prepare, args);
			expect((await run(prepare, { ...args, domainName: `other.${suffix}` }, approval)).blockedBy).toBe(
				'approval_invalid'
			);
			expect((await run(prepare, args, approval)).data).toEqual({
				ok: true,
				...args,
				domainId,
				alreadyExists
			});
			expect((await run(prepare, args, approval)).blockedBy).toBe('approval_invalid');
			expect(net).toHaveBeenCalledTimes(1);
			const [url, init] = net.mock.calls[0];
			expect(url).toBe(`${controlPlaneUrl}/api/subdomains/prepare-platform`);
			expect(init).toMatchObject({
				method: 'POST',
				redirect: 'error',
				headers: { authorization: 'Bearer fixture-operator' }
			});
			expect(JSON.parse(String(init?.body))).toEqual({
				subdomainName: 'studio-fork',
				platformDomain: suffix
			});
		}
	);

	it('rejects changed, nested and cross-environment destinations before any request', async () => {
		for (const input of [
			{ controlPlaneUrl: 'https://dev.cubicube.com' },
			{ controlPlaneUrl: 'https://other.cubicube.com' },
			{ domainName: 'studio-fork.cubicubes.ai' },
			{ domainName: 'studio--fork.cubicube.com' },
			{ domainName: 'nested.fork.cubicube.com' },
			{ domainName: 'example.test' },
			{ domainName: 'https://studio-fork.cubicube.com' },
			{ replaceConfirmed: true }
		])
			expect((await run(prepare, { ...destination, ...input })).blockedBy).toBe('validation_error');
		expect(net).not.toHaveBeenCalled();
		expect(getAgentOsHub().listPendingApprovals()).toEqual([]);
	});

	it('verifies the prepared target and never retries with cookies', async () => {
		net
			.mockResolvedValueOnce(
				Response.json({ success: true, subdomainId: domainId, domainName: 'other.cubicube.com' })
			)
			.mockResolvedValueOnce(Response.json({ success: false }, { status: 401 }));
		for (const error of ['cubicube_verify_platform_subdomain_before_retry', 'cubicube_401_unavailable']) {
			expect((await run(prepare, destination, await approve(prepare, destination))).error).toBe(error);
		}
		expect(net).toHaveBeenCalledTimes(2);
	});

	it.each([false, true])(
		'pins the reviewed public source on a new destination with sameOwner=%s',
		async (sameOwner) => {
			const info = { ok: true, ...selection, domainId, sameOwner, approvedCommitSha: fork.expectedCommitSha };
			const receipt = {
				...info,
				deploymentId: 'dep-1',
				cubicubeId: 'fork-1',
				queued: true,
				maintenanceDeferred: false
			};
			net
				.mockResolvedValueOnce(Response.json({ ...info, title: 'Test', hidden: 'secret' }))
				.mockResolvedValueOnce(Response.json(receipt));
			const readback = await run('cubicube_preview_evolvable_fork', selection);
			expect(readback.data).toEqual({ ...info, title: 'Test' });
			const action = 'cubicube_fork_evolvable';
			const inputs = { ...fork, expectedSameOwner: sameOwner };
			const approval = await approve(action, inputs);
			expect((await run(action, inputs, approval)).data).toEqual(receipt);
			expect(net.mock.calls.map(([url]) => url)).toEqual([
				`${origin}/api/v1/workspace/fork?listingId=${listingId}&domainName=${selection.domainName}`,
				`${origin}/api/v1/workspace/fork`
			]);
			expect(JSON.parse(String(net.mock.calls[1][1]?.body))).toEqual(inputs);
			expect((await run(action, inputs, approval)).ok).toBe(false);
			expect(net).toHaveBeenCalledTimes(2);
		}
	);

	it('rejects replacement, unpinned, malformed or ambiguous fork actions', async () => {
		const name = 'cubicube_fork_evolvable';
		for (const bad of [
			{ replaceConfirmed: true },
			{ domainName: 'https://site.example' },
			{ expectedCommitSha: 'main' },
			{ expectedSameOwner: undefined },
			{ clientOperationId: '1234' },
			{ priceUsdCents: 1 },
			{ agentToken: 'untrusted' }
		]) {
			expect((await run(name, { ...fork, ...bad })).blockedBy).toBe('validation_error');
		}
		expect(net).not.toHaveBeenCalled();
		const info = {
			ok: true,
			...selection,
			domainId,
			approvedCommitSha: fork.expectedCommitSha,
			sameOwner: true
		};
		net.mockResolvedValueOnce(Response.json({ ...info, title: 'Example', domainName: 'different.example' }));
		expect((await run('cubicube_preview_evolvable_fork', selection)).error).toBe(
			'cubicube_invalid_fork_selection'
		);
		for (const change of [
			{ approvedCommitSha: 'b'.repeat(40) },
			{ sameOwner: false },
			{ cubicubeId: listingId },
			{ maintenanceDeferred: true }
		]) {
			net.mockResolvedValueOnce(
				Response.json({
					...info,
					queued: true,
					maintenanceDeferred: false,
					cubicubeId: 'new-cubi',
					deploymentId: 'dep-1',
					...change
				})
			);
			expect((await run(name, fork, await approve(name, fork))).error).toBe(
				'cubicube_verify_fork_before_retry'
			);
		}
	});

	it('checks the listing domain, pins revision and sends only a free public submission for review', async () => {
		const name = 'cubicube_submit_evolvable';
		const info = { ok: true, domainId, cubicubeId: listingId, revision, blockers: [] };
		const pending = {
			ok: true,
			domainId,
			cubicubeId: listingId,
			status: 'pending',
			submissionId: 'sub-1',
			commitSha: 'b'.repeat(40)
		};
		net
			.mockResolvedValueOnce(Response.json({ ...info, domainId: 'other' }))
			.mockResolvedValueOnce(Response.json(info))
			.mockResolvedValueOnce(Response.json(pending, { status: 201 }))
			.mockResolvedValueOnce(Response.json({ ok: false, code: 'STALE_STARTER' }, { status: 409 }));
		expect((await run('cubicube_get_evolvable', { domainId })).error).toBe('cubicube_invalid_listing');
		expect((await run('cubicube_get_evolvable', { domainId })).data).toMatchObject(info);
		const id = await approve(name, listing);
		expect((await run(name, { ...listing, expectedRevision: 'c'.repeat(64) }, id)).blockedBy).toBe(
			'approval_invalid'
		);
		expect((await run(name, listing, id)).data).toMatchObject(pending);
		const [url, init] = net.mock.calls[2];
		expect(url).toBe(`${workspace}/evolvable`);
		expect(init?.method).toBe('POST');
		expect(JSON.parse(String(init?.body))).toEqual({
			expectedRevision: revision,
			title: listing.title,
			description: listing.description,
			category: listing.category,
			visibility: 'public',
			isEvolvable: true,
			showPromptHistory: false
		});
		expect((await run(name, listing, await approve(name, listing))).error).toBe('cubicube_409_STALE_STARTER');
		expect(net).toHaveBeenCalledTimes(4);
	});

	it('rejects missing publication pins, invalid targets and supplied authority before approval', async () => {
		for (const field of Object.keys(publication)) {
			expect((await run(publish, { ...publication, [field]: undefined })).blockedBy).toBe('validation_error');
		}
		for (const change of [
			{ controlPlaneUrl: 'https://cubicube.com.invalid' },
			{ domainId: '../admin' },
			{ listingId: 'bad id' },
			{ submissionId: '' },
			{ expectedRevision: 'a'.repeat(63) },
			{ expectedCommitSha: 'g'.repeat(40) },
			{ expectedCommitSha: 'a'.repeat(39) },
			{ policy: 'other' },
			{ reviewerId: 'admin' },
			{ agentToken: 'untrusted' },
			{ priceUsdCents: 0 }
		]) {
			expect((await run(publish, { ...publication, ...change })).blockedBy).toBe('validation_error');
		}
		expect(getAgentOsHub().listPendingApprovals()).toEqual([]);
		expect(net).not.toHaveBeenCalled();
	});

	it('binds one Co-Drive publication to the MCP session, exact submission and commit', async () => {
		const hub = getAgentOsHub();
		hub.setMode('codrive');
		const init = async () =>
			(await rpc('initialize', { protocolVersion: '2025-06-18' })).headers.get('mcp-session-id')!;
		const session = await init();
		const call = async (sessionId: string, args: object) =>
			(await rpc('tools/call', { name: publish, arguments: args }, sessionId)).json();
		expect(await call(session, publication)).toMatchObject({
			result: { structuredContent: { blockedBy: 'approval_required' } }
		});
		const prompt = hub.listPendingApprovals()[0];
		expect(prompt.argsPreview).toMatchObject(publication);
		expect(canOfferApprovalBundle(prompt)).toBe(false);
		hub.decideApproval(prompt.id, 'approved');
		const confirmed = { ...publication, _approvalPromptId: prompt.id };
		const invalid = { result: { structuredContent: { blockedBy: 'approval_invalid' } } };
		expect(await call(await init(), confirmed)).toMatchObject(invalid);
		for (const change of [
			{ controlPlaneUrl: 'https://dev.cubicube.com' },
			{ domainId: 'other-domain' },
			{ listingId: 'other-listing' },
			{ submissionId: 'other-submission' },
			{ expectedRevision: 'd'.repeat(64) },
			{ expectedCommitSha: 'e'.repeat(40) }
		]) {
			expect(await call(session, { ...confirmed, ...change })).toMatchObject(invalid);
		}
		expect(net).not.toHaveBeenCalled();
		net.mockResolvedValueOnce(Response.json(published));
		expect(await call(session, confirmed)).toMatchObject({
			result: { isError: false, structuredContent: { data: published } }
		});
		expect(await call(session, confirmed)).toMatchObject(invalid);
		expect(net).toHaveBeenCalledTimes(1);
		const [url, options] = net.mock.calls[0];
		expect(url).toBe(`${workspace}/evolvable/publish`);
		expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
		const headers = new Headers(options?.headers);
		expect(headers.get('authorization')).toBe('Bearer fixture-operator');
		expect(headers.has('cookie')).toBe(false);
		expect(JSON.parse(String(options?.body))).toEqual({
			listingId,
			submissionId: publication.submissionId,
			expectedRevision: revision,
			expectedCommitSha: publication.expectedCommitSha,
			policy: publication.policy
		});
	});

	it('rejects incomplete, mismatched and ambiguous publication receipts without replay', async () => {
		const mismatches = [
			{ ok: false },
			{ domainId: 'other' },
			{ cubicubeId: 'other' },
			{ submissionId: 'other' },
			{ approvedCommitSha: 'b'.repeat(40) },
			{ status: 'pending' },
			{ policy: 'other' },
			{ hidden: 'unexpected detail' },
			...Object.keys(published).map((key) => ({ [key]: undefined }))
		];
		for (const mismatch of mismatches) {
			net.mockResolvedValueOnce(Response.json({ ...published, ...mismatch }));
			const result = await run(publish, publication, await approve(publish, publication));
			expect(result.ok).toBe(false);
			expect(result.data).toBeUndefined();
			expect(JSON.stringify(result)).not.toContain('unexpected detail');
		}
		expect(net).toHaveBeenCalledTimes(mismatches.length);
	});

	it('never refreshes or resends a publication after a refusal, stale revision or lost response', async () => {
		vi.mocked(auth.resolveCubiRefreshToken).mockReturnValue('fixture-refresh');
		net
			.mockResolvedValueOnce(Response.json({ code: 'UNAUTHORIZED' }, { status: 401 }))
			.mockResolvedValueOnce(Response.json({ code: 'ADMIN_REQUIRED' }, { status: 403 }))
			.mockResolvedValueOnce(Response.json({ code: 'STALE_STARTER' }, { status: 409 }))
			.mockRejectedValueOnce(new Error('connection lost'));
		for (const error of [
			'cubicube_401_UNAUTHORIZED',
			'cubicube_403_ADMIN_REQUIRED',
			'cubicube_409_STALE_STARTER',
			'cubicube_0_unavailable'
		]) {
			const confirmation = await approve(publish, publication);
			expect((await run(publish, publication, confirmation)).error).toBe(error);
			expect((await run(publish, publication, confirmation)).blockedBy).toBe('approval_invalid');
		}
		expect(net.mock.calls.map(([url]) => url)).toEqual(Array(4).fill(`${workspace}/evolvable/publish`));
	});

	it('passes the listing cursor, chat history bound and decision to the matching endpoint', async () => {
		const thread = { id: target.id, listingId, status: 'accepted', canSend: true };
		net
			.mockResolvedValueOnce(Response.json({ ok: true, items: [], nextCursor: null }))
			.mockResolvedValueOnce(Response.json({ ok: true, thread, messages: [], hasMore: false }))
			.mockResolvedValueOnce(Response.json({ ok: true }));
		expect(
			(await run('cubicube_store_inbox', { domainId, listingId, kind: 'feedback', cursor: '21.fb' })).ok
		).toBe(true);
		expect((await run('cubicube_store_inbox', { ...target, kind: 'chat', before: 4 })).ok).toBe(true);
		const name = 'cubicube_store_request';
		expect((await run(name, decision, await approve(name, decision))).ok).toBe(true);
		expect(net.mock.calls.map(([url]) => url)).toEqual([
			`${inbox}?listingId=${listingId}&kind=feedback&cursor=21.fb`,
			`${inbox}?listingId=${listingId}&kind=chat&id=${target.id}&before=4`,
			inbox
		]);
		expect(JSON.parse(String(net.mock.calls[2][1]?.body))).toEqual({
			listingId,
			id: target.id,
			action: 'accept'
		});
	});

	it('refuses chat results for another listing or thread', async () => {
		const other = { id: 'other', listingId: 'other-listing' };
		net
			.mockResolvedValueOnce(Response.json({ ok: true, items: [other] }))
			.mockResolvedValueOnce(Response.json({ ok: true, thread: { ...other, listingId }, messages: [] }))
			.mockResolvedValueOnce(Response.json({ ok: true, thread: { ...other, id: target.id }, messages: [] }));
		const page = { domainId, listingId, kind: 'chat' };
		for (const input of [page, { ...page, id: target.id }, { ...page, id: target.id }]) {
			expect((await run('cubicube_store_inbox', input)).error).toBe('cubicube_invalid_inbox');
		}
	});

	it('binds a reply to its MCP session and exact arguments, consumes approval once and preserves the retry key', async () => {
		const name = 'cubicube_store_reply';
		const params = { name, arguments: reply };
		const init = async () =>
			(await rpc('initialize', { protocolVersion: '2025-06-18' })).headers.get('mcp-session-id')!;
		const session = await init();
		const call = async (sessionId: string, args: object) =>
			(await rpc('tools/call', { name, arguments: args }, sessionId)).json();
		expect(await (await rpc('tools/call', params)).json()).toMatchObject({
			error: { data: { code: 'mcp_session_required' } }
		});
		expect(await call(session, reply)).toMatchObject({
			result: { isError: true, structuredContent: { blockedBy: 'approval_required' } }
		});
		const hub = getAgentOsHub();
		const id = hub.listPendingApprovals()[0].id;
		hub.decideApproval(id, 'approved');
		const approved = { ...reply, _approvalPromptId: id };
		const invalid = { result: { structuredContent: { blockedBy: 'approval_invalid' } } };
		expect(await call(await init(), approved)).toMatchObject(invalid);
		expect(await call(session, { ...approved, body: 'Changed' })).toMatchObject(invalid);
		expect(net).not.toHaveBeenCalled();
		net.mockRejectedValueOnce(new Error('connection lost'));
		expect(await call(session, approved)).toMatchObject({ result: { isError: true } });
		expect(await call(session, approved)).toMatchObject(invalid);
		expect(net).toHaveBeenCalledTimes(1);
		await call(session, reply);
		const fresh = hub.listPendingApprovals()[0].id;
		hub.decideApproval(fresh, 'approved');
		net.mockResolvedValueOnce(
			Response.json({
				ok: true,
				message: { id: 2, mine: true, body: reply.body, createdAt: '2026-01-01T00:00:00Z' }
			})
		);
		expect(await call(session, { ...reply, _approvalPromptId: fresh })).toMatchObject({
			result: { isError: false }
		});
		expect(net).toHaveBeenCalledTimes(2);
		const starts = hub.getEventsSince(0).filter((event) => event.type === 'TOOL_CALL_START');
		expect(starts).toHaveLength(2);
		expect(JSON.stringify(starts)).not.toContain(reply.body);
		for (const [url, init] of net.mock.calls) {
			expect(url).toBe(inbox);
			expect(init?.method).toBe('POST');
			expect(JSON.parse(String(init?.body))).toEqual({
				listingId,
				id: reply.id,
				kind: 'chat',
				body: reply.body,
				clientId: reply.clientId,
				action: 'reply'
			});
		}
	});
});

it('keeps handoff collection bound to an individually approved Agent OS session', async () => {
	const requestId = crypto.randomUUID();
	const expires = Date.now() + 590000;
	const plane = { controlPlaneUrl: origin };
	const args = { ...plane, requestId };
	const request = 'cubicube_request_handoff';
	const receive = 'cubicube_receive_handoff';
	const report = 'cubicube_report_handoff';
	const waiting = { ok: true, requestId, expires, phase: 'waiting' };
	const card = await approve(request, plane);
	expect(net).not.toHaveBeenCalled();
	net.mockResolvedValueOnce(Response.json(waiting));
	const opened = await run(request, plane, card);
	expect(opened.data).toMatchObject({ ...waiting, matchCode: requestId.slice(-8).toUpperCase() });
	const collect = await approve(receive, args);
	const foreign = await executeStudioAction(receive, args, {
		...caller,
		agentId: 'other-session',
		approvalPromptId: collect
	});
	expect(foreign.ok).toBe(false);
	expect(net).toHaveBeenCalledTimes(1);
	const brief = 'An owner-approved disposable brief';
	net.mockResolvedValueOnce(Response.json({
		...waiting,
		schema: 'cubicube.workspace-handoff/v1',
		phase: 'delivered',
		purpose: 'core',
		site: null,
		context: null,
		brief,
		authority: 'planning_only',
		proposal: { tool: 'developer_list_apps', surface: 'developer' }
	}));
	const collected = await run(receive, args, await approve(receive, args));
	expect(collected.data).toMatchObject({ brief, requestId, authority: 'planning_only' });
	expect(JSON.stringify(collected.receipt)).not.toContain(brief);
	expect(JSON.stringify(collected.receipt)).not.toContain(caller.agentId);
	const decision = { ...args, decision: 'needs_review' };
	net.mockResolvedValueOnce(Response.json({ ok: true }));
	expect((await run(report, decision, await approve(report, decision))).data).toEqual({
		ok: true, outcome: 'needs_review'
	});
	expect(net).toHaveBeenCalledTimes(3);
	for (const [url, init] of net.mock.calls) {
		expect(url).toBe(origin + '/api/v1/workspace/handoffs');
		expect(new Headers(init?.headers).has('cookie')).toBe(false);
		expect(init?.body).not.toContain(brief);
	}
});

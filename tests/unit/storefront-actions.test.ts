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
const read = [
	'cubicube_account_inventory',
	'cubicube_get_evolvable',
	'cubicube_store_inbox',
	'cubicube_store_summary'
];
const writes = [
	{ name: 'cubicube_submit_evolvable', args: listing },
	{ name: 'cubicube_store_request', args: decision },
	{ name: 'cubicube_store_reply', args: reply }
];
const net = vi.fn<typeof fetch>();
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
			expect(tool.inputSchema.required ?? []).not.toContain('controlPlaneUrl');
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
		for (const prompt of ['Check my Evolvables', 'Check my Evolveables', 'Check my storefront']) {
			const available = selectScopedToolsForTurn(prompt, all, { station: 'editor', mode: 'observe' }).map(
				(t) => t.name
			);
			expect(available).toEqual(expect.arrayContaining(read));
			expect(available).not.toContain('cubicube_store_reply');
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

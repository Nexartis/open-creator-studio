// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { CUBICUBE_MANAGER_MANIFEST } from '@open-creator-studio/addon-cubicube-manager';
import { isAllowedPluginDomain } from '@open-creator-studio/plugin-sdk';
import { executeStudioAction, listMcpToolDefinitions } from '$lib/server/agent-os/studio-actions';
import { isTrustedCubiTokenOrigin } from '$lib/server/creator-cubi-client';
import {
	syncCreateInvite,
	syncCreateRoom,
	syncGetIceStatus,
	syncListContacts,
	validateSyncRoomId
} from '$lib/server/actions/sync-actions';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';

const savedEnv: Record<string, string | undefined> = {};

function setTempEnv(key: string, value: string | undefined): void {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	resetStudioStoreSingleton();
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
		delete savedEnv[k];
	}
});

describe('CubiSync Wave 3C: allowedDomains & studio_sync_* MCP tools', () => {
	it('includes cubisync.link in addon-cubicube-manager allowedDomains, excludes retired helixpods hosts, and keeps wildcard/gateway JWT isolation', () => {
		const pluginJson = JSON.parse(
			readFileSync(resolve(process.cwd(), 'packages/addon-cubicube-manager/plugin.json'), 'utf8')
		) as { allowedDomains: string[] };

		for (const domain of ['cubisync.link', '*.cubisync.link']) {
			expect(pluginJson.allowedDomains).toContain(domain);
			expect(CUBICUBE_MANAGER_MANIFEST.allowedDomains).toContain(domain);
		}

		for (const retiredDomain of ['kraken.helixpods.ai', 'kraken-dev.helixpods.ai']) {
			expect(pluginJson.allowedDomains).not.toContain(retiredDomain);
			expect(CUBICUBE_MANAGER_MANIFEST.allowedDomains).not.toContain(retiredDomain);
			expect(isAllowedPluginDomain(`https://${retiredDomain}`, pluginJson.allowedDomains)).toBe(false);
		}

		expect(isAllowedPluginDomain('https://gateway.cubisync.link', pluginJson.allowedDomains)).toBe(true);
		expect(isAllowedPluginDomain('https://gateway-dev.cubisync.link', pluginJson.allowedDomains)).toBe(true);
		expect(isTrustedCubiTokenOrigin('https://cubisync.link')).toBe(true);
		expect(isTrustedCubiTokenOrigin('https://www.cubisync.link')).toBe(true);
		expect(isTrustedCubiTokenOrigin('https://tenant.cubisync.link')).toBe(false);
		expect(isTrustedCubiTokenOrigin('https://gateway.cubisync.link')).toBe(false);
		expect(isTrustedCubiTokenOrigin('https://gateway-dev.cubisync.link')).toBe(false);
		expect(isTrustedCubiTokenOrigin('https://evil--preview.cubisync.link')).toBe(false);
		expect(isTrustedCubiTokenOrigin('https://kraken.helixpods.ai')).toBe(false);
		expect(isTrustedCubiTokenOrigin('https://kraken-dev.helixpods.ai')).toBe(false);
	});

	it('registers all 4 studio_sync_* MCP tools and keeps addon-cubicube-manager mcpTools parity', () => {
		const names = listMcpToolDefinitions().map((t) => t.name);
		expect(names).toContain('studio_sync_list_contacts');
		expect(names).toContain('studio_sync_create_room');
		expect(names).toContain('studio_sync_create_invite');
		expect(names).toContain('studio_sync_get_ice_status');

		const pluginJson = JSON.parse(
			readFileSync(resolve(process.cwd(), 'packages/addon-cubicube-manager/plugin.json'), 'utf8')
		) as { contributes: { mcpTools: string[] } };
		expect(pluginJson.contributes.mcpTools).toEqual(CUBICUBE_MANAGER_MANIFEST.contributes?.mcpTools);
		for (const toolName of [
			'cubicube_list_dns_records',
			'cubicube_create_dns_record',
			'cubicube_delete_dns_record',
			'cubicube_list_subdomains',
			'cubicube_prepare_subdomain',
			'cubicube_enable_www',
			'cubicube_preview_domain_purchase'
		]) {
			expect(pluginJson.contributes.mcpTools).toContain(toolName);
		}
	});

	it('fails closed cleanly when Creator Cubi credentials or safe base URL are absent', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', undefined);
		setTempEnv('CUBI_REFRESH_TOKEN', undefined);
		setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', undefined);
		setTempEnv('PUBLIC_CUBI_SITE_URL', undefined);

		const spyFetch = vi.fn();
		vi.stubGlobal('fetch', spyFetch);

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);

		const contactsRes = await executeStudioAction(
			'studio_sync_list_contacts',
			{ siteUrl: 'https://creatorcubi.link' },
			{ hub, consent }
		);
		expect(contactsRes.ok).toBe(false);
		expect(contactsRes.error).toMatch(/missing_cubi_credentials/);

		const iceRes = await executeStudioAction('studio_sync_get_ice_status', {}, { hub, consent });
		expect(iceRes.ok).toBe(false);
		expect(iceRes.error).toMatch(/missing_cubi_credentials/);

		// Even with a bearer token present, unsafe/unpaired origins and empty URLs fail closed before fetch
		setTempEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-test-token-123456');

		await expect(syncListContacts({ siteUrl: '' })).rejects.toThrow(/missing_cubi_base_url/);
		await expect(syncListContacts({ siteUrl: 'https://unpaired.example.com' })).rejects.toThrow(
			/untrusted_cubi_origin/
		);
		await expect(syncListContacts({ siteUrl: 'http://169.254.169.254' })).rejects.toThrow(
			/invalid_cubi_base_url/
		);
		await expect(syncListContacts({ siteUrl: 'https://user:pass@creatorcubi.link' })).rejects.toThrow(
			/invalid_cubi_base_url/
		);
		expect(spyFetch).not.toHaveBeenCalled();
	});

	it('uses the configured Creator companion only for CubiSync and keeps explicit siteUrl first', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', 'sentinel-fixture-token-123456');
		setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', undefined);
		setTempEnv('PUBLIC_CUBI_SITE_URL', undefined);
		setTempEnv('OPEN_CREATOR_STUDIO_SYNC_ORIGIN', 'https://creatorcubi.link/');

		const store = getStudioStore();
		const projectOrigin = 'https://showrunner.example.test';
		store.createProject({
			title: 'Showrunner project fixture',
			cubiSiteUrl: projectOrigin
		});
		expect(store.getLatestProjectCubiUrl()).toBe(projectOrigin);
		const calls: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			calls.push(String(input));
			expect(init?.redirect).toBe('error');
			return Response.json({
				ok: true,
				contacts: [],
				room: { id: 'fixture' },
				invite: { id: 'fixture' }
			});
		};

		for (const result of [
			await syncGetIceStatus({ fetchImpl }),
			await syncListContacts({ fetchImpl }),
			await syncCreateRoom({ title: 'Fixture room' }, { fetchImpl }),
			await syncCreateInvite({ roomId: 'fixture' }, { fetchImpl })
		]) {
			expect(result.siteUrl).toBe('https://creatorcubi.link');
		}
		expect(calls).toEqual([
			'https://creatorcubi.link/api/cubisync/ice',
			'https://creatorcubi.link/api/workspace/sync/contacts',
			'https://creatorcubi.link/api/workspace/sync/rooms',
			'https://creatorcubi.link/api/workspace/sync/rooms/fixture/invites'
		]);
		expect(store.getLatestProjectCubiUrl()).toBe(projectOrigin);

		const missing = vi.fn<typeof fetch>(async () => Response.json({}, { status: 404 }));
		await expect(syncGetIceStatus({ fetchImpl: missing })).rejects.toThrow(/cubi_sync_http_404/);
		expect(missing).toHaveBeenCalledExactlyOnceWith(
			'https://creatorcubi.link/api/cubisync/ice',
			expect.objectContaining({ redirect: 'error' })
		);

		setTempEnv('OPEN_CREATOR_STUDIO_SYNC_ORIGIN', 'https://untrusted.example.test');
		await expect(
			syncGetIceStatus({ siteUrl: 'https://www.creatorcubi.link', fetchImpl })
		).resolves.toMatchObject({ siteUrl: 'https://www.creatorcubi.link' });
		expect(calls.at(-1)).toBe('https://www.creatorcubi.link/api/cubisync/ice');
	});

	it('rejects malformed or untrusted configured companions without fallback or bearer dispatch', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', 'sentinel-fixture-token-123456');
		setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', 'https://creatorcubi.link');
		const fetchImpl = vi.fn<typeof fetch>();

		for (const invalid of [
			'',
			'creatorcubi.link',
			'http://creatorcubi.link',
			'https://creatorcubi.link/path',
			'https://creatorcubi.link?query=1',
			'https://creatorcubi.link#secret',
			'https://user:secret@creatorcubi.link'
		]) {
			setTempEnv('OPEN_CREATOR_STUDIO_SYNC_ORIGIN', invalid);
			await expect(syncGetIceStatus({ fetchImpl })).rejects.toThrow(/invalid_cubi_sync_origin/);
		}
		setTempEnv('OPEN_CREATOR_STUDIO_SYNC_ORIGIN', 'https://127.0.0.1');
		await expect(syncGetIceStatus({ fetchImpl })).rejects.toThrow(/outbound_url_loopback_refused/);
		setTempEnv('OPEN_CREATOR_STUDIO_SYNC_ORIGIN', 'https://untrusted.example.test');
		expect(isTrustedCubiTokenOrigin('https://untrusted.example.test')).toBe(false);
		await expect(syncGetIceStatus({ fetchImpl })).rejects.toThrow(/untrusted_cubi_origin/);
		await expect(syncListContacts({ fetchImpl, token: 'explicit-test-bearer' })).rejects.toThrow(
			/untrusted_cubi_origin/
		);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('validates roomId strictly and rejects path traversal before making any HTTP calls', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-test-token-123456');
		const spyFetch = vi.fn();

		for (const badRoomId of ['../admin', 'room/sub', 'room?x=1', 'room#frag', 'a..b', ' ', '%2e%2e']) {
			expect(() => validateSyncRoomId(badRoomId)).toThrow(/invalid_sync_room_id/);
			await expect(
				syncCreateInvite(
					{ siteUrl: 'https://creatorcubi.link', roomId: badRoomId, role: 'collaborator' },
					{ fetchImpl: spyFetch as unknown as typeof fetch }
				)
			).rejects.toThrow(/invalid_sync_room_id/);
		}
		expect(spyFetch).not.toHaveBeenCalled();
	});

	it('executes studio_sync_list_contacts, studio_sync_create_room, studio_sync_create_invite via mocked paired Creator Cubi REST API and enforces approval gates', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-test-token-999999');
		setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', 'https://creatorcubi.link');

		const calls: Array<{
			url: string;
			method: string;
			auth: string | null;
			redirect?: RequestRedirect;
			body?: unknown;
		}> = [];

		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? 'GET';
			const headers = new Headers(init?.headers);
			const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
			calls.push({
				url,
				method,
				auth: headers.get('authorization'),
				redirect: init?.redirect,
				body: parsedBody
			});

			if (method === 'GET' && url === 'https://creatorcubi.link/api/workspace/sync/contacts') {
				return new Response(
					JSON.stringify({
						ok: true,
						contacts: [
							{ id: 'c_1', handle: 'maya', displayName: 'Maya' },
							{ id: 'c_2', handle: 'kai', displayName: 'Kai' }
						]
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}

			if (method === 'POST' && url === 'https://creatorcubi.link/api/workspace/sync/rooms') {
				expect(parsedBody).not.toHaveProperty('accessMode');
				expect(parsedBody).not.toHaveProperty('requireRelay');
				expect(['invite_only', 'token_gated', 'owner_only']).toContain(parsedBody.accessPolicy);
				expect(typeof parsedBody.relayRequired).toBe('boolean');

				return new Response(
					JSON.stringify({
						ok: true,
						room: {
							id: 'room_sync_42',
							title: parsedBody.title,
							postId: parsedBody.postId,
							accessPolicy: parsedBody.accessPolicy,
							relayRequired: parsedBody.relayRequired,
							...(parsedBody.gatingRuleId ? { gatingRuleId: parsedBody.gatingRuleId } : {})
						}
					}),
					{ status: 201, headers: { 'content-type': 'application/json' } }
				);
			}

			if (
				method === 'POST' &&
				url === 'https://creatorcubi.link/api/workspace/sync/rooms/room_sync_42/invites'
			) {
				expect(parsedBody).not.toHaveProperty('ttlSeconds');
				expect(typeof parsedBody.inviteeLabel).toBe('string');
				expect(parsedBody.inviteeLabel.trim().length).toBeGreaterThanOrEqual(1);
				expect(parsedBody.inviteeLabel.length).toBeLessThanOrEqual(100);
				expect(['host', 'collaborator', 'reviewer']).toContain(parsedBody.role);
				expect(Number.isInteger(parsedBody.ttlHours)).toBe(true);
				expect(parsedBody.ttlHours).toBeGreaterThanOrEqual(1);
				expect(parsedBody.ttlHours).toBeLessThanOrEqual(720);

				return new Response(
					JSON.stringify({
						ok: true,
						invite: {
							id: 'inv_77',
							roomId: 'room_sync_42',
							inviteeLabel: parsedBody.inviteeLabel,
							role: parsedBody.role,
							contactId: parsedBody.contactId,
							ttlHours: parsedBody.ttlHours,
							inviteUrl: 'https://cubisync.link/join/inv_77'
						}
					}),
					{ status: 201, headers: { 'content-type': 'application/json' } }
				);
			}

			return new Response(JSON.stringify({ ok: false, error: 'not_found' }), { status: 404 });
		});

		vi.stubGlobal('fetch', mockFetch);

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);

		const contactsRes = await executeStudioAction('studio_sync_list_contacts', {}, { hub, consent });
		expect(contactsRes.ok).toBe(true);
		expect(contactsRes.data).toMatchObject({
			ok: true,
			siteUrl: 'https://creatorcubi.link',
			count: 2
		});

		// Mutating sync tools require explicit operator approval even in autopilot
		const roomArgs = {
			title: 'Late Night Vocal Session',
			postId: 'post_abc123',
			accessPolicy: 'token_gated' as const,
			relayRequired: true,
			gatingRuleId: 'rule_supporter_01'
		};
		const roomBlocked = await executeStudioAction('studio_sync_create_room', roomArgs, { hub, consent });
		expect(roomBlocked.ok).toBe(false);
		expect(roomBlocked.blockedBy).toBe('approval_required');
		hub.decideApproval(roomBlocked.approvalPrompt!.id, 'approved');

		const roomRes = await executeStudioAction('studio_sync_create_room', roomArgs, {
			hub,
			consent,
			approvalPromptId: roomBlocked.approvalPrompt!.id
		});
		expect(roomRes.ok).toBe(true);
		expect(roomRes.data).toMatchObject({
			ok: true,
			siteUrl: 'https://creatorcubi.link',
			room: {
				id: 'room_sync_42',
				title: 'Late Night Vocal Session',
				postId: 'post_abc123',
				accessPolicy: 'token_gated',
				relayRequired: true,
				gatingRuleId: 'rule_supporter_01'
			}
		});

		const inviteArgs = {
			roomId: 'room_sync_42',
			inviteeLabel: 'Maya',
			role: 'collaborator' as const,
			contactId: 'c_1',
			ttlHours: 24
		};
		const inviteBlocked = await executeStudioAction('studio_sync_create_invite', inviteArgs, {
			hub,
			consent
		});
		expect(inviteBlocked.ok).toBe(false);
		expect(inviteBlocked.blockedBy).toBe('approval_required');
		hub.decideApproval(inviteBlocked.approvalPrompt!.id, 'approved');

		const inviteRes = await executeStudioAction('studio_sync_create_invite', inviteArgs, {
			hub,
			consent,
			approvalPromptId: inviteBlocked.approvalPrompt!.id
		});
		expect(inviteRes.ok).toBe(true);
		expect(inviteRes.data).toMatchObject({
			ok: true,
			siteUrl: 'https://creatorcubi.link',
			roomId: 'room_sync_42',
			invite: {
				id: 'inv_77',
				inviteeLabel: 'Maya',
				role: 'collaborator',
				contactId: 'c_1',
				ttlHours: 24
			}
		});

		expect(calls).toHaveLength(3);
		expect(calls[1].body).toEqual({
			title: 'Late Night Vocal Session',
			postId: 'post_abc123',
			accessPolicy: 'token_gated',
			relayRequired: true,
			gatingRuleId: 'rule_supporter_01'
		});
		expect(calls[2].body).toEqual({
			inviteeLabel: 'Maya',
			role: 'collaborator',
			contactId: 'c_1',
			ttlHours: 24
		});
		for (const call of calls) {
			expect(call.auth).toBe('Bearer sentinel-jwt-test-token-999999');
			expect(call.redirect).toBe('error');
		}
	});

	it('removes deprecated sync input aliases and enforces canonical wire schema and constraints fail-closed', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-test-token-555555');
		setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', 'https://creatorcubi.link');

		const createRoomDef = listMcpToolDefinitions().find((t) => t.name === 'studio_sync_create_room');
		const createInviteDef = listMcpToolDefinitions().find((t) => t.name === 'studio_sync_create_invite');
		expect(createRoomDef).toBeDefined();
		expect(createInviteDef).toBeDefined();
		const roomProps =
			(createRoomDef?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
		const inviteProps =
			(createInviteDef?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
		expect(roomProps).not.toHaveProperty('accessMode');
		expect(roomProps).not.toHaveProperty('requireRelay');
		expect(inviteProps).not.toHaveProperty('ttlSeconds');

		const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			sentBodies.push({ url, body });
			if (url.endsWith('/api/workspace/sync/rooms')) {
				return new Response(JSON.stringify({ ok: true, room: { id: 'room_canon_1', ...body } }), {
					status: 201,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({ ok: true, invite: { id: 'inv_canon_1', ...body } }), {
				status: 201,
				headers: { 'content-type': 'application/json' }
			});
		});

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		vi.stubGlobal('fetch', mockFetch);

		const canonRoomArgs = {
			title: 'Privacy Relay Room',
			postId: 'post_priv_1',
			accessPolicy: 'owner_only' as const,
			relayRequired: true
		};
		const roomPrompt = await executeStudioAction('studio_sync_create_room', canonRoomArgs, { hub, consent });
		expect(roomPrompt.blockedBy).toBe('approval_required');
		hub.decideApproval(roomPrompt.approvalPrompt!.id, 'approved');
		const canonRoomRes = await executeStudioAction('studio_sync_create_room', canonRoomArgs, {
			hub,
			consent,
			approvalPromptId: roomPrompt.approvalPrompt!.id
		});
		expect(canonRoomRes.ok).toBe(true);
		expect(sentBodies[0].body).toEqual({
			title: 'Privacy Relay Room',
			postId: 'post_priv_1',
			accessPolicy: 'owner_only',
			relayRequired: true
		});

		const canonInviteArgs = {
			roomId: 'room_canon_1',
			role: 'reviewer' as const,
			contactId: 'c_9',
			ttlHours: 2
		};
		const invitePrompt = await executeStudioAction('studio_sync_create_invite', canonInviteArgs, {
			hub,
			consent
		});
		expect(invitePrompt.blockedBy).toBe('approval_required');
		hub.decideApproval(invitePrompt.approvalPrompt!.id, 'approved');
		const canonInviteRes = await executeStudioAction('studio_sync_create_invite', canonInviteArgs, {
			hub,
			consent,
			approvalPromptId: invitePrompt.approvalPrompt!.id
		});
		expect(canonInviteRes.ok).toBe(true);
		expect(sentBodies[1].body).toEqual({
			inviteeLabel: 'Contact c_9',
			role: 'reviewer',
			contactId: 'c_9',
			ttlHours: 2
		});

		// Default ttlHours is 72 when omitted
		await syncCreateInvite(
			{ roomId: 'room_canon_1', role: 'host' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(sentBodies[2].body).toEqual({
			inviteeLabel: 'CubiSync host',
			role: 'host',
			ttlHours: 72
		});

		// Invalid constraints fail closed before any network call
		const countBeforeInvalid = mockFetch.mock.calls.length;
		await expect(
			syncCreateRoom({ title: 'x'.repeat(121) }, { fetchImpl: mockFetch as unknown as typeof fetch })
		).rejects.toThrow(/invalid_room_title/);
		await expect(
			syncCreateRoom(
				{ title: 'Bad policy', accessPolicy: 'public_open' as never },
				{ fetchImpl: mockFetch as unknown as typeof fetch }
			)
		).rejects.toThrow(/invalid_access_policy/);
		await expect(
			syncCreateInvite(
				{ roomId: 'room_canon_1', inviteeLabel: '   ', role: 'collaborator' },
				{ fetchImpl: mockFetch as unknown as typeof fetch }
			)
		).rejects.toThrow(/invalid_invitee_label/);
		await expect(
			syncCreateInvite(
				{ roomId: 'room_canon_1', inviteeLabel: 'Kai', role: 'guest' as never },
				{ fetchImpl: mockFetch as unknown as typeof fetch }
			)
		).rejects.toThrow(/invalid_invite_role/);
		await expect(
			syncCreateInvite(
				{ roomId: 'room_canon_1', inviteeLabel: 'Kai', role: 'collaborator', ttlHours: 721 },
				{ fetchImpl: mockFetch as unknown as typeof fetch }
			)
		).rejects.toThrow(/invalid_invite_ttl/);
		expect(mockFetch.mock.calls.length).toBe(countBeforeInvalid);
	});

	it('studio_sync_get_ice_status calls POST /api/cubisync/ice, returns non-secret summary, and never leaks raw TURN credentials', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-test-token-777777');
		setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', 'https://creatorcubi.link');

		const secretTurnUsername = '1799999999:cubisync-ephemeral-user';
		const secretTurnCredential = 'SUPER_SECRET_HMAC_TURN_CREDENTIAL_XYZ_987654';
		const secretTurnUri = 'turns:gateway.cubisync.link:5349?transport=tcp';

		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe('https://creatorcubi.link/api/cubisync/ice');
			expect(init?.method).toBe('POST');
			expect(init?.redirect).toBe('error');
			return new Response(
				JSON.stringify({
					ok: true,
					ttlSeconds: 3600,
					iceServers: [
						{ urls: ['stun:gateway.cubisync.link:3478'] },
						{
							urls: [secretTurnUri],
							username: secretTurnUsername,
							credential: secretTurnCredential
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		});

		vi.stubGlobal('fetch', mockFetch);

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);

		const iceActionRes = await executeStudioAction('studio_sync_get_ice_status', {}, { hub, consent });
		expect(iceActionRes.ok).toBe(true);
		expect(iceActionRes.data).toEqual({
			ok: true,
			siteUrl: 'https://creatorcubi.link',
			relayAvailable: true,
			ttlSeconds: 3600,
			iceServerCount: 2
		});

		const serialized = JSON.stringify(iceActionRes);
		expect(serialized).not.toContain(secretTurnUsername);
		expect(serialized).not.toContain(secretTurnCredential);
		expect(serialized).not.toContain(secretTurnUri);
		expect(serialized).not.toContain('iceServers');
		expect(serialized).not.toContain('credential');

		// Also verify STUN-only fallback reports relayAvailable=false
		const stunOnlyFetch = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					data: {
						ttl_seconds: 600,
						ice_servers: [{ urls: 'stun:stun.example.org:3478' }]
					}
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		});
		const stunRes = await syncGetIceStatus({
			siteUrl: 'https://creatorcubi.link',
			fetchImpl: stunOnlyFetch as unknown as typeof fetch
		});
		expect(stunRes).toEqual({
			ok: true,
			siteUrl: 'https://creatorcubi.link',
			relayAvailable: false,
			ttlSeconds: 600,
			iceServerCount: 1
		});
	});

	it('retries once after refreshing Sentinel token on 401 and fails closed on HTTP error', async () => {
		setTempEnv('CUBI_BEARER_TOKEN', 'expired-jwt-token-123456');
		setTempEnv('CUBI_REFRESH_TOKEN', 'valid-refresh-token-123456');

		let attempts = 0;
		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === 'https://cubisync.link/api/auth/refresh') {
				return new Response(JSON.stringify({ access_token: 'fresh-rotated-jwt-123456' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url === 'https://cubisync.link/api/workspace/sync/rooms') {
				attempts += 1;
				const auth = new Headers(init?.headers).get('authorization');
				if (attempts === 1) {
					expect(auth).toBe('Bearer expired-jwt-token-123456');
					return new Response(JSON.stringify({ error: 'token_expired' }), { status: 401 });
				}
				expect(auth).toBe('Bearer fresh-rotated-jwt-123456');
				return new Response(JSON.stringify({ ok: true, room: { id: 'rm_1', title: 'Sync' } }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
		});

		const res = await syncCreateRoom(
			{ siteUrl: 'https://cubisync.link', title: 'Sync' },
			{ fetchImpl: mockFetch as unknown as typeof fetch }
		);
		expect(res.ok).toBe(true);
		expect(res.room).toEqual({ id: 'rm_1', title: 'Sync' });
		expect(attempts).toBe(2);

		// Non-2xx without recovery fails closed
		const failingFetch = vi.fn(async () => {
			return new Response(JSON.stringify({ ok: false, error: 'room_quota_exceeded' }), {
				status: 403,
				headers: { 'content-type': 'application/json' }
			});
		});
		setTempEnv('CUBI_REFRESH_TOKEN', undefined);
		await expect(
			syncCreateRoom(
				{ siteUrl: 'https://cubisync.link', title: 'Sync' },
				{ fetchImpl: failingFetch as unknown as typeof fetch }
			)
		).rejects.toThrow(/room_quota_exceeded/);
	});
});

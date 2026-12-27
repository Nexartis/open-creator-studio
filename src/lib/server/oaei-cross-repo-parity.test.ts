// SPDX-License-Identifier: MIT
// Cross-Repo OAEI / MCP 2025-06-18 / Cubi V2 Wire-Contract & Discovery Parity Tests.

import {
	detectStackRole,
	hydrateSingleCubiCube,
	setCreatorCubiArchetype
} from '@open-creator-studio/addon-cubicube-manager';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { describe, expect, it, vi } from 'vitest';
import { OAEI_TARGET_ANCHORS } from '$lib/server/agent-os/context-builder';
import {
	assertNoForbiddenMcpTools,
	computeStudioToolSurfaceFingerprint,
	executeStudioAction,
	getStudioAction,
	listMcpToolDefinitions
} from '$lib/server/agent-os/studio-actions';
import { callCubiMcpTool, startSentinelLogin } from '$lib/server/creator-cubi-client';
import { listInstalledPlugins } from '$lib/server/plugins/manager';
import {
	assertSafeWebMcpToolName,
	hasWebMcpFleetTool,
	registerStudioWebMcpTools,
	WEBMCP_CURATED_TOOLS
} from '$lib/webmcp/register';
import {
	forwardStdioCallToDaemon,
	resolveLoopbackStudioBaseUrl,
	STUDIO_MCP_RESOURCE_URIS
} from '../../../mcp/server';
import {
	GET as agentCardGet,
	OPTIONS as agentCardOptions
} from '../../routes/.well-known/agent-card.json/+server';
import {
	GET as wellKnownMcpGet,
	OPTIONS as wellKnownMcpOptions
} from '../../routes/.well-known/mcp.json/+server';
import {
	DELETE as mcpDelete,
	GET as mcpGet,
	OPTIONS as mcpOptions,
	POST as mcpPost
} from '../../routes/api/mcp/+server';
import { GET as llmsTxtGet, OPTIONS as llmsTxtOptions } from '../../routes/llms.txt/+server';

function makeLoopbackReq(path: string, init?: RequestInit): Request {
	const headers = new Headers(init?.headers);
	if (!headers.has('host')) headers.set('host', '127.0.0.1:5185');
	return new Request(`http://127.0.0.1:5185${path}`, {
		...init,
		headers
	});
}

describe('OAEI cross-repo wire contracts, MCP 2025-06-18 parity, discovery & WebMCP', () => {
	it('hydrates real core-cubi-creator-v2 OAEI envelopes, maps exact keys, refreshes on 401, and sends { archetype } on cubi_set_archetype', async () => {
		const seenHeaders: Array<Record<string, string>> = [];
		const seenArchetypeArgs: Array<Record<string, unknown>> = [];
		let mcpCallsBeforeRefresh = 0;

		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/.well-known/mcp.json')) {
				return new Response(
					JSON.stringify({
						schemaVersion: '1.0',
						protocolVersion: '2025-06-18',
						serverName: 'core-cubi-creator-v2-mcp',
						endpoint: 'https://artist.creatorcubi.link/api/mcp',
						humanInTheLoop: {
							proposalApprovalPathTemplate: 'https://artist.creatorcubi.link/workspace/proposals/{proposalId}'
						}
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/health')) {
				return new Response(
					JSON.stringify({
						status: 'healthy',
						version: '2.4.0',
						readiness: { db: { ok: true, latencyMs: 5 } }
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (url.endsWith('/api/auth/refresh')) {
				return new Response(JSON.stringify({ access_token: 'rotated-jwt-fresh' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/api/mcp')) {
				const h = new Headers(init?.headers);
				seenHeaders.push({
					proto: h.get('mcp-protocol-version') ?? '',
					auth: h.get('authorization') ?? ''
				});
				const rpc = JSON.parse(String(init?.body ?? '{}')) as {
					method?: string;
					params?: { name?: string; arguments?: Record<string, unknown> };
				};
				if (h.get('authorization') === 'Bearer expired-jwt' && mcpCallsBeforeRefresh === 0) {
					mcpCallsBeforeRefresh++;
					return new Response(JSON.stringify({ error: 'token_expired' }), { status: 401 });
				}
				if (rpc.method === 'tools/list') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: {
								tools: [
									{ name: 'cubi_get_site_config' },
									{ name: 'cubi_get_archetype' },
									{ name: 'cubi_list_collections' },
									{ name: 'cubi_list_releases' },
									{ name: 'cubi_list_pending_proposals' }
								]
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				const toolName = rpc.params?.name;
				if (toolName === 'cubi_get_site_config') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 2,
							result: {
								structuredContent: {
									ok: true,
									mode: 'executed',
									data: {
										siteTitle: 'DJ Nova Official',
										tagline: 'Analog synths & live streams'
									}
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				if (toolName === 'cubi_get_archetype') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 3,
							result: {
								structuredContent: {
									ok: true,
									mode: 'executed',
									data: {
										archetype: 'music-dj',
										modules: { remixCatalog: true, audioPlayerBar: true, storefront: false }
									}
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				if (toolName === 'cubi_list_collections') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 4,
							result: {
								structuredContent: {
									ok: true,
									mode: 'executed',
									data: { collections: [{ id: 'c1' }, { id: 'c2' }] }
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				if (toolName === 'cubi_list_releases') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 5,
							result: {
								structuredContent: {
									ok: true,
									mode: 'executed',
									data: {
										releases: [
											{ contentDid: 'did:ocme:1' },
											{ contentDid: 'did:ocme:2' },
											{ contentDid: 'did:ocme:3' }
										]
									}
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				if (toolName === 'cubi_list_pending_proposals') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 6,
							result: {
								structuredContent: {
									ok: true,
									mode: 'executed',
									data: {
										proposals: [
											{
												proposalId: 'prop_01',
												actionName: 'cubi_publish_showrunner',
												status: 'pending',
												previewSummary: 'Publish Midnight Pulse to AIMVC'
											}
										]
									}
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
				if (toolName === 'cubi_set_archetype') {
					seenArchetypeArgs.push(rpc.params?.arguments ?? {});
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 7,
							result: {
								structuredContent: {
									ok: true,
									mode: 'executed',
									data: { archetype: 'filmmaker', modules: { reviewRooms: true } }
								}
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
			}
			return new Response(JSON.stringify({}), { status: 404 });
		}) as unknown as typeof fetch;

		const hydrated = await hydrateSingleCubiCube(
			'https://artist.creatorcubi.link',
			{
				token: 'expired-jwt',
				refreshToken: 'valid-refresh-tok',
				hasRefreshToken: true,
				source: 'keyring'
			},
			{ fetchImpl: mockFetch }
		);

		expect(hydrated.stackRole).toBe('creator-v2');
		expect(hydrated.title).toBe('DJ Nova Official');
		expect(hydrated.description).toBe('Analog synths & live streams');
		expect(hydrated.archetypeId).toBe('music-dj');
		expect(hydrated.moduleFlags).toEqual({
			remixCatalog: true,
			audioPlayerBar: true,
			storefront: false
		});
		expect(hydrated.collectionsCount).toBe(2);
		expect(hydrated.releasesCount).toBe(3);
		expect(hydrated.pendingProposals).toHaveLength(1);
		expect(hydrated.pendingProposals[0].summary).toBe('Publish Midnight Pulse to AIMVC');
		expect(seenHeaders.every((h) => h.proto === '2025-06-18')).toBe(true);
		expect(seenHeaders.some((h) => h.auth === 'Bearer rotated-jwt-fresh')).toBe(true);

		const setRes = await setCreatorCubiArchetype(
			'https://artist.creatorcubi.link',
			{ token: 'rotated-jwt-fresh', hasRefreshToken: false, source: 'keyring' },
			{ archetypeId: 'filmmaker', modules: { reviewRooms: true } },
			{ fetchImpl: mockFetch }
		);
		expect(setRes.ok).toBe(true);
		expect(seenArchetypeArgs).toEqual([{ archetype: 'filmmaker', modules: { reviewRooms: true } }]);
		expect(seenArchetypeArgs[0]).not.toHaveProperty('archetypeId');
	});

	it('detectStackRole does NOT misclassify Studio (cubi_code_*) as creator-v2', () => {
		const studioDetected = detectStackRole(
			{ serverName: 'open-creator-studio', protocolVersion: '2025-06-18' },
			null,
			{ service: 'open-creator-studio' },
			['studio_codrive_get_state', 'cubi_code_pull', 'cubi_code_validate', 'cubi_code_push_preview']
		);
		expect(studioDetected.role).not.toBe('creator-v2');

		const cubiCodeOnly = detectStackRole(null, null, null, ['cubi_code_pull', 'cubi_code_validate']);
		expect(cubiCodeOnly.role).toBe('unknown');

		const realCubiV2 = detectStackRole(null, null, null, ['cubi_get_site_config', 'cubi_list_releases']);
		expect(realCubiV2.role).toBe('creator-v2');
	});

	it('aligns startSentinelLogin default redirectTo to /workspace and sends Mcp-Protocol-Version on callCubiMcpTool', async () => {
		const loginBodies: Array<Record<string, unknown>> = [];
		let mcpProtoHeader: string | null = null;

		const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith('/api/auth/start-login')) {
				loginBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
				return new Response(JSON.stringify({ success: true, transactionId: 'tx_1' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			if (url.endsWith('/api/mcp')) {
				mcpProtoHeader = new Headers(init?.headers).get('mcp-protocol-version');
				return new Response(
					JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true } } }),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 404 });
		}) as unknown as typeof fetch;

		const loginRes = await startSentinelLogin('https://artist.creatorcubi.link', 'creator@example.com', {
			fetchImpl: mockFetch
		});
		expect(loginRes.ok).toBe(true);
		expect(loginBodies[0]?.redirectTo).toBe('/workspace');

		const mcpRes = await callCubiMcpTool(
			'https://artist.creatorcubi.link',
			'cubi_get_site_config',
			{},
			{ token: 'tok_test', fetchImpl: mockFetch }
		);
		expect(mcpRes.ok).toBe(true);
		expect(mcpProtoHeader).toBe('2025-06-18');
	});

	it('supports canonical and legacy purpose values on studio_search_ocme_catalog', () => {
		const action = getStudioAction('studio_search_ocme_catalog');
		expect(action).toBeDefined();
		for (const purpose of [
			'any',
			'dj_set_derivative',
			'music_video_sync',
			'ocme_broadcast',
			'lossless_download',
			'dj_set',
			'music_video',
			'broadcast'
		]) {
			const parsed = action!.schema.safeParse({ purpose });
			expect(parsed.success, `purpose=${purpose} should validate`).toBe(true);
		}
		expect(action!.schema.safeParse({ purpose: 'invalid_purpose' }).success).toBe(false);
	});

	it('enforces safe_local_writes consent on all 9 newly-gated mutating actions and live_telemetry_spotlight on studio_codrive_point', async () => {
		const gatedNames = [
			'cubi_code_pull',
			'studio_generate_video',
			'studio_generate_qwen_voice',
			'studio_upscale_audio_48k',
			'studio_separate_stems',
			'studio_generate_foley_tangoflux',
			'studio_generate_dialogue_dia',
			'studio_render_director_cut',
			'studio_run_engine_plugin'
		];
		for (const name of gatedNames) {
			const def = getStudioAction(name);
			expect(def?.requiredConsent, `${name} must require safe_local_writes`).toBe('safe_local_writes');
		}

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('live_telemetry_spotlight', false);
		const deniedPoint = await executeStudioAction(
			'studio_codrive_point',
			{ target: 'timeline-workbench', label: 'Timeline' },
			{ hub, consent }
		);
		expect(deniedPoint.ok).toBe(false);
		expect(deniedPoint.blockedBy).toBe('consent_required');

		expect(getStudioAction('studio_codrive_player')?.spotlightTarget).toBe('timeline-workbench');
		expect(OAEI_TARGET_ANCHORS).toContain('timeline-workbench');
		expect(OAEI_TARGET_ANCHORS).toContain('audio-loudness');
		expect(OAEI_TARGET_ANCHORS).toContain('station-splits-panel');
		expect(OAEI_TARGET_ANCHORS).toContain('station-publish-panel');
		expect(OAEI_TARGET_ANCHORS).toContain('station-cubicubes');
		expect(OAEI_TARGET_ANCHORS).not.toContain('timeline-transport');
		expect(OAEI_TARGET_ANCHORS).not.toContain('cubicube-fleet');
	});

	it('enforces MCP 2025-06-18 HTTP parity: 405 GET, 204 OPTIONS, 204 DELETE, prompts/list+get, 413 cap, 400 invalid session', async () => {
		// GET -> 405 Method Not Allowed with Allow: POST, DELETE
		const getRes = await mcpGet({ request: makeLoopbackReq('/api/mcp', { method: 'GET' }) } as never);
		expect(getRes.status).toBe(405);
		expect(getRes.headers.get('allow')).toBe('POST, DELETE');
		expect(getRes.headers.get('mcp-protocol-version')).toBe('2025-06-18');

		// OPTIONS -> 204 with CORS + MCP headers
		const optRes = await mcpOptions({
			request: makeLoopbackReq('/api/mcp', {
				method: 'OPTIONS',
				headers: { origin: 'http://127.0.0.1:5185' }
			})
		} as never);
		expect(optRes.status).toBe(204);
		expect(optRes.headers.get('mcp-protocol-version')).toBe('2025-06-18');
		expect(optRes.headers.get('access-control-allow-methods')).toContain('POST');
		expect(optRes.headers.get('access-control-allow-headers')).toContain('Mcp-Protocol-Version');
		expect(optRes.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');

		// Invalid Mcp-Session-Id -> 400
		const badSessionRes = await mcpPost({
			request: makeLoopbackReq('/api/mcp', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'mcp-session-id': 'bad session/id!' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
			})
		} as never);
		expect(badSessionRes.status).toBe(400);
		expect(badSessionRes.headers.get('mcp-protocol-version')).toBe('2025-06-18');

		// Oversized payload > 256 KiB -> 413
		const hugePayload = JSON.stringify({
			jsonrpc: '2.0',
			id: 2,
			method: 'ping',
			params: { pad: 'x'.repeat(270 * 1024) }
		});
		const bigRes = await mcpPost({
			request: makeLoopbackReq('/api/mcp', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess_ok_1' },
				body: hugePayload
			})
		} as never);
		expect(bigRes.status).toBe(413);
		expect(bigRes.headers.get('mcp-session-id')).toBe('sess_ok_1');

		// initialize -> advertises prompts capability & negotiates protocolVersion
		const initRes = await mcpPost({
			request: makeLoopbackReq('/api/mcp', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 3,
					method: 'initialize',
					params: { protocolVersion: '2025-06-18' }
				})
			})
		} as never);
		expect(initRes.status).toBe(200);
		const mintedSession = initRes.headers.get('mcp-session-id');
		expect(mintedSession).toMatch(/^ocs_mcp_/);
		const initBody = (await initRes.json()) as {
			result: {
				protocolVersion: string;
				capabilities: { prompts?: { listChanged: boolean } };
			};
		};
		expect(initBody.result.protocolVersion).toBe('2025-06-18');
		expect(initBody.result.capabilities.prompts).toEqual({ listChanged: false });

		// prompts/list + prompts/get
		const listPromptsRes = await mcpPost({
			request: makeLoopbackReq('/api/mcp', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'mcp-session-id': mintedSession! },
				body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'prompts/list', params: {} })
			})
		} as never);
		const listPromptsBody = (await listPromptsRes.json()) as {
			result: { prompts: Array<{ name: string }> };
		};
		const promptNames = listPromptsBody.result.prompts.map((p) => p.name);
		expect(promptNames).toContain('plan_music_video');
		expect(promptNames).toContain('publish_to_cubi');

		const getPromptRes = await mcpPost({
			request: makeLoopbackReq('/api/mcp', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'mcp-session-id': mintedSession! },
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: 5,
					method: 'prompts/get',
					params: { name: 'plan_music_video', arguments: { bpm: '128', styleTheme: 'cyber' } }
				})
			})
		} as never);
		const getPromptBody = (await getPromptRes.json()) as {
			result: { messages: Array<{ content: { text: string } }> };
		};
		expect(getPromptBody.result.messages[0].content.text).toContain('128 BPM');
		expect(getPromptBody.result.messages[0].content.text).toContain('cyber');

		// DELETE -> 204 echoing session + Allow
		const delRes = await mcpDelete({
			request: makeLoopbackReq('/api/mcp', {
				method: 'DELETE',
				headers: { 'mcp-session-id': mintedSession! }
			})
		} as never);
		expect(delRes.status).toBe(204);
		expect(delRes.headers.get('allow')).toBe('POST, DELETE');
		expect(delRes.headers.get('mcp-session-id')).toBe(mintedSession);
	});

	it('serves /.well-known/mcp.json, /.well-known/agent-card.json, and /llms.txt (GET + OPTIONS 204)', async () => {
		const mcpDiscRes = await wellKnownMcpGet({
			request: makeLoopbackReq('/.well-known/mcp.json'),
			url: new URL('http://127.0.0.1:5185/.well-known/mcp.json')
		} as never);
		expect(mcpDiscRes.status).toBe(200);
		const mcpDisc = (await mcpDiscRes.json()) as Record<string, any>;
		expect(mcpDisc.schemaVersion).toBe('1.0');
		expect(mcpDisc.serverName).toBe('open-creator-studio');
		expect(mcpDisc.capabilities.resources).toBe(true);
		expect(mcpDisc.capabilities.prompts).toBe(true);
		expect(mcpDisc.humanInTheLoop.riskContract).toBe('agentic-ui-contract/v1');
		expect(mcpDisc.humanInTheLoop.toolFingerprintSpec).toBe('ozzydev-tool-fingerprint/v1');

		const mcpOptRes = await wellKnownMcpOptions({
			request: makeLoopbackReq('/.well-known/mcp.json', { method: 'OPTIONS' })
		} as never);
		expect(mcpOptRes.status).toBe(204);

		const cardRes = await agentCardGet({
			request: makeLoopbackReq('/.well-known/agent-card.json'),
			url: new URL('http://127.0.0.1:5185/.well-known/agent-card.json')
		} as never);
		expect(cardRes.status).toBe(200);
		const card = (await cardRes.json()) as Record<string, any>;
		expect(card.schema).toBe('https://ocmeregistry.com/schemas/agent-card/v1');
		expect(card.name).toBe('Vela — Human Creativity Studio');
		expect(card.agentId).toBe('vela');
		expect(card.agentDisplayName).toBe('Vela');
		expect(card.serverName).toBe('open-creator-studio');
		expect(card.legacyAgentIds).toEqual(['co-drive', 'studio-codrive']);
		expect(card.mcp.endpoint).toBe('http://127.0.0.1:5185/api/mcp');
		expect(card.webmcp.enabled).toBe(true);
		expect(card.webmcp.namespace).toBe('document.modelContext');
		expect(card.codrive.humanPriorityLaw).toBe(true);
		expect(card.ocme.splitTotalBasisPoints).toBe(10000);
		expect(card.studioArsenal.otioInterchange).toBe(true);

		const cardOptRes = await agentCardOptions({
			request: makeLoopbackReq('/.well-known/agent-card.json', { method: 'OPTIONS' })
		} as never);
		expect(cardOptRes.status).toBe(204);

		const llmsRes = await llmsTxtGet({
			request: makeLoopbackReq('/llms.txt'),
			url: new URL('http://127.0.0.1:5185/llms.txt')
		} as never);
		expect(llmsRes.status).toBe(200);
		expect(llmsRes.headers.get('content-type')).toContain('text/plain');
		const llmsText = await llmsRes.text();
		expect(llmsText).toContain(`# ${card.name} (v${card.version})`);
		expect(llmsText).toContain('/.well-known/agent-card.json');
		expect(llmsText).toContain('document.modelContext');
		expect(llmsText).toContain('Human Priority Law');

		const llmsOptRes = await llmsTxtOptions({
			request: makeLoopbackReq('/llms.txt', { method: 'OPTIONS' })
		} as never);
		expect(llmsOptRes.status).toBe(204);
	});

	it('enforces assertNoForbiddenMcpTools, alphabetical tool sorting, and accurate MCP annotations', () => {
		expect(() => assertNoForbiddenMcpTools([{ name: 'cubi_commit_proposal' }])).toThrow(
			/forbidden_mcp_tool_exposed/
		);
		expect(() => assertNoForbiddenMcpTools([{ name: 'studio_approve_proposal' }])).toThrow(
			/forbidden_mcp_tool_exposed/
		);
		expect(() => assertNoForbiddenMcpTools([{ name: 'studio_decide_approval' }])).toThrow(
			/forbidden_mcp_tool_exposed/
		);
		expect(() =>
			computeStudioToolSurfaceFingerprint([
				{
					name: 'cubi_commit_proposal',
					description: 'forbidden',
					inputSchema: { type: 'object', properties: {} },
					annotations: {
						readOnlyHint: false,
						destructiveHint: true,
						idempotentHint: false,
						openWorldHint: true
					}
				}
			])
		).toThrow(/forbidden_mcp_tool_exposed/);

		const tools = listMcpToolDefinitions();
		const names = tools.map((t) => t.name);
		expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));

		const byName = new Map(tools.map((t) => [t.name, t.annotations]));

		// Open-world tools
		for (const name of [
			'studio_aethr_status',
			'studio_aethr_quote',
			'studio_search_creators',
			'studio_resend_collab_invites',
			'studio_search_ocme_catalog',
			'studio_import_ocme_asset',
			'cubi_code_pull',
			'cubi_code_push_preview',
			'cubi_code_preview_status',
			'cubi_code_preview_ticket',
			'cubi_code_promote_preview',
			'cubi_code_status',
			'cubi_code_rollback'
		]) {
			expect(byName.get(name)?.openWorldHint, `${name} openWorldHint`).toBe(true);
		}

		// Local-only tools
		for (const name of [
			'studio_list_connectors',
			'studio_usb_volumes',
			'studio_usb_plan',
			'studio_usb_apply',
			'cubi_code_validate'
		]) {
			expect(byName.get(name)?.openWorldHint, `${name} openWorldHint`).toBe(false);
		}

		// Destructive hint
		expect(byName.get('studio_gc_media')?.destructiveHint).toBe(true);

		// UI side-effecting tools are NOT read-only
		for (const name of [
			'studio_codrive_say',
			'studio_codrive_ask',
			'studio_codrive_player',
			'studio_navigate_station',
			'studio_switch_skin',
			'studio_codrive_point'
		]) {
			expect(byName.get(name)?.readOnlyHint, `${name} readOnlyHint`).toBe(false);
		}
	});

	it('matches every curated WebMCP schema and annotation to a single read-only Studio action', async () => {
		const response = await mcpPost({
			request: makeLoopbackReq('/api/mcp', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
			})
		} as never);
		expect(response.status).toBe(200);
		const { result } = (await response.json()) as {
			result: { tools: ReturnType<typeof listMcpToolDefinitions> };
		};
		expect(hasWebMcpFleetTool(listInstalledPlugins())).toBe(true);
		expect(WEBMCP_CURATED_TOOLS.map(({ name }) => name).sort()).toEqual([
			'cubicube_list_fleet',
			'studio_allocate_splits',
			'studio_codrive_get_state',
			'studio_get_project',
			'studio_health',
			'studio_list_director_presets',
			'studio_list_projects',
			'studio_model_registry',
			'studio_search_ocme_catalog',
			'studio_search_tools'
		]);
		for (const tool of WEBMCP_CURATED_TOOLS) {
			const matches = result.tools.filter(({ name }) => name === tool.name);
			expect(matches, tool.name).toHaveLength(1);
			expect(getStudioAction(tool.name), tool.name).toMatchObject({
				mutates: false,
				authorityTier: 'observe'
			});
			expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
			expect(tool.annotations, tool.name).toEqual(matches[0].annotations);
			expect(tool.inputSchema, tool.name).toEqual(matches[0].inputSchema);
		}
	});

	it('registers curated WebMCP tools, blocks self-approval tools, and verifies Stdio MCP loopback & structuredContent parity', async () => {
		expect(() => assertSafeWebMcpToolName('studio_decide_approval')).toThrow(/forbidden_webmcp_tool/);
		expect(() => assertSafeWebMcpToolName('cubi_commit_proposal')).toThrow(/forbidden_webmcp_tool/);

		const registered: Array<{ name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }> =
			[];
		let unregisteredCount = 0;
		const cleanups = (['core', 'fleet'] as const).map((scope) =>
			registerStudioWebMcpTools({
				scope,
				modelContext: {
					async registerTool(tool, { signal }) {
						registered.push(tool);
						signal.addEventListener(
							'abort',
							() => {
								unregisteredCount++;
							},
							{ once: true }
						);
					}
				},
				fetchImpl: vi.fn(async (_url, init) => {
					expect(new Headers(init?.headers).get('mcp-protocol-version')).toBe('2025-06-18');
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 'webmcp_1',
							result: { structuredContent: { ok: true, projects: [] } }
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}) as unknown as typeof fetch
			})
		);
		expect(registered.length).toBe(WEBMCP_CURATED_TOOLS.length);
		const listTool = registered.find((t) => t.name === 'studio_list_projects');
		expect(listTool).toBeDefined();
		const res = await listTool!.execute({});
		expect(res).toEqual({ ok: true, projects: [] });
		for (const cleanup of cleanups) cleanup();
		expect(unregisteredCount).toBe(WEBMCP_CURATED_TOOLS.length);

		// Stdio MCP loopback URL validation & structuredContent + protocol header forwarding
		expect(resolveLoopbackStudioBaseUrl('http://[::1]:5185')).toBe('http://[::1]:5185');
		expect(resolveLoopbackStudioBaseUrl('https://127.0.0.1:5185')).toBeNull();
		expect(STUDIO_MCP_RESOURCE_URIS).toEqual([
			'studio://codrive/state',
			'studio://codrive/receipts',
			'studio://plugins/skills',
			'studio://cubicubes/fleet'
		]);

		let stdioProtoHeader: string | null = null;
		const fwd = await forwardStdioCallToDaemon(
			'studio_health',
			{},
			{
				baseUrl: 'http://127.0.0.1:5185',
				fetchImpl: vi.fn(async (_u, init) => {
					stdioProtoHeader = new Headers(init?.headers).get('mcp-protocol-version');
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 'stdio_1',
							result: {
								isError: false,
								content: [{ type: 'text', text: '{"ok":true}' }],
								structuredContent: { ok: true, service: 'open-creator-studio' }
							}
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}) as unknown as typeof fetch
			}
		);
		expect(stdioProtoHeader).toBe('2025-06-18');
		expect(fwd.forwarded).toBe(true);
		expect(fwd.structuredContent).toEqual({ ok: true, service: 'open-creator-studio' });
	});
});

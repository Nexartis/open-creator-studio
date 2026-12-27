// SPDX-License-Identifier: MIT
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentOsConsentStore, AgentOsSessionHub, matchesScopeTarget } from '@open-creator-studio/agent-os';
import {
	getStudioAction,
	assertNoForbiddenMcpTools,
	buildRelatedScopeSuggestion,
	executeStudioAction,
	isIndividualConfirmationForced,
	NON_BUNDLEABLE_ACTIONS,
	listMcpToolDefinitions
} from '../../src/lib/server/agent-os/studio-actions';
import { canOfferApprovalBundle, NON_BUNDLEABLE_STUDIO_ACTIONS } from '../../src/lib/studio/format';
import { resetAgentOsSingletons } from '../../src/lib/server/agent-os/hub';
import { GET as modeGet, POST as modePost } from '../../src/routes/api/local/agent-os/mode/+server';
import { POST as mcpPost } from '../../src/routes/api/mcp/+server';
import { ensurePluginsBootstrapped } from '../../src/lib/server/plugins/manager';

function makeLoopbackRequest(path: string, body: Record<string, unknown>, headers?: Record<string, string>): Request {
	return new Request(`http://127.0.0.1:5185${path}`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: 'http://127.0.0.1:5185',
			...(headers ?? {})
		},
		body: JSON.stringify(body)
	});
}

describe('Agent OS 2.1 Approval Windows & Scoped Approval Grants', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('decouples post-approval execution TTL from createdAt so late operator clicks get a full 30m window', () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-13T08:00:00Z'));

		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const prompt = hub.requestApproval({
			actionName: 'cubi_code_pull',
			summary: 'Pull eacctv-com workspace',
			args: { domainId: 'dom_10' },
			source: 'mcp',
			agentId: 'ocs_mcp_test_1'
		});

		// Pending window defaults to 30m
		expect(Date.parse(prompt.expiresAt) - Date.parse(prompt.createdAt)).toBe(30 * 60_000);
		expect(prompt.executionExpiresAt).toBeNull();

		// Operator clicks Approve at T+25m (would have expired after 5m in the old model)
		vi.advanceTimersByTime(25 * 60_000);
		const decided = hub.decideApproval(prompt.id, 'approved');
		expect(decided?.status).toBe('approved');
		expect(decided?.executionExpiresAt).toBeTruthy();

		// At T+45m (20m after operator clicked Approve, 45m after creation), consume still succeeds
		vi.advanceTimersByTime(20 * 60_000);
		const consumed = hub.consumeApprovedPrompt(
			prompt.id,
			'cubi_code_pull',
			{ domainId: 'dom_10' },
			'ocs_mcp_test_1'
		);
		expect(consumed.ok).toBe(true);

		// A second prompt approved at T+45m expires 31m after decidedAt
		const prompt2 = hub.requestApproval({
			actionName: 'cubi_code_push_preview',
			summary: 'Push preview',
			args: { domainId: 'dom_10', workspaceDir: '/tmp/ws' },
			source: 'mcp',
			agentId: 'ocs_mcp_test_1'
		});
		hub.decideApproval(prompt2.id, 'approved');
		vi.advanceTimersByTime(31 * 60_000);
		expect(
			hub.consumeApprovedPrompt(
				prompt2.id,
				'cubi_code_push_preview',
				{ domainId: 'dom_10', workspaceDir: '/tmp/ws' },
				'ocs_mcp_test_1'
			)
		).toMatchObject({ ok: false, reason: 'expired' });
	});

	it('enforces scoped grant lifecycle, target containment, agentId binding, call budgets, and persistence', async () => {
		let persistedBlob: ReturnType<typeof Object> | null = null;
		const hub = new AgentOsSessionHub({
			initialMode: 'codrive',
			persistence: {
				load: () => persistedBlob as never,
				save: (state) => {
					persistedBlob = state;
				}
			}
		});

		const scope = hub.requestApprovalScope({
			label: 'Channel 10 Workspace Edit & Preview',
			summary: 'Pull and push previews for eacctv.com',
			allowedActions: ['cubi_code_pull', 'cubi_code_push_preview'],
			target: { domainId: 'domain-eacctv-10' },
			maxRiskLevel: 'low',
			includesHighRisk: false,
			maxCalls: 2,
			ttlMs: 45 * 60_000,
			source: 'mcp',
			agentId: 'ocs_mcp_owner'
		});
		expect(scope.status).toBe('pending');

		// Pending scope does NOT authorize yet
		expect(
			hub.consumeApprovalScope('cubi_code_pull', { domainId: 'domain-eacctv-10' }, {
				agentId: 'ocs_mcp_owner'
			})
		).toMatchObject({ ok: false });

		const active = hub.decideApprovalScope(scope.id, 'approved', { ttlMs: 30 * 60_000 });
		expect(active?.status).toBe('active');
		expect(active?.expiresAt).toBeTruthy();

		// Target mismatch fails closed
		expect(
			hub.consumeApprovalScope(
				'cubi_code_pull',
				{ domainId: 'domain-other-site' },
				{ scopeId: scope.id, agentId: 'ocs_mcp_owner' }
			)
		).toMatchObject({ ok: false, reason: 'target_mismatch' });

		// Disallowed action fails closed
		expect(
			hub.consumeApprovalScope(
				'cubi_code_promote_preview',
				{ domainId: 'domain-eacctv-10' },
				{ scopeId: scope.id, agentId: 'ocs_mcp_owner' }
			)
		).toMatchObject({ ok: false, reason: 'action_not_allowed' });

		// Cross-session / wrong agentId hijack fails closed
		expect(
			hub.consumeApprovalScope(
				'cubi_code_pull',
				{ domainId: 'domain-eacctv-10' },
				{ scopeId: scope.id, agentId: 'ocs_mcp_intruder' }
			)
		).toMatchObject({ ok: false, reason: 'agent_mismatch' });

		// UI caller without agentId cannot hijack an MCP-bound scope
		expect(
			hub.consumeApprovalScope('cubi_code_pull', { domainId: 'domain-eacctv-10' }, { scopeId: scope.id })
		).toMatchObject({ ok: false, reason: 'agent_mismatch' });

		// Consume 1 of 2 allowed calls automatically (no _approvalScopeId required)
		const c1 = hub.consumeApprovalScope(
			'cubi_code_pull',
			{ domainId: 'domain-eacctv-10' },
			{ agentId: 'ocs_mcp_owner' }
		);
		expect(c1.ok).toBe(true);
		expect(c1.scope?.usedCalls).toBe(1);

		// Reload from persistence — active scope and usedCalls survive restart
		const reloaded = new AgentOsSessionHub({
			initialMode: 'codrive',
			persistence: {
				load: () => persistedBlob as never,
				save: (state) => {
					persistedBlob = state;
				}
			}
		});
		expect(reloaded.listVisibleApprovalScopes()).toHaveLength(1);
		expect(reloaded.getApprovalScope(scope.id)?.usedCalls).toBe(1);

		// Consume 2 of 2
		const c2 = reloaded.consumeApprovalScope(
			'cubi_code_push_preview',
			{ domainId: 'domain-eacctv-10', workspaceDir: '/tmp/ws' },
			{ agentId: 'ocs_mcp_owner' }
		);
		expect(c2.ok).toBe(true);
		expect(c2.scope?.usedCalls).toBe(2);

		// Budget exhausted on 3rd call
		expect(
			reloaded.consumeApprovalScope(
				'cubi_code_pull',
				{ domainId: 'domain-eacctv-10' },
				{ scopeId: scope.id, agentId: 'ocs_mcp_owner' }
			)
		).toMatchObject({ ok: false, reason: 'budget_exhausted' });

		// Revoke stops further use even with unlimited budget
		const grant2 = reloaded.grantScopeDirect({
			label: 'Revokable Scope',
			summary: 'Test revoke',
			allowedActions: ['cubi_code_pull'],
			target: { domainId: 'domain-eacctv-10' },
			maxRiskLevel: 'low',
			includesHighRisk: false,
			maxCalls: 25,
			source: 'mcp',
			agentId: 'ocs_mcp_owner'
		});
		expect(grant2.status).toBe('active');
		const revoked = reloaded.revokeApprovalScope(grant2.id);
		expect(revoked?.status).toBe('revoked');
		expect(
			reloaded.consumeApprovalScope(
				'cubi_code_pull',
				{ domainId: 'domain-eacctv-10' },
				{ scopeId: grant2.id, agentId: 'ocs_mcp_owner' }
			)
		).toMatchObject({ ok: false, reason: 'not_active' });
	});

	it('normalizes workspaceDir and siteUrl origins in target matching to block traversal or origin spoofing', () => {
		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const scope = hub.grantScopeDirect({
			label: 'Normalized Target Scope',
			summary: 'Normalized checks',
			allowedActions: ['cubi_code_push_preview', 'cubicube_set_archetype'],
			target: {
				workspaceDir: '/var/tmp/cubicubes/eacctv-com',
				siteUrl: 'https://EACCTV.COM/some/path'
			},
			maxRiskLevel: 'medium',
			includesHighRisk: true,
			source: 'mcp',
			agentId: 'ocs_mcp_norm'
		});

		expect(
			hub.consumeApprovalScope(
				'cubicube_set_archetype',
				{
					workspaceDir: '/var/tmp/cubicubes/other/../eacctv-com/',
					siteUrl: 'https://eacctv.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_norm' }
			).ok
		).toBe(true);

		expect(
			hub.consumeApprovalScope(
				'cubicube_set_archetype',
				{
					workspaceDir: '/var/tmp/cubicubes/eacctv-com/../other-site',
					siteUrl: 'https://eacctv.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_norm' }
			)
		).toMatchObject({ ok: false, reason: 'target_mismatch' });

		expect(
			hub.consumeApprovalScope(
				'cubicube_set_archetype',
				{
					workspaceDir: '/var/tmp/cubicubes/eacctv-com',
					siteUrl: 'https://evil-eacctv.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_norm' }
			)
		).toMatchObject({ ok: false, reason: 'target_mismatch' });
	});

	it('keeps editor, cloud and Creator changes out of both approval bundle surfaces', async () => {
		await ensurePluginsBootstrapped();
		const tools = listMcpToolDefinitions().map((action) => action.name);
		expect(NON_BUNDLEABLE_STUDIO_ACTIONS).toEqual(NON_BUNDLEABLE_ACTIONS);
		for (const action of [
			'cubicube_verify_reserved_subdomain',
			'cubicube_prepare_platform_subdomain',
			'studio_generate_cloud_clip',
			'studio_apply_timeline_edits',
			'cubicube_store_request',
			'cubicube_store_reply',
			'cubicube_submit_evolvable'
		]) {
			expect(tools).toContain(action);
			expect(isIndividualConfirmationForced(action, {})).toBe(true);
			expect(NON_BUNDLEABLE_STUDIO_ACTIONS.has(action)).toBe(true);
		}
	});

	it('enforces NON_BUNDLEABLE_ACTIONS, replaceConfirmed forced individual confirmation, high-risk target requirement, and Wheel/Observe overrides', async () => {
		await ensurePluginsBootstrapped();
		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);

		// Forbidden MCP self-approval tool names
		expect(() => assertNoForbiddenMcpTools([{ name: 'studio_decide_scope' }])).toThrow(
			/forbidden_mcp_tool_exposed/
		);
		expect(() => assertNoForbiddenMcpTools([{ name: 'studio_approve_scope' }])).toThrow(
			/forbidden_mcp_tool_exposed/
		);

		// Non-bundleable action rejected by studio_codrive_request_scope
		const blockedBundle = await executeStudioAction(
			'studio_codrive_request_scope',
			{
				label: 'Domain Purchase Bundle',
				summary: 'Should fail fail-closed',
				actions: ['cubicube_purchase_domain'],
				target: { domainName: 'eacctv.com' }
			},
			{ hub, consent, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
		);
		expect(blockedBundle.ok).toBe(false);
		expect(blockedBundle.error).toContain('action_not_bundleable:cubicube_purchase_domain');

		// High-risk scope without target rejected
		const missingTarget = await executeStudioAction(
			'studio_codrive_request_scope',
			{
				label: 'Wildcard Promote Scope',
				summary: 'Should reject missing target',
				actions: ['cubi_code_promote_preview']
			},
			{ hub, consent, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
		);
		expect(missingTarget.ok).toBe(false);
		expect(missingTarget.error).toContain('high_risk_scope_requires_target');

		// Helper checks
		expect(isIndividualConfirmationForced('cubicube_purchase_domain', {})).toBe(true);
		expect(
			isIndividualConfirmationForced('cubicube_deploy_stack', {
				domainId: 'd1',
				replaceConfirmed: true
			})
		).toBe(true);
		expect(isIndividualConfirmationForced('cubicube_deploy_stack', { domainId: 'd1' })).toBe(false);
		expect(
			buildRelatedScopeSuggestion('cubicube_deploy_stack', { domainId: 'd1', replaceConfirmed: true })
		).toBeNull();
		expect(
			buildRelatedScopeSuggestion('cubi_code_promote_preview', {})
		).toBeNull();

		// Even with an active scope allowing cubicube_deploy_stack, replaceConfirmed: true MUST force individual confirmation
		const deployScope = hub.grantScopeDirect({
			label: 'Deploy Scope',
			summary: 'Deploy without replaceConfirmed',
			allowedActions: ['cubicube_deploy_stack'],
			target: { domainId: 'd1' },
			maxRiskLevel: 'high',
			includesHighRisk: true,
			source: 'mcp',
			agentId: 'ocs_mcp_sec'
		});
		const forcedSingle = await executeStudioAction(
			'cubicube_deploy_stack',
			{ domainId: 'd1', templateSlug: 'core-cubi-broadcaster-v2', replaceConfirmed: true },
			{ hub, consent, approvalScopeId: deployScope.id, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
		);
		expect(forcedSingle.ok).toBe(false);
		expect(forcedSingle.blockedBy).toBe('approval_invalid');

		// Observe mode & Human Priority Law override active scopes on mutating actions
		const sceneScope = hub.grantScopeDirect({
			label: 'Scene Edit Scope',
			summary: 'Update scene in codrive',
			allowedActions: ['studio_update_scene'],
			target: { projectId: 'p1' },
			maxRiskLevel: 'medium',
			includesHighRisk: false,
			source: 'mcp',
			agentId: 'ocs_mcp_sec'
		});

		hub.setMode('observe');
		const observeBlocked = await executeStudioAction(
			'studio_update_scene',
			{ projectId: 'p1', sceneId: 's1', expectedRevision: 1, patch: { bpm: 128 } },
			{ hub, consent, approvalScopeId: sceneScope.id, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
		);
		expect(observeBlocked.ok).toBe(false);
		expect(observeBlocked.blockedBy).toBe('observe_mode');

		hub.setMode('codrive');
		hub.takeTheWheel('operator_drag');
		const wheelBlocked = await executeStudioAction(
			'studio_update_scene',
			{ projectId: 'p1', sceneId: 's1', expectedRevision: 1, patch: { bpm: 128 } },
			{ hub, consent, approvalScopeId: sceneScope.id, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
		);
		expect(wheelBlocked.ok).toBe(false);
		expect(wheelBlocked.blockedBy).toBe('human_wheel');
	});

	it('wires studio_codrive_request_scope, /api/local/agent-os/mode decide_scope + revoke_scope + Approve+Allow, and MCP auto-scope execution', async () => {
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		consent.setConsent('safe_local_writes', false, 'test');

		// 1. Verify MCP tools/list advertises studio_codrive_request_scope and _approvalScopeId
		const toolDefs = listMcpToolDefinitions();
		expect(toolDefs.some((t) => t.name === 'studio_codrive_request_scope')).toBe(true);
		const pullDef = toolDefs.find((t) => t.name === 'cubi_code_pull');
		expect((pullDef?.inputSchema?.properties as Record<string, unknown>)?._approvalScopeId).toBeDefined();

		// 2. External MCP agent initializes sticky session
		const initRes = await mcpPost({
			request: makeLoopbackRequest('/api/mcp', {
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: { protocolVersion: '2025-06-18', clientInfo: { name: 'vitest', version: '1.0' } }
			})
		} as never);
		expect(initRes.status).toBe(200);
		const mcpSessionId = initRes.headers.get('mcp-session-id')!;
		expect(mcpSessionId).toMatch(/^ocs_mcp_/);

		// 3. Agent requests a workflow scope over /api/mcp
		const reqScopeRes = await mcpPost({
			request: makeLoopbackRequest(
				'/api/mcp',
				{
					jsonrpc: '2.0',
					id: 2,
					method: 'tools/call',
					params: {
						name: 'studio_codrive_request_scope',
						arguments: {
							label: 'Channel 10 Workspace',
							summary: 'Validate & push preview',
							actions: ['cubi_code_pull', 'cubi_code_push_preview'],
							target: { domainId: 'domain-ch10' },
							durationMinutes: 60,
							maxCalls: 10
						}
					}
				},
				{ 'mcp-session-id': mcpSessionId }
			)
		} as never);
		const reqScopeBody = (await reqScopeRes.json()) as {
			result?: { isError?: boolean; structuredContent?: { ok?: boolean; data?: { scope?: { id: string } } } };
		};
		expect(reqScopeBody.result?.isError).toBe(false);
		const scopeId = reqScopeBody.result?.structuredContent?.data?.scope?.id;
		expect(scopeId).toMatch(/^scp_/);

		// 4. Operator approves scope via /api/local/agent-os/mode with grantSafeLocalWrites
		const approveRes = await modePost({
			request: makeLoopbackRequest('/api/local/agent-os/mode', {
				action: 'decide_scope',
				scopeId,
				decision: 'approved',
				durationMinutes: 45,
				grantSafeLocalWrites: true
			})
		} as never);
		expect(approveRes.status).toBe(200);
		const approveJson = (await approveRes.json()) as {
			ok?: boolean;
			scope?: { status?: string; maxCalls?: number };
			snapshot?: { approvalScopes?: Array<{ id: string; status: string }> };
		};
		expect(approveJson.ok).toBe(true);
		expect(approveJson.scope?.status).toBe('active');
		expect(consent.isGranted('safe_local_writes')).toBe(true);
		expect(approveJson.snapshot?.approvalScopes?.some((s) => s.id === scopeId && s.status === 'active')).toBe(
			true
		);

		// 5. Upgrade flow on single decide_approval with grantScope creates a related scope for studio_update_scene
		const pSingle = hub.requestApproval({
			actionName: 'studio_update_scene',
			summary: 'Update BPM',
			args: { projectId: 'proj-alpha', sceneId: 'scene-1', expectedRevision: 1, patch: { bpm: 130 } },
			source: 'mcp',
			agentId: mcpSessionId
		});
		const upgradeRes = await modePost({
			request: makeLoopbackRequest('/api/local/agent-os/mode', {
				action: 'decide_approval',
				promptId: pSingle.id,
				decision: 'approved',
				grantScope: { durationMinutes: 45, includeRelated: true }
			})
		} as never);
		const upgradeJson = (await upgradeRes.json()) as {
			ok?: boolean;
			grantedScope?: { id: string; allowedActions: string[]; target?: { projectId?: string } };
		};
		expect(upgradeJson.ok).toBe(true);
		expect(upgradeJson.grantedScope?.allowedActions).toEqual([
			'studio_update_scene',
			'studio_render_timeline',
			'studio_render_director_cut'
		]);
		expect(upgradeJson.grantedScope?.target).toEqual({ projectId: 'proj-alpha' });

		// A second window can receive the decision event after the HTTP response.
		// Repeating either confirmation must leave the original grants unchanged.
		const granted = hub.getSnapshot().approvalScopes;
		for (const decision of [
			{ action: 'decide_approval', promptId: pSingle.id, decision: 'approved', grantScope: { durationMinutes: 45, includeRelated: true } },
			{ action: 'decide_scope', scopeId, decision: 'approved', durationMinutes: 60 }
		]) {
			const repeated = await modePost({
				request: makeLoopbackRequest('/api/local/agent-os/mode', decision)
			} as never);
			expect(repeated.status).toBe(409);
			expect(hub.getSnapshot().approvalScopes).toEqual(granted);
		}

		// 6. Operator revokes scope via /api/local/agent-os/mode
		const revokeRes = await modePost({
			request: makeLoopbackRequest('/api/local/agent-os/mode', {
				action: 'revoke_scope',
				scopeId
			})
		} as never);
		expect(revokeRes.status).toBe(200);
		expect(((await revokeRes.json()) as { scope?: { status?: string } }).scope?.status).toBe('revoked');
	});

	it('blocks P0-1 session spoofing & agentId leaks, P0-2 invalid siteUrl wildcard scopes, P0-3 deploy/target pivots, and P1 hydration/symlink attacks', async () => {
		await ensurePluginsBootstrapped();
		const { hub } = resetAgentOsSingletons({ consentPath: null, persistence: null });

		// P0-1a: Reserved Mcp-Session-Id ('studio-codrive') is rejected with 400
		const reservedRes = await mcpPost({
			request: makeLoopbackRequest(
				'/api/mcp',
				{
					jsonrpc: '2.0',
					id: 1,
					method: 'tools/call',
					params: { name: 'studio_codrive_get_state', arguments: {} }
				},
				{ 'mcp-session-id': 'studio-codrive' }
			)
		} as never);
		expect(reservedRes.status).toBe(400);

		// P0-1b: Spoofed unissued Mcp-Session-Id is rejected on tools/call
		const forgedRes = await mcpPost({
			request: makeLoopbackRequest(
				'/api/mcp',
				{
					jsonrpc: '2.0',
					id: 2,
					method: 'tools/call',
					params: { name: 'studio_codrive_get_state', arguments: {} }
				},
				{ 'mcp-session-id': 'ocs_mcp_forged_victim_id' }
			)
		} as never);
		const forgedJson = (await forgedRes.json()) as { error?: { data?: { code?: string } } };
		expect(forgedJson.error?.data?.code).toBe('mcp_session_required');

		// P0-1c: Initialize real session, request a scope, verify wait_signal & GET /mode redact agentId & argsPreview
		const initRes = await mcpPost({
			request: makeLoopbackRequest('/api/mcp', {
				jsonrpc: '2.0',
				id: 3,
				method: 'initialize',
				params: { protocolVersion: '2025-06-18' }
			})
		} as never);
		const validSid = initRes.headers.get('mcp-session-id')!;
		expect(validSid).toMatch(/^ocs_mcp_/);

		const waitPromise = executeStudioAction(
			'studio_codrive_wait_signal',
			{ timeoutMs: 1000, sinceSeq: 0 },
			{ hub, agentId: 'other_mcp_agent' }
		);
		hub.requestApproval({
			actionName: 'studio_update_scene',
			summary: 'Secret arg test',
			args: { projectId: 'p1', secretField: 'top-secret' },
			source: 'mcp',
			agentId: validSid
		});
		const waitOut = (await waitPromise) as { ok: boolean; data?: { events?: Array<Record<string, unknown>> } };
		const serializedWait = JSON.stringify(waitOut.data ?? {});
		expect(serializedWait).not.toContain(validSid);
		expect(serializedWait).not.toContain('top-secret');

		const modeGetRes = await modeGet({
			request: new Request('http://127.0.0.1:5185/api/local/agent-os/mode', {
				method: 'GET',
				headers: { host: '127.0.0.1:5185' }
			})
		} as never);
		const modeGetText = await modeGetRes.text();
		expect(modeGetText).not.toContain(validSid);

		// P0-2: Invalid siteUrl cannot degrade high-risk scope to wildcard (target: undefined)
		expect(
			buildRelatedScopeSuggestion('studio_publish_showrunner', {
				siteUrl: 'not-a-url',
				contentDid: 'did:ocme:x:1',
				siteDid: 'did:ocme:x:2'
			})
		).toBeNull();
		expect(
			buildRelatedScopeSuggestion('studio_publish_showrunner', {
				siteUrl: 'file:///etc/passwd',
				contentDid: 'did:ocme:x:1',
				siteDid: 'did:ocme:x:2'
			})
		).toBeNull();
		expect(
			canOfferApprovalBundle({
				id: 'apr_fake',
				actionName: 'studio_publish_showrunner',
				summary: 's',
				argsDigest: 'd',
				argsPreview: { siteUrl: 'not-a-url' },
				riskLevel: 'high',
				source: 'mcp',
				status: 'pending',
				createdAt: new Date().toISOString(),
				expiresAt: new Date().toISOString(),
				decidedAt: null
			})
		).toBe(false);
		expect(() =>
			hub.grantScopeDirect({
				label: 'Wildcard',
				summary: 'Should throw',
				allowedActions: ['studio_publish_showrunner'],
				target: { siteUrl: 'javascript:alert(1)' },
				maxRiskLevel: 'high',
				includesHighRisk: true,
				source: 'mcp',
				agentId: validSid
			})
		).toThrow(/high_risk_scope_requires_target/);

		// controlPlaneUrl alone is NOT a concrete resource target for high-risk scopes
		expect(() =>
			hub.requestApprovalScope({
				label: 'ControlPlane Wildcard',
				summary: 'Should reject controlPlaneUrl without concrete domain/site/project/workspace',
				allowedActions: ['cubi_code_promote_preview'],
				target: { controlPlaneUrl: 'https://cubicube.com' },
				maxRiskLevel: 'high',
				includesHighRisk: true,
				source: 'mcp',
				agentId: validSid
			})
		).toThrow(/high_risk_scope_requires_target/);
		expect(
			buildRelatedScopeSuggestion('cubicube_start_flow_session', {
				controlPlaneUrl: 'https://cubicube.com'
			})
		).toBeNull();

		// P0-3a: cubicube_deploy_stack domainName-only scope blocks subdomainName/parentDomain/domainId/controlPlaneUrl pivots
		const domNameScope = hub.grantScopeDirect({
			label: 'Dev Domain Only',
			summary: 'Deploy dev.example.com only',
			allowedActions: ['cubicube_deploy_stack'],
			target: { domainName: 'dev.example.com', controlPlaneUrl: 'https://dev.cubicube.com' },
			maxRiskLevel: 'high',
			includesHighRisk: true,
			source: 'mcp',
			agentId: validSid
		});
		expect(
			hub.consumeApprovalScope(
				'cubicube_deploy_stack',
				{
					domainName: 'dev.example.com',
					controlPlaneUrl: 'https://dev.cubicube.com',
					subdomainName: 'app',
					parentDomainName: 'prod.example.com'
				},
				{ scopeId: domNameScope.id, agentId: validSid }
			)
		).toMatchObject({ ok: false, reason: 'target_mismatch' });
		expect(
			hub.consumeApprovalScope(
				'cubicube_deploy_stack',
				{
					domainName: 'dev.example.com',
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: domNameScope.id, agentId: validSid }
			)
		).toMatchObject({ ok: false, reason: 'target_mismatch' });

		// P0-3b: buildRelatedScopeSuggestion preserves fields & isolates workspace-only cubi_code_push_preview
		const previewOnly = buildRelatedScopeSuggestion('cubi_code_push_preview', {
			workspaceDir: '/var/tmp/cubicubes/eacctv-com'
		});
		expect(previewOnly?.allowedActions).toEqual(['cubi_code_push_preview']);
		const ocmeSug = buildRelatedScopeSuggestion('studio_ocme_upload_publish', {
			projectId: 'p1',
			siteUrl: 'https://creatorcubi.link'
		});
		expect(ocmeSug?.allowedActions).toEqual(['studio_ocme_upload_publish']);
		expect(ocmeSug?.target).toEqual({ projectId: 'p1', siteUrl: 'https://creatorcubi.link' });

		// P1-1: Crafted persistence state fails closed on hydration
		const poisonedHub = new AgentOsSessionHub({
			initialMode: 'codrive',
			persistence: {
				load: () =>
					({
						mode: 'codrive',
						receiptDepth: 'L2',
						messages: [],
						receipts: [],
						consumedPromptIds: {},
						approvals: [
							{
								id: 'apr_bad_ts',
								actionName: 'cubi_code_pull',
								summary: 'bad',
								argsDigest: '0'.repeat(64),
								argsPreview: {},
								riskLevel: 'low',
								status: 'approved',
								createdAt: 'not-a-date',
								expiresAt: 'not-a-date',
								decidedAt: null
							}
						],
						approvalScopes: [
							{
								id: 'scp_poisoned',
								label: 'Poisoned',
								summary: 'missing source and NaN budget',
								allowedActions: ['cubi_code_pull'],
								maxRiskLevel: 'low',
								includesHighRisk: false,
								maxCalls: 99,
								usedCalls: Number.NaN,
								ttlMs: 60_000,
								status: 'active',
								createdAt: new Date().toISOString(),
								pendingExpiresAt: new Date().toISOString(),
								decidedAt: new Date().toISOString(),
								expiresAt: new Date(Date.now() + 60_000).toISOString()
							}
						]
					}) as never,
				save: () => {}
			}
		});
		expect(poisonedHub.getApproval('apr_bad_ts')).toBeNull();
		expect(poisonedHub.getApprovalScope('scp_poisoned')).toBeNull();

		// P1-2: Real symlink pointing to a sibling directory is caught by realpath canonicalization
		const tmpRoot = mkdtempSync(join(tmpdir(), 'ocs-symlink-scope-'));
		try {
			const realSiteA = join(tmpRoot, 'site-a');
			const realSiteB = join(tmpRoot, 'site-b');
			const linkToB = join(tmpRoot, 'alias-a');
			mkdirSync(realSiteA, { recursive: true });
			mkdirSync(realSiteB, { recursive: true });
			symlinkSync(realSiteB, linkToB);

			const symScope = hub.grantScopeDirect({
				label: 'Site A Workspace',
				summary: 'Canonical path lock',
				allowedActions: ['cubi_code_push_preview'],
				target: { workspaceDir: realSiteA },
				maxRiskLevel: 'low',
				includesHighRisk: false,
				source: 'mcp',
				agentId: validSid
			});
			expect(
				hub.consumeApprovalScope(
					'cubi_code_push_preview',
					{ workspaceDir: linkToB },
					{ scopeId: symScope.id, agentId: validSid }
				)
			).toMatchObject({ ok: false, reason: 'target_mismatch' });
		} finally {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it('allows domain-bound scopes with metadata domainName/siteUrl and parentDomainId on cubicube_prepare_subdomain', () => {
		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const target = {
			domainId: 'domain-cubisync-1',
			domainName: 'cubisync.link',
			siteUrl: 'https://cubisync.link',
			controlPlaneUrl: 'https://cubicube.com'
		};
		const scope = hub.grantScopeDirect({
			label: 'cubisync.link Domain Workflow',
			summary: 'Pull, preview, promote, DNS, and subdomain prep on cubisync.link',
			allowedActions: [
				'cubi_code_pull',
				'cubi_code_push_preview',
				'cubi_code_promote_preview',
				'cubicube_create_dns_record',
				'cubicube_delete_dns_record',
				'cubicube_prepare_subdomain',
				'cubicube_deploy_stack'
			],
			target,
			maxRiskLevel: 'high',
			includesHighRisk: true,
			maxCalls: 25,
			source: 'mcp',
			agentId: 'ocs_mcp_dogfood'
		});

		// Bug A: tools that take domainId (+ controlPlaneUrl) and omit domainName/siteUrl match canonical domainId
		expect(
			hub.consumeApprovalScope(
				'cubi_code_pull',
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);
		expect(
			hub.consumeApprovalScope(
				'cubi_code_push_preview',
				{
					domainId: 'domain-cubisync-1',
					workspaceDir: '/var/tmp/cubicubes/cubisync-link',
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);
		expect(
			hub.consumeApprovalScope(
				'cubi_code_promote_preview',
				{
					domainId: 'domain-cubisync-1',
					previewId: 'prev_123',
					artifactSha256: 'a'.repeat(64),
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);
		expect(
			matchesScopeTarget(
				target,
				{
					domainId: 'domain-cubisync-1',
					previewId: 'prev_123',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubi_code_preview_ticket'
			)
		).toBe(true);
		expect(
			hub.consumeApprovalScope(
				'cubicube_create_dns_record',
				{
					domainId: 'domain-cubisync-1',
					type: 'TXT',
					host: '@',
					answer: 'v=spf1 ~all',
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);
		expect(
			hub.consumeApprovalScope(
				'cubicube_delete_dns_record',
				{
					domainId: 'domain-cubisync-1',
					recordId: 42,
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);
		expect(
			hub.consumeApprovalScope(
				'cubicube_deploy_stack',
				{
					domainId: 'domain-cubisync-1',
					templateSlug: 'core-cubi-creator-v2',
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);
		expect(
			hub.consumeApprovalScope(
				'cubicube_deploy_stack',
				{
					domainId: 'domain-cubisync-1',
					domainName: 'CUBISYNC.LINK',
					templateSlug: 'core-cubi-creator-v2',
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);

		// Bug B: cubicube_prepare_subdomain passes parentDomainId (both with metadata target and minimal target)
		expect(
			hub.consumeApprovalScope(
				'cubicube_prepare_subdomain',
				{
					parentDomainId: 'domain-cubisync-1',
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				{ scopeId: scope.id, agentId: 'ocs_mcp_dogfood' }
			).ok
		).toBe(true);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1' },
				{ parentDomainId: 'domain-cubisync-1', subdomainName: 'radio' },
				'cubicube_prepare_subdomain'
			)
		).toBe(true);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
				{
					domainId: 'domain-cubisync-1',
					parentDomainId: 'domain-cubisync-1',
					subdomainName: 'studio',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(true);
	});

	it('fails closed on adversarial target mismatches, domainName-only omission, parentDomainId pivots, controlPlaneUrl pivots, and workspaceDir omission/traversal', async () => {
		await ensurePluginsBootstrapped();
		const fullTarget = {
			domainId: 'domain-cubisync-1',
			domainName: 'cubisync.link',
			siteUrl: 'https://cubisync.link',
			controlPlaneUrl: 'https://cubicube.com'
		};

		// High #1: When target.controlPlaneUrl is set, omitting or passing empty/whitespace controlPlaneUrl MUST fail closed
		expect(
			matchesScopeTarget(fullTarget, { domainId: 'domain-cubisync-1' }, 'cubi_code_pull')
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: '' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: '   ' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1' },
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: '' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1' },
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: '   ' },
				'cubi_code_pull'
			)
		).toBe(false);

		// High #2: domainIdMatched omission of domainName/siteUrl is restricted strictly to DOMAIN_ID_AUTHORITATIVE_ACTIONS
		for (const nonAuthoritativeAction of [
			'cubicube_set_archetype',
			'cubicube_connect_site',
			'studio_publish_showrunner',
			'custom_unknown_action',
			undefined
		]) {
			expect(
				matchesScopeTarget(
					fullTarget,
					{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
					nonAuthoritativeAction
				)
			).toBe(false);
			expect(
				matchesScopeTarget(
					{ domainId: 'domain-cubisync-1', siteUrl: 'https://cubisync.link' },
					{ domainId: 'domain-cubisync-1' },
					nonAuthoritativeAction
				)
			).toBe(false);
			expect(
				matchesScopeTarget(
					{ domainId: 'domain-cubisync-1', domainName: 'cubisync.link' },
					{ domainId: 'domain-cubisync-1' },
					nonAuthoritativeAction
				)
			).toBe(false);
		}

		// Mismatched or malformed explicit domainName MUST fail even when domainId matches
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					domainName: 'evil.com',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{ domainId: 'domain-cubisync-1', domainName: '', controlPlaneUrl: 'https://cubicube.com' },
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					domainName: '   ',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					domainName: null,
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);

		// Mismatched or malformed explicit siteUrl MUST fail even when domainId matches
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					siteUrl: 'https://evil.com',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					siteUrl: 'javascript:alert(1)',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{ domainId: 'domain-cubisync-1', siteUrl: '', controlPlaneUrl: 'https://cubicube.com' },
				'cubi_code_pull'
			)
		).toBe(false);

		// When target has ONLY domainName or ONLY siteUrl (no target.domainId), omission MUST fail even if caller supplies domainId
		expect(
			matchesScopeTarget(
				{ domainName: 'cubisync.link' },
				{ domainId: 'domain-cubisync-1' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ siteUrl: 'https://cubisync.link' },
				{ domainId: 'domain-cubisync-1' },
				'cubi_code_pull'
			)
		).toBe(false);

		// Tools without domainId cannot satisfy a scope that binds target.domainId
		expect(
			matchesScopeTarget(
				fullTarget,
				{ siteUrl: 'https://cubisync.link', archetypeId: 'music-dj' },
				'cubicube_set_archetype'
			)
		).toBe(false);

		// High #3: cubicube_prepare_subdomain ALWAYS requires target.domainId and validates parentDomainId/parentDomainName
		expect(
			matchesScopeTarget(
				undefined,
				{ parentDomainId: 'domain-cubisync-1', subdomainName: 'live' },
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{},
				{ parentDomainId: 'domain-cubisync-1', subdomainName: 'live' },
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainName: 'cubisync.link' },
				{
					domainName: 'cubisync.link',
					parentDomainId: 'domain-any',
					subdomainName: 'live'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					parentDomainId: 'domain-other',
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					parentDomainId: 'domain-other',
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-other',
					parentDomainId: 'domain-cubisync-1',
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					parentDomainId: 'domain-cubisync-1',
					parentDomainName: 'evil.com',
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					parentDomainId: 'domain-cubisync-1',
					parentDomainName: 123,
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
				{
					parentDomainId: 'domain-cubisync-1',
					parentDomainName: 'cubisync.link',
					subdomainName: 'live',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_prepare_subdomain'
			)
		).toBe(false);

		// parentDomainId MUST NOT satisfy target.domainId on cubicube_deploy_stack or any other non-allowlisted action
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					parentDomainId: 'domain-cubisync-1',
					subdomainName: 'live',
					templateSlug: 'core-cubi-creator-v2',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					parentDomainId: 'domain-cubisync-1',
					subdomainName: 'live',
					templateSlug: 'core-cubi-creator-v2',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					subdomainName: 'live',
					templateSlug: 'core-cubi-creator-v2',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					parentDomainName: 'cubisync.link',
					templateSlug: 'core-cubi-creator-v2',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		// Medium #5: non-string / empty pivot fields and arbitrary domainName on domainId-only cubicube_deploy_stack
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					subdomainName: 123,
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					parentDomainId: {},
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					domainId: 'domain-cubisync-1',
					parentDomainName: null,
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
				{
					domainId: 'domain-cubisync-1',
					domainName: 'evil.com',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_deploy_stack'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{ parentDomainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{
					parentDomainId: 'domain-cubisync-1',
					type: 'TXT',
					host: '@',
					answer: 'v=spf1',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubicube_create_dns_record'
			)
		).toBe(false);

		// controlPlaneUrl cross-environment pivots and malformed types fail closed
		expect(
			matchesScopeTarget(
				fullTarget,
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://dev.cubicube.com' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1' },
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://dev.cubicube.com' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://dev.cubicube.com' },
				{ domainId: 'domain-cubisync-1' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				fullTarget,
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 12345 },
				'cubi_code_pull'
			)
		).toBe(false);

		// workspaceDir MUST remain strictly required even when domainId matches (blocks omission & traversal)
		const workspaceBoundTarget = {
			...fullTarget,
			workspaceDir: '/var/tmp/cubicubes/cubisync-link'
		};
		expect(
			matchesScopeTarget(
				workspaceBoundTarget,
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				workspaceBoundTarget,
				{
					domainId: 'domain-cubisync-1',
					workspaceDir: '/var/tmp/cubicubes/cubisync-link/../other-site',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubi_code_push_preview'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				workspaceBoundTarget,
				{
					domainId: 'domain-cubisync-1',
					workspaceDir: '/var/tmp/cubicubes/cubisync-link',
					controlPlaneUrl: 'https://cubicube.com'
				},
				'cubi_code_push_preview'
			)
		).toBe(true);

		// projectId MUST remain strictly required even when domainId matches
		expect(
			matchesScopeTarget(
				{ ...fullTarget, projectId: 'proj-1' },
				{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
				'cubi_code_pull'
			)
		).toBe(false);

		// Medium #5: Prototype-inherited args and unknown/unrecognized target keys MUST fail closed
		const inheritedArgs = Object.create({
			domainId: 'domain-cubisync-1',
			controlPlaneUrl: 'https://cubicube.com'
		}) as Record<string, unknown>;
		expect(matchesScopeTarget(fullTarget, inheritedArgs, 'cubi_code_pull')).toBe(false);
		expect(
			matchesScopeTarget(
				{ bogus: 'x' } as never,
				{ domainId: 'domain-cubisync-1' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1', bogus: 'x' } as never,
				{ domainId: 'domain-cubisync-1' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: undefined },
				{ domainId: 'domain-cubisync-1' },
				'cubi_code_pull'
			)
		).toBe(false);

		// Unsanitized/malformed target fields fail closed even when domainId matches
		expect(
			matchesScopeTarget(
				{ domainId: '   ', domainName: 'cubisync.link' },
				{ domainId: '   ', domainName: 'cubisync.link' },
				'cubi_code_pull'
			)
		).toBe(false);
		expect(
			matchesScopeTarget(
				{ domainId: 'domain-cubisync-1', siteUrl: 'javascript:alert(1)' },
				{ domainId: 'domain-cubisync-1' },
				'cubi_code_pull'
			)
		).toBe(false);

		// Medium #4: studio_codrive_request_scope MUST reject partial invalid target fields (no silent broadening)
		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);
		for (const badTarget of [
			{ domainId: 'domain-cubisync-1', siteUrl: 'javascript:alert(1)' },
			{ domainId: 'domain-cubisync-1', controlPlaneUrl: 'ftp://evil.example.com' },
			{ domainId: 'domain-cubisync-1', workspaceDir: '/tmp/bad\0dir' },
			{ domainId: 'domain-cubisync-1', domainName: '   ' }
		]) {
			const res = await executeStudioAction(
				'studio_codrive_request_scope',
				{
					label: 'Partial Invalid Target',
					summary: 'Must reject dropped target field instead of broadening',
					actions: ['cubi_code_pull'],
					target: badTarget
				},
				{ hub, consent, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
			);
			expect(res.ok).toBe(false);
			expect(res.error).toContain('invalid_scope_target');
		}
		expect(hub.listVisibleApprovalScopes()).toHaveLength(0);

		// Medium #5: parseSafeDomainId enforced on cubicube_manage_url_forward, cubicube_list_subdomains, and cubicube_enable_www
		for (const badId of ['../other', 'dom/evil', 'dom?x=1', '..']) {
			const fwdRes = await executeStudioAction(
				'cubicube_manage_url_forward',
				{ domainId: badId, operation: 'list' },
				{ hub, consent, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
			);
			expect(fwdRes.ok).toBe(false);
			expect(fwdRes.blockedBy).toBe('validation_error');
			expect(fwdRes.error).toContain('invalid_domain_id');

			const subRes = await executeStudioAction(
				'cubicube_list_subdomains',
				{ domainId: badId },
				{ hub, consent, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
			);
			expect(subRes.ok).toBe(false);
			expect(subRes.blockedBy).toBe('validation_error');
			expect(subRes.error).toContain('invalid_domain_id');

			const wwwRes = await executeStudioAction(
				'cubicube_enable_www',
				{ domainId: badId },
				{ hub, consent, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
			);
			expect(wwwRes.ok).toBe(false);
			expect(wwwRes.blockedBy).toBe('validation_error');
			expect(wwwRes.error).toContain('invalid_domain_id');
		}

		// High #1 end-to-end in executeStudioAction: explicit controlPlaneUrl required when scope binds it,
		// and empty/whitespace controlPlaneUrl rejected fail-closed
		const cpBoundScope = hub.grantScopeDirect({
			label: 'Prod Control Plane Scope',
			summary: 'Strictly bound to prod controlPlaneUrl',
			allowedActions: ['cubicube_enable_www'],
			target: { domainId: 'domain-cubisync-1', controlPlaneUrl: 'https://cubicube.com' },
			maxRiskLevel: 'high',
			includesHighRisk: true,
			source: 'mcp',
			agentId: 'ocs_mcp_sec'
		});
		const omittedCpRes = await executeStudioAction(
			'cubicube_enable_www',
			{ domainId: 'domain-cubisync-1' },
			{ hub, consent, approvalScopeId: cpBoundScope.id, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
		);
		expect(omittedCpRes.ok).toBe(false);
		expect(omittedCpRes.blockedBy).toBe('approval_invalid');
		expect(omittedCpRes.error).toContain('target_mismatch');

		const emptyCpRes = await executeStudioAction(
			'cubicube_enable_www',
			{ domainId: 'domain-cubisync-1', controlPlaneUrl: '   ' },
			{ hub, consent, approvalScopeId: cpBoundScope.id, approvalSource: 'mcp', agentId: 'ocs_mcp_sec' }
		);
		expect(emptyCpRes.ok).toBe(false);
		expect(emptyCpRes.blockedBy).toBe('approval_invalid');
		expect(emptyCpRes.error).toContain('target_mismatch');
	});
});

describe('Pegasus deployment windows', () => {
	const controlPlaneUrl = 'https://cubicube.com' as const;
	const domainIds = Array.from({ length: 6 }, (_, i) => 'domain-qa-' + i);
	const action = 'cubicube_deploy_stack';
	const deploymentWindow = { controlPlaneUrl, domainIds };
	const input = {
		label: 'QA fleet',
		summary: 'Verify test sites',
		source: 'mcp' as const,
		agentId: 'test-session',
		allowedActions: [action],
		includesHighRisk: true,
		maxRiskLevel: 'high' as const,
		deploymentWindow,
		ttlMs: 480 * 60_000,
		maxCalls: 12
	};
	const args = { domainId: domainIds[0], controlPlaneUrl };
	afterEach(() => vi.useRealTimers());

	it('starts eight hours at the operator decision, shares the budget and expires on the boundary', () => {
		vi.useFakeTimers();
		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const { id } = hub.requestApprovalScope(input);
		const use = (extra = {}, agentId = input.agentId) =>
			hub.consumeApprovalScope(action, { ...args, ...extra }, { scopeId: id, agentId });
		expect(use().ok).toBe(false);
		vi.advanceTimersByTime(13 * 60_000);
		const grant = hub.decideApprovalScope(id, 'approved', { ttlMs: 600 * 60_000, maxCalls: 99 });
		expect(grant).toMatchObject({
			status: 'active',
			maxCalls: 12,
			expiresAt: new Date(Date.now() + input.ttlMs).toISOString()
		});
		for (const extra of [
			{ domainId: 'unlisted' },
			{ domainId: 'domain-qa-0 ' },
			{ controlPlaneUrl: undefined },
			{ controlPlaneUrl: 'https://dev.cubicube.com' },
			{ controlPlaneUrl: controlPlaneUrl + '/path' },
			{ replaceConfirmed: true },
			{ platformDomain: 'cubicubes.ai' },
			{ flowSlug: 'new-flow' },
			{ buildFlowSessionId: 'flow-a' },
			{ domainName: 'other.example' },
			{ parentDomainId: 'parent' },
			{ parentDomainName: 'other.example' },
			{ subdomainName: 'new' }
		]) {
			expect(use(extra)).toMatchObject({ ok: false, reason: 'target_mismatch' });
		}
		expect(use({}, 'another-session').reason).toBe('agent_mismatch');
		expect(
			hub.consumeApprovalScope('cubicube_start_flow_session', args, { agentId: input.agentId, scopeId: id })
				.reason
		).toBe('action_not_allowed');
		expect(hub.getApprovalScope(id)?.usedCalls).toBe(0);
		vi.advanceTimersByTime(input.ttlMs - 1);
		for (const domainId of domainIds) expect(use({ domainId }).ok).toBe(true);
		expect(hub.getApprovalScope(id)?.usedCalls).toBe(6);
		vi.advanceTimersByTime(1);
		expect(use().reason).toBe('expired');
	});

	it('restores only well formed windows, shares the call limit across sites, and revokes immediately', () => {
		let saved: unknown;
		const create = () =>
			new AgentOsSessionHub({
				initialMode: 'codrive',
				persistence: {
					load: () => saved as never,
					save: (state) => {
						saved = structuredClone(state);
					}
				}
			});
		const hub = create();
		const { id } = hub.requestApprovalScope(input);
		hub.decideApprovalScope(id, 'approved', { ttlMs: 60 * 60_000, maxCalls: 2 });
		const session = { agentId: input.agentId, scopeId: id };
		expect(hub.consumeApprovalScope(action, args, session).ok).toBe(true);
		const restored = create();
		expect(restored.getApprovalScope(id)).toMatchObject({
			deploymentWindow,
			ttlMs: 60 * 60_000,
			usedCalls: 1
		});
		expect(
			restored.consumeApprovalScope(action, { ...args, domainId: domainIds[5] }, { agentId: input.agentId })
				.ok
		).toBe(true);
		expect(restored.consumeApprovalScope(action, args, session).reason).toBe('budget_exhausted');
		restored.revokeApprovalScope(id);
		expect(create().consumeApprovalScope(action, args, session).reason).toBe('not_active');
		for (const bad of [
			{ deploymentWindow: { ...deploymentWindow, domainIds: [] } },
			{ deploymentWindow: undefined },
			{ maxCalls: null },
			{ ttlMs: null },
			{ decidedAt: new Date(Date.now() + 60_000).toISOString() },
			{ revokedAt: new Date().toISOString() },
			{ expiresAt: new Date(Date.now() + 10 * 60 * 60_000).toISOString() },
			{ allowedActions: [action, 'cubi_code_pull'] }
		]) {
			const record = { ...restored.getApprovalScope(id), revokedAt: null, ...bad, status: 'active', usedCalls: 0 };
			saved = { ...(saved as object), approvalScopes: [record] };
			expect(create().getApprovalScope(id)).toBeNull();
		}
	});

	it('accepts a deployment-only MCP request and keeps local consent independent', async () => {
		await ensurePluginsBootstrapped();
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		consent.setConsent('safe_local_writes', false, 'test');
		const request = (extra = {}) =>
			executeStudioAction(
				'studio_codrive_request_scope',
				{
					label: input.label,
					summary: input.summary,
					actions: [action],
					deploymentWindow,
					durationMinutes: 480,
					...extra
				},
				{ hub, consent, approvalSource: 'mcp', agentId: input.agentId }
			);
		for (const invalid of [
			{ target: args },
			{ durationMinutes: 481 },
			{ actions: [action, 'cubi_code_pull'] },
			{ deploymentWindow: undefined, target: args },
			{ deploymentWindow: { controlPlaneUrl, domainIds: ['*'] } },
			{ deploymentWindow: { controlPlaneUrl, domainIds: ['a', 'a'] } },
			{ deploymentWindow: { controlPlaneUrl, domainIds: [] } }
		]) {
			expect((await request(invalid)).ok).toBe(false);
		}
		expect(hub.listVisibleApprovalScopes()).toHaveLength(0);
		hub.setReceiptDepth('L3');
		const result = await request();
		expect(result.ok).toBe(true);
		expect(result.receipt?.rawTrace).toEqual({ redacted: true });
		expect(JSON.stringify(result)).not.toContain(input.agentId);
		expect(() => hub.requestApprovalScope({...input,source:'ui',agentId:undefined})).toThrow();
		const restored = new AgentOsSessionHub({persistence:{
			load:()=>({receipts:[{...result.receipt,rawTrace:{output:input.agentId}}]}) as never,
			save:()=>{}
		}});
		expect(restored.getSnapshot().recentReceipts[0].rawTrace).toEqual({redacted:true});
		const [pending] = hub.listVisibleApprovalScopes();
		const res = await modePost({
			request: makeLoopbackRequest('/api/local/agent-os/mode', {
				action: 'decide_scope',
				decision: 'approved',
				scopeId: pending.id,
				durationMinutes: 480,
				grantSafeLocalWrites: true
			})
		} as never);
		expect(await res.json()).toMatchObject({
			scope: { status: 'active', ttlMs: input.ttlMs, deploymentWindow }
		});
		expect(consent.isGranted('safe_local_writes')).toBe(false);
	});

	it('links refused, thrown and queued requests to the deployment scope', async () => {
		await ensurePluginsBootstrapped();
		const {hub,consent}=resetAgentOsSingletons({consentPath:null,persistence:null});
		hub.setMode('codrive');
		hub.setReceiptDepth('L3');
		const {id}=hub.requestApprovalScope(input);
		hub.decideApprovalScope(id,'approved');
		const run=vi.spyOn(getStudioAction(action)!, 'run');
		try {
			run.mockResolvedValueOnce({ok:false,error:'unavailable'})
				.mockRejectedValueOnce(new Error('timeout'))
				.mockResolvedValueOnce({ok:true,status:'queued'});
			for(const ok of [false,false,true]){
				const result=await executeStudioAction(action,{...args,coreCubiId:'fixture'},
					{hub,consent,approvalSource:'mcp',agentId:input.agentId, approvalScopeId:id});
				expect(result).toMatchObject({ok,approvalScopeId:id,receipt:{ok,details:{approvalScopeId:id},rawTrace:{redacted:true}}});
			}
			expect(hub.getApprovalScope(id)?.usedCalls).toBe(3);
		} finally { run.mockRestore(); }
	});
});

describe('Scoped maintenance updates', () => {
	it('uses one deployment window across six independent second builds, with and without prompts', async () => {
		await ensurePluginsBootstrapped();
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		hub.setMode('codrive');
		const action = 'cubicube_deploy_stack';
		const controlPlaneUrl = 'https://cubicube.com';
		const domainIds = Array.from({ length: 6 }, (_, i) => 'domain-test-' + i);
		const agentId = 'test-window-session';
		const grant = hub.requestApprovalScope({
			label: 'QA sites',
			summary: 'Update existing sites',
			allowedActions: [action],
			source: 'mcp',
			agentId,
			maxRiskLevel: 'high',
			includesHighRisk: true,
			deploymentWindow: { controlPlaneUrl, domainIds },
			maxCalls: 12
		});
		hub.decideApprovalScope(grant.id, 'approved');
		const options = { hub, consent, approvalSource: 'mcp' as const, agentId, approvalScopeId: grant.id };
		const run = vi.spyOn(getStudioAction(action)!, 'run').mockResolvedValue({ ok: true, status: 'queued' });
		try {
			for (const aiPrompt of [undefined, 'Increase the spacing between cards']) {
				const results = await Promise.all(domainIds.map(domainId =>
					executeStudioAction(action, {
						domainId,
						controlPlaneUrl,
						clientOperationId: crypto.randomUUID(),
						incremental: true,
						...(aiPrompt ? { aiPrompt } : {})
					}, options)
				));
				for (const result of results) expect(result).toMatchObject({ ok: true, approvalScopeId: grant.id });
			}
			expect(run).toHaveBeenCalledTimes(12);
			expect(hub.getApprovalScope(grant.id)?.usedCalls).toBe(12);
			const denied = await executeStudioAction(action, {
				domainId: domainIds[0], controlPlaneUrl, clientOperationId: crypto.randomUUID(), incremental: true
			}, options);
			expect(denied).toMatchObject({ ok: false, blockedBy: 'approval_invalid' });
			expect(run).toHaveBeenCalledTimes(12);
		} finally {
			run.mockRestore();
		}
	});
});

describe('Domain purchase contact approval binding, PII redaction, and MCP error propagation', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([true, false])('rejects a stale window reversing renewal after approval (%s)', async (accepted) => {
		const { hub } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		const { id } = hub.requestApproval({
			actionName: 'cubicube_purchase_domain',
			summary: 'Review registration',
			args: {
				domain: 'shop.example',
				renewalTerms: { version: 'domain-renewal-v1', domain: 'shop.example', years: 1 }
			}
		});
		const decide = (domainRenewalAccepted: boolean) =>
			modePost({
				request: makeLoopbackRequest('/api/local/agent-os/mode', {
					action: 'decide_approval',
					decision: 'approved',
					promptId: id,
					domainRenewalAccepted
				})
			} as never);
		expect((await decide(accepted)).status).toBe(200);
		const stale = await decide(!accepted);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toEqual({ ok: false, error: 'domain_approval_already_decided' });
		expect(hub.getApproval(id)?.domainRenewalAccepted).toBe(accepted);
	});

	it('rejects restored or cross-session prompts and direct checkout calls without a private binding', async () => {
		vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-owner');
		await ensurePluginsBootstrapped();
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		hub.setMode('codrive');
		const actionName = 'cubicube_purchase_domain';
		const options = { hub, consent, agentId: 'fixture-agent', approvalSource: 'mcp' as const };
		const args = { domain: 'test.example', controlPlaneUrl: 'https://cubicube.com' };
		const requested = await executeStudioAction(actionName, args, options);
		const id = requested.approvalPrompt!.id;
		const approved = hub.decideApproval(id, 'approved')!;
		const restored = new AgentOsSessionHub({
			persistence: {
				load: () => ({
					mode: 'codrive',
					receiptDepth: 'L1',
					messages: [],
					receipts: [],
					approvals: [structuredClone(approved)],
					consumedPromptIds: {}
				}),
				save: () => {}
			}
		});
		for (const changed of [
			{ hub: restored },
			{ agentId: undefined },
			{ agentId: 'other-agent' },
			{ approvalSource: 'ui' as const }
		]) {
			const rejected = await executeStudioAction(actionName, args, {
				...options,
				approvalPromptId: id,
				...changed
			});
			expect(rejected.blockedBy).toBe('approval_invalid');
		}
		const direct = await getStudioAction(actionName)!.run(
			{ ...args, _approvalPromptId: id, renewalConsent: { accepted: true } },
			{ hub, consent }
		);
		expect(direct).toMatchObject({ ok: false, code: 'DOMAIN_APPROVAL_INVALID' });
	});
	const validContact = {
		firstName: 'Jane',
		lastName: 'Creator',
		email: 'jane@example.com',
		phone: '+1 555-010-9999',
		address1: '742 Evergreen Terrace',
		city: 'Austin',
		state: 'TX',
		zip: '78701',
		country: 'us'
	};

	it('binds cubicube_purchase_domain contact to argsDigest, enriches approval summary, and redacts contact PII in TOOL_CALL_START', async () => {
		vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-owner');
		await ensurePluginsBootstrapped();
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		hub.setMode('codrive');

		const actionDef = getStudioAction('cubicube_purchase_domain');
		expect(actionDef).toBeDefined();
		const capturedArgs: Array<Record<string, unknown>> = [];
		const runSpy = vi.spyOn(actionDef!, 'run').mockImplementation((args) => {
			capturedArgs.push(args as Record<string, unknown>);
			return {
				ok: true,
				status: 'checkout_required',
				orderId: 'ord_test_1',
				sessionId: 'cs_test_1',
				checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_1'
			};
		});

		const toolStartEvents: Array<Record<string, unknown>> = [];
		const unsubscribe = hub.subscribe((ev) => {
			if (ev.type === 'TOOL_CALL_START') {
				toolStartEvents.push(ev.payload as Record<string, unknown>);
			}
		});

		try {
			const agentId = 'ocs_mcp_domain_contact_test';
			const purchaseArgs = {
				domain: 'studiohub.tv',
				mode: 'checkout' as const,
				useCredits: true,
				controlPlaneUrl: 'https://cubicube.com',
				contact: validContact
			};

			// 1. First call blocks for individual operator approval with enriched summary and full retryWith
			const blocked = await executeStudioAction('cubicube_purchase_domain', purchaseArgs, {
				hub,
				consent,
				approvalSource: 'mcp',
				agentId
			});
			expect(blocked.ok).toBe(false);
			expect(blocked.blockedBy).toBe('approval_required');
			expect(blocked.approvalPrompt?.summary).toContain('studiohub.tv');
			expect(blocked.approvalPrompt?.summary).toContain('mode=checkout');
			expect(blocked.approvalPrompt?.summary).toContain('useCredits=true');
			expect(blocked.approvalPrompt?.summary).toContain('https://cubicube.com');
			expect(blocked.retryWith?.contact).toMatchObject({
				firstName: 'Jane',
				email: 'jane@example.com',
				country: 'US'
			});

			const promptId = blocked.approvalPrompt!.id;
			hub.decideApproval(promptId, 'approved');

			// 2. Modified contact MUST be rejected with args_digest_mismatch
			const tampered = await executeStudioAction(
				'cubicube_purchase_domain',
				{
					...purchaseArgs,
					contact: { ...validContact, email: 'attacker@evil.example' }
				},
				{
					hub,
					consent,
					approvalPromptId: promptId,
					approvalSource: 'mcp',
					agentId
				}
			);
			expect(tampered.ok).toBe(false);
			expect(tampered.blockedBy).toBe('approval_invalid');
			expect(tampered.error).toContain('args_digest_mismatch');
			expect(runSpy).not.toHaveBeenCalled();

			// 3. Exact approved contact executes cleanly and redacts PII from TOOL_CALL_START eventArgs
			const executed = await executeStudioAction('cubicube_purchase_domain', purchaseArgs, {
				hub,
				consent,
				approvalPromptId: promptId,
				approvalSource: 'mcp',
				agentId
			});
			expect(executed.ok).toBe(true);
			expect(runSpy).toHaveBeenCalledTimes(1);
			expect(capturedArgs[0].contact).toMatchObject({
				firstName: 'Jane',
				lastName: 'Creator',
				email: 'jane@example.com',
				country: 'US'
			});

			expect(toolStartEvents).toHaveLength(1);
			const startArgs = toolStartEvents[0].args as Record<string, unknown>;
			expect(startArgs.contact).toEqual({ provided: true, country: 'US' });
			const serializedStart = JSON.stringify(toolStartEvents[0]);
			expect(serializedStart).not.toContain('jane@example.com');
			expect(serializedStart).not.toContain('742 Evergreen Terrace');
			expect(serializedStart).not.toContain('555-010-9999');
			expect(serializedStart).not.toContain('78701');
		} finally {
			unsubscribe();
			runSpy.mockRestore();
		}
	});

	it('propagates ok: false and MCP isError: true when domain actions return { ok: false }', async () => {
		vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-owner');
		await ensurePluginsBootstrapped();
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		hub.setMode('codrive');

		const initRes = await mcpPost({
			request: makeLoopbackRequest('/api/mcp', {
				jsonrpc: '2.0',
				id: 101,
				method: 'initialize',
				params: { protocolVersion: '2025-06-18', clientInfo: { name: 'vitest', version: '1.0' } }
			})
		} as never);
		const mcpSessionId = initRes.headers.get('mcp-session-id')!;

		const searchSpy = vi.spyOn(getStudioAction('cubicube_search_domains')!, 'run').mockResolvedValue({
			ok: false,
			results: [],
			code: 'RATE_LIMITED',
			httpStatus: 429,
			retryAfterSeconds: 30,
			error: 'Rate limit exceeded'
		});
		const previewSpy = vi
			.spyOn(getStudioAction('cubicube_preview_domain_purchase')!, 'run')
			.mockResolvedValue({
				ok: false,
				code: 'UNSUPPORTED_TLD',
				httpStatus: 400,
				error: 'Unsupported TLD'
			});
		const statusSpy = vi
			.spyOn(getStudioAction('cubicube_get_domain_order_status')!, 'run')
			.mockResolvedValue({
				ok: false,
				code: 'NOT_FOUND',
				httpStatus: 404,
				error: 'Order not found'
			});
		const purchaseSpy = vi.spyOn(getStudioAction('cubicube_purchase_domain')!, 'run').mockResolvedValue({
			ok: false,
			code: 'CONTACT_REQUIRED',
			httpStatus: 400,
			requiresContact: true,
			error: 'Contact information is required'
		});

		try {
			const mcpSearch = await mcpPost({
				request: makeLoopbackRequest(
					'/api/mcp',
					{
						jsonrpc: '2.0',
						id: 102,
						method: 'tools/call',
						params: { name: 'cubicube_search_domains', arguments: { domains: ['a.tv'] } }
					},
					{ 'mcp-session-id': mcpSessionId }
				)
			} as never);
			const searchJson = (await mcpSearch.json()) as {
				result?: { isError?: boolean; structuredContent?: { ok?: boolean; error?: string } };
			};
			expect(searchJson.result?.isError).toBe(true);
			expect(searchJson.result?.structuredContent).toMatchObject({
				ok: false,
				error: 'Rate limit exceeded'
			});

			const previewExec = await executeStudioAction(
				'cubicube_preview_domain_purchase',
				{ domain: 'a.bad' },
				{ hub, consent }
			);
			expect(previewExec).toMatchObject({ ok: false, error: 'Unsupported TLD' });

			const statusExec = await executeStudioAction(
				'cubicube_get_domain_order_status',
				{ orderId: 'ord_missing' },
				{ hub, consent }
			);
			expect(statusExec).toMatchObject({ ok: false, error: 'Order not found' });

			// The omitted control plane resolves to the actual origin before approval.
			const reqPurchase = await executeStudioAction(
				'cubicube_purchase_domain',
				{ domain: 'needs-contact.tv', mode: 'checkout' },
				{ hub, consent, approvalSource: 'mcp', agentId: mcpSessionId }
			);
			expect(reqPurchase.approvalPrompt?.summary).toContain('controlPlaneUrl=https://cubicube.com');
			expect(reqPurchase.approvalPrompt?.summary).toContain('useCredits=default');
			hub.decideApproval(reqPurchase.approvalPrompt!.id, 'approved');
			const purchaseExec = await executeStudioAction(
				'cubicube_purchase_domain',
				{ domain: 'needs-contact.tv', mode: 'checkout' },
				{
					hub,
					consent,
					approvalPromptId: reqPurchase.approvalPrompt!.id,
					approvalSource: 'mcp',
					agentId: mcpSessionId
				}
			);
			expect(purchaseExec).toMatchObject({
				ok: false,
				error: 'Contact information is required',
				data: { ok: false, requiresContact: true }
			});
		} finally {
			searchSpy.mockRestore();
			previewSpy.mockRestore();
			statusSpy.mockRestore();
			purchaseSpy.mockRestore();
		}
	});
});

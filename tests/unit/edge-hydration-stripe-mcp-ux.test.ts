// SPDX-License-Identifier: MIT
import {
	extractProposals,
	getControlPlaneDomainOrderStatus,
	hydrateSingleCubiCube,
	MAX_DOMAIN_ORDER_WAIT_TIMEOUT_MS,
	MIN_DOMAIN_ORDER_WAIT_TIMEOUT_MS,
	parseReadiness,
	purchaseControlPlaneDomain,
	REQUIRED_DOMAIN_CONTACT_FIELDS,
	sanitizeSafeDomainCheckoutUrl
} from '@open-creator-studio/addon-cubicube-manager';
import { AgentOsSessionHub } from '@open-creator-studio/agent-os';
import type { PluginCubiAuthContext } from '@open-creator-studio/plugin-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import {
	executeStudioAction,
	getStudioAction,
	sanitizeSafeDomainCheckoutUrl as sanitizeStudioCheckoutUrl
} from '$lib/server/agent-os/studio-actions';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';

const testAuth: PluginCubiAuthContext = {
	token: 'tok-edge-stripe-test',
	hasRefreshToken: false,
	source: 'env'
};

const sampleContact = {
	firstName: 'Alex',
	lastName: 'Operator',
	email: 'operator@example.com',
	phone: '+1 555-010-2026',
	address1: '100 Smoke Test Ave',
	address2: 'Unit 4',
	city: 'Austin',
	state: 'TX',
	zip: '78701',
	country: 'US'
};

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	resetAgentOsSingletons({ consentPath: null, persistence: null });
});

describe('Edge Omnicommerce hydration polish (parseReadiness & extractProposals)', () => {
	it('reads nested health.bindings fallbacks when readiness fields are absent', () => {
		const hydrated = parseReadiness(
			{
				status: 'healthy',
				bindings: { db: true, r2: true, stockLockDo: true, ai: true }
			},
			null
		);
		expect(hydrated).toMatchObject({
			status: 'healthy',
			dbOk: true,
			r2Bound: true,
			stockLockDoOk: true,
			aiBound: true
		});

		const degradedBindings = parseReadiness(
			{
				status: 'degraded',
				bindings: { db: false, r2: false, stockLockDo: false, ai: false }
			},
			null
		);
		expect(degradedBindings).toMatchObject({
			status: 'degraded',
			dbOk: false,
			r2Bound: false,
			stockLockDoOk: false,
			aiBound: false
		});
	});

	it('strictly preserves readiness.* and top-level health.* precedence over nested health.bindings', () => {
		const res = parseReadiness(
			{
				status: 'healthy',
				readiness: {
					db: { ok: false, latencyMs: 12 },
					r2Bound: false,
					stockLockDoOk: false,
					aiBound: false
				},
				bindings: { db: true, r2: true, stockLockDo: true, ai: true }
			},
			null
		);
		expect(res).toMatchObject({
			status: 'healthy',
			d1LatencyMs: 12,
			dbOk: false,
			r2Bound: false,
			stockLockDoOk: false,
			aiBound: false
		});

		const topLevelPrecedence = parseReadiness(
			{
				status: 'healthy',
				stockLockDoOk: false,
				aiBound: false,
				bindings: { db: true, r2: true, stockLockDo: true, ai: true }
			},
			null
		);
		expect(topLevelPrecedence).toMatchObject({
			dbOk: true,
			r2Bound: true,
			stockLockDoOk: false,
			aiBound: false
		});
	});

	it('expands {batchId} and {proposalId} templates, validates approvalUrl strictly, and maps actionType', () => {
		const origin = 'https://smoke.cubicubes.ai';
		const proposals = extractProposals(
			{
				items: [
					{
						intakeId: 'prop-1',
						batchId: 'batch/42',
						actionType: 'inventory_intake_publish',
						status: 'pending',
						title: 'Batch item'
					},
					{
						id: 'prop-2',
						batch_id: 'batch_snake_9',
						action: 'catalog_sync',
						approvalUrl: '/workspace/intake/batches/batch_snake_9'
					},
					{
						proposalId: 'prop-3',
						actionType: 'price_update',
						approvalUrl: 'https://smoke.cubicubes.ai/workspace/review/prop-3'
					},
					{
						proposalId: 'prop-4',
						actionType: 'reject_proto_relative',
						approvalUrl: '//evil.test/steal'
					},
					{
						proposalId: 'prop-5',
						actionType: 'reject_javascript',
						approvalUrl: 'javascript:alert(1)'
					},
					{
						proposalId: 'prop-6',
						actionType: 'reject_backslash',
						approvalUrl: '/\\evil.test/steal'
					}
				]
			},
			origin,
			'/workspace/intake/{batchId}?item={proposalId}'
		);

		expect(proposals).toHaveLength(6);
		expect(proposals[0]).toMatchObject({
			proposalId: 'prop-1',
			actionName: 'inventory_intake_publish',
			approvalUrl: `${origin}/workspace/intake/batch%2F42?item=prop-1`
		});
		expect(proposals[1]).toMatchObject({
			proposalId: 'prop-2',
			actionName: 'catalog_sync',
			approvalUrl: `${origin}/workspace/intake/batches/batch_snake_9`
		});
		expect(proposals[2]).toMatchObject({
			proposalId: 'prop-3',
			actionName: 'price_update',
			approvalUrl: `${origin}/workspace/review/prop-3`
		});
		// Hostile approvalUrls fall back to safe template (with batchId defaulting to proposalId)
		expect(proposals[3]?.approvalUrl).toBe(`${origin}/workspace/intake/prop-4?item=prop-4`);
		expect(proposals[4]?.approvalUrl).toBe(`${origin}/workspace/intake/prop-5?item=prop-5`);
		expect(proposals[5]?.approvalUrl).toBe(`${origin}/workspace/intake/prop-6?item=prop-6`);

		// Hostile templates (cross-origin https://, protocol-relative, javascript:, non-loopback http:) are rejected cleanly
		for (const hostileTemplate of [
			'https://evil.test/approve/{batchId}',
			'//evil.test/approve/{batchId}',
			'javascript:alert("{batchId}")',
			'http://evil.test/approve/{batchId}',
			'/\\evil.test/{batchId}'
		]) {
			const res = extractProposals(
				{ items: [{ proposalId: 'p-safe', batchId: 'b-1', actionType: 'intake_approve' }] },
				origin,
				hostileTemplate
			);
			expect(res[0]?.approvalUrl).toBe(`${origin}/workspace/proposals/p-safe`);
		}

		// Cross-origin https:// approvalUrl, trailing-slash origin, dot-segment traversal, empty/whitespace fallbacks
		const edgeProposals = extractProposals(
			{
				items: [
					{
						proposalId: '..',
						actionType: 'traversal_drop'
					},
					{
						proposalId: '',
						intakeId: 'int-empty-fallback',
						batchId: '',
						batch_id: '..',
						actionName: '   ',
						actionType: 'batch_review',
						approvalUrl: 'https://evil.test/phish'
					}
				]
			},
			`${origin}/`,
			'/workspace/intake/{batchId}'
		);
		expect(edgeProposals).toEqual([
			{
				proposalId: 'int-empty-fallback',
				actionName: 'batch_review',
				status: 'pending',
				summary: undefined,
				approvalUrl: `${origin}/workspace/intake/int-empty-fallback`,
				createdAt: undefined
			}
		]);
	});

	it('hydrates an Edge Omnicommerce site with nested health.bindings and {batchId} proposal template end-to-end', async () => {
		const siteOrigin = 'https://smoke.cubicubes.ai';
		const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
			const target = String(url);
			if (target === `${siteOrigin}/.well-known/mcp.json`) {
				return Response.json({
					serverName: 'edge-omnicommerce-mcp',
					endpoint: `${siteOrigin}/api/mcp`,
					humanInTheLoop: {
						proposalApprovalPathTemplate: '/workspace/intake/{batchId}'
					}
				});
			}
			if (target === `${siteOrigin}/.well-known/agent-card.json`) {
				return Response.json({ name: 'Smoke Commerce Store' });
			}
			if (target === `${siteOrigin}/api/health`) {
				return Response.json({
					status: 'healthy',
					bindings: { db: true, r2: true, stockLockDo: true, ai: true }
				});
			}
			if (target === `${siteOrigin}/api/version`) {
				return Response.json({ template: 'core-cubi-edge-omnicommerce-v1' });
			}
			if (target === `${siteOrigin}/api/mcp`) {
				const body = JSON.parse(String(init?.body ?? '{}')) as {
					method?: string;
					params?: { name?: string };
				};
				if (body.method === 'tools/list') {
					return Response.json({
						jsonrpc: '2.0',
						result: {
							tools: [{ name: 'omni_get_workspace_status' }, { name: 'inventory_list_intake_queue' }]
						}
					});
				}
				if (body.method === 'tools/call' && body.params?.name === 'omni_get_workspace_status') {
					return Response.json({
						jsonrpc: '2.0',
						result: {
							structuredContent: { ok: true, data: { storeName: 'Smoke Commerce', catalogCount: 12 } }
						}
					});
				}
				if (body.method === 'tools/call' && body.params?.name === 'inventory_list_intake_queue') {
					return Response.json({
						jsonrpc: '2.0',
						result: {
							structuredContent: {
								ok: true,
								data: {
									items: [
										{
											intakeId: 'int_100',
											batchId: 'batch_2026_a',
											actionType: 'inventory_batch_approve',
											status: 'pending'
										}
									]
								}
							}
						}
					});
				}
			}
			return new Response('not found', { status: 404 });
		});

		const record = await hydrateSingleCubiCube(siteOrigin, testAuth, {
			fetchImpl: mockFetch,
			resolveDns: false
		});
		expect(record.stackRole).toBe('edge-omnicommerce');
		expect(record.readiness).toMatchObject({
			status: 'healthy',
			dbOk: true,
			r2Bound: true,
			stockLockDoOk: true,
			aiBound: true
		});
		expect(record.pendingProposals).toEqual([
			{
				proposalId: 'int_100',
				actionName: 'inventory_batch_approve',
				status: 'pending',
				summary: undefined,
				approvalUrl: `${siteOrigin}/workspace/intake/batch_2026_a`,
				createdAt: undefined
			}
		]);
	});
});

describe('Stripe Phase 1 MCP UX wins (purchaseDomain, PII redaction, checkoutUrl & waitForCompletion)', () => {
	it('forwards optional contact and X-CubiCube-Client header on POST /api/domains/checkout and preserves structured CONTACT_REQUIRED details', async () => {
		const seenRequests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
		const mockFetch = vi.fn<typeof fetch>(async (url, init) => {
			const target = String(url);
			const rawHeaders = new Headers(init?.headers);
			const headers: Record<string, string> = {};
			rawHeaders.forEach((v, k) => {
				headers[k.toLowerCase()] = v;
			});
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			seenRequests.push({ headers, body });

			if (target.endsWith('/api/domains/checkout') && body.domain === 'missing-nested.example') {
				return Response.json(
					{
						code: 'CONTACT_REQUIRED',
						error: 'Registrar contact information is required.',
						details: { missingFields: ['email', 'phone'] }
					},
					{ status: 400 }
				);
			}
			if (target.endsWith('/api/domains/checkout') && body.domain === 'missing-top.example') {
				return Response.json(
					{
						error: 'Contact information is required for registration.',
						missingFields: ['address1', 'zip']
					},
					{ status: 400 }
				);
			}
			if (target.endsWith('/api/domains/checkout') && body.domain === 'unsafe-host.example') {
				return Response.json({
					requiresPayment: true,
					orderId: 'ord_bad_host',
					url: 'https://evil.example/checkout/cs_fake'
				});
			}
			return Response.json({
				requiresPayment: true,
				orderId: 'ord_ok_1',
				sessionId: 'cs_test_mcp_1',
				url: 'https://checkout.stripe.com/c/pay/cs_test_mcp_1'
			});
		});

		const nestedErr = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{ domain: 'missing-nested.example', mode: 'checkout' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(nestedErr).toMatchObject({
			ok: false,
			httpStatus: 400,
			code: 'CONTACT_REQUIRED',
			requiresContact: true,
			requiredContactFields: [...REQUIRED_DOMAIN_CONTACT_FIELDS],
			details: { missingFields: ['email', 'phone'] }
		});
		expect(seenRequests[0]?.headers['x-cubicube-client']).toBe('open-creator-studio-mcp');

		const topLevelErr = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{ domain: 'missing-top.example', mode: 'checkout' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(topLevelErr).toMatchObject({
			ok: false,
			httpStatus: 400,
			code: 'CONTACT_REQUIRED',
			requiresContact: true,
			details: { missingFields: ['address1', 'zip'] }
		});

		const unsafeHost = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{ domain: 'unsafe-host.example', mode: 'checkout', contact: sampleContact },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(unsafeHost).toMatchObject({
			ok: false,
			orderId: 'ord_bad_host',
			error: 'domain_checkout_unsafe_url'
		});

		const okCheckout = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{ domain: 'smoke.cubicubes.ai', mode: 'checkout', contact: sampleContact },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(okCheckout).toMatchObject({
			ok: true,
			status: 'checkout_required',
			orderId: 'ord_ok_1',
			sessionId: 'cs_test_mcp_1',
			checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_mcp_1'
		});
		expect(seenRequests[3]?.headers['x-cubicube-client']).toBe('open-creator-studio-mcp');
		expect(seenRequests[3]?.body.contact).toMatchObject({
			firstName: 'Alex',
			lastName: 'Operator',
			email: 'operator@example.com',
			country: 'US'
		});
	});

	it('validates checkoutUrl strictly across Stripe Checkout and canonical control-plane origins', () => {
		for (const fn of [sanitizeSafeDomainCheckoutUrl, sanitizeStudioCheckoutUrl]) {
			expect(fn('https://checkout.stripe.com/c/pay/cs_live_123', 'https://cubicube.com')).toBe(
				'https://checkout.stripe.com/c/pay/cs_live_123'
			);
			expect(fn('https://cubicube.com/billing/checkout/ord_1', 'https://cubicube.com')).toBe(
				'https://cubicube.com/billing/checkout/ord_1'
			);
			expect(fn('https://dev.cubicube.com/billing/checkout/ord_2', 'https://dev.cubicube.com')).toBe(
				'https://dev.cubicube.com/billing/checkout/ord_2'
			);
			// Cross-plane control-plane checkout rejected when explicit controlPlaneUrl is pinned
			expect(fn('https://cubicube.com/billing/checkout/ord_2', 'https://dev.cubicube.com')).toBeUndefined();
			// Untrusted hosts, non-standard ports, backslash ambiguity, credentials, plaintext Stripe, javascript: rejected
			expect(fn('https://evil.example/c/pay/cs_1', 'https://cubicube.com')).toBeUndefined();
			expect(fn('https://evil.example/c/pay/cs_1', 'https://evil.example')).toBeUndefined();
			expect(fn('https://checkout.stripe.com:8443/c/pay/cs_1', 'https://cubicube.com')).toBeUndefined();
			expect(fn('https://checkout.stripe.com:443\\@evil.example/c/pay/cs_1')).toBeUndefined();
			expect(fn('https://checkout.stripe.com.evil.example/c/pay/cs_1')).toBeUndefined();
			expect(fn('https://user:pass@checkout.stripe.com/c/pay/cs_1')).toBeUndefined();
			expect(fn('http://checkout.stripe.com/c/pay/cs_1')).toBeUndefined();
			expect(fn('javascript:alert(1)')).toBeUndefined();
		}
	});

	it('redacts contact PII across Co-Drive prompts/events/receipts and safely exposes validated checkoutUrl/reviewUrl only on approved cubicube_purchase_domain', async () => {
		vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-owner');
		await ensurePluginsBootstrapped();
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		hub.setMode('codrive');

		const purchaseAction = getStudioAction('cubicube_purchase_domain');
		const previewAction = getStudioAction('cubicube_preview_domain_purchase');
		expect(purchaseAction).toBeDefined();
		expect(previewAction).toBeDefined();

		const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
		const unsub = hub.subscribe((ev) => {
			events.push({ type: ev.type, payload: ev.payload });
		});

		const runSpy = vi.spyOn(purchaseAction!, 'run').mockResolvedValueOnce({
			ok: true,
			status: 'checkout_required',
			orderId: 'ord_ux_1',
			sessionId: 'cs_ux_1',
			checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_ux_1'
		});
		const previewSpy = vi.spyOn(previewAction!, 'run').mockResolvedValueOnce({
			ok: true,
			status: 'preview',
			domain: 'smoke.cubicubes.ai',
			checkoutUrl: 'https://checkout.stripe.com/c/pay/should_not_elevate'
		});

		try {
			const agentId = 'ocs_mcp_stripe_ux_test';
			const args = {
				domain: 'smoke.cubicubes.ai',
				mode: 'checkout' as const,
				controlPlaneUrl: 'https://cubicube.com',
				contact: sampleContact
			};

			// 1. Observe preview tool never elevates checkoutUrl/reviewUrl
			const previewResult = await executeStudioAction(
				'cubicube_preview_domain_purchase',
				{ domain: 'smoke.cubicubes.ai' },
				{ hub, consent, approvalSource: 'mcp', agentId }
			);
			expect(previewResult.ok).toBe(true);
			expect(previewResult.checkoutUrl).toBeUndefined();
			expect(previewResult.reviewUrl).toBeUndefined();

			// 2. Purchase approval prompt redacts PII in summary, argsPreview, and APPROVAL_REQUESTED SSE event
			const blocked = await executeStudioAction('cubicube_purchase_domain', args, {
				hub,
				consent,
				approvalSource: 'mcp',
				agentId
			});
			expect(blocked.blockedBy).toBe('approval_required');
			expect(blocked.approvalPrompt?.argsPreview.contact).toEqual({ provided: true, country: 'US' });
			const promptSurface = JSON.stringify({
				summary: blocked.approvalPrompt?.summary,
				argsPreview: blocked.approvalPrompt?.argsPreview,
				events
			});
			expect(promptSurface).not.toContain('operator@example.com');
			expect(promptSurface).not.toContain('555-010-2026');
			expect(promptSurface).not.toContain('100 Smoke Test Ave');
			expect(promptSurface).not.toContain('78701');

			// 3. Tampered contact MUST fail args_digest_mismatch before execution
			const promptId = blocked.approvalPrompt!.id;
			hub.decideApproval(promptId, 'approved');
			const tampered = await executeStudioAction(
				'cubicube_purchase_domain',
				{
					...args,
					contact: { ...sampleContact, email: 'attacker@evil.example' }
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

			// 4. Approve and execute with exact contact -> validated checkoutUrl & reviewUrl exposed cleanly
			const executed = await executeStudioAction('cubicube_purchase_domain', args, {
				hub,
				consent,
				approvalPromptId: promptId,
				approvalSource: 'mcp',
				agentId
			});
			expect(executed.ok).toBe(true);
			expect(executed.checkoutUrl).toBe('https://checkout.stripe.com/c/pay/cs_ux_1');
			expect(executed.reviewUrl).toBe('https://checkout.stripe.com/c/pay/cs_ux_1');
			expect(executed.receipt?.summary).not.toContain('operator@example.com');
			expect(executed.receipt?.details).toMatchObject({
				checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_ux_1',
				reviewUrl: 'https://checkout.stripe.com/c/pay/cs_ux_1'
			});

			const previewResultEvent = events.find(
				(e) => e.type === 'TOOL_CALL_RESULT' && e.payload.actionName === 'cubicube_preview_domain_purchase'
			);
			expect(previewResultEvent?.payload.checkoutUrl).toBeUndefined();
			expect(previewResultEvent?.payload.reviewUrl).toBeUndefined();

			const resultEvent = events.find(
				(e) => e.type === 'TOOL_CALL_RESULT' && e.payload.actionName === 'cubicube_purchase_domain'
			);
			expect(resultEvent?.payload).toMatchObject({
				actionName: 'cubicube_purchase_domain',
				ok: true,
				checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_ux_1',
				reviewUrl: 'https://checkout.stripe.com/c/pay/cs_ux_1'
			});

			const allEventsJson = JSON.stringify(events);
			expect(allEventsJson).not.toContain('operator@example.com');
			expect(allEventsJson).not.toContain('100 Smoke Test Ave');
			expect(allEventsJson).not.toContain('555-010-2026');

			// 4. Hostile checkoutUrl fails closed in studio-actions.ts and strips unsafe link
			runSpy.mockResolvedValueOnce({
				ok: true,
				status: 'checkout_required',
				orderId: 'ord_ux_hostile',
				checkoutUrl: 'https://evil.example/phish'
			});
			const blockedHostile = await executeStudioAction('cubicube_purchase_domain', args, {
				hub,
				consent,
				approvalSource: 'mcp',
				agentId
			});
			hub.decideApproval(blockedHostile.approvalPrompt!.id, 'approved');
			const hostileExec = await executeStudioAction('cubicube_purchase_domain', args, {
				hub,
				consent,
				approvalPromptId: blockedHostile.approvalPrompt!.id,
				approvalSource: 'mcp',
				agentId
			});
			expect(hostileExec.ok).toBe(false);
			expect(hostileExec.error).toBe('domain_checkout_unsafe_url');
			expect(hostileExec.checkoutUrl).toBeUndefined();
			expect(hostileExec.reviewUrl).toBeUndefined();
			expect(JSON.stringify(hostileExec)).not.toContain('https://evil.example/phish');
		} finally {
			unsub();
			runSpy.mockRestore();
			previewSpy.mockRestore();
		}
	});

	it('polls getControlPlaneDomainOrderStatus with waitForCompletion until terminal status or minted domainId', async () => {
		const sleeps: number[] = [];
		const responses = [
			{ status: 'pending', domainName: 'smoke.cubicubes.ai', domainId: null },
			{ status: 'processing', domainName: 'smoke.cubicubes.ai', domainId: null },
			{ status: 'registered', domainName: 'smoke.cubicubes.ai', domainId: 'dom_minted_1' }
		];
		let idx = 0;
		const mockFetch = vi.fn<typeof fetch>(async () => {
			const payload = responses[Math.min(idx, responses.length - 1)];
			idx += 1;
			return Response.json(payload);
		});

		const res = await getControlPlaneDomainOrderStatus('https://cubicube.com', testAuth, 'ord_poll_1', {
			fetchImpl: mockFetch,
			resolveDns: false,
			waitForCompletion: true,
			timeoutMs: 20_000,
			pollIntervalMs: 2_500,
			sleepImpl: async (ms) => {
				sleeps.push(ms);
			}
		});

		expect(res).toMatchObject({
			ok: true,
			orderId: 'ord_poll_1',
			status: 'registered',
			domainId: 'dom_minted_1',
			timedOut: false,
			pollAttempts: 3
		});
		expect(sleeps).toEqual([2_500, 2_500]);

		// Also exits immediately on failure terminal statuses and minted domainId even if status is paid
		const failedFetch = vi.fn<typeof fetch>(async () =>
			Response.json({
				status: 'refunded',
				domainName: 'smoke.cubicubes.ai',
				domainId: null,
				refundedCard: true
			})
		);
		const failedRes = await getControlPlaneDomainOrderStatus('https://cubicube.com', testAuth, 'ord_ref_1', {
			fetchImpl: failedFetch,
			resolveDns: false,
			waitForCompletion: true,
			sleepImpl: async () => {
				throw new Error('should not sleep on terminal status');
			}
		});
		expect(failedRes).toMatchObject({
			ok: true,
			status: 'refunded',
			refundedCard: true,
			timedOut: false,
			pollAttempts: 1
		});

		const mintedOnPaidFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ status: 'paid', domainName: 'smoke.cubicubes.ai', domainId: 'dom_early_1' })
		);
		const mintedRes = await getControlPlaneDomainOrderStatus('https://cubicube.com', testAuth, 'ord_paid_1', {
			fetchImpl: mintedOnPaidFetch,
			resolveDns: false,
			waitForCompletion: true,
			sleepImpl: async () => {
				throw new Error('should not sleep when domainId is minted');
			}
		});
		expect(mintedRes).toMatchObject({
			ok: true,
			status: 'paid',
			domainId: 'dom_early_1',
			timedOut: false,
			pollAttempts: 1
		});
	});

	it('clamps waitForCompletion timeoutMs to 1,000..55,000 ms and returns last status on timeout', async () => {
		const overMaxSleeps: number[] = [];
		const alwaysPendingFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ status: 'pending', domainName: 'smoke.cubicubes.ai', domainId: null })
		);

		const overMaxRes = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			testAuth,
			'ord_slow_1',
			{
				fetchImpl: alwaysPendingFetch,
				resolveDns: false,
				waitForCompletion: true,
				timeoutMs: 120_000,
				pollIntervalMs: 5_000,
				sleepImpl: async (ms) => {
					overMaxSleeps.push(ms);
				}
			}
		);
		expect(overMaxRes).toMatchObject({
			ok: true,
			orderId: 'ord_slow_1',
			status: 'pending',
			domainId: null,
			timedOut: true
		});
		const totalOverMaxSlept = overMaxSleeps.reduce((sum, ms) => sum + ms, 0);
		expect(totalOverMaxSlept).toBeGreaterThanOrEqual(MAX_DOMAIN_ORDER_WAIT_TIMEOUT_MS - 250);
		expect(totalOverMaxSlept).toBeLessThanOrEqual(55_000);

		const underMinSleeps: number[] = [];
		const underMinRes = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			testAuth,
			'ord_fast_1',
			{
				fetchImpl: alwaysPendingFetch,
				resolveDns: false,
				waitForCompletion: true,
				timeoutMs: 100,
				pollIntervalMs: 2_500,
				sleepImpl: async (ms) => {
					underMinSleeps.push(ms);
				}
			}
		);
		expect(underMinRes.timedOut).toBe(true);
		const totalUnderMinSlept = underMinSleeps.reduce((sum, ms) => sum + ms, 0);
		expect(totalUnderMinSlept).toBeGreaterThanOrEqual(MIN_DOMAIN_ORDER_WAIT_TIMEOUT_MS - 250);
		expect(totalUnderMinSlept).toBeLessThanOrEqual(MIN_DOMAIN_ORDER_WAIT_TIMEOUT_MS);

		// Transient 503 after an initial pending response preserves lastSuccess on timeout
		let flakyAttempt = 0;
		const flakyFetch = vi.fn<typeof fetch>(async () => {
			flakyAttempt += 1;
			if (flakyAttempt === 1) {
				return Response.json({ status: 'processing', domainName: 'smoke.cubicubes.ai', domainId: null });
			}
			return new Response('Service unavailable', { status: 503 });
		});
		const flakyRes = await getControlPlaneDomainOrderStatus('https://cubicube.com', testAuth, 'ord_flaky_1', {
			fetchImpl: flakyFetch,
			resolveDns: false,
			waitForCompletion: true,
			timeoutMs: 3_000,
			pollIntervalMs: 1_500,
			sleepImpl: async () => {}
		});
		expect(flakyRes).toMatchObject({
			ok: true,
			status: 'processing',
			domainName: 'smoke.cubicubes.ai',
			timedOut: true
		});

		// HTTP 429 with Retry-After exceeding remaining budget exits immediately without violating Retry-After
		const rateLimitedSleeps: number[] = [];
		const rateLimitedFetch = vi.fn<typeof fetch>(
			async () =>
				new Response(JSON.stringify({ error: 'Rate limited', code: 'RATE_LIMITED' }), {
					status: 429,
					headers: { 'content-type': 'application/json', 'retry-after': '60' }
				})
		);
		const rateLimitedRes = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			testAuth,
			'ord_429_1',
			{
				fetchImpl: rateLimitedFetch,
				resolveDns: false,
				waitForCompletion: true,
				timeoutMs: 10_000,
				pollIntervalMs: 2_500,
				sleepImpl: async (ms) => {
					rateLimitedSleeps.push(ms);
				}
			}
		);
		expect(rateLimitedRes).toMatchObject({
			ok: false,
			httpStatus: 429,
			retryAfterSeconds: 60,
			timedOut: true,
			pollAttempts: 1
		});
		expect(rateLimitedSleeps).toEqual([]);

		// AbortSignal cancels waiting promptly mid-sleep
		const abortCtrl = new AbortController();
		const abortedRes = await getControlPlaneDomainOrderStatus(
			'https://cubicube.com',
			testAuth,
			'ord_abort_1',
			{
				fetchImpl: alwaysPendingFetch,
				resolveDns: false,
				waitForCompletion: true,
				timeoutMs: 30_000,
				pollIntervalMs: 2_500,
				signal: abortCtrl.signal,
				sleepImpl: async () => {
					abortCtrl.abort();
				}
			}
		);
		expect(abortedRes).toMatchObject({
			ok: true,
			status: 'pending',
			timedOut: true,
			pollAttempts: 1
		});

		// Compound *_expired terminal status exits immediately
		const expiredFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ status: 'checkout_expired', domainName: 'smoke.cubicubes.ai', domainId: null })
		);
		const expiredRes = await getControlPlaneDomainOrderStatus('https://cubicube.com', testAuth, 'ord_exp_1', {
			fetchImpl: expiredFetch,
			resolveDns: false,
			waitForCompletion: true,
			sleepImpl: async () => {
				throw new Error('should not sleep on checkout_expired');
			}
		});
		expect(expiredRes).toMatchObject({
			ok: true,
			status: 'checkout_expired',
			timedOut: false,
			pollAttempts: 1
		});

		// Persisted pre-patch approval prompts with raw contact PII are scrubbed on hydration
		const persistedHub = new AgentOsSessionHub({
			persistence: {
				load: () => ({
					mode: 'codrive',
					receiptDepth: 'L2',
					messages: [],
					receipts: [],
					consumedPromptIds: {},
					approvals: [
						{
							id: 'apr_legacy_pii',
							actionName: 'cubicube_purchase_domain',
							summary: 'Purchase domain',
							argsDigest: 'deadbeef',
							argsPreview: { domain: 'smoke.cubicubes.ai', contact: sampleContact },
							riskLevel: 'high',
							source: 'mcp',
							status: 'pending',
							createdAt: new Date().toISOString(),
							expiresAt: new Date(Date.now() + 60_000).toISOString(),
							executionExpiresAt: null,
							decidedAt: null
						}
					]
				}),
				save: () => {}
			}
		});
		const hydratedPrompt = persistedHub.getSnapshot().pendingApprovals[0];
		expect(hydratedPrompt?.argsPreview.contact).toEqual({ provided: true, country: 'US' });
		expect(JSON.stringify(hydratedPrompt)).not.toContain('operator@example.com');

		// Non-retryable 404 exits immediately without polling
		const notFoundFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ error: 'Order not found', code: 'NOT_FOUND' }, { status: 404 })
		);
		const notFoundRes = await getControlPlaneDomainOrderStatus('https://cubicube.com', testAuth, 'ord_404', {
			fetchImpl: notFoundFetch,
			resolveDns: false,
			waitForCompletion: true,
			sleepImpl: async () => {
				throw new Error('should not sleep on 404');
			}
		});
		expect(notFoundRes).toMatchObject({
			ok: false,
			httpStatus: 404,
			code: 'NOT_FOUND',
			timedOut: false,
			pollAttempts: 1
		});

		// Verify MCP tool metadata & schema wiring on cubicube_get_domain_order_status
		await ensurePluginsBootstrapped();
		const statusAction = getStudioAction('cubicube_get_domain_order_status');
		expect(statusAction).toBeDefined();
		expect(statusAction?.defaultTimeoutMs).toBe(60_000);
		expect(
			statusAction?.schema.safeParse({
				orderId: 'ord_1',
				waitForCompletion: true,
				timeoutMs: 45_000
			}).success
		).toBe(true);
	});
});

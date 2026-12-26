// SPDX-License-Identifier: MIT
import {
	createCubiCubeManagerPlugin,
	deployFullStackCubiCube,
	deployIncrementalCubiCube,
	openControlPlaneBillingPortal,
	purchaseControlPlaneDomain,
	sanitizeSafeBillingPortalUrl
} from '@open-creator-studio/addon-cubicube-manager';
import type { PluginCubiAuthContext, PluginHttpHandler } from '@open-creator-studio/plugin-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import * as auth from '$lib/server/creator-cubi-client';
import { getStudioStore } from '$lib/server/studio-store';
import {
	executeStudioAction,
	getStudioAction,
	isIndividualConfirmationForced,
	NON_BUNDLEABLE_ACTIONS,
	sanitizeSafeBillingPortalUrl as sanitizeStudioBillingPortalUrl
} from '$lib/server/agent-os/studio-actions';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';
import { NON_BUNDLEABLE_STUDIO_ACTIONS } from '$lib/studio/format';
import { INDIVIDUAL_APPROVAL_ACTIONS } from '$lib/studio/individual-approval';

const testAuth: PluginCubiAuthContext = {
	token: 'tok-billing-portal-test-123',
	hasRefreshToken: false,
	source: 'env'
};

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	resetAgentOsSingletons({ consentPath: null, persistence: null });
});

describe('manageHostingUrl sanitization in enrichHostingCapacityError', () => {
	const makeHosting409Fetch = (payload: Record<string, unknown>) =>
		vi.fn<typeof fetch>(async (input) => {
			const url = String(input);
			if (url.endsWith('/api/cubicubes/deploy')) {
				return Response.json(payload, { status: 409 });
			}
			if (url.includes('/api/cubicubes/cc_inc_1/deploy')) {
				return Response.json(payload, { status: 409 });
			}
			return new Response(null, { status: 404 });
		});

	it('accepts valid same-origin details.manageHostingUrl and top-level manageHostingUrl', async () => {
		const fromDetailsFetch = makeHosting409Fetch({
			success: false,
			code: 'HOSTING_REQUIRED',
			error: 'No hosting places are available on your plan.',
			details: {
				manageHostingUrl: 'https://cubicube.com/pricing?plan=creator-5&source=deploy'
			}
		});
		const fromDetails = await deployFullStackCubiCube(
			'https://cubicube.com',
			testAuth,
			{ domainId: 'dom_1', coreCubiId: 'core-cubi-creator-v2' },
			{ fetchImpl: fromDetailsFetch, resolveDns: false }
		);
		expect(fromDetails).toMatchObject({
			ok: false,
			code: 'HOSTING_REQUIRED',
			hostingRequired: true,
			manageHostingUrl: 'https://cubicube.com/pricing?plan=creator-5&source=deploy'
		});

		const fromTopLevelFetch = makeHosting409Fetch({
			success: false,
			code: 'HOSTING_REQUIRED',
			error: 'No hosting places are available on your plan.',
			manageHostingUrl: 'https://cubicube.com/pricing#hosting-tiers'
		});
		const fromTopLevel = await deployFullStackCubiCube(
			'https://cubicube.com',
			testAuth,
			{ domainId: 'dom_1', coreCubiId: 'core-cubi-creator-v2' },
			{ fetchImpl: fromTopLevelFetch, resolveDns: false }
		);
		expect(fromTopLevel).toMatchObject({
			ok: false,
			hostingRequired: true,
			manageHostingUrl: 'https://cubicube.com/pricing#hosting-tiers'
		});
	});

	it('falls back to control-plane /pricing and strips hostile manageHostingUrl variants', async () => {
		const hostileUrls = [
			'https://evil.example/pricing',
			'https://dev.cubicube.com/pricing',
			'http://cubicube.com/pricing',
			'https://cubicube.com:8443/pricing',
			'https://user:pass@cubicube.com/pricing',
			'https://@cubicube.com/pricing',
			'https:///@cubicube.com/pricing',
			'https://cubicube.com\\@evil.example/pricing',
			'https://cubicube.com/pricing\\escape',
			'https://cubicube.com/pricing\r\nX-Inject: 1',
			'\nhttps://cubicube.com/pricing\r\n',
			'\thttps://cubicube.com/pricing',
			'https://cubicube.com/pricing\u0000',
			'https://cubicube.com/pricing/%00',
			'https://cubicube.com/pricing/%0d%0a',
			'https://cubicube.com/pricing/../admin',
			'https://cubicube.com/./pricing',
			'https://cubicube.com/pricing/...',
			'https://cubicube.com/pricing/foo.',
			'https://cubicube.com/pricing/..;/admin',
			'https://cubicube.com/%2e%2e/admin',
			'https://cubicube.com/pricing/%252e%252e/admin',
			'https://cubicube.com/pricing/%252e/x',
			'https://cubicube.com/pricing/%252e.',
			'https://cubicube.com/pricing/%252f/admin',
			'https://cubicube.com/pricing/%255c/admin',
			'https://cubicube.com/pricing/%2e/x',
			'https://cubicube.com/pricing/%2f/admin',
			'https://cubicube.com/pricing/%ZZ',
			'javascript:alert(1)',
			'/pricing'
		];

		for (const badUrl of hostileUrls) {
			const mockFetch = makeHosting409Fetch({
				success: false,
				code: 'HOSTING_REQUIRED',
				error: 'No hosting places are available on your plan.',
				manageHostingUrl: badUrl,
				details: {
					manageHostingUrl: badUrl,
					plans: [{ id: 'creator-5', places: 5 }]
				}
			});
			const res = await deployFullStackCubiCube(
				'https://cubicube.com',
				testAuth,
				{ domainId: 'dom_1', coreCubiId: 'core-cubi-creator-v2' },
				{ fetchImpl: mockFetch, resolveDns: false }
			);
			expect(res.ok, `failed on ${badUrl}`).toBe(false);
			expect(res.hostingRequired, `failed on ${badUrl}`).toBe(true);
			expect(res.manageHostingUrl, `failed on ${badUrl}`).toBe('https://cubicube.com/pricing');
			expect(res.details?.manageHostingUrl, `failed to strip details on ${badUrl}`).toBeUndefined();
		}
	});

	it('also sanitizes details.manageHostingUrl on deployIncrementalCubiCube', async () => {
		const incAuth: PluginCubiAuthContext = {
			token: 'tok-inc-test-123',
			email: 'operator@example.test',
			hasRefreshToken: false,
			source: 'keyring'
		};
		const mockFetch = vi.fn<typeof fetch>(async (input) => {
			switch (new URL(String(input)).pathname) {
				case '/api/v1/workspace/inventory':
					return Response.json({
						ok: true,
						email: incAuth.email,
						domains: [
							{
								domainId: 'dom-inc-1',
								domainName: 'inc.cubicube.com',
								cubicubeId: 'cc-inc-1',
								coreCubiId: 'core-cubi-creator-v2',
								status: 'active'
							}
						],
						nextOffset: null
					});
				case '/api/v1/workspace/dom-inc-1/status':
					return Response.json({
						ok: true,
						domainId: 'dom-inc-1',
						domainName: 'inc.cubicube.com',
						domainStatus: 'active',
						mode: 'managed_core_cubi',
						lineage: {
							cubicubeId: 'cc-inc-1',
							coreCubiId: 'core-cubi-creator-v2',
							ready: true,
							workerName: 'inc-worker',
							branchName: 'main'
						}
					});
				case '/api/domains/dom-inc-1/deployments':
					return Response.json({
						items: [
							{
								deploymentId: 'deploy-11111111-1111-4111-8111-111111111111',
								status: 'completed',
								workerName: 'inc-worker'
							}
						]
					});
				case '/api/cubicubes/deploy':
					return Response.json(
						{
							success: false,
							code: 'HOSTING_REQUIRED',
							error: 'No hosting places are available.',
							details: {
								manageHostingUrl: 'https://cubicube.com/pricing?upgrade=inc'
							}
						},
						{ status: 409 }
					);
				default:
					return new Response(null, { status: 404 });
			}
		});

		const res = await deployIncrementalCubiCube(
			{
				incremental: true,
				controlPlaneUrl: 'https://cubicube.com',
				domainId: 'dom-inc-1',
				clientOperationId: '11111111-1111-4111-8111-111111111111'
			},
			() => incAuth,
			{ fetchImpl: mockFetch, resolveDns: false },
			performance.now() + 30_000
		);
		expect(res).toMatchObject({
			ok: false,
			hostingRequired: true,
			manageHostingUrl: 'https://cubicube.com/pricing?upgrade=inc'
		});
	});
});

describe('sanitizeSafeBillingPortalUrl', () => {
	it('accepts only https://billing.stripe.com on default HTTPS port and rejects everything else', () => {
		for (const fn of [sanitizeSafeBillingPortalUrl, sanitizeStudioBillingPortalUrl]) {
			expect(fn('https://billing.stripe.com/p/session/live_123')).toBe(
				'https://billing.stripe.com/p/session/live_123'
			);
			expect(fn('https://billing.stripe.com:443/p/session/live_123?locale=en#cards')).toBe(
				'https://billing.stripe.com/p/session/live_123?locale=en#cards'
			);
			expect(fn('  https://BILLING.STRIPE.COM/p/session/live_upper  ')).toBe(
				'https://billing.stripe.com/p/session/live_upper'
			);

			const rejected: unknown[] = [
				null,
				undefined,
				123,
				{},
				'',
				'   ',
				'http://billing.stripe.com/p/session/live_123',
				'https://billing.stripe.com:8443/p/session/live_123',
				'https://billing.stripe.com:80/p/session/live_123',
				'https://checkout.stripe.com/c/pay/cs_live_123',
				'https://cubicube.com/billing',
				'https://billing.stripe.com.evil.example/p/session/1',
				'https://sub.billing.stripe.com/p/session/1',
				'https://billing.stripe.com./p/session/1',
				'https://user:pass@billing.stripe.com/p/session/1',
				'https://user@billing.stripe.com/p/session/1',
				'https://@billing.stripe.com/p/session/1',
				'https:///@billing.stripe.com/p/session/1',
				'https://billing.stripe.com\\@evil.example/p/session/1',
				'https://billing.stripe.com/p\\session/1',
				'https://billing.stripe.com/p/session/1\r\nX-Inject: 1',
				'\nhttps://billing.stripe.com/p/session/1\r\n',
				'\thttps://billing.stripe.com/p/session/1',
				'https://billing.stripe.com/p/session/1\u0000',
				'javascript:alert(1)',
				'data:text/html,<script>alert(1)</script>'
			];
			for (const candidate of rejected) {
				expect(fn(candidate), `should reject ${String(candidate)}`).toBeUndefined();
			}
		}
	});
});

describe('openControlPlaneBillingPortal', () => {
	it('posts to /api/billing/portal-session with MCP client header and sanitizes returned Stripe portal URL', async () => {
		const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
		const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
			const headers = new Headers(init?.headers);
			seen.push({
				url: String(input),
				headers: Object.fromEntries(headers.entries()),
				body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
			});
			return Response.json({
				success: true,
				url: 'https://billing.stripe.com/p/session/live_portal_abc',
				flow: 'payment_method_update',
				returnUrl: 'https://cubicube.com/pricing?returned=1'
			});
		});

		const res = await openControlPlaneBillingPortal(
			'https://cubicube.com',
			testAuth,
			{
				flow: 'payment_method_update',
				returnUrl: 'https://cubicube.com/pricing?returned=1',
				clientOperationId: '  op_portal_12345678  '
			},
			{ fetchImpl: mockFetch, resolveDns: false }
		);

		expect(res).toMatchObject({
			ok: true,
			url: 'https://billing.stripe.com/p/session/live_portal_abc',
			flow: 'payment_method_update',
			returnUrl: 'https://cubicube.com/pricing?returned=1'
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]?.url).toBe('https://cubicube.com/api/billing/portal-session');
		expect(seen[0]?.headers['x-cubicube-client']).toBe('open-creator-studio-mcp');
		expect(seen[0]?.headers.authorization).toBe(`Bearer ${testAuth.token}`);
		expect(seen[0]?.body).toEqual({
			flow: 'payment_method_update',
			returnUrl: 'https://cubicube.com/pricing?returned=1',
			clientOperationId: 'op_portal_12345678'
		});
	});

	it('fails closed with UNSAFE_PORTAL_URL when returned portal URL is missing or unsafe', async () => {
		for (const payload of [
			{ success: true },
			{ success: true, url: '' },
			{ success: true, url: 'https://evil.example/p/session/1' },
			{ success: true, url: 'https://checkout.stripe.com/c/pay/cs_1' },
			{ success: true, url: 'https://billing.stripe.com:8443/p/session/1' }
		]) {
			const mockFetch = vi.fn<typeof fetch>(async () => Response.json(payload));
			const res = await openControlPlaneBillingPortal(
				'https://cubicube.com',
				testAuth,
				{},
				{ fetchImpl: mockFetch, resolveDns: false }
			);
			expect(res).toEqual({
				ok: false,
				error: 'Invalid Stripe Billing Portal URL returned by control plane',
				code: 'UNSAFE_PORTAL_URL'
			});
		}
	});

	it('rejects cross-origin returnUrl and invalid clientOperationId before sending any HTTP request or auth refresh', async () => {
		const mockFetch = vi.fn<typeof fetch>(async () =>
			Response.json({ url: 'https://billing.stripe.com/p/1' })
		);
		const refreshableAuth: PluginCubiAuthContext = {
			token: '',
			refreshToken: 'refresh-should-never-fire',
			hasRefreshToken: true,
			source: 'keyring'
		};

		const crossOrigin = await openControlPlaneBillingPortal(
			'https://cubicube.com',
			refreshableAuth,
			{ returnUrl: 'https://evil.example/callback' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(crossOrigin).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', httpStatus: 400 });

		const traversalReturn = await openControlPlaneBillingPortal(
			'https://cubicube.com',
			refreshableAuth,
			{ returnUrl: 'https://cubicube.com/pricing/%252e%252e/admin' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(traversalReturn).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', httpStatus: 400 });

		const controlReturn = await openControlPlaneBillingPortal(
			'https://cubicube.com',
			refreshableAuth,
			{ returnUrl: '\nhttps://cubicube.com/pricing\r\n' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(controlReturn).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', httpStatus: 400 });

		const shortOpId = await openControlPlaneBillingPortal(
			'https://cubicube.com',
			refreshableAuth,
			{ clientOperationId: 'short' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(shortOpId).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', httpStatus: 400 });

		const controlOpId = await openControlPlaneBillingPortal(
			'https://cubicube.com',
			refreshableAuth,
			{ clientOperationId: '\nop_valid_12345\r\n' },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(controlOpId).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', httpStatus: 400 });

		const longOpId = await openControlPlaneBillingPortal(
			'https://cubicube.com',
			refreshableAuth,
			{ clientOperationId: 'a'.repeat(121) },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(longOpId).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', httpStatus: 400 });

		expect(mockFetch).not.toHaveBeenCalled();
	});

	it('propagates NO_STRIPE_CUSTOMER (404), NO_ACTIVE_SUBSCRIPTION (409), and 429 retryAfterSeconds', async () => {
		const cases: Array<{
			status: number;
			body: Record<string, unknown>;
			headers: Record<string, string>;
			expected: Record<string, unknown>;
		}> = [
			{
				status: 404,
				body: { error: 'No Stripe billing profile exists for this account.', code: 'NO_STRIPE_CUSTOMER' },
				headers: {},
				expected: { ok: false, code: 'NO_STRIPE_CUSTOMER', httpStatus: 404 }
			},
			{
				status: 409,
				body: {
					error: 'No active subscription to cancel.',
					details: { code: 'NO_ACTIVE_SUBSCRIPTION' }
				},
				headers: {},
				expected: { ok: false, code: 'NO_ACTIVE_SUBSCRIPTION', httpStatus: 409 }
			},
			{
				status: 429,
				body: { error: 'Too many billing portal requests.', code: 'RATE_LIMITED' },
				headers: { 'Retry-After': '45' },
				expected: { ok: false, code: 'RATE_LIMITED', httpStatus: 429, retryAfterSeconds: 45 }
			}
		];

		for (const tc of cases) {
			const mockFetch = vi.fn<typeof fetch>(async () =>
				Response.json(tc.body, { status: tc.status, headers: tc.headers })
			);
			const res = await openControlPlaneBillingPortal(
				'https://cubicube.com',
				testAuth,
				{ flow: 'subscription_cancel' },
				{ fetchImpl: mockFetch, resolveDns: false }
			);
			expect(res).toMatchObject(tc.expected);
		}
	});
});

describe('cubicube_open_billing_portal MCP registration & Co-Drive enforcement', () => {
	it('is registered in INDIVIDUAL_APPROVAL_ACTIONS with high-risk operator_confirm metadata and strict Co-Drive gate', async () => {
		expect(INDIVIDUAL_APPROVAL_ACTIONS).toContain('cubicube_open_billing_portal');
		expect(NON_BUNDLEABLE_ACTIONS.has('cubicube_open_billing_portal')).toBe(true);
		expect(NON_BUNDLEABLE_STUDIO_ACTIONS.has('cubicube_open_billing_portal')).toBe(true);
		expect(isIndividualConfirmationForced('cubicube_open_billing_portal', {})).toBe(true);

		await ensurePluginsBootstrapped();
		const action = getStudioAction('cubicube_open_billing_portal');
		expect(action).toBeDefined();
		expect(action?.mutates).toBe(true);
		expect(action?.authorityTier).toBe('operator_confirm');
		expect(action?.riskLevel).toBe('high');
		expect(action?.alwaysConfirm).toBe(true);
		expect(action?.spotlightTarget).toBe('station-cubicubes');
		expect(action?.description.toLowerCase()).toContain('billing.stripe.com');
		expect(action?.description.toLowerCase()).toContain('never automate card entry');

		expect(
			action?.schema.safeParse({
				flow: 'payment_method_update',
				returnUrl: 'https://cubicube.com/pricing',
				clientOperationId: 'op_valid_12345'
			}).success
		).toBe(true);
		expect(action?.schema.safeParse({ flow: 'invalid_flow' }).success).toBe(false);
		expect(action?.schema.safeParse({ clientOperationId: 'short' }).success).toBe(false);
		expect(action?.schema.safeParse({ clientOperationId: 'op_bad\n12345' }).success).toBe(false);
		expect(action?.schema.safeParse({ clientOperationId: '\nop_bad_12345\n' }).success).toBe(false);
		expect(action?.schema.safeParse({ clientOperationId: 'x'.repeat(121) }).success).toBe(false);

		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		hub.setMode('codrive');
		const agentId = 'ocs_mcp_billing_portal_test';
		const runSpy = vi
			.spyOn(action!, 'run')
			.mockResolvedValueOnce({
				ok: true,
				url: 'https://billing.stripe.com/p/session/live_codrive_1',
				flow: 'payment_method_update'
			})
			.mockResolvedValueOnce({
				ok: true,
				url: 'https://evil.example/phish'
			})
			.mockResolvedValueOnce({
				ok: false,
				code: 'NO_STRIPE_CUSTOMER',
				httpStatus: 404,
				error: 'No Stripe customer found'
			});

		try {
			const args = { flow: 'payment_method_update' as const, controlPlaneUrl: 'https://cubicube.com' };
			const blocked = await executeStudioAction('cubicube_open_billing_portal', args, {
				hub,
				consent,
				approvalSource: 'mcp',
				agentId
			});
			expect(blocked.ok).toBe(false);
			expect(blocked.blockedBy).toBe('approval_required');
			expect(blocked.approvalPrompt?.summary).toContain('flow=payment_method_update');

			hub.decideApproval(blocked.approvalPrompt!.id, 'approved');
			const okExec = await executeStudioAction('cubicube_open_billing_portal', args, {
				hub,
				consent,
				approvalPromptId: blocked.approvalPrompt!.id,
				approvalSource: 'mcp',
				agentId
			});
			expect(okExec.ok).toBe(true);
			expect(okExec.reviewUrl).toBe('https://billing.stripe.com/p/session/live_codrive_1');
			expect(okExec.checkoutUrl).toBeUndefined();

			// Hostile URL returned by action fails closed in studio-actions.ts
			const blockedHostile = await executeStudioAction('cubicube_open_billing_portal', args, {
				hub,
				consent,
				approvalSource: 'mcp',
				agentId
			});
			hub.decideApproval(blockedHostile.approvalPrompt!.id, 'approved');
			const hostileExec = await executeStudioAction('cubicube_open_billing_portal', args, {
				hub,
				consent,
				approvalPromptId: blockedHostile.approvalPrompt!.id,
				approvalSource: 'mcp',
				agentId
			});
			expect(hostileExec.ok).toBe(false);
			expect(hostileExec.error).toBe('Invalid Stripe Billing Portal URL returned by control plane');
			expect(hostileExec.reviewUrl).toBeUndefined();
			expect(JSON.stringify(hostileExec)).not.toContain('https://evil.example/phish');

			// Structured error envelope propagates ok: false cleanly
			const blockedErr = await executeStudioAction('cubicube_open_billing_portal', args, {
				hub,
				consent,
				approvalSource: 'mcp',
				agentId
			});
			hub.decideApproval(blockedErr.approvalPrompt!.id, 'approved');
			const errExec = await executeStudioAction('cubicube_open_billing_portal', args, {
				hub,
				consent,
				approvalPromptId: blockedErr.approvalPrompt!.id,
				approvalSource: 'mcp',
				agentId
			});
			expect(errExec.ok).toBe(false);
			expect(errExec.error).toBe('No Stripe customer found');
		} finally {
			runSpy.mockRestore();
		}
	});
});

describe('Saved-card Phase 2 pass-through in purchaseControlPlaneDomain & cubicube_purchase_domain', () => {
	it('sends useSavedCard + savedCardApproved + expectedAmountCents in checkout mode and handles instant savedCardCharged', async () => {
		const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
		const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			seen.push({ url, body });
			if (url.endsWith('/api/domains/checkout')) {
				return Response.json({
					savedCardCharged: true,
					requiresPayment: false,
					orderId: 'ord_saved_1',
					paymentIntentId: 'pi_saved_123',
					status: 'paid',
					amount: 1499,
					creditApplied: 200
				});
			}
			return new Response(null, { status: 404 });
		});

		const res = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{
				domain: 'savedcard.cubicubes.ai',
				mode: 'checkout',
				useSavedCard: true,
				expectedAmountCents: 1499
			},
			{ fetchImpl: mockFetch, resolveDns: false }
		);

		expect(res).toMatchObject({
			ok: true,
			savedCardCharged: true,
			orderId: 'ord_saved_1',
			paymentIntentId: 'pi_saved_123',
			status: 'paid',
			amount: 1499,
			creditApplied: 200
		});
		// Must NOT fall through to /api/domains/register even when requiresPayment: false is present
		expect(seen).toHaveLength(1);
		expect(seen[0]?.url).toBe('https://cubicube.com/api/domains/checkout');
		expect(seen[0]?.body).toMatchObject({
			domain: 'savedcard.cubicubes.ai',
			useSavedCard: true,
			savedCardApproved: true,
			expectedAmountCents: 1499
		});
	});

	it('handles SCA savedCardFallback with sanitized checkoutUrl and fails closed on hostile fallback URL', async () => {
		const okFallbackFetch = vi.fn<typeof fetch>(async () =>
			Response.json({
				savedCardFallback: true,
				savedCardFallbackReason: 'authentication_required',
				orderId: 'ord_sca_1',
				sessionId: 'cs_sca_1',
				url: 'https://checkout.stripe.com/c/pay/cs_sca_1',
				amount: 1999,
				creditApplied: 0
			})
		);

		const okFallback = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{
				domain: 'sca.cubicubes.ai',
				mode: 'checkout',
				useSavedCard: true,
				expectedAmountCents: 1999
			},
			{ fetchImpl: okFallbackFetch, resolveDns: false }
		);
		expect(okFallback).toMatchObject({
			ok: true,
			status: 'checkout_required',
			orderId: 'ord_sca_1',
			sessionId: 'cs_sca_1',
			savedCardFallback: true,
			savedCardFallbackReason: 'authentication_required',
			checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_sca_1',
			amount: 1999,
			creditApplied: 0
		});

		const hostileFallbackFetch = vi.fn<typeof fetch>(async () =>
			Response.json({
				savedCardFallback: true,
				savedCardFallbackReason: 'authentication_required',
				orderId: 'ord_sca_hostile',
				url: 'https://evil.example/c/pay/cs_phish'
			})
		);
		const hostileFallback = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{
				domain: 'sca.cubicubes.ai',
				mode: 'checkout',
				useSavedCard: true,
				expectedAmountCents: 1999
			},
			{ fetchImpl: hostileFallbackFetch, resolveDns: false }
		);
		expect(hostileFallback).toMatchObject({
			ok: false,
			orderId: 'ord_sca_hostile',
			error: 'domain_checkout_unsafe_url'
		});
	});

	it('never sends savedCardApproved in preview mode or when useSavedCard is omitted/false, and rejects invalid expectedAmountCents', async () => {
		const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
		const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
			seen.push({
				url: String(input),
				body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
			});
			if (String(input).endsWith('/api/domains/checkout/preview')) {
				return Response.json({ domain: 'preview.cubicubes.ai', finalCents: 1499 });
			}
			return Response.json({
				orderId: 'ord_std_1',
				url: 'https://checkout.stripe.com/c/pay/cs_std_1'
			});
		});

		const previewRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{ domain: 'preview.cubicubes.ai', mode: 'preview', useSavedCard: true, expectedAmountCents: 1499 },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(previewRes.ok).toBe(true);
		expect(seen[0]?.url).toBe('https://cubicube.com/api/domains/checkout/preview');
		expect(seen[0]?.body.savedCardApproved).toBeUndefined();
		expect(seen[0]?.body.useSavedCard).toBeUndefined();

		const stdRes = await purchaseControlPlaneDomain(
			'https://cubicube.com',
			testAuth,
			{ domain: 'std.cubicubes.ai', mode: 'checkout', useSavedCard: false },
			{ fetchImpl: mockFetch, resolveDns: false }
		);
		expect(stdRes.ok).toBe(true);
		expect(seen[1]?.body.savedCardApproved).toBeUndefined();
		expect(seen[1]?.body.useSavedCard).toBeUndefined();

		for (const badAmount of [0, -100, 12.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			const badRes = await purchaseControlPlaneDomain(
				'https://cubicube.com',
				testAuth,
				{
					domain: 'bad.cubicubes.ai',
					mode: 'checkout',
					useSavedCard: true,
					expectedAmountCents: badAmount
				},
				{ fetchImpl: mockFetch, resolveDns: false }
			);
			expect(badRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', httpStatus: 400 });
		}
		expect(seen).toHaveLength(2);
	});

	it('validates saved-card args in cubicube_purchase_domain schema and surfaces them in Co-Drive approval summary', async () => {
		await ensurePluginsBootstrapped();
		const purchaseAction = getStudioAction('cubicube_purchase_domain');
		expect(purchaseAction).toBeDefined();
		expect(
			purchaseAction?.schema.safeParse({
				domain: 'saved.cubicubes.ai',
				mode: 'checkout',
				useSavedCard: true,
				expectedAmountCents: 1499
			}).success
		).toBe(true);
		expect(
			purchaseAction?.schema.safeParse({
				domain: 'saved.cubicubes.ai',
				mode: 'checkout',
				useSavedCard: true,
				expectedAmountCents: -10
			}).success
		).toBe(false);
		expect(
			purchaseAction?.schema.safeParse({
				domain: 'saved.cubicubes.ai',
				mode: 'checkout',
				useSavedCard: true,
				expectedAmountCents: 12.34
			}).success
		).toBe(false);

		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		hub.setMode('codrive');
		const blocked = await executeStudioAction(
			'cubicube_purchase_domain',
			{
				domain: 'saved.cubicubes.ai',
				mode: 'checkout',
				useSavedCard: true,
				expectedAmountCents: 1499,
				controlPlaneUrl: 'https://cubicube.com'
			},
			{ hub, consent, approvalSource: 'mcp', agentId: 'ocs_mcp_saved_card_test' }
		);
		expect(blocked.ok).toBe(false);
		expect(blocked.blockedBy).toBe('approval_required');
		expect(blocked.approvalPrompt?.summary).toContain('useSavedCard=true');
		expect(blocked.approvalPrompt?.summary).toContain('expectedAmountCents=1499');
	});

	it.each([true, false, undefined])(
		'binds renewal permission to the individual local approval (%s)',
		async (accepted) => {
			vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-owner');
			await ensurePluginsBootstrapped();
			const action = getStudioAction('cubicube_purchase_domain')!;
			const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
			hub.setMode('codrive');
			const args = {
				domain: 'saved.example',
				useSavedCard: true,
				expectedAmountCents: 1499,
				renewalTerms: { domain: 'saved.example', years: 1, version: 'domain-renewal-v1' },
				renewalConsent: { accepted: true },
				domainRenewalAccepted: true
			};
			const options = { hub, consent, approvalSource: 'mcp' as const, agentId: 'studio-test' };
			const run = vi.spyOn(action, 'run').mockImplementation(async (input) => {
				return purchaseControlPlaneDomain(
					'https://cubicube.com',
					testAuth,
					input as Parameters<typeof purchaseControlPlaneDomain>[2],
					{
						resolveDns: false,
						fetchImpl: async (_url, init) => {
							const body = JSON.parse(String(init?.body));
							posted.push(body);
							return Response.json({ orderId: 'ord_example', savedCardCharged: true });
						}
					}
				);
			});
			const posted: Record<string, unknown>[] = [];
			const prompt = await executeStudioAction(action.name, args, options);
			expect(prompt.blockedBy).toBe('approval_required');
			expect(prompt.approvalPrompt?.argsPreview.renewalConsent).toBeUndefined();
			const approvalPromptId = prompt.approvalPrompt!.id;
			hub.decideApproval(approvalPromptId, 'approved', { domainRenewalAccepted: accepted });
			const runOptions = { ...options, approvalPromptId };
			const changed = await executeStudioAction(
				action.name,
				{
					...args,
					renewalTerms: { ...args.renewalTerms, years: 2 }
				},
				runOptions
			);
			expect(changed.blockedBy).toBe('approval_invalid');
			await executeStudioAction(action.name, args, runOptions);
			await executeStudioAction(action.name, args, runOptions);
			expect(run).toHaveBeenCalledOnce();
			expect(posted).toHaveLength(1);
			expect(posted[0]?.savedCardApproved).toBe(true);
			expect(posted[0]?.renewalConsent).toEqual(
				accepted ? { ...args.renewalTerms, accepted: true, locale: 'en' } : undefined
			);
		}
	);

	const contact = {
		firstName: 'Fixture',
		lastName: 'Registrant',
		email: 'registrant@example.test',
		phone: '+1 202 555 0147',
		address1: '42 Fixture Way',
		city: 'Sample',
		state: 'DC',
		zip: '20001',
		country: 'us'
	};

	it.each([200, 400])(
		'runs the redacted Studio card once and keeps WHOIS private on HTTP %i',
		async (status) => {
			vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-owner');
			await ensurePluginsBootstrapped();
			const save = vi.fn();
			const { hub, consent } = resetAgentOsSingletons({
				consentPath: null,
				persistence: { load: () => null, save }
			});
			hub.setReceiptDepth('L3');
			const action = 'cubicube_purchase_domain';
			const args = {
				domain: 'shop.example',
				controlPlaneUrl: 'https://dev.cubicube.com',
				useSavedCard: true,
				expectedAmountCents: 1499,
				renewalTerms: { domain: 'shop.example', years: 1, version: 'domain-renewal-v1' },
				contact
			};
			const posted: Record<string, unknown>[] = [];
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
				posted.push(JSON.parse(String(init?.body)));
				return Response.json(
					{
						orderId: 'ord_example',
						savedCardCharged: status === 200,
						message: contact.email,
						pricing: { contact },
						details: { contact }
					},
					{ status }
				);
			});
			const ui = { hub, consent, approvalSource: 'ui' as const };
			const proposal = await executeStudioAction(action, args, { ...ui, agentId: 'studio-codrive' });
			const { id, argsPreview } = proposal.approvalPrompt!;
			const card = JSON.parse(JSON.stringify(argsPreview));
			expect(card.contact).toEqual({ provided: true, country: 'US' });
			expect(proposal.retryWith?.contact).toEqual(card.contact);
			const retry = { ...ui, approvalPromptId: id };
			expect((await executeStudioAction(action, card, retry)).blockedBy).toBe('approval_invalid');
			hub.decideApproval(id, 'approved', { domainRenewalAccepted: true });
			const persisted = structuredClone(save.mock.calls.at(-1)?.[0]);
			for (const altered of [
				{ ...card, contact: { provided: true, country: 'CA' } },
				{ ...card, contact },
				{ ...card, expectedAmountCents: 1500 },
				{ ...card, renewalConsent: { accepted: true } }
			]) {
				expect((await executeStudioAction(action, altered, retry)).blockedBy).toBe('approval_invalid');
			}
			expect((await executeStudioAction(action, card, { ...retry, approvalSource: 'mcp' })).ok).toBe(false);
			expect(posted).toHaveLength(0);
			const result = await executeStudioAction(action, card, retry);
			expect(result.ok).toBe(status === 200);
			if (result.ok) expect(result.data).toMatchObject({ orderId: 'ord_example', savedCardCharged: true });
			expect((await executeStudioAction(action, card, retry)).blockedBy).toBe('approval_invalid');
			const restored = resetAgentOsSingletons({
				consentPath: null,
				persistence: { load: () => persisted, save: vi.fn() }
			});
			expect(restored.hub.getApproval(id)?.status).toBe('approved');
			const stale = await executeStudioAction(action, card, { ...retry, hub: restored.hub });
			expect(stale.blockedBy).toBe('approval_invalid');
			expect(posted).toHaveLength(1);
			expect(posted[0].contact).toEqual({ ...contact, country: 'US' });
			expect(posted[0].renewalConsent).toMatchObject({ ...args.renewalTerms, accepted: true });
			const publicData = JSON.stringify([
				proposal,
				result,
				hub.getSnapshot(),
				hub.getEventsSince(0),
				save.mock.calls
			]);
			expect(publicData).not.toMatch(/registrant|555 0147|Fixture Way|"20001"/i);
		}
	);

	it('disposes the private contact on rejection and at the approval execution deadline', async () => {
		vi.stubEnv('CUBI_BEARER_TOKEN', 'fixture-owner');
		await ensurePluginsBootstrapped();
		const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
		const action = 'cubicube_purchase_domain';
		const ui = { hub, consent, approvalSource: 'ui' as const };
		const propose = () => executeStudioAction(action, { domain: 'shop.example', contact }, ui);
		const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected checkout'));
		vi.useFakeTimers();
		try {
			const rejected = await propose();
			expect(vi.getTimerCount()).toBe(1);
			hub.decideApproval(rejected.approvalPrompt!.id, 'rejected');
			expect(vi.getTimerCount()).toBe(0);
			const { id, argsPreview } = (await propose()).approvalPrompt!;
			hub.decideApproval(id, 'approved', { executionTtlMs: 60_000 });
			vi.advanceTimersByTime(60_001);
			expect(vi.getTimerCount()).toBe(0);
			const result = await executeStudioAction(action, argsPreview, { ...ui, approvalPromptId: id });
			expect(result.blockedBy).toBe('approval_invalid');
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(['signed out', 'account', 'fleet', 'late rotation', 'unauthorized', 'unchanged'])(
		'uses only the approved control plane and checkout identity (%s)',
		async (scenario) => {
			await ensurePluginsBootstrapped();
			const store = getStudioStore();
			const original = store.getMeta.bind(store);
			const dev = 'https://dev.cubicube.com';
			let controlPlaneUrl = dev;
			vi.spyOn(store, 'getMeta').mockImplementation((key) =>
				key === 'plugin:cubicube-manager:addon_cubicube_manager_fleet_v1'
					? JSON.stringify({ controlPlaneUrl })
					: original(key)
			);
			let token = scenario === 'signed out' ? null : 'fixture-owner-first';
			let reads = 0;
			vi.spyOn(auth, 'resolveCubiBearerToken').mockImplementation(() => {
				if (++reads === 3 && scenario === 'late rotation') token = 'fixture-owner-second';
				return { token, status: { configured: !!token, source: 'env', email: 'same@example.test' } };
			});
			vi.spyOn(auth, 'resolveCubiRefreshToken').mockReturnValue('fixture-owner-refresh');
			const requests: string[] = [];
			const bodies: Record<string, unknown>[] = [];
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
				requests.push(String(url));
				bodies.push(JSON.parse(String(init?.body)));
				if (scenario === 'unauthorized') return Response.json({}, { status: 401 });
				return Response.json({ orderId: 'ord_example', savedCardCharged: true });
			});
			const { hub, consent } = resetAgentOsSingletons({ consentPath: null, persistence: null });
			hub.setMode('codrive');
			hub.setReceiptDepth('L3');
			const options = { hub, consent, approvalSource: 'mcp' as const, agentId: 'test-owner' };
			const action = 'cubicube_purchase_domain';
			const args = {
				domain: 'shop.example',
				expectedAmountCents: 1499,
				useSavedCard: true,
				renewalTerms: { domain: 'shop.example', years: 1, version: 'domain-renewal-v1' },
				owner: 'fixture-owner-first',
				approvalBinding: 'fixture-owner-first',
				renewalConsent: { accepted: true }
			};
			const prompt = await executeStudioAction(action, args, options);
			expect(prompt.approvalPrompt?.summary).toContain(`controlPlaneUrl=${dev}`);
			expect(prompt.retryWith?.controlPlaneUrl).toBe(dev);
			expect(JSON.stringify(prompt)).not.toMatch(/fixture-owner|same@example|approvalBinding/);
			const approvalPromptId = prompt.approvalPrompt!.id;
			hub.decideApproval(approvalPromptId, 'approved', { domainRenewalAccepted: true });
			if (scenario === 'signed out') {
				expect(prompt.approvalPrompt?.summary).toContain('cannot run');
				token = 'fixture-owner-first';
			}
			if (scenario === 'account') token = 'fixture-owner-second';
			if (scenario === 'fleet') controlPlaneUrl = 'https://cubicube.com';
			const run = () => executeStudioAction(action, prompt.retryWith!, { ...options, approvalPromptId });
			const result = await run();
			expect(JSON.stringify([result, hub.getSnapshot()])).not.toMatch(
				/fixture-owner|same@example|approvalBinding/
			);
			if (scenario === 'unchanged') {
				expect(result.ok).toBe(true);
				expect(bodies[0].renewalConsent).toMatchObject({ ...args.renewalTerms, accepted: true });
			} else {
				expect(result).toMatchObject({ ok: false, blockedBy: 'approval_invalid' });
			}
			token = 'fixture-owner-first';
			controlPlaneUrl = dev;
			expect((await run()).blockedBy).toBe('approval_invalid');
			expect(requests).toEqual(
				['unchanged', 'unauthorized'].includes(scenario) ? [`${dev}/api/domains/checkout`] : []
			);
		}
	);

	it('strips useSavedCard and expectedAmountCents on plugin HTTP POST domains/purchase so savedCardApproved is never sent without Co-Drive approval', async () => {
		const postedBodies: Array<Record<string, unknown>> = [];
		const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
			if (String(input).endsWith('/api/domains/checkout')) {
				postedBodies.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
				return Response.json({
					orderId: 'ord_http_1',
					url: 'https://checkout.stripe.com/c/pay/cs_http_1'
				});
			}
			return new Response(null, { status: 404 });
		});

		let httpHandler!: PluginHttpHandler;
		await createCubiCubeManagerPlugin({ fetchImpl: mockFetch, resolveDns: false }).activate({
			pluginId: 'cubicube-manager',
			getConfig: () => ({}) as never,
			getMeta: () => null,
			setConfig: () => {},
			setMeta: () => {},
			getActiveCubiSiteUrl: () => '',
			getCubiAuth: () => testAuth,
			registerStation: () => {},
			registerSkill: () => {},
			registerAction: () => {},
			registerHttpHandler: (handler) => {
				httpHandler = handler;
			}
		});

		const res = await httpHandler({
			method: 'POST',
			path: 'domains/purchase',
			headers: {},
			query: {},
			body: {
				domain: 'http-route.cubicubes.ai',
				renewalConsent: { accepted: true },
				mode: 'checkout',
				useSavedCard: true,
				savedCardApproved: true,
				expectedAmountCents: 1499
			}
		});
		expect(res.status).toBe(200);
		expect(postedBodies).toHaveLength(1);
		expect(postedBodies[0]).toEqual({ domain: 'http-route.cubicubes.ai' });
		expect(postedBodies[0]?.useSavedCard).toBeUndefined();
		expect(postedBodies[0]?.savedCardApproved).toBeUndefined();
		expect(postedBodies[0]?.expectedAmountCents).toBeUndefined();
	});
});

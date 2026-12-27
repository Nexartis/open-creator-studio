// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
	AUTHORITY_GRANT_SCHEMA_V1,
	DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
	DelegationChainVerifier,
	DoorRouter,
	createEd25519GrantSignerFromSeed,
	signGrant
} from '@open-creator-studio/agent-os';

describe('Active HITL DoorRouter (presence, fail-closed chain verify, local_only block, attenuation, cascade revocation)', () => {
	it('tracks active door focus heartbeat and selects focused door', () => {
		let now = Date.parse('2026-12-25T02:00:00.000Z');
		const router = new DoorRouter({ nowMs: () => now });

		const s1 = router.recordFocusHeartbeat({
			doorId: 'ocs:window-1',
			appId: 'open-creator-studio',
			agentId: 'vela',
			focused: true,
			windowTitle: 'Open Creator Studio — Timeline',
			ttlMs: 30_000
		});
		expect(s1.activeDoor?.doorId).toBe('ocs:window-1');
		expect(s1.activeDoor?.focused).toBe(true);
		expect(s1.privacyBlocked).toBe(false);

		// Expire heartbeat past TTL
		now += 35_000;
		expect(router.getActiveDoor()).toBeNull();
	});

	it('expires at equality, breaks ties deterministically and never selects a foreign app', () => {
		let now = Date.parse('2026-12-25T02:00:00.000Z');
		const router = new DoorRouter({nowMs: () => now});
		for (const doorId of ['s2','s1']) router.recordFocusHeartbeat({ doorId, focused: false, ttlMs: 5000 });
		expect(router.getActiveDoor()?.doorId).toBe('s1');
		router.unregisterDoor('s1');
		router.recordFocusHeartbeat({ doorId: 'foreign', appId: 'other', focused: true });
		expect(router.getActiveDoor()?.doorId).toBe('s2');
		now += 5000;
		expect(router.getActiveDoor()).toBeNull();
	});

	it('hard-blocks inbound delegated approvals under local_only / existence_hidden Privacy Shield', () => {
		const router = new DoorRouter({ nowMs: () => Date.parse('2026-12-25T02:00:00.000Z') });
		router.setHostPrivacyTier('local_only');

		const blocked = router.submitDelegatedApproval({
			schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
			peer_app: 'omarchy-rocks',
			peer_agent: 'bezz',
			delegate_principal: 'did:key:nabu',
			audience: 'did:web:studio.local',
			gate_tier: 'SessionBatchGrant',
			action_name: 'studio_render_timeline',
			summary: 'Render 1-hour DJ set',
			requested_scopes: ['studio:render']
		});
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) {
			expect(blocked.errorCode).toBe('approval_routing_privacy_blocked');
		}
		expect(router.listRequests()).toHaveLength(0);

		// Also blocks when request itself declares local_only even if host is standard
		router.setHostPrivacyTier('standard');
		const request = {
			schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
			peer_app: 'squircle',
			peer_agent: 'nabu',
			delegate_principal: 'did:key:vela',
			audience: 'did:web:studio.local',
			gate_tier: 'ExceptionGate',
			action_name: 'studio_upload_owned_media',
			summary: 'Upload private master',
			requested_scopes: ['studio:upload_owned']
		};
		for (const privacy_tier of ['local_only', 'existence_hidden', null, 'unknown', 0]) {
			const malformed = { ...request, privacy_tier } as Parameters<typeof router.submitDelegatedApproval>[0];
			expect(router.submitDelegatedApproval(malformed)).toMatchObject({
				ok: false,
				errorCode: 'approval_routing_privacy_blocked'
			});
		}
		expect(router.listRequests()).toHaveLength(0);
	});

	it('verifies inbound AuthorityGrantV1 chain, mints attenuated child grant, and cascades revocation', () => {
		const now = Date.parse('2026-12-25T02:00:00.000Z');
		const rootSigner = createEd25519GrantSignerFromSeed(Buffer.alloc(32, 0x33));
		const doorSigner = createEd25519GrantSignerFromSeed(Buffer.alloc(32, 0x44));
		const doorPrincipal = 'did:omarchy:door:open-creator-studio:vela';

		const router = new DoorRouter({
			doorPrincipal,
			signer: doorSigner,
			nowMs: () => now
		});
		router.registerPinnedKey('did:key:bezz-root', {
			found: true,
			ed25519PubkeyB64: rootSigner.ed25519PubkeyB64
		});

		const rootGrant = signGrant(
			{
				schema: AUTHORITY_GRANT_SCHEMA_V1,
				grant_id: 'ag_bezz_root_1',
				delegator: 'did:key:bezz-root',
				delegate: doorPrincipal,
				audience: 'did:web:mesh.omarchy.local',
				scopes: ['studio:render', 'studio:upload_owned', 'studio:inspect'],
				issued_at: '2026-12-25T01:30:00.000Z',
				expires_at: '2026-12-25T04:00:00.000Z',
				revocable: true,
				coar_assurance_rung: 3
			},
			rootSigner
		);

		// Scope widening in request must fail closed
		const widened = router.submitDelegatedApproval({
			schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
			peer_app: 'omarchy-rocks',
			peer_agent: 'bezz',
			delegate_principal: 'did:key:nabu',
			audience: 'did:web:mesh.omarchy.local',
			gate_tier: 'SessionBatchGrant',
			action_name: 'studio_render_timeline',
			summary: 'Unauthorized admin scope',
			requested_scopes: ['studio:render', 'mesh:admin'],
			delegation_chain: [rootGrant]
		});
		expect(widened.ok).toBe(false);
		if (!widened.ok) {
			expect(widened.errorCode).toBe('scope_widening');
		}

		// Valid inbound delegated approval request
		const staged = router.submitDelegatedApproval({
			schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
			peer_app: 'omarchy-rocks',
			peer_agent: 'bezz',
			delegate_principal: 'did:key:nabu',
			audience: 'did:web:mesh.omarchy.local',
			gate_tier: 'SessionBatchGrant',
			action_name: 'studio_render_timeline',
			summary: 'Batch render 5 x 1-hour DJ sets',
			requested_scopes: ['studio:render', 'studio:upload_owned'],
			max_ops: 5,
			ttl_ms: 45 * 60_000,
			delegation_chain: [rootGrant]
		});
		expect(staged.ok).toBe(true);
		if (!staged.ok) return;
		expect(staged.record.chainDepth).toBe(1);

		// Operator approves with narrowed scopes (only studio:render)
		const decided = router.decideDelegatedApproval(staged.record.id, 'approved', {
			approvedScopes: ['studio:render'],
			ttlMs: 30 * 60_000
		});
		expect(decided.ok).toBe(true);
		if (!decided.ok || !decided.grant) return;

		expect(decided.grant.scopes).toEqual(['studio:render']);
		expect(decided.grant.delegator).toBe(doorPrincipal);
		expect(decided.grant.delegate).toBe('did:key:nabu');
		expect(decided.grant.revocable).toBe(true);

		// Verify the resulting 2-hop chain [rootGrant, mintedGrant]
		const chainCheck = DelegationChainVerifier.verifyChain(
			[rootGrant, decided.grant],
			(p) => router.resolveKey(p),
			{
				nowMs: now,
				expectedAudience: 'did:web:mesh.omarchy.local',
				requiredScopes: ['studio:render'],
				isGrantRevoked: (id) => router.isGrantRevoked(id)
			}
		);
		expect(chainCheck.ok).toBe(true);

		// Cascade revoke root grant -> immediately invalidates minted child grant!
		const notice = router.revokeGrant(rootGrant.grant_id, 'operator_panic_revoke');
		expect(notice.cascade).toBe(true);
		expect(notice.grant_id).toBe(rootGrant.grant_id);
		expect(router.isGrantRevoked(decided.grant.grant_id)).toBe(true);
		expect(router.isChainRevoked([rootGrant, decided.grant])).toBe(true);
	});

	it('rejects chain whose leaf delegate !== doorPrincipal, caps chainless rung <= 1, and expires at exact equality', () => {
		let now = Date.parse('2026-12-25T02:00:00.000Z');
		const rootSigner = createEd25519GrantSignerFromSeed(Buffer.alloc(32, 0x77));
		const router = new DoorRouter({
			doorPrincipal: 'did:omarchy:door:open-creator-studio:vela',
			nowMs: () => now
		});
		router.registerPinnedKey('did:key:bezz-root', {
			found: true,
			ed25519PubkeyB64: rootSigner.ed25519PubkeyB64
		});

		const wrongDelegateGrant = signGrant(
			{
				schema: AUTHORITY_GRANT_SCHEMA_V1,
				grant_id: 'ag_wrong_delegate',
				delegator: 'did:key:bezz-root',
				delegate: 'did:key:nabu',
				audience: 'did:web:mesh.omarchy.local',
				scopes: ['studio:render'],
				issued_at: '2026-12-25T01:30:00.000Z',
				expires_at: '2026-12-25T04:00:00.000Z',
				revocable: true,
				coar_assurance_rung: 3
			},
			rootSigner
		);

		const rejected = router.submitDelegatedApproval({
			schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
			peer_app: 'omarchy-rocks',
			peer_agent: 'bezz',
			delegate_principal: 'did:key:nabu',
			audience: 'did:web:mesh.omarchy.local',
			gate_tier: 'SessionBatchGrant',
			action_name: 'studio_render_timeline',
			summary: 'Leaf delegate mismatch must fail closed',
			requested_scopes: ['studio:render'],
			delegation_chain: [wrongDelegateGrant]
		});
		expect(rejected.ok).toBe(false);
		if (!rejected.ok) expect(rejected.errorCode).toBe('delegate_mismatch');

		// Chainless request rung is capped to <= 1 and expires at exact now === expiresAt
		const chainless = router.submitDelegatedApproval({
			schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
			peer_app: 'squircle',
			peer_agent: 'nabu',
			delegate_principal: 'did:key:nabu',
			audience: 'did:web:mesh.omarchy.local',
			gate_tier: 'ExceptionGate',
			action_name: 'studio_upload_owned_media',
			summary: 'Chainless high-rung claim capped',
			requested_scopes: ['studio:upload_owned'],
			coar_assurance_rung: 4,
			ttl_ms: 60_000
		});
		expect(chainless.ok).toBe(true);
		if (!chainless.ok) return;
		expect(chainless.record.minCoarAssuranceRung).toBe(1);

		now = Date.parse(chainless.record.expiresAt);
		const atBoundary = router.decideDelegatedApproval(chainless.record.id, 'approved');
		expect(atBoundary.ok).toBe(false);
		if (!atBoundary.ok) expect(atBoundary.errorCode).toBe('request_not_pending');
	});
});

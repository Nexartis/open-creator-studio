// SPDX-License-Identifier: MIT
// Active HITL Door Router (`approval-door-routing/v1`):
// - Tracks active Trusted UI door focus presence (loopback heartbeats)
// - Verifies inbound DelegatedApprovalRequestV1 fail-closed via DelegationChainVerifier
// - Enforces hard `local_only` / `existence_hidden` Privacy Shield block
// - Mints signed attenuated child AuthorityGrantV1 on operator approval
// - Maintains cascade revocation ledger and signed revocation notices.

import { randomUUID } from 'node:crypto';
import { STUDIO_AGENT_IDENTITY } from './agent-identity.ts';
import {
	AUTHORITY_GRANT_SCHEMA_V1,
	DelegationChainVerifier,
	canonicalizeJcsBytes,
	generateEphemeralEd25519GrantSigner,
	signGrant,
	type AuthorityGrantV1,
	type DelegationKeyResolver,
	type Ed25519GrantSigner,
	type PinnedSignerKey
} from './delegation-chain.ts';

export const DELEGATED_APPROVAL_REQUEST_SCHEMA_V1 = 'omarchy.delegated-approval-request/v1' as const;
export const DELEGATION_REVOCATION_SCHEMA_V1 = 'omarchy.delegation-revocation/v1' as const;

export type DoorPrivacyTier = 'standard' | 'confidential' | 'local_only' | 'existence_hidden';
export type DoorGateTier = 'SessionBatchGrant' | 'ExceptionGate';
export type DelegatedApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'revoked';

export interface DoorPresenceRecord {
	doorId: string;
	appId: string;
	agentId: string;
	focused: boolean;
	windowTitle?: string;
	lastHeartbeatAt: string;
	ttlMs: number;
}

export interface DelegatedApprovalRequestV1 {
	schema: typeof DELEGATED_APPROVAL_REQUEST_SCHEMA_V1;
	request_id?: string;
	peer_app: string;
	peer_agent: string;
	delegate_principal: string;
	audience: string;
	gate_tier: DoorGateTier;
	action_name: string;
	summary: string;
	requested_scopes: string[];
	max_ops?: number;
	ttl_ms?: number;
	privacy_tier?: DoorPrivacyTier;
	txn_context_hash?: string;
	coar_assurance_rung?: number;
	delegation_chain?: AuthorityGrantV1[];
}

export interface DelegatedApprovalRecord {
	id: string;
	privacyTier: DoorPrivacyTier;
	peerApp: string;
	peerAgent: string;
	delegatePrincipal: string;
	audience: string;
	gateTier: DoorGateTier;
	actionName: string;
	summary: string;
	requestedScopes: string[];
	narrowedScopes: string[];
	chainDepth: number;
	parentLeafGrant: AuthorityGrantV1 | null;
	parentChainGrantIds: string[];
	maxOps: number;
	ttlMs: number;
	minCoarAssuranceRung: number;
	txnContextHash?: string;
	status: DelegatedApprovalStatus;
	createdAt: string;
	expiresAt: string;
	decidedAt: string | null;
	mintedGrant: AuthorityGrantV1 | null;
}

export interface DelegationRevocationNoticeV1 {
	schema: typeof DELEGATION_REVOCATION_SCHEMA_V1;
	revocation_id: string;
	grant_id: string;
	cascade: true;
	revoked_at: string;
	revoked_by: string;
	reason: string;
	signer_ed25519_pubkey_b64: string;
	ed25519_sig_b64: string;
}

export interface DoorStatusSnapshot {
	doorPrincipal: string;
	doorPubkeyEd25519B64: string;
	activeDoor: DoorPresenceRecord | null;
	doors: DoorPresenceRecord[];
	privacyTier: DoorPrivacyTier;
	privacyBlocked: boolean;
	pendingCount: number;
	revokedGrantCount: number;
	pendingRequests: DelegatedApprovalRecord[];
}

export interface DoorRouterOptions {
	doorPrincipal?: string;
	signer?: Ed25519GrantSigner;
	keyResolver?: DelegationKeyResolver;
	privacyTierProvider?: () => DoorPrivacyTier;
	allowDesktopProjection?: () => boolean;
	nowMs?: () => number;
}

const DEFAULT_DOOR_TTL_MS = 45_000;
const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;
const MIN_GRANT_TTL_MS = 60_000;
const MAX_GRANT_TTL_MS = 120 * 60_000;
const MAX_TRACKED_DOORS = 64;
const MAX_TRACKED_REQUESTS = 256;
const MAX_MINTED_GRANTS = 512;
const MAX_CHAINLESS_COAR_RUNG = 1;

function isBlockingPrivacyTier(tier: DoorPrivacyTier | undefined): boolean {
	return tier === 'local_only' || tier === 'existence_hidden';
}

function normalizeScopeList(scopes: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const s of scopes) {
		const clean = typeof s === 'string' ? s.trim() : '';
		if (clean && !seen.has(clean)) {
			seen.add(clean);
			out.push(clean);
		}
	}
	out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return out;
}

function isScopeSubset(sub: readonly string[], sup: readonly string[]): boolean {
	const set = new Set(sup);
	return sub.length > 0 && sub.every((s) => set.has(s));
}

export class DoorRouter {
	readonly doorPrincipal: string;
	readonly #signer: Ed25519GrantSigner;
	readonly #pinnedKeys = new Map<string, PinnedSignerKey>();
	readonly #externalKeyResolver: DelegationKeyResolver | null;
	readonly #privacyTierProvider: () => DoorPrivacyTier;
	readonly #allowDesktopProjection: (() => boolean) | undefined;
	readonly #nowMs: () => number;
	readonly #doors = new Map<string, DoorPresenceRecord>();
	readonly #requests = new Map<string, DelegatedApprovalRecord>();
	readonly #revokedGrantIds = new Set<string>();
	readonly #mintedGrants = new Map<string, { grant: AuthorityGrantV1; ancestorGrantIds: string[] }>();
	#hostPrivacyTier: DoorPrivacyTier = 'standard';

	constructor(options?: DoorRouterOptions) {
		this.doorPrincipal =
			options?.doorPrincipal?.trim() ||
			`did:omarchy:door:${STUDIO_AGENT_IDENTITY.appId}:${STUDIO_AGENT_IDENTITY.id}`;
		this.#signer = options?.signer ?? generateEphemeralEd25519GrantSigner();
		this.#externalKeyResolver = options?.keyResolver ?? null;
		this.#allowDesktopProjection = options?.allowDesktopProjection;
		this.#privacyTierProvider = options?.privacyTierProvider ?? (() => this.#hostPrivacyTier);
		this.#nowMs = options?.nowMs ?? (() => Date.now());

		// Pin our own door signing key so chains minted by this door can always be re-verified.
		this.#pinnedKeys.set(this.doorPrincipal, {
			found: true,
			ed25519PubkeyB64: this.#signer.ed25519PubkeyB64
		});
	}

	get ed25519PubkeyB64(): string {
		return this.#signer.ed25519PubkeyB64;
	}

	setHostPrivacyTier(tier: DoorPrivacyTier): void {
		this.#hostPrivacyTier = tier;
	}

	registerPinnedKey(principal: string, key: PinnedSignerKey): void {
		const clean = principal.trim();
		if (!clean) throw new Error('door_router: principal required');
		this.#pinnedKeys.set(clean, { ...key });
	}

	resolveKey(principal: string): PinnedSignerKey {
		const local = this.#pinnedKeys.get(principal);
		if (local) return local;
		if (this.#externalKeyResolver) {
			return this.#externalKeyResolver(principal);
		}
		return { found: false, ed25519PubkeyB64: '' };
	}

	recordFocusHeartbeat(input: {
		doorId?: string;
		appId?: string;
		agentId?: string;
		focused: boolean;
		windowTitle?: string;
		ttlMs?: number;
	}): DoorStatusSnapshot {
		const now = this.#nowMs();
		const doorId = (input.doorId?.trim() || `${STUDIO_AGENT_IDENTITY.appId}:primary`).slice(0, 128);
		const ttlMs = Math.max(5_000, Math.min(300_000, Math.round(input.ttlMs ?? DEFAULT_DOOR_TTL_MS)));
		const record: DoorPresenceRecord = {
			doorId,
			appId: (input.appId?.trim() || STUDIO_AGENT_IDENTITY.appId).slice(0, 64),
			agentId: (input.agentId?.trim() || STUDIO_AGENT_IDENTITY.id).slice(0, 64),
			focused: Boolean(input.focused),
			...(input.windowTitle?.trim() ? { windowTitle: input.windowTitle.trim().slice(0, 160) } : {}),
			lastHeartbeatAt: new Date(now).toISOString(),
			ttlMs
		};
		this.#doors.set(doorId, record);
		this.#pruneStaleDoors(now);
		if (this.#doors.size > MAX_TRACKED_DOORS) {
			const sorted = Array.from(this.#doors.entries()).sort(
				(a, b) => Date.parse(a[1].lastHeartbeatAt) - Date.parse(b[1].lastHeartbeatAt)
			);
			for (const [oldId] of sorted.slice(0, this.#doors.size - MAX_TRACKED_DOORS)) {
				this.#doors.delete(oldId);
			}
		}
		return this.getStatus(now);
	}

	unregisterDoor(doorId: string): DoorStatusSnapshot {
		this.#doors.delete(doorId);
		return this.getStatus();
	}

	#pruneStaleDoors(now: number): void {
		for (const [id, door] of this.#doors.entries()) {
			const ts = Date.parse(door.lastHeartbeatAt);
			if (!Number.isFinite(ts) || ts > now || now - ts >= door.ttlMs) {
				this.#doors.delete(id);
			}
		}
	}

	#expirePendingRequests(now: number): void {
		for (const req of this.#requests.values()) {
			if (req.status === 'pending' && now >= Date.parse(req.expiresAt)) {
				req.status = 'expired';
			}
		}
	}

	#evictClosedRequestsIfFull(): boolean {
		if (this.#requests.size < MAX_TRACKED_REQUESTS) return true;
		const closed = Array.from(this.#requests.entries())
			.filter(([, r]) => r.status !== 'pending')
			.sort((a, b) => Date.parse(a[1].createdAt) - Date.parse(b[1].createdAt));
		for (const [oldId] of closed) {
			this.#requests.delete(oldId);
			if (this.#requests.size < MAX_TRACKED_REQUESTS) return true;
		}
		return this.#requests.size < MAX_TRACKED_REQUESTS;
	}

	getActiveDoor(now = this.#nowMs()): DoorPresenceRecord | null {
		this.#pruneStaleDoors(now);
		// Studio only hosts its own windows. Cross-app selection belongs to the
		// native authority. A fresh heartbeat alone cannot claim another app.
		const candidates = [...this.#doors.values()].filter(
			(d) => d.appId === STUDIO_AGENT_IDENTITY.appId && d.agentId === STUDIO_AGENT_IDENTITY.id
		);
		candidates.sort(
			(a, b) =>
				Number(b.focused) - Number(a.focused) ||
				Date.parse(b.lastHeartbeatAt) - Date.parse(a.lastHeartbeatAt) ||
				(a.doorId < b.doorId ? -1 : a.doorId > b.doorId ? 1 : 0)
		);
		return candidates[0] ?? null;
	}

	getStatus(now = this.#nowMs()): DoorStatusSnapshot {
		this.#pruneStaleDoors(now);
		this.#expirePendingRequests(now);
		const privacyTier = this.#privacyTierProvider();
		const pendingRequests = Array.from(this.#requests.values()).filter((r) => r.status === 'pending');
		return {
			doorPrincipal: this.doorPrincipal,
			doorPubkeyEd25519B64: this.#signer.ed25519PubkeyB64,
			activeDoor: this.getActiveDoor(now),
			doors: Array.from(this.#doors.values()),
			privacyTier,
			privacyBlocked: isBlockingPrivacyTier(privacyTier),
			pendingCount: pendingRequests.length,
			revokedGrantCount: this.#revokedGrantIds.size,
			pendingRequests
		};
	}

	getRequest(requestId: string): DelegatedApprovalRecord | null {
		this.#expirePendingRequests(this.#nowMs());
		return this.#requests.get(requestId) ?? null;
	}

	listRequests(): DelegatedApprovalRecord[] {
		this.#expirePendingRequests(this.#nowMs());
		return Array.from(this.#requests.values());
	}

	isGrantRevoked(grantId: string): boolean {
		return this.#revokedGrantIds.has(grantId);
	}

	isChainRevoked(chain: readonly Pick<AuthorityGrantV1, 'grant_id'>[]): boolean {
		return chain.some((g) => this.#revokedGrantIds.has(g.grant_id));
	}

	/**
	 * Verifies an inbound DelegatedApprovalRequestV1 fail-closed and stages it for operator review.
	 * Hard-blocks on `local_only` / `existence_hidden` Privacy Shield tier before storing metadata.
	 */
	submitDelegatedApproval(
		request: DelegatedApprovalRequestV1,
		options?: {
			expectedAudience?: string;
			expectedTxnContextHash?: string;
		}
	): { ok: true; record: DelegatedApprovalRecord } | { ok: false; errorCode: string; reason: string } {
		const now = this.#nowMs();
		this.#expirePendingRequests(now);

		const hostPrivacy = this.#privacyTierProvider();
		const requestedPrivacy = request && Object.hasOwn(request, 'privacy_tier') ? request.privacy_tier : undefined;
		if (
			(hostPrivacy !== 'standard' && hostPrivacy !== 'confidential') ||
			(requestedPrivacy !== undefined && requestedPrivacy !== 'standard' && requestedPrivacy !== 'confidential')
		) {
			return {
				ok: false,
				errorCode: 'approval_routing_privacy_blocked',
				reason: 'Privacy Shield requires a known, shareable tier for cross-app requests'
			};
		}

		if (!request || typeof request !== 'object' || request.schema !== DELEGATED_APPROVAL_REQUEST_SCHEMA_V1) {
			return {
				ok: false,
				errorCode: 'invalid_request_schema',
				reason: `expected schema ${DELEGATED_APPROVAL_REQUEST_SCHEMA_V1}`
			};
		}

		const peerApp = typeof request.peer_app === 'string' ? request.peer_app.trim() : '';
		const peerAgent = typeof request.peer_agent === 'string' ? request.peer_agent.trim() : '';
		const delegatePrincipal =
			typeof request.delegate_principal === 'string' ? request.delegate_principal.trim() : '';
		const audience = typeof request.audience === 'string' ? request.audience.trim() : '';
		const actionName = typeof request.action_name === 'string' ? request.action_name.trim() : '';
		const summary = typeof request.summary === 'string' ? request.summary.trim() : '';

		if (!peerApp || !peerAgent || !delegatePrincipal || !audience || !actionName || !summary) {
			return {
				ok: false,
				errorCode: 'invalid_request_fields',
				reason: 'delegated approval request missing required identity/action/summary fields'
			};
		}

		if (request.gate_tier !== 'SessionBatchGrant' && request.gate_tier !== 'ExceptionGate') {
			return {
				ok: false,
				errorCode: 'invalid_gate_tier',
				reason: 'gate_tier must be SessionBatchGrant or ExceptionGate'
			};
		}

		const requestedScopes = normalizeScopeList(
			Array.isArray(request.requested_scopes) ? request.requested_scopes : []
		);
		if (requestedScopes.length === 0) {
			return {
				ok: false,
				errorCode: 'empty_requested_scopes',
				reason: 'requested_scopes must contain at least one scope'
			};
		}

		let chainDepth = 0;
		let parentLeafGrant: AuthorityGrantV1 | null = null;
		let parentChainGrantIds: string[] = [];
		const requestedRung =
			typeof request.coar_assurance_rung === 'number' && Number.isInteger(request.coar_assurance_rung)
				? Math.max(0, Math.min(4, request.coar_assurance_rung))
				: MAX_CHAINLESS_COAR_RUNG;
		// Chainless requests are capped at low assurance rung (<= 1).
		let minCoarAssuranceRung =
			request.delegation_chain !== undefined
				? requestedRung
				: Math.min(MAX_CHAINLESS_COAR_RUNG, requestedRung);
		let txnContextHash = request.txn_context_hash?.trim() || undefined;
		let maxAllowedExpiresAtMs = now + DEFAULT_APPROVAL_TTL_MS;

		if (request.delegation_chain !== undefined) {
			if (!Array.isArray(request.delegation_chain) || request.delegation_chain.length === 0) {
				return {
					ok: false,
					errorCode: 'empty_chain',
					reason: 'delegation_chain when supplied must be non-empty'
				};
			}

			const verifyRes = DelegationChainVerifier.verifyChain(
				request.delegation_chain,
				(principal) => this.resolveKey(principal),
				{
					nowMs: now,
					expectedAudience: options?.expectedAudience ?? audience,
					expectedTxnContextHash: options?.expectedTxnContextHash ?? txnContextHash,
					isGrantRevoked: (grantId) => this.#revokedGrantIds.has(grantId)
				}
			);
			if (!verifyRes.ok) {
				return {
					ok: false,
					errorCode: verifyRes.errorCode,
					reason: verifyRes.reason
				};
			}

			// Fail closed: requested scopes MUST NOT widen beyond the verified delegation chain.
			if (!isScopeSubset(requestedScopes, verifyRes.effectiveScopes)) {
				return {
					ok: false,
					errorCode: 'scope_widening',
					reason: 'requested_scopes widen beyond verified delegation chain scopes'
				};
			}

			const leaf = request.delegation_chain[request.delegation_chain.length - 1];
			// Fail closed: whenever a delegation chain is supplied, the leaf delegate MUST be
			// this exact Door principal so the minted child grant always chains via par_hash_sha256.
			if (leaf.delegate !== this.doorPrincipal) {
				return {
					ok: false,
					errorCode: 'delegate_mismatch',
					reason: 'delegation chain leaf delegate must equal doorPrincipal'
				};
			}

			chainDepth = request.delegation_chain.length;
			parentLeafGrant = leaf;
			parentChainGrantIds = request.delegation_chain.map((g) => g.grant_id);
			minCoarAssuranceRung = Math.min(minCoarAssuranceRung, verifyRes.minCoarAssuranceRung);
			if (leaf.txn_context_hash) {
				txnContextHash = leaf.txn_context_hash;
			}
			maxAllowedExpiresAtMs = Math.min(maxAllowedExpiresAtMs, verifyRes.effectiveExpiresAtMs);
		}

		const id =
			typeof request.request_id === 'string' && /^dar_[a-zA-Z0-9_-]{6,64}$/.test(request.request_id.trim())
				? request.request_id.trim()
				: `dar_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

		if (this.#requests.has(id)) {
			return {
				ok: false,
				errorCode: 'duplicate_request_id',
				reason: `delegated approval request already exists: ${id}`
			};
		}

		if (!this.#evictClosedRequestsIfFull()) {
			return {
				ok: false,
				errorCode: 'door_queue_full',
				reason: 'pending delegated approval queue has reached capacity'
			};
		}

		const requestedTtl =
			typeof request.ttl_ms === 'number' && Number.isFinite(request.ttl_ms)
				? Math.max(MIN_GRANT_TTL_MS, Math.min(MAX_GRANT_TTL_MS, Math.round(request.ttl_ms)))
				: DEFAULT_APPROVAL_TTL_MS;
		const expiresAtMs = Math.min(now + requestedTtl, maxAllowedExpiresAtMs);
		if (expiresAtMs <= now) {
			return {
				ok: false,
				errorCode: 'grant_expired',
				reason: 'parent delegation expires before approval window'
			};
		}

		const record: DelegatedApprovalRecord = {
			id,
			// Both the MCP action and the local API permit omission for Studio review.
			// Only explicit standard classification at creation permits desktop projection.
			privacyTier:
				hostPrivacy === 'standard' && requestedPrivacy === 'standard' && this.#allowDesktopProjection?.() === true
					? 'standard'
					: 'confidential',
			peerApp: peerApp.slice(0, 64),
			peerAgent: peerAgent.slice(0, 64),
			delegatePrincipal: delegatePrincipal.slice(0, 160),
			audience: audience.slice(0, 160),
			gateTier: request.gate_tier,
			actionName: actionName.slice(0, 96),
			summary: summary.slice(0, 400),
			requestedScopes,
			narrowedScopes: [...requestedScopes],
			chainDepth,
			parentLeafGrant,
			parentChainGrantIds,
			maxOps:
				request.gate_tier === 'ExceptionGate'
					? 1
					: Math.max(1, Math.min(100, Math.round(request.max_ops ?? 10))),
			ttlMs: expiresAtMs - now,
			minCoarAssuranceRung,
			...(txnContextHash ? { txnContextHash } : {}),
			status: 'pending',
			createdAt: new Date(now).toISOString(),
			expiresAt: new Date(expiresAtMs).toISOString(),
			decidedAt: null,
			mintedGrant: null
		};

		this.#requests.set(id, record);
		return { ok: true, record };
	}

	/**
	 * Operator-only decision on a pending delegated approval request.
	 * On `'approved'`, mints a signed, monotonically attenuated child `AuthorityGrantV1`.
	 */
	decideDelegatedApproval(
		requestId: string,
		decision: 'approved' | 'rejected',
		options?: {
			approvedScopes?: readonly string[];
			ttlMs?: number;
		}
	):
		| { ok: true; record: DelegatedApprovalRecord; grant: AuthorityGrantV1 | null }
		| { ok: false; errorCode: string; reason: string } {
		const now = this.#nowMs();
		this.#expirePendingRequests(now);

		const hostPrivacy = this.#privacyTierProvider();
		if (isBlockingPrivacyTier(hostPrivacy)) {
			return {
				ok: false,
				errorCode: 'approval_routing_privacy_blocked',
				reason: 'Privacy Shield blocks delegated approval decisions while local_only/existence_hidden'
			};
		}

		const record = this.#requests.get(requestId);
		if (!record) {
			return { ok: false, errorCode: 'request_not_found', reason: `unknown request: ${requestId}` };
		}
		if (record.status !== 'pending') {
			return {
				ok: false,
				errorCode: 'request_not_pending',
				reason: `request ${requestId} is already ${record.status}`
			};
		}

		// Re-check cascade revocation on parent chain before minting!
		if (record.parentChainGrantIds.some((gid) => this.#revokedGrantIds.has(gid))) {
			record.status = 'revoked';
			record.decidedAt = new Date(now).toISOString();
			return {
				ok: false,
				errorCode: 'grant_revoked',
				reason: 'parent delegation grant was revoked before decision'
			};
		}

		if (decision === 'rejected') {
			record.status = 'rejected';
			record.decidedAt = new Date(now).toISOString();
			return { ok: true, record, grant: null };
		}

		const approvedScopes =
			options?.approvedScopes && options.approvedScopes.length > 0
				? normalizeScopeList(options.approvedScopes)
				: [...record.requestedScopes];

		if (!isScopeSubset(approvedScopes, record.requestedScopes)) {
			return {
				ok: false,
				errorCode: 'scope_widening',
				reason: 'approvedScopes must be a non-empty subset of requestedScopes'
			};
		}

		const desiredTtlMs =
			typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs)
				? Math.max(MIN_GRANT_TTL_MS, Math.min(MAX_GRANT_TTL_MS, Math.round(options.ttlMs)))
				: record.ttlMs;
		const parentExpMs = record.parentLeafGrant
			? Date.parse(record.parentLeafGrant.expires_at)
			: Number.POSITIVE_INFINITY;
		const grantExpiresMs = Math.min(now + desiredTtlMs, parentExpMs);
		if (grantExpiresMs <= now) {
			record.status = 'expired';
			return {
				ok: false,
				errorCode: 'grant_expired',
				reason: 'parent grant expired before minting attenuated child grant'
			};
		}

		const parentIssuedMs = record.parentLeafGrant ? Date.parse(record.parentLeafGrant.issued_at) : 0;
		const issuedAtMs = Math.max(now, parentIssuedMs);

		const grantId = `ag_door_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
		if (record.parentLeafGrant !== null && record.parentLeafGrant.delegate !== this.doorPrincipal) {
			return {
				ok: false,
				errorCode: 'delegate_mismatch',
				reason: 'parent leaf grant delegate does not match doorPrincipal'
			};
		}

		const mintedGrant = signGrant(
			{
				schema: AUTHORITY_GRANT_SCHEMA_V1,
				grant_id: grantId,
				delegator: this.doorPrincipal,
				delegate: record.delegatePrincipal,
				audience: record.audience,
				scopes: approvedScopes,
				issued_at: new Date(issuedAtMs).toISOString(),
				expires_at: new Date(grantExpiresMs).toISOString(),
				revocable: true,
				coar_assurance_rung: record.minCoarAssuranceRung,
				...(record.txnContextHash ? { txn_context_hash: record.txnContextHash } : {})
			},
			this.#signer,
			record.parentLeafGrant
		);

		if (this.#mintedGrants.size >= MAX_MINTED_GRANTS) {
			const oldestKey = this.#mintedGrants.keys().next().value;
			if (oldestKey) this.#mintedGrants.delete(oldestKey);
		}
		this.#mintedGrants.set(grantId, {
			grant: mintedGrant,
			ancestorGrantIds: [...record.parentChainGrantIds, grantId]
		});

		record.narrowedScopes = approvedScopes;
		record.status = 'approved';
		record.decidedAt = new Date(now).toISOString();
		record.mintedGrant = mintedGrant;

		return { ok: true, record, grant: mintedGrant };
	}

	/**
	 * Revokes a grant ID and cascades invalidation across every pending request and child grant
	 * whose lineage includes `grantId`. Emits a signed `DelegationRevocationNoticeV1`.
	 */
	revokeGrant(grantId: string, reason = 'operator_revoked'): DelegationRevocationNoticeV1 {
		const cleanId = grantId.trim();
		if (!cleanId) {
			throw new Error('door_router: grantId required for revocation');
		}
		const now = this.#nowMs();
		this.#revokedGrantIds.add(cleanId);

		// Cascade revoke any minted child grant descending from cleanId.
		for (const [childId, entry] of this.#mintedGrants.entries()) {
			if (entry.ancestorGrantIds.includes(cleanId)) {
				this.#revokedGrantIds.add(childId);
			}
		}

		// Cascade revoke any pending/approved requests referencing cleanId.
		for (const req of this.#requests.values()) {
			if (
				req.parentChainGrantIds.includes(cleanId) ||
				req.mintedGrant?.grant_id === cleanId
			) {
				req.status = 'revoked';
			}
		}

		const body = {
			schema: DELEGATION_REVOCATION_SCHEMA_V1,
			revocation_id: `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
			grant_id: cleanId,
			cascade: true as const,
			revoked_at: new Date(now).toISOString(),
			revoked_by: this.doorPrincipal,
			reason: reason.trim().slice(0, 200) || 'operator_revoked'
		};

		const sigBytes = this.#signer.signRawEd25519(canonicalizeJcsBytes(body));
		return {
			...body,
			signer_ed25519_pubkey_b64: this.#signer.ed25519PubkeyB64,
			ed25519_sig_b64: Buffer.from(sigBytes).toString('base64')
		};
	}
}

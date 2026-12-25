// SPDX-License-Identifier: MIT
// Pure-TypeScript RFC 8785 JCS + AuthorityGrantV1 + DelegationChainVerifier (`authority-grant/1`).
// Byte-for-byte compatible with OmarchyKit::Crypto::DelegationChainVerifier (Ed25519 over JCS).

import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign as cryptoSign,
	timingSafeEqual,
	verify as cryptoVerify,
	type KeyObject
} from 'node:crypto';

export const AUTHORITY_GRANT_SCHEMA_V1 = 'authority-grant/1' as const;
export const MAX_DELEGATION_DEPTH = 10;
export const MIN_COAR_RUNG = 0;
export const MAX_COAR_RUNG = 4;

const MAX_JCS_DEPTH = 64;
const LOWER_HEX64_RE = /^[a-f0-9]{64}$/;
const STRICT_B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// DER prefixes for raw 32-byte Ed25519 keys in Node.js `node:crypto`
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export interface AuthorityGrantProof {
	signer_ed25519_pubkey_b64: string;
	ed25519_sig_b64: string;
	mldsa65_pubkey_fp_sha256?: string;
	mldsa65_sig_b64?: string;
}

export interface AuthorityGrantV1 {
	schema: typeof AUTHORITY_GRANT_SCHEMA_V1;
	grant_id: string;
	delegator: string;
	delegate: string;
	audience: string;
	scopes: string[];
	issued_at: string;
	expires_at: string;
	revocable: boolean;
	coar_assurance_rung: number;
	txn_context_hash?: string;
	par_hash_sha256?: string;
	proof?: AuthorityGrantProof;
}

export interface PinnedSignerKey {
	found: boolean;
	revoked?: boolean;
	ed25519PubkeyB64: string;
	mlDsa65PubPem?: string;
}

export type DelegationKeyResolver = (principal: string) => PinnedSignerKey;

export interface DelegationVerifyPolicy {
	nowMs?: number;
	expectedAudience?: string;
	requiredScopes?: readonly string[];
	expectedTxnContextHash?: string;
	requirePqcSignature?: boolean;
	isGrantRevoked?: (grantId: string) => boolean;
}

export interface DelegationVerifyResult {
	ok: boolean;
	failedHopIndex: number;
	errorCode: string;
	reason: string;
	effectiveAudience: string;
	effectiveScopes: string[];
	effectiveExpiresAtMs: number;
	minCoarAssuranceRung: number;
}

export interface Ed25519GrantSigner {
	/** Raw 32-byte Ed25519 public key encoded as standard Base64. */
	ed25519PubkeyB64: string;
	/** Sign canonical JCS UTF-8 bytes with Ed25519, returning a 64-byte raw signature. */
	signRawEd25519: (canonicalBody: Uint8Array) => Uint8Array;
}

function validateNoLoneSurrogates(str: string): void {
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 >= str.length) {
				throw new Error('jcs_canonicalization_failed: unpaired high UTF-16 surrogate');
			}
			const lo = str.charCodeAt(i + 1);
			if (lo < 0xdc00 || lo > 0xdfff) {
				throw new Error('jcs_canonicalization_failed: unpaired high UTF-16 surrogate');
			}
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			throw new Error('jcs_canonicalization_failed: unpaired low UTF-16 surrogate');
		}
	}
}

function formatJcsString(str: string): string {
	validateNoLoneSurrogates(str);
	return JSON.stringify(str);
}

function writeJcsValue(value: unknown, depth: number): string {
	if (depth > MAX_JCS_DEPTH) {
		throw new Error('jcs_canonicalization_failed: maximum JSON nesting depth exceeded');
	}
	if (value === null) return 'null';
	const t = typeof value;
	if (t === 'boolean') return value ? 'true' : 'false';
	if (t === 'number') {
		const num = value as number;
		if (!Number.isFinite(num)) {
			throw new Error('jcs_canonicalization_failed: non-finite number');
		}
		if (Object.is(num, -0) || num === 0) return '0';
		return Number(num).toString();
	}
	if (t === 'string') {
		return formatJcsString(value as string);
	}
	if (Array.isArray(value)) {
		const items = value.map((item) => writeJcsValue(item, depth + 1));
		return `[${items.join(',')}]`;
	}
	if (t === 'object') {
		const obj = value as Record<string, unknown>;
		// UTF-16 code unit lexicographical sort — exact match to RFC 8785 §3.2.3.
		const keys = Object.keys(obj)
			.filter((k) => obj[k] !== undefined)
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		const parts: string[] = [];
		for (const k of keys) {
			parts.push(`${formatJcsString(k)}:${writeJcsValue(obj[k], depth + 1)}`);
		}
		return `{${parts.join(',')}}`;
	}
	throw new Error(`jcs_canonicalization_failed: unsupported type ${t}`);
}

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) encoder returning UTF-8 string.
 */
export function canonicalizeJcs(value: unknown): string {
	return writeJcsValue(value, 0);
}

/**
 * RFC 8785 JCS encoder returning UTF-8 Buffer.
 */
export function canonicalizeJcsBytes(value: unknown): Buffer {
	return Buffer.from(canonicalizeJcs(value), 'utf8');
}

function sha256Hex(bytes: Uint8Array | string): string {
	return createHash('sha256').update(bytes).digest('hex');
}

function constantTimeEqualsUtf8(a: string, b: string): boolean {
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function decodeBase64Strict(b64: string): Buffer | null {
	if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0) {
		return null;
	}
	if (!STRICT_B64_RE.test(b64)) {
		return null;
	}
	const decoded = Buffer.from(b64, 'base64');
	if (decoded.toString('base64') !== b64) {
		return null;
	}
	return decoded;
}

function normalizeScopes(raw: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const s of raw) {
		const clean = s.trim();
		if (clean && !seen.has(clean)) {
			seen.add(clean);
			out.push(clean);
		}
	}
	out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return out;
}

function isSubsetScopes(subset: readonly string[], superset: readonly string[]): boolean {
	const superSet = new Set(superset);
	for (const s of subset) {
		if (!superSet.has(s)) return false;
	}
	return true;
}

export function parseRfc3339UtcMs(isoStr: string): number | null {
	if (typeof isoStr !== 'string') return null;
	const trimmed = isoStr.trim();
	if (!trimmed) return null;
	// Require explicit timezone ('Z' or '+HH:MM'/'-HH:MM') matching OmarchyKit.
	const hasExplicitTz =
		trimmed.endsWith('Z') ||
		(trimmed.length > 6 &&
			(trimmed.charAt(trimmed.length - 6) === '+' || trimmed.charAt(trimmed.length - 6) === '-') &&
			/^\d{2}:\d{2}$/.test(trimmed.slice(-5)));
	if (!hasExplicitTz) return null;
	if (
		!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
			trimmed
		)
	) {
		return null;
	}
	const ms = Date.parse(trimmed);
	if (!Number.isFinite(ms)) return null;
	// Reject calendar rollovers like 2026-02-30
	const datePrefix = trimmed.slice(0, 10);
	const [y, m, d] = datePrefix.split('-').map(Number);
	const probe = new Date(Date.UTC(y, m - 1, d));
	if (
		probe.getUTCFullYear() !== y ||
		probe.getUTCMonth() !== m - 1 ||
		probe.getUTCDate() !== d
	) {
		return null;
	}
	return ms;
}

export function grantBodyObject(grant: AuthorityGrantV1): Record<string, unknown> {
	const obj: Record<string, unknown> = {
		schema: grant.schema,
		grant_id: grant.grant_id,
		delegator: grant.delegator,
		delegate: grant.delegate,
		audience: grant.audience,
		scopes: [...grant.scopes],
		issued_at: grant.issued_at,
		expires_at: grant.expires_at,
		revocable: grant.revocable,
		coar_assurance_rung: grant.coar_assurance_rung
	};
	if (grant.txn_context_hash) {
		obj.txn_context_hash = grant.txn_context_hash;
	}
	if (grant.par_hash_sha256) {
		obj.par_hash_sha256 = grant.par_hash_sha256;
	}
	return obj;
}

export function grantToJsonObject(grant: AuthorityGrantV1): Record<string, unknown> {
	const obj = grantBodyObject(grant);
	if (grant.proof) {
		const proofObj: Record<string, unknown> = {
			signer_ed25519_pubkey_b64: grant.proof.signer_ed25519_pubkey_b64,
			ed25519_sig_b64: grant.proof.ed25519_sig_b64
		};
		if (grant.proof.mldsa65_sig_b64) {
			proofObj.mldsa65_pubkey_fp_sha256 = grant.proof.mldsa65_pubkey_fp_sha256 ?? '';
			proofObj.mldsa65_sig_b64 = grant.proof.mldsa65_sig_b64;
		}
		obj.proof = proofObj;
	}
	return obj;
}

export function fullGrantHashSha256(grant: AuthorityGrantV1): string {
	return sha256Hex(canonicalizeJcsBytes(grantToJsonObject(grant)));
}

export function parseAuthorityGrantV1(
	raw: unknown
): { ok: true; grant: AuthorityGrantV1; issuedAtMs: number; expiresAtMs: number } | { ok: false; error: string } {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, error: 'authority grant must be an object' };
	}
	const obj = raw as Record<string, unknown>;
	if (obj.schema !== AUTHORITY_GRANT_SCHEMA_V1) {
		return { ok: false, error: 'invalid authority grant schema' };
	}
	const grantId = typeof obj.grant_id === 'string' ? obj.grant_id.trim() : '';
	const delegator = typeof obj.delegator === 'string' ? obj.delegator.trim() : '';
	const delegate = typeof obj.delegate === 'string' ? obj.delegate.trim() : '';
	const audience = typeof obj.audience === 'string' ? obj.audience.trim() : '';
	if (!grantId || !delegator || !delegate || !audience) {
		return { ok: false, error: 'authority grant missing grant_id/delegator/delegate/audience' };
	}
	if (!Array.isArray(obj.scopes)) {
		return { ok: false, error: 'authority grant scopes must be an array' };
	}
	const scopes: string[] = [];
	for (const sv of obj.scopes) {
		if (typeof sv !== 'string' || !sv.trim()) {
			return { ok: false, error: 'authority grant scope entries must be non-empty strings' };
		}
		scopes.push(sv.trim());
	}
	if (scopes.length === 0) {
		return { ok: false, error: 'authority grant scopes must not be empty' };
	}

	const issuedIso = typeof obj.issued_at === 'string' ? obj.issued_at.trim() : '';
	const expiresIso = typeof obj.expires_at === 'string' ? obj.expires_at.trim() : '';
	const issuedMs = parseRfc3339UtcMs(issuedIso);
	const expiresMs = parseRfc3339UtcMs(expiresIso);
	if (issuedMs === null || expiresMs === null) {
		return { ok: false, error: 'authority grant issued_at/expires_at must be valid RFC 3339 UTC timestamps' };
	}
	if (expiresMs < issuedMs) {
		return { ok: false, error: 'authority grant expires_at precedes issued_at' };
	}

	if (typeof obj.revocable !== 'boolean') {
		return { ok: false, error: 'authority grant revocable must be boolean' };
	}

	const rungVal = obj.coar_assurance_rung;
	if (
		typeof rungVal !== 'number' ||
		!Number.isInteger(rungVal) ||
		rungVal < MIN_COAR_RUNG ||
		rungVal > MAX_COAR_RUNG
	) {
		return { ok: false, error: 'coar_assurance_rung out of bounds (must be 0..4)' };
	}

	let txnHash = '';
	if (Object.hasOwn(obj, 'txn_context_hash') && obj.txn_context_hash !== undefined) {
		if (typeof obj.txn_context_hash !== 'string' || !LOWER_HEX64_RE.test(obj.txn_context_hash.trim())) {
			return { ok: false, error: 'txn_context_hash must be 64 lowercase hex chars' };
		}
		txnHash = obj.txn_context_hash.trim();
	}

	let parHash = '';
	if (Object.hasOwn(obj, 'par_hash_sha256') && obj.par_hash_sha256 !== undefined) {
		if (typeof obj.par_hash_sha256 !== 'string' || !LOWER_HEX64_RE.test(obj.par_hash_sha256.trim())) {
			return { ok: false, error: 'par_hash_sha256 must be 64 lowercase hex chars' };
		}
		parHash = obj.par_hash_sha256.trim();
	}

	let proof: AuthorityGrantProof | undefined;
	if (obj.proof !== undefined) {
		if (!obj.proof || typeof obj.proof !== 'object' || Array.isArray(obj.proof)) {
			return { ok: false, error: 'authority grant proof must be an object' };
		}
		const pObj = obj.proof as Record<string, unknown>;
		const edPub =
			typeof pObj.signer_ed25519_pubkey_b64 === 'string'
				? pObj.signer_ed25519_pubkey_b64.trim()
				: '';
		const edSig = typeof pObj.ed25519_sig_b64 === 'string' ? pObj.ed25519_sig_b64.trim() : '';
		if (!edPub || !edSig) {
			return { ok: false, error: 'authority grant proof missing Ed25519 key or signature' };
		}
		const mlFp =
			typeof pObj.mldsa65_pubkey_fp_sha256 === 'string'
				? pObj.mldsa65_pubkey_fp_sha256.trim()
				: '';
		const mlSig = typeof pObj.mldsa65_sig_b64 === 'string' ? pObj.mldsa65_sig_b64.trim() : '';
		proof = {
			signer_ed25519_pubkey_b64: edPub,
			ed25519_sig_b64: edSig,
			...(mlSig ? { mldsa65_pubkey_fp_sha256: mlFp, mldsa65_sig_b64: mlSig } : {})
		};
	}

	const grant: AuthorityGrantV1 = {
		schema: AUTHORITY_GRANT_SCHEMA_V1,
		grant_id: grantId,
		delegator,
		delegate,
		audience,
		scopes,
		issued_at: issuedIso,
		expires_at: expiresIso,
		revocable: obj.revocable,
		coar_assurance_rung: rungVal,
		...(txnHash ? { txn_context_hash: txnHash } : {}),
		...(parHash ? { par_hash_sha256: parHash } : {}),
		...(proof ? { proof } : {})
	};

	return { ok: true, grant, issuedAtMs: issuedMs, expiresAtMs: expiresMs };
}

export function createEd25519GrantSignerFromPrivateKey(privateKey: KeyObject): Ed25519GrantSigner {
	const publicKey = createPublicKey(privateKey);
	const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
	if (
		spkiDer.length !== ED25519_SPKI_PREFIX.length + 32 ||
		!spkiDer.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
	) {
		throw new Error('expected Ed25519 private key');
	}
	const rawPub = spkiDer.subarray(ED25519_SPKI_PREFIX.length);
	return {
		ed25519PubkeyB64: rawPub.toString('base64'),
		signRawEd25519: (canonicalBody: Uint8Array) =>
			cryptoSign(null, Buffer.from(canonicalBody), privateKey)
	};
}

export function createEd25519GrantSignerFromSeed(seed32: Uint8Array): Ed25519GrantSigner {
	if (seed32.byteLength !== 32) {
		throw new Error('Ed25519 seed must be exactly 32 bytes');
	}
	const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed32)]);
	const privateKey = createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
	return createEd25519GrantSignerFromPrivateKey(privateKey);
}

export function generateEphemeralEd25519GrantSigner(): Ed25519GrantSigner {
	const { privateKey } = generateKeyPairSync('ed25519');
	return createEd25519GrantSignerFromPrivateKey(privateKey);
}

export function verifyEd25519Raw(
	rawPub32: Uint8Array,
	message: Uint8Array,
	rawSig64: Uint8Array
): boolean {
	if (rawPub32.byteLength !== 32 || rawSig64.byteLength !== 64) {
		return false;
	}
	try {
		const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawPub32)]);
		const pubKey = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
		return cryptoVerify(null, Buffer.from(message), pubKey, Buffer.from(rawSig64));
	} catch {
		return false;
	}
}

export function signGrant(
	grantInput: Omit<AuthorityGrantV1, 'schema' | 'par_hash_sha256' | 'proof'> & {
		schema?: typeof AUTHORITY_GRANT_SCHEMA_V1;
		par_hash_sha256?: string;
	},
	signer: Ed25519GrantSigner,
	parentGrant?: AuthorityGrantV1 | null
): AuthorityGrantV1 {
	if (
		!Number.isInteger(grantInput.coar_assurance_rung) ||
		grantInput.coar_assurance_rung < MIN_COAR_RUNG ||
		grantInput.coar_assurance_rung > MAX_COAR_RUNG
	) {
		throw new Error('coar_assurance_rung must be in 0..4');
	}

	const grant: AuthorityGrantV1 = {
		schema: AUTHORITY_GRANT_SCHEMA_V1,
		grant_id: grantInput.grant_id,
		delegator: grantInput.delegator,
		delegate: grantInput.delegate,
		audience: grantInput.audience,
		scopes: [...grantInput.scopes],
		issued_at: grantInput.issued_at,
		expires_at: grantInput.expires_at,
		revocable: grantInput.revocable,
		coar_assurance_rung: grantInput.coar_assurance_rung,
		...(grantInput.txn_context_hash ? { txn_context_hash: grantInput.txn_context_hash } : {}),
		...(parentGrant ? { par_hash_sha256: fullGrantHashSha256(parentGrant) } : {})
	};

	const canonicalBody = canonicalizeJcsBytes(grantBodyObject(grant));
	const sigBytes = signer.signRawEd25519(canonicalBody);
	grant.proof = {
		signer_ed25519_pubkey_b64: signer.ed25519PubkeyB64,
		ed25519_sig_b64: Buffer.from(sigBytes).toString('base64')
	};
	return grant;
}

export function assertChainNarrowing(
	parent: AuthorityGrantV1,
	child: AuthorityGrantV1
): { ok: true } | { ok: false; errorCode: string; reason: string } {
	const fail = (errorCode: string, reason: string) => ({ ok: false as const, errorCode, reason });

	if (
		!Number.isInteger(parent.coar_assurance_rung) ||
		parent.coar_assurance_rung < MIN_COAR_RUNG ||
		parent.coar_assurance_rung > MAX_COAR_RUNG ||
		!Number.isInteger(child.coar_assurance_rung) ||
		child.coar_assurance_rung < MIN_COAR_RUNG ||
		child.coar_assurance_rung > MAX_COAR_RUNG
	) {
		return fail('invalid_coar_assurance_rung', 'coar_assurance_rung out of bounds (must be 0..4)');
	}

	const expectedParentHash = fullGrantHashSha256(parent);
	if (
		!child.par_hash_sha256 ||
		!LOWER_HEX64_RE.test(child.par_hash_sha256) ||
		!constantTimeEqualsUtf8(child.par_hash_sha256, expectedParentHash)
	) {
		return fail(
			'parent_hash_mismatch',
			'child par_hash_sha256 does not match parent canonical grant digest (anti-splicing)'
		);
	}

	if (child.delegator !== parent.delegate) {
		return fail('delegator_chain_mismatch', 'child delegator must equal parent delegate');
	}

	if (child.audience !== parent.audience) {
		return fail('audience_mismatch', 'child audience must equal parent audience');
	}

	const parentScopes = normalizeScopes(parent.scopes);
	const childScopes = normalizeScopes(child.scopes);
	if (childScopes.length === 0 || !isSubsetScopes(childScopes, parentScopes)) {
		return fail('scope_widening', 'child scopes widen beyond parent scopes');
	}

	const parentExpMs = parseRfc3339UtcMs(parent.expires_at);
	if (parentExpMs === null) {
		return fail('malformed_grant', 'parent expires_at is not a valid RFC 3339 UTC timestamp');
	}
	const childExpMs = parseRfc3339UtcMs(child.expires_at);
	if (childExpMs === null) {
		return fail('malformed_grant', 'child expires_at is not a valid RFC 3339 UTC timestamp');
	}
	if (childExpMs > parentExpMs) {
		return fail('expiry_extension', 'child expires_at extends beyond parent expires_at');
	}

	const parentIssuedMs = parseRfc3339UtcMs(parent.issued_at);
	if (parentIssuedMs === null) {
		return fail('malformed_grant', 'parent issued_at is not a valid RFC 3339 UTC timestamp');
	}
	const childIssuedMs = parseRfc3339UtcMs(child.issued_at);
	if (childIssuedMs === null) {
		return fail('malformed_grant', 'child issued_at is not a valid RFC 3339 UTC timestamp');
	}
	if (childIssuedMs < parentIssuedMs) {
		return fail('issued_at_regression', 'child issued_at precedes parent issued_at');
	}

	if (child.coar_assurance_rung > parent.coar_assurance_rung) {
		return fail(
			'coar_rung_escalation',
			'child coar_assurance_rung exceeds parent coar_assurance_rung'
		);
	}

	if (parent.revocable && !child.revocable) {
		return fail(
			'revocable_flip',
			'cannot flip revocable from true to false in delegation chain'
		);
	}

	if (parent.txn_context_hash && child.txn_context_hash !== parent.txn_context_hash) {
		return fail(
			'txn_context_hash_mismatch',
			'child txn_context_hash altered or stripped parent WIMSE context'
		);
	}

	return { ok: true };
}

export class DelegationChainVerifier {
	static readonly kMaxDelegationDepth = MAX_DELEGATION_DEPTH;
	static readonly kMinCoarRung = MIN_COAR_RUNG;
	static readonly kMaxCoarRung = MAX_COAR_RUNG;

	static signGrant = signGrant;
	static assertChainNarrowing = assertChainNarrowing;
	static fullGrantHashSha256 = fullGrantHashSha256;
	static parseGrant = parseAuthorityGrantV1;

	static verifyChain(
		chain: readonly unknown[],
		keyResolver: DelegationKeyResolver,
		policy: DelegationVerifyPolicy = {}
	): DelegationVerifyResult {
		const fail = (
			failedHopIndex: number,
			errorCode: string,
			reason: string
		): DelegationVerifyResult => ({
			ok: false,
			failedHopIndex,
			errorCode,
			reason,
			effectiveAudience: '',
			effectiveScopes: [],
			effectiveExpiresAtMs: 0,
			minCoarAssuranceRung: 0
		});

		if (!Array.isArray(chain) || chain.length === 0) {
			return fail(-1, 'empty_chain', 'delegation chain is empty');
		}
		if (chain.length > MAX_DELEGATION_DEPTH) {
			return fail(
				MAX_DELEGATION_DEPTH,
				'delegation_depth_exceeded',
				`delegation chain depth ${chain.length} exceeds MAX_DELEGATION_DEPTH (${MAX_DELEGATION_DEPTH})`
			);
		}
		if (typeof keyResolver !== 'function') {
			return fail(0, 'key_resolver_required', 'pinned key resolver is required');
		}

		const now = policy.nowMs && policy.nowMs > 0 ? policy.nowMs : Date.now();
		let minRung = MAX_COAR_RUNG;
		let prevValidated: AuthorityGrantV1 | null = null;
		let leafExpiresAtMs = 0;

		for (let i = 0; i < chain.length; i++) {
			const parsed = parseAuthorityGrantV1(chain[i]);
			if (!parsed.ok) {
				const code = parsed.error.includes('coar_assurance_rung')
					? 'invalid_coar_assurance_rung'
					: 'malformed_grant';
				return fail(i, code, parsed.error);
			}
			const vg = parsed.grant;

			if (i === 0 && vg.par_hash_sha256) {
				return fail(0, 'root_has_parent_hash', 'root grant must not specify par_hash_sha256');
			}
			if (i > 0 && prevValidated) {
				const narrow = assertChainNarrowing(prevValidated, vg);
				if (!narrow.ok) {
					return fail(i, narrow.errorCode, narrow.reason);
				}
			}

			if (policy.isGrantRevoked?.(vg.grant_id)) {
				return fail(i, 'grant_revoked', `authority grant is revoked: ${vg.grant_id}`);
			}

			if (now >= parsed.expiresAtMs) {
				return fail(i, 'grant_expired', 'authority grant has expired');
			}
			if (now < parsed.issuedAtMs) {
				return fail(i, 'grant_not_yet_valid', 'authority grant issued_at is in the future');
			}

			if (!vg.proof) {
				return fail(i, 'grant_signature_missing', 'authority grant missing proof');
			}

			const pinned = keyResolver(vg.delegator);
			if (!pinned || !pinned.found) {
				return fail(i, 'delegator_key_unknown', `unknown delegator key: ${vg.delegator}`);
			}
			if (pinned.revoked) {
				return fail(i, 'delegator_revoked', `delegator key is revoked: ${vg.delegator}`);
			}
			const pinnedPubB64 = pinned.ed25519PubkeyB64.trim();
			if (!constantTimeEqualsUtf8(vg.proof.signer_ed25519_pubkey_b64, pinnedPubB64)) {
				return fail(
					i,
					'signer_pubkey_untrusted',
					'grant pubkey does not match pinned delegator key'
				);
			}

			const edPub = decodeBase64Strict(pinnedPubB64);
			const edSig = decodeBase64Strict(vg.proof.ed25519_sig_b64);
			if (!edPub || edPub.length !== 32 || !edSig || edSig.length !== 64) {
				return fail(i, 'grant_signature_malformed', 'malformed Ed25519 key or signature');
			}

			let canonicalBody: Buffer;
			try {
				canonicalBody = canonicalizeJcsBytes(grantBodyObject(vg));
			} catch (err) {
				return fail(
					i,
					'grant_canonicalization_failed',
					err instanceof Error ? err.message : 'jcs canonicalization failed'
				);
			}

			if (!verifyEd25519Raw(edPub, canonicalBody, edSig)) {
				return fail(i, 'ed25519_signature_mismatch', 'grant Ed25519 signature verification failed');
			}

			if (policy.requirePqcSignature || Boolean(pinned.mlDsa65PubPem?.trim())) {
				return fail(i, 'pqc_verification_unsupported', 'ML-DSA-65 verification requires native host');
			}

			minRung = Math.min(minRung, vg.coar_assurance_rung);
			prevValidated = vg;
			leafExpiresAtMs = parsed.expiresAtMs;
		}

		const leaf = prevValidated!;
		const expectedAudience = policy.expectedAudience?.trim() ?? '';
		if (expectedAudience && leaf.audience !== expectedAudience) {
			return fail(
				chain.length - 1,
				'expected_audience_mismatch',
				'chain audience does not match expectedAudience'
			);
		}

		const leafScopes = normalizeScopes(leaf.scopes);
		const reqScopes = normalizeScopes(policy.requiredScopes ?? []);
		if (reqScopes.length > 0 && !isSubsetScopes(reqScopes, leafScopes)) {
			return fail(
				chain.length - 1,
				'insufficient_scope',
				'leaf grant scopes do not satisfy requiredScopes'
			);
		}

		const expectedTxn = policy.expectedTxnContextHash?.trim() ?? '';
		if (expectedTxn && leaf.txn_context_hash !== expectedTxn) {
			return fail(
				chain.length - 1,
				'expected_txn_context_hash_mismatch',
				'leaf grant txn_context_hash does not match expected WIMSE context'
			);
		}

		return {
			ok: true,
			failedHopIndex: -1,
			errorCode: '',
			reason: '',
			effectiveAudience: leaf.audience,
			effectiveScopes: leafScopes,
			effectiveExpiresAtMs: leafExpiresAtMs,
			minCoarAssuranceRung: minRung
		};
	}
}

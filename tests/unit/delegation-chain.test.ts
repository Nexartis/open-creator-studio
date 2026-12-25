// SPDX-License-Identifier: MIT
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	AUTHORITY_GRANT_SCHEMA_V1,
	DelegationChainVerifier,
	canonicalizeJcs,
	createEd25519GrantSignerFromSeed,
	fullGrantHashSha256,
	signGrant,
	type AuthorityGrantV1,
	type DelegationKeyResolver
} from '@open-creator-studio/agent-os/delegation-chain';

interface AdversarialVectorsFile {
	schema: string;
	max_delegation_depth: number;
	verify_now_ms: number;
	expected_audience: string;
	expected_txn_context_hash: string;
	pinned_keys_ed25519_b64: Record<string, string>;
	valid_3_hop_chain: AuthorityGrantV1[];
	adversarial_cases: Array<{
		name: string;
		expected_error_code: string;
		chain: AuthorityGrantV1[];
	}>;
}

const VECTORS_PATH = resolve(
	process.cwd(),
	'packages/agent-os/vectors/delegation_chain_adversarial.json'
);
const VECTORS = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as AdversarialVectorsFile;

function buildVectorKeyResolver(): DelegationKeyResolver {
	return (principal: string) => {
		const pub = VECTORS.pinned_keys_ed25519_b64[principal];
		if (!pub) return { found: false, ed25519PubkeyB64: '' };
		return { found: true, ed25519PubkeyB64: pub };
	};
}

describe('DelegationChainVerifier (RFC 8785 JCS + Ed25519 parity with OmarchyKit)', () => {
	it('verifies valid_3_hop_chain from delegation_chain_adversarial.json byte-for-byte', () => {
		const res = DelegationChainVerifier.verifyChain(
			VECTORS.valid_3_hop_chain,
			buildVectorKeyResolver(),
			{
				nowMs: VECTORS.verify_now_ms,
				expectedAudience: VECTORS.expected_audience,
				expectedTxnContextHash: VECTORS.expected_txn_context_hash,
				requiredScopes: ['mesh:read']
			}
		);

		expect(res.ok).toBe(true);
		expect(res.failedHopIndex).toBe(-1);
		expect(res.effectiveAudience).toBe(VECTORS.expected_audience);
		expect(res.effectiveScopes).toEqual(['mesh:read']);
		expect(res.minCoarAssuranceRung).toBe(2);

		// Verify parent grant full hashes match the embedded par_hash_sha256 values byte-for-byte
		expect(fullGrantHashSha256(VECTORS.valid_3_hop_chain[0])).toBe(
			VECTORS.valid_3_hop_chain[1].par_hash_sha256
		);
		expect(fullGrantHashSha256(VECTORS.valid_3_hop_chain[1])).toBe(
			VECTORS.valid_3_hop_chain[2].par_hash_sha256
		);
	});

	it('rejects ALL 7 adversarial negative vectors with exact expected_error_code', () => {
		expect(VECTORS.adversarial_cases).toHaveLength(7);

		for (const testCase of VECTORS.adversarial_cases) {
			const res = DelegationChainVerifier.verifyChain(
				testCase.chain,
				buildVectorKeyResolver(),
				{
					nowMs: VECTORS.verify_now_ms,
					expectedAudience: VECTORS.expected_audience,
					expectedTxnContextHash: VECTORS.expected_txn_context_hash
				}
			);
			expect(res.ok, `expected failure for ${testCase.name}`).toBe(false);
			expect(res.errorCode, `mismatch for ${testCase.name}`).toBe(testCase.expected_error_code);
		}
	});

	it('signs and verifies a freshly minted 2-hop attenuated chain with Ed25519 + JCS', () => {
		const rootSigner = createEd25519GrantSignerFromSeed(Buffer.alloc(32, 0x11));
		const midSigner = createEd25519GrantSignerFromSeed(Buffer.alloc(32, 0x22));

		const root = signGrant(
			{
				schema: AUTHORITY_GRANT_SCHEMA_V1,
				grant_id: 'ag_root_1',
				delegator: 'did:key:operator',
				delegate: 'did:key:vela',
				audience: 'did:web:studio.local',
				scopes: ['studio:render', 'studio:upload_owned'],
				issued_at: '2026-12-25T00:00:00.000Z',
				expires_at: '2026-12-25T04:00:00.000Z',
				revocable: true,
				coar_assurance_rung: 3
			},
			rootSigner
		);

		const child = signGrant(
			{
				schema: AUTHORITY_GRANT_SCHEMA_V1,
				grant_id: 'ag_child_1',
				delegator: 'did:key:vela',
				delegate: 'did:key:uploader',
				audience: 'did:web:studio.local',
				scopes: ['studio:upload_owned'],
				issued_at: '2026-12-25T00:05:00.000Z',
				expires_at: '2026-12-25T02:00:00.000Z',
				revocable: true,
				coar_assurance_rung: 2
			},
			midSigner,
			root
		);

		const keys: Record<string, string> = {
			'did:key:operator': rootSigner.ed25519PubkeyB64,
			'did:key:vela': midSigner.ed25519PubkeyB64
		};
		const verified = DelegationChainVerifier.verifyChain(
			[root, child],
			(p) => (keys[p] ? { found: true, ed25519PubkeyB64: keys[p] } : { found: false, ed25519PubkeyB64: '' }),
			{
				nowMs: Date.parse('2026-12-25T01:00:00.000Z'),
				expectedAudience: 'did:web:studio.local',
				requiredScopes: ['studio:upload_owned']
			}
		);
		expect(verified.ok).toBe(true);
		expect(verified.effectiveScopes).toEqual(['studio:upload_owned']);
		expect(verified.minCoarAssuranceRung).toBe(2);

		// Cascade revocation rejects child when root grant_id is revoked
		const revokedRes = DelegationChainVerifier.verifyChain(
			[root, child],
			(p) => (keys[p] ? { found: true, ed25519PubkeyB64: keys[p] } : { found: false, ed25519PubkeyB64: '' }),
			{
				nowMs: Date.parse('2026-12-25T01:00:00.000Z'),
				isGrantRevoked: (id) => id === 'ag_root_1'
			}
		);
		expect(revokedRes.ok).toBe(false);
		expect(revokedRes.errorCode).toBe('grant_revoked');
	});

	it('canonicalizes JCS objects using UTF-16 key order and normalized zero', () => {
		expect(canonicalizeJcs({ b: 1, a: -0 })).toBe('{"a":0,"b":1}');
	});

	it('fails closed at exact expiry boundary (now === expires_at), pinned PQC keys, hour 24, and empty/non-string hashes', () => {
		const root = VECTORS.valid_3_hop_chain[0];
		const exactExpiryMs = Date.parse(root.expires_at);
		const expiredAtBoundary = DelegationChainVerifier.verifyChain(
			[root],
			buildVectorKeyResolver(),
			{ nowMs: exactExpiryMs }
		);
		expect(expiredAtBoundary.ok).toBe(false);
		expect(expiredAtBoundary.errorCode).toBe('grant_expired');

		// Pinned ML-DSA-65 delegator must fail closed even when policy.requirePqcSignature is unset
		const pqcDowngrade = DelegationChainVerifier.verifyChain(
			[root],
			(principal) => ({
				...buildVectorKeyResolver()(principal),
				mlDsa65PubPem: '-----BEGIN PUBLIC KEY-----\nMOCK\n-----END PUBLIC KEY-----'
			}),
			{ nowMs: VECTORS.verify_now_ms }
		);
		expect(pqcDowngrade.ok).toBe(false);
		expect(pqcDowngrade.errorCode).toBe('pqc_verification_unsupported');

		// Reject hour 24 RFC3339 timestamps and empty/non-string txn_context_hash/par_hash_sha256
		expect(
			DelegationChainVerifier.parseGrant({ ...root, expires_at: '2026-12-13T24:00:00.000Z' }).ok
		).toBe(false);
		expect(DelegationChainVerifier.parseGrant({ ...root, txn_context_hash: '' }).ok).toBe(false);
		expect(DelegationChainVerifier.parseGrant({ ...root, par_hash_sha256: 123 }).ok).toBe(false);
	});
});

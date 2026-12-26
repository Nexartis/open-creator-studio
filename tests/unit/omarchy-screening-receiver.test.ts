// SPDX-License-Identifier: MIT

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	appendScreeningMarkerAtomic,
	computeScreeningMarkerSha256,
	parseScreeningMarkerV1,
	readScreeningMarkersForAsset,
	recordVerifiedMasterPullAtomic
} from '$lib/server/omarchy-screening-receiver';

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

// Canonical test vector from `omarchy-kit/spec/vectors/media_companion_v1.json`
const CANONICAL_VECTOR_MARKER = {
	schema: 'omarchy.screening-marker/v1',
	v: 1,
	marker_id: 'sm_01JFXMARKER001',
	created_at: '2026-12-14T05:07:00Z',
	author_kid: 'dev_owner_01',
	asset_sha256: 'b9c0b9858b1ca34cfb5e93e89d217826366fedfc1d91e8bfd0aa686d3baa987f',
	take_group_id: 'tg_01JFX9K2ABCDEF',
	linked_playlist_id: 'lp_01JFXTESTPLAYLIST1',
	timecode_ms: 42300,
	range_end_ms: 43800,
	category: 'pacing',
	verdict: 'needs_fix',
	note: 'Trim 1.5s dead air before bass drop',
	target_studio_app: 'open-creator-studio',
	cubicle_thread_id: 'thr_01JFX'
} as const;

const CANONICAL_VECTOR_SHA256 = '137298431ac260b8907a59b1491c40cab23b8d6f35147f29d8fb23943c264d8e';

describe('Human Creativity Studio inbound omarchy.screening-marker/v1 receiver', () => {
	it('matches the canonical omarchy-kit JCS SHA-256 test vector byte-for-byte', () => {
		const parsed = parseScreeningMarkerV1(CANONICAL_VECTOR_MARKER, {
			expectedStudioApp: 'open-creator-studio'
		});
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.markerSha256).toBe(CANONICAL_VECTOR_SHA256);
		expect(computeScreeningMarkerSha256(parsed.marker)).toBe(CANONICAL_VECTOR_SHA256);
	});

	it('rejects unknown keys, invalid range_end_ms, and wrong target_studio_app', () => {
		expect(parseScreeningMarkerV1({ ...CANONICAL_VECTOR_MARKER, extra_field: 1 }).ok).toBe(false);
		expect(parseScreeningMarkerV1({ ...CANONICAL_VECTOR_MARKER, range_end_ms: 42300 }).ok).toBe(false);
		expect(
			parseScreeningMarkerV1(
				{ ...CANONICAL_VECTOR_MARKER, target_studio_app: 'showrunner-media-studio' },
				{ expectedStudioApp: 'open-creator-studio' }
			)
		).toEqual({ ok: false, error: 'target_studio_app_mismatch' });
	});

	it('persists markers atomically sorted by timecode, deduplicates identically, and rejects conflicts', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-markers-'));
		tempDirs.push(dir);

		const r1 = appendScreeningMarkerAtomic(dir, CANONICAL_VECTOR_MARKER);
		expect(r1.ok).toBe(true);
		if (!r1.ok) return;
		expect(r1.duplicate).toBe(false);

		const rDup = appendScreeningMarkerAtomic(dir, CANONICAL_VECTOR_MARKER);
		expect(rDup.ok).toBe(true);
		if (!rDup.ok) return;
		expect(rDup.duplicate).toBe(true);

		const rConflict = appendScreeningMarkerAtomic(dir, {
			...CANONICAL_VECTOR_MARKER,
			note: 'Mutated note with same marker_id'
		});
		expect(rConflict).toEqual({ ok: false, error: 'marker_id_conflict' });

		const rEarlier = appendScreeningMarkerAtomic(dir, {
			...CANONICAL_VECTOR_MARKER,
			marker_id: 'sm_01JFXMARKER002',
			timecode_ms: 12000,
			range_end_ms: null,
			verdict: 'approved',
			note: 'Intro hits clean'
		});
		expect(rEarlier.ok).toBe(true);

		const stored = readScreeningMarkersForAsset(dir, CANONICAL_VECTOR_MARKER.asset_sha256);
		expect(stored.map((s) => s.marker.marker_id)).toEqual(['sm_01JFXMARKER002', 'sm_01JFXMARKER001']);
	});
});

describe('Human Creativity Studio verified master pull provenance ledger', () => {
	it('verifies on-disk SHA-256 for Voyager Vault & OCME Registry pulls and rejects symlinks/missing receipts', () => {
		const root = mkdtempSync(join(tmpdir(), 'ocs-pulls-'));
		tempDirs.push(root);

		const mediaBytes = Buffer.from('verified-master-stem-audio-bytes');
		const mediaSha = createHash('sha256').update(mediaBytes).digest('hex');
		writeFileSync(join(root, 'master.wav'), mediaBytes);

		const vaultPull = recordVerifiedMasterPullAtomic(root, {
			pull_id: 'pull_voyager_001',
			pulled_at: '2026-12-14T09:00:00Z',
			source: 'voyager_vault',
			asset_sha256: mediaSha,
			local_rel_path: 'master.wav',
			bundle_id: 'vb_01jxyztest0001',
			manifest_sha256: 'a'.repeat(64),
			ciphertext_merkle_sha256: 'b'.repeat(64),
			ocme_content_did: null,
			ocme_media_did: null,
			license_code: null,
			x402_receipt_hash: null,
			split_sheet_did: null
		});
		expect(vaultPull.ok).toBe(true);

		// Commercial OCME license without x402 receipt MUST fail closed
		const unpaidOcme = recordVerifiedMasterPullAtomic(root, {
			pull_id: 'pull_ocme_unpaid_001',
			pulled_at: '2026-12-14T09:01:00Z',
			source: 'ocme_registry',
			asset_sha256: mediaSha,
			local_rel_path: 'master.wav',
			bundle_id: null,
			manifest_sha256: null,
			ciphertext_merkle_sha256: null,
			ocme_content_did: 'did:webvh:ocmeregistry.com:content:track-1',
			ocme_media_did: 'did:webvh:ocmeregistry.com:media:m-1',
			license_code: 'OCME-COMMERCIAL-V1',
			x402_receipt_hash: null,
			split_sheet_did: 'did:webvh:ocmeregistry.com:splitsheet:ss-1'
		});
		expect(unpaidOcme).toEqual({ ok: false, error: 'missing_paid_license_x402_receipt' });

		// Paid OCME license WITH x402 receipt succeeds
		const paidOcme = recordVerifiedMasterPullAtomic(root, {
			pull_id: 'pull_ocme_paid_001',
			pulled_at: '2026-12-14T09:02:00Z',
			source: 'ocme_registry',
			asset_sha256: mediaSha,
			local_rel_path: 'master.wav',
			bundle_id: null,
			manifest_sha256: null,
			ciphertext_merkle_sha256: null,
			ocme_content_did: 'did:webvh:ocmeregistry.com:content:track-1',
			ocme_media_did: 'did:webvh:ocmeregistry.com:media:m-1',
			license_code: 'OCME-COMMERCIAL-V1',
			x402_receipt_hash: 'c'.repeat(64),
			split_sheet_did: 'did:webvh:ocmeregistry.com:splitsheet:ss-1'
		});
		expect(paidOcme.ok).toBe(true);

		// Symlinked file MUST be rejected
		symlinkSync(join(root, 'master.wav'), join(root, 'link.wav'));
		const symRes = recordVerifiedMasterPullAtomic(root, {
			pull_id: 'pull_sym_001',
			pulled_at: '2026-12-14T09:03:00Z',
			source: 'ocme_registry',
			asset_sha256: mediaSha,
			local_rel_path: 'link.wav',
			bundle_id: null,
			manifest_sha256: null,
			ciphertext_merkle_sha256: null,
			ocme_content_did: 'did:webvh:ocmeregistry.com:content:track-2',
			ocme_media_did: null,
			license_code: 'CC0-1.0',
			x402_receipt_hash: null,
			split_sheet_did: null
		});
		expect(symRes).toEqual({ ok: false, error: 'pulled_asset_missing_or_symlink' });

		// Intermediate directory symlink escape MUST be rejected
		const outside = mkdtempSync(join(tmpdir(), 'ocs-outside-'));
		tempDirs.push(outside);
		writeFileSync(join(outside, 'secret.wav'), mediaBytes);
		symlinkSync(outside, join(root, 'linked_dir'), process.platform === 'win32' ? 'junction' : 'dir');
		const escapeRes = recordVerifiedMasterPullAtomic(root, {
			pull_id: 'pull_escape_001',
			pulled_at: '2026-12-14T09:04:00Z',
			source: 'ocme_registry',
			asset_sha256: mediaSha,
			local_rel_path: 'linked_dir/secret.wav',
			bundle_id: null,
			manifest_sha256: null,
			ciphertext_merkle_sha256: null,
			ocme_content_did: 'did:webvh:ocmeregistry.com:content:track-3',
			ocme_media_did: null,
			license_code: 'CC0-1.0',
			x402_receipt_hash: null,
			split_sheet_did: null
		});
		expect(escapeRes).toEqual({ ok: false, error: 'local_path_escapes_project_root' });

		// Lone UTF-16 surrogate in screening marker note rejected
		expect(parseScreeningMarkerV1({ ...CANONICAL_VECTOR_MARKER, note: 'bad \uD800 surrogate' }).ok).toBe(false);
	});
});

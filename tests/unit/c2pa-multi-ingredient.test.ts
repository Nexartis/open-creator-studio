// SPDX-License-Identifier: MIT
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
	buildC2paDualBindingClaim,
	buildC2paSigningPayload,
	type C2paOriginAttribution
} from '@open-creator-studio/platform-ports';

function makeOrigin(id: string, overrides: Partial<C2paOriginAttribution> = {}): C2paOriginAttribution {
	return {
		originSource: 'nasa-image-library',
		originAgencyOrAuthor: 'NASA',
		originTitle: `Archive Source ${id}`,
		originUrl: `https://images.nasa.gov/details/${id}`,
		originYear: 1969,
		licenseCode: 'US-GOV-PD',
		licenseUrl: 'https://www.usa.gov/government-works',
		archiveIdentifier: id,
		custodianRole: 'archivist_custodian',
		...overrides
	};
}

describe('C2PA 2.4 Multi-Ingredient Dual-Binding Claims', () => {
	it('builds C2PA 2.4 multi-ingredient assertions preserving sourceStartMs, sourceEndMs, and provenanceTier', () => {
		const claim = buildC2paDualBindingClaim({
			title: 'Modular Spaceflight Lesson 1',
			format: 'video/mp4',
			assetSha256Hex: 'a'.repeat(64),
			durationSeconds: 900,
			ocmeContentId: 'ocme_edu_ep_001',
			createdAt: '2026-12-14T00:00:00.000Z',
			ingredients: [
				makeOrigin('apollo-11-launch', {
					sourceStartMs: 12_000,
					sourceEndMs: 192_000,
					provenanceTier: 'archivist_custodian'
				}),
				makeOrigin('esa-comet-rosetta', {
					originSource: 'esa-media',
					originAgencyOrAuthor: 'ESA',
					originUrl: 'https://www.esa.int/rosetta',
					licenseCode: 'CC-BY-4.0',
					licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
					custodianRole: 'curated_remix_custodian',
					sourceStartMs: 45_000,
					sourceEndMs: 135_000,
					provenanceTier: 'curated_remix_custodian'
				})
			]
		});

		expect(claim.specVersion).toBe('2.4');
		expect(claim.claim.spec_version).toBe('2.4');
		expect(claim.verificationStatus).toBe('self_asserted');
		expect(claim.signed).toBe(false);
		expect(claim.assertions).toHaveLength(4);
		expect(claim.assertions[0].label).toBe('c2pa.hash.bmff.v2');
		expect(claim.assertions[1].label).toBe('c2pa.soft-binding');
		expect(claim.assertions[2].label).toBe('c2pa.ingredient');
		expect(claim.assertions[3].label).toBe('c2pa.ingredient');

		const ing1 = claim.assertions[2];
		const ing2 = claim.assertions[3];
		if (ing1.label !== 'c2pa.ingredient' || ing2.label !== 'c2pa.ingredient') {
			throw new Error('Expected ingredient assertions');
		}
		expect(ing1.data.relationship).toBe('componentOf');
		expect(ing1.data.metadata.sourceStartMs).toBe(12_000);
		expect(ing1.data.metadata.sourceEndMs).toBe(192_000);
		expect(ing1.data.metadata.provenanceTier).toBe('archivist_custodian');

		expect(ing2.data.metadata.sourceStartMs).toBe(45_000);
		expect(ing2.data.metadata.sourceEndMs).toBe(135_000);
		expect(ing2.data.metadata.provenanceTier).toBe('curated_remix_custodian');

		const jumbfUrls = (claim.claim.assertions as Array<{ url: string }>).map((a) => a.url);
		expect(jumbfUrls).toEqual([
			'self#jumbf=c2pa.assertions/c2pa.hash.bmff.v2',
			'self#jumbf=c2pa.assertions/c2pa.soft-binding',
			'self#jumbf=c2pa.assertions/c2pa.ingredient',
			'self#jumbf=c2pa.assertions/c2pa.ingredient__1'
		]);
		expect(Array.isArray(claim.claim['ocme:ingredients'])).toBe(true);
	});

	it('remains 100% backwards-compatible with single-ingredient and zero-ingredient calls', () => {
		const payload = new TextEncoder().encode('compat-c2pa-payload');
		const origin = makeOrigin('compat-01');

		const singleA = buildC2paDualBindingClaim({
			title: 'Compat Single',
			format: 'video/mp4',
			assetBytes: payload,
			createdAt: '2026-12-14T00:00:00.000Z',
			originAttribution: origin
		});
		const singleB = buildC2paDualBindingClaim({
			title: 'Compat Single',
			format: 'video/mp4',
			assetBytes: payload,
			createdAt: '2026-12-14T00:00:00.000Z',
			originAttribution: origin,
			ingredients: []
		});

		expect(singleA.assertions).toHaveLength(3);
		expect(singleA.claimSha256).toBe(singleB.claimSha256);
		expect(singleA.assertions[2].label).toBe('c2pa.ingredient');
		if (singleA.assertions[2].label === 'c2pa.ingredient') {
			expect(singleA.assertions[2].data.relationship).toBe('parentOf');
		}
	});

	it('enforces fail-closed honesty: rejects spoofed verified boolean and only marks verified on real cryptographic proof', () => {
		const baseInput = {
			title: 'Fail-Closed Claim',
			format: 'video/mp4',
			assetSha256Hex: 'f'.repeat(64),
			createdAt: '2026-12-14T00:00:00.000Z'
		};

		// Attempted spoofing without signatureVerification
		const spoofed = buildC2paDualBindingClaim({
			...baseInput,
			requestedVerificationStatus: 'verified'
		});
		expect(spoofed.verificationStatus).toBe('self_asserted');
		expect(spoofed.signed).toBe(false);
		expect(spoofed.claim.verification_status).toBe('self_asserted');

		// Attempted spoofing with bare boolean verified: true and static cert SHA (no cryptographic proof)
		const bareBooleanSpoof = buildC2paDualBindingClaim({
			...baseInput,
			requestedVerificationStatus: 'verified',
			signatureVerification: {
				verified: true,
				signatureAlg: 'ES256',
				certificateSha256: 'c'.repeat(64),
				authority: 'OCME Trust Anchor',
				verifiedAt: '2026-12-14T00:00:00.000Z'
			}
		});
		expect(bareBooleanSpoof.verificationStatus).toBe('self_asserted');
		expect(bareBooleanSpoof.signed).toBe(false);
		expect(bareBooleanSpoof.claim.verification_status).toBe('self_asserted');

		// Attempted verification with verified: false or bad cert sha
		const failedSig = buildC2paDualBindingClaim({
			...baseInput,
			requestedVerificationStatus: 'verified',
			signatureVerification: {
				verified: false,
				signatureAlg: 'ES256',
				certificateSha256: 'b'.repeat(64),
				authority: 'OCME Trust Anchor'
			}
		});
		expect(failedSig.verificationStatus).toBe('self_asserted');
		expect(failedSig.signed).toBe(false);

		const badCertSig = buildC2paDualBindingClaim({
			...baseInput,
			requestedVerificationStatus: 'verified',
			signatureVerification: {
				verified: true,
				signatureAlg: 'ES256',
				certificateSha256: 'not-a-sha256',
				authority: 'OCME Trust Anchor'
			}
		});
		expect(badCertSig.verificationStatus).toBe('self_asserted');
		expect(badCertSig.signed).toBe(false);

		// Real ECDSA P-256 (ES256) signature verification succeeds
		const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
		const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
		const spkiSha256 = createHash('sha256')
			.update(publicKey.export({ type: 'spki', format: 'der' }))
			.digest('hex');
		const signingCtx = buildC2paSigningPayload(baseInput);
		const signatureHex = cryptoSign('sha256', signingCtx.signingPayload, privateKey).toString('hex');

		const verified = buildC2paDualBindingClaim({
			...baseInput,
			signatureVerification: {
				verified: true,
				signatureAlg: 'ES256',
				certificateSha256: spkiSha256,
				authority: 'OCME Trust Anchor',
				publicKeyPem,
				signatureHex,
				verifiedAt: '2026-12-14T00:00:00.000Z'
			}
		});
		expect(verified.verificationStatus).toBe('verified');
		expect(verified.signed).toBe(true);
		expect(verified.claim.verification_status).toBe('verified');

		// Tampering with claim title breaks signature verification -> stays fail-closed self_asserted
		const tamperedClaim = buildC2paDualBindingClaim({
			...baseInput,
			title: 'Tampered Title',
			signatureVerification: {
				verified: true,
				signatureAlg: 'ES256',
				certificateSha256: spkiSha256,
				authority: 'OCME Trust Anchor',
				publicKeyPem,
				signatureHex
			}
		});
		expect(tamperedClaim.verificationStatus).toBe('self_asserted');
		expect(tamperedClaim.signed).toBe(false);

		// Explicit verifyCallback failing or throwing stays fail-closed, passing marks verified
		const callbackFail = buildC2paDualBindingClaim({
			...baseInput,
			signatureVerification: {
				verified: true,
				signatureAlg: 'ES256',
				certificateSha256: spkiSha256,
				authority: 'OCME Trust Anchor',
				verifyCallback: () => false
			}
		});
		expect(callbackFail.verificationStatus).toBe('self_asserted');
		expect(callbackFail.signed).toBe(false);

		const callbackPass = buildC2paDualBindingClaim({
			...baseInput,
			signatureVerification: {
				verified: true,
				signatureAlg: 'ES256',
				certificateSha256: spkiSha256,
				authority: 'OCME Trust Anchor',
				signatureHex,
				verifyCallback: (ctx) => ctx.signingPayloadSha256 === signingCtx.signingPayloadSha256
			}
		});
		expect(callbackPass.verificationStatus).toBe('verified');
		expect(callbackPass.signed).toBe(true);
	});

	it('rejects invalid negative or inverted ingredient sourceStartMs/sourceEndMs', () => {
		expect(() =>
			buildC2paDualBindingClaim({
				title: 'Invalid Bounds',
				format: 'video/mp4',
				assetSha256Hex: 'd'.repeat(64),
				ingredients: [makeOrigin('bad-neg', { sourceStartMs: -1, sourceEndMs: 1000 })]
			})
		).toThrow(/c2pa_ingredient_negative_source_start_ms/);

		expect(() =>
			buildC2paDualBindingClaim({
				title: 'Invalid Range',
				format: 'video/mp4',
				assetSha256Hex: 'd'.repeat(64),
				ingredients: [makeOrigin('bad-inv', { sourceStartMs: 5000, sourceEndMs: 5000 })]
			})
		).toThrow(/c2pa_ingredient_invalid_source_range/);
	});
});

// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import { getStudioAction } from '$lib/server/agent-os/studio-actions';
import {
	normalizeOcmeDerivationsAndSegmentsForPublish,
	validateOcmeDid
} from '$lib/server/creator-cubi-client';

describe('normalizeOcmeDerivationsAndSegmentsForPublish', () => {
	it('preserves multiple canonical sourceContentDid derivations instead of collapsing them', () => {
		const didA = 'did:webvh:prod.ocmeregistry.com:content:upload-QmAlpha0001';
		const didB = 'did:webvh:prod.ocmeregistry.com:content:upload-QmBeta00002';
		const didC = 'did:webvh:prod.ocmeregistry.com:content:upload-QmGamma0003';

		const normalized = normalizeOcmeDerivationsAndSegmentsForPublish(
			[
				{
					sourceContentDid: didA,
					derivationType: 'dj_set_mix',
					attributionWeightBps: 4000,
					totalAudibleMs: 20000
				},
				{
					sourceContentDid: didB,
					derivationType: 'dj_set_mix',
					attributionWeightBps: 3000,
					totalAudibleMs: 15000
				},
				{
					sourceContentDid: didA,
					derivationType: 'music_video_sync',
					attributionWeightBps: 1500,
					totalAudibleMs: 12000
				},
				{
					sourceContentDid: didC,
					derivationType: 'music_video_sync',
					attributionWeightBps: 1500,
					totalAudibleMs: 18000
				}
			],
			[
				{
					sourceContentDid: didA,
					derivationType: 'dj_set_mix',
					derivedStartMs: 0,
					derivedEndMs: 20000,
					channelLayer: 'A1',
					detectionMethod: 'daw_edl'
				},
				{
					sourceContentDid: didA,
					derivationType: 'music_video_sync',
					derivedStartMs: 0,
					derivedEndMs: 12000,
					channelLayer: 'V1',
					detectionMethod: 'daw_edl'
				}
			]
		);

		expect(normalized.derivations).toHaveLength(4);
		expect(normalized.derivations.map((d) => `${d.sourceContentDid}:${d.derivationType}`)).toEqual([
			`${didA}:dj_set_mix`,
			`${didB}:dj_set_mix`,
			`${didA}:music_video_sync`,
			`${didC}:music_video_sync`
		]);
		expect(normalized.attributionSegments).toHaveLength(2);
		expect(normalized.attributionSegments[0]).toEqual({
			sourceContentDid: didA,
			derivationType: 'dj_set_mix',
			derivedStartMs: 0,
			derivedEndMs: 20000,
			channelLayer: 'A1',
			detectionMethod: 'daw_edl'
		});
	});

	it('normalizes legacy parentContentDid and seconds-based segments, preserves merged fields, and strips PII', () => {
		const didLegacy = 'did:webvh:prod.ocmeregistry.com:content:upload-QmLegacy001';

		const normalized = normalizeOcmeDerivationsAndSegmentsForPublish(
			[
				{
					parentContentDid: didLegacy,
					derivationType: 'music_video_sync',
					licenseRuleId: 'lr_keep_me',
					creatorEmail: 'secret@example.com',
					creatorName: 'Secret Name',
					sourceSiteOrigin: 'https://creatorcubi.link',
					attributionText: 'credit'
				},
				{
					sourceContentDid: didLegacy,
					derivationType: 'music_video_sync',
					attributionWeightBps: 2500
				}
			],
			[
				{
					contentDid: didLegacy,
					startSeconds: 1.5,
					durationSeconds: 10.25,
					mediaType: 'video',
					creatorEmail: 'secret@example.com'
				}
			]
		);

		expect(normalized.derivations).toEqual([
			{
				sourceContentDid: didLegacy,
				derivationType: 'music_video_sync',
				licenseRuleId: 'lr_keep_me',
				attributionWeightBps: 2500
			}
		]);
		expect(normalized.attributionSegments).toEqual([
			{
				sourceContentDid: didLegacy,
				derivationType: 'music_video_sync',
				derivedStartMs: 1500,
				derivedEndMs: 11750,
				channelLayer: 'V1',
				detectionMethod: 'daw_edl'
			}
		]);
	});

	it('auto-registers missing derivation for standalone segment and prevents ambiguous multi-derivation 400 traps', () => {
		const didA = 'did:webvh:prod.ocmeregistry.com:content:upload-QmSegOnly1';
		const standalone = normalizeOcmeDerivationsAndSegmentsForPublish(undefined, [
			{ sourceContentDid: didA, derivedStartMs: 0, derivedEndMs: 5000 }
		]);
		expect(standalone.derivations).toEqual([{ sourceContentDid: didA, derivationType: 'dj_set_mix' }]);
		expect(standalone.attributionSegments[0]?.derivationType).toBe('dj_set_mix');

		// Order-dependent ambiguity: segment 0 lacks type while segment 1 introduces a 2nd type
		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[{ sourceContentDid: didA, derivationType: 'sample' }],
				[
					{ sourceContentDid: didA, derivedStartMs: 0, derivedEndMs: 5000 },
					{ sourceContentDid: didA, derivationType: 'music_video_sync', derivedStartMs: 0, derivedEndMs: 5000 }
				]
			)
		).not.toThrow();

		// When two derivations exist up front, omitting derivationType fails closed rather than guessing
		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[
					{ sourceContentDid: didA, derivationType: 'sample' },
					{ sourceContentDid: didA, derivationType: 'music_video_sync' }
				],
				[{ sourceContentDid: didA, derivedStartMs: 0, derivedEndMs: 5000 }]
			)
		).toThrow(/derivationType is required/);
	});

	it('fails closed on DID traversal, rounding-induced sourceEndMs<=sourceStartMs, non-plain metadata, and >500 bounds', () => {
		const validDid = 'did:webvh:prod.ocmeregistry.com:content:upload-QmValid1';

		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[{ sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:%2e%2e' }],
				undefined
			)
		).toThrow();
		expect(validateOcmeDid(`did:webvh:prod.ocmeregistry.com:content:${'a'.repeat(500)}`, 'did').ok).toBe(false);
		expect(validateOcmeDid('did:webvh:prod.ocmeregistry.com:content:x%00y', 'did').ok).toBe(false);

		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(undefined, [
				{
					sourceContentDid: validDid,
					derivedStartMs: 0,
					derivedEndMs: 2000,
					sourceStartMs: 1000,
					sourceEndMs: 1000.4
				}
			])
		).toThrow(/sourceEndMs/);

		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(
				[{ sourceContentDid: validDid, metadata: new Date() as unknown as Record<string, unknown> }],
				undefined
			)
		).toThrow(/plain JSON object/);

		const cleanMeta = normalizeOcmeDerivationsAndSegmentsForPublish(
			[
				{
					sourceContentDid: validDid,
					metadata: JSON.parse('{"note":"ok","__proto__":{"polluted":true}}') as Record<string, unknown>
				}
			],
			undefined
		);
		expect(cleanMeta.derivations[0]?.metadata).toEqual(Object.assign(Object.create(null), { note: 'ok' }));

		const manySegments = Array.from({ length: 501 }, (_, i) => ({
			sourceContentDid: validDid,
			derivationType: 'dj_set_mix' as const,
			derivedStartMs: i * 10,
			derivedEndMs: i * 10 + 5
		}));
		expect(() => normalizeOcmeDerivationsAndSegmentsForPublish(undefined, manySegments)).toThrow(/500/);
	});
});

describe('studio_publish_release_pipeline composite provenance schema', () => {
	it('accepts canonical & nullish derivations/attributionSegments and rejects invalid ranges/DIDs', () => {
		const action = getStudioAction('studio_publish_release_pipeline');
		expect(action).toBeDefined();

		const baseArgs = {
			siteUrl: 'https://creatorcubi.link',
			projectId: 'proj-test',
			filePath: '/tmp/open-creator-studio-test/test.mp4',
			title: 'Test Remix',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }]
		};

		const valid = action!.schema.safeParse({
			...baseArgs,
			derivations: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivationType: 'dj_set_mix',
					sourceMediaDid: null,
					attributionWeightBps: 5000
				}
			],
			attributionSegments: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivationType: 'dj_set_mix',
					derivedStartMs: 0,
					derivedEndMs: 15000,
					sourceEndMs: null,
					channelLayer: 'A1',
					detectionMethod: 'daw_edl'
				}
			]
		});
		expect(valid.success).toBe(true);

		const invalidRange = action!.schema.safeParse({
			...baseArgs,
			attributionSegments: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivedStartMs: 5000,
					derivedEndMs: 5000
				}
			]
		});
		expect(invalidRange.success).toBe(false);

		const invalidSourceRange = action!.schema.safeParse({
			...baseArgs,
			attributionSegments: [
				{
					sourceContentDid: 'did:webvh:prod.ocmeregistry.com:content:upload-QmSrc1',
					derivedStartMs: 0,
					derivedEndMs: 5000,
					sourceStartMs: 2000,
					sourceEndMs: 1000
				}
			]
		});
		expect(invalidSourceRange.success).toBe(false);

		const invalidDid = action!.schema.safeParse({
			...baseArgs,
			derivations: [{ sourceContentDid: '../bad', derivationType: 'dj_set_mix' }]
		});
		expect(invalidDid.success).toBe(false);
	});
});

// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildC2paDualBindingClaim } from '@open-creator-studio/platform-ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStudioAction } from '../../src/lib/server/agent-os/studio-actions';
import {
	bulkPortLocalFilesToOcme,
	recordCubiMediaProvenance,
	resolveOcmeGatewayUrl,
	scanLocalFolderForBulkPort,
	uploadAndPublishToOcme
} from '../../src/lib/server/creator-cubi-client';
import { getOperatorNonce, OPERATOR_NONCE_HEADER } from '../../src/lib/server/loopback-guard';
import {
	ALLOWED_ORIGIN_LICENSE_CODES,
	loadValidatedOriginSidecar,
	ORIGIN_CUSTODIAN_ROLES,
	type OriginAttribution,
	originAttributionSchema,
	validateOriginAttribution
} from '../../src/lib/server/origin-attribution';
import { DEFAULT_CUBI_SITE_URL } from '../../src/lib/studio/config';
import { POST as cubiPublishPost } from '../../src/routes/api/publish/cubi/+server';

// Protocol fixtures use opaque byte buffers. Real probe and decode cases live in verified-upload.test.ts.
vi.mock('$lib/server/upload-measurement', async (original) => ({
	...await original<typeof import('$lib/server/upload-measurement')>(),
	probeMediaMetadata: () => ({ durationSeconds: 12, width: 320, height: 240 })
}));

const tempDirs: string[] = [];
const savedMediaRoot = process.env.OPEN_CREATOR_MEDIA_ROOT;

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeValidOrigin(overrides: Partial<OriginAttribution> = {}): OriginAttribution {
	return {
		originSource: 'nasa_av',
		originAgencyOrAuthor: 'NASA Marshall Space Flight Center',
		originTitle: 'Apollo 11 Launch Film Reel',
		originUrl: 'https://images.nasa.gov/details/apollo-11-launch',
		originYear: 1969,
		licenseCode: 'US-GOV-PD',
		licenseUrl: 'https://www.usa.gov/government-copyright',
		archiveIdentifier: 'NARA-255-APOLLO-11',
		...overrides
	};
}

afterEach(() => {
	if (savedMediaRoot === undefined) {
		delete process.env.OPEN_CREATOR_MEDIA_ROOT;
	} else {
		process.env.OPEN_CREATOR_MEDIA_ROOT = savedMediaRoot;
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe('Origin Attribution Canonical Contract & License Firewall', () => {
	it('accepts all commercial-safe public domain / CC-BY license codes and defaults custodianRole', () => {
		for (const code of ALLOWED_ORIGIN_LICENSE_CODES) {
			const res = validateOriginAttribution(makeValidOrigin({ licenseCode: code }));
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.originAttribution.licenseCode).toBe(code);
				expect(res.originAttribution.custodianRole).toBe('archivist_custodian');
			}
		}

		const remixCustodian = originAttributionSchema.parse(
			makeValidOrigin({
				licenseCode: 'CC-BY-4.0',
				custodianRole: 'curated_remix_custodian',
				originYear: null
			})
		);
		expect(remixCustodian.custodianRole).toBe('curated_remix_custodian');
		expect(remixCustodian.originYear).toBeNull();
	});

	it('accepts OCME-STUDIO-ORIGINAL with first_party_studio_custodian and rejects unknown roles or license codes', () => {
		expect(ALLOWED_ORIGIN_LICENSE_CODES).toContain('OCME-STUDIO-ORIGINAL');
		expect(ORIGIN_CUSTODIAN_ROLES).toContain('first_party_studio_custodian');

		const firstPartyOrigin = makeValidOrigin({
			originSource: 'ocme_studio_original',
			originAgencyOrAuthor: 'Nexartis Media Studios',
			originTitle: 'Desert Shack Original Session',
			originUrl: 'https://ocmeregistry.com/originals/desert-shack-01',
			originYear: 2026,
			licenseCode: 'OCME-STUDIO-ORIGINAL',
			licenseUrl: 'https://ocmeregistry.com/licenses/ocme-studio-original',
			archiveIdentifier: 'OCME-ORIG-2026-001',
			custodianRole: 'first_party_studio_custodian'
		});

		const validated = validateOriginAttribution(firstPartyOrigin);
		expect(validated.ok).toBe(true);
		if (validated.ok) {
			expect(validated.originAttribution.licenseCode).toBe('OCME-STUDIO-ORIGINAL');
			expect(validated.originAttribution.custodianRole).toBe('first_party_studio_custodian');
		}

		// C2PA dual-binding claim accepts first_party_studio_custodian + OCME-STUDIO-ORIGINAL
		const c2pa = buildC2paDualBindingClaim({
			title: firstPartyOrigin.originTitle,
			format: 'video/mp4',
			assetBytes: new TextEncoder().encode('first-party-studio-master'),
			ocmeContentId: 'ocme_cnt_first_party_1',
			createdAt: '2026-12-19T00:00:00.000Z',
			originAttribution: firstPartyOrigin
		});
		expect(c2pa.claim['ocme:originAttribution']).toMatchObject({
			licenseCode: 'OCME-STUDIO-ORIGINAL',
			custodianRole: 'first_party_studio_custodian'
		});
		expect(c2pa.assertions[2].data.metadata.custodianRole).toBe('first_party_studio_custodian');

		// Disallowed / unknown license codes and roles remain strictly rejected
		for (const badCode of [
			'CC-BY-NC-4.0',
			'CC-BY-ND-4.0',
			'CC-BY-SA-4.0',
			'ARR',
			'PROPRIETARY',
			'OCME-STUDIO-UNKNOWN'
		]) {
			const res = validateOriginAttribution({
				...firstPartyOrigin,
				licenseCode: badCode
			});
			expect(res.ok).toBe(false);
		}

		for (const badRole of ['third_party_custodian', 'admin', '']) {
			const res = validateOriginAttribution({
				...firstPartyOrigin,
				custodianRole: badRole
			});
			expect(res.ok).toBe(false);
		}

		// Private and non-HTTPS URLs remain rejected even for OCME-STUDIO-ORIGINAL
		for (const badUrl of [
			'http://ocmeregistry.com/licenses/ocme-studio-original',
			'https://127.0.0.1/orig'
		]) {
			expect(validateOriginAttribution({ ...firstPartyOrigin, originUrl: badUrl }).ok).toBe(false);
			expect(validateOriginAttribution({ ...firstPartyOrigin, licenseUrl: badUrl }).ok).toBe(false);
		}
	});

	it('rejects non-commercial, no-derivatives, share-alike, and proprietary license codes', () => {
		for (const badCode of ['CC-BY-NC-4.0', 'CC-BY-SA-3.0-IGO', 'CC-BY-ND-4.0', 'ARR', 'CC-BY-NC-SA-4.0']) {
			const res = validateOriginAttribution({
				...makeValidOrigin(),
				licenseCode: badCode
			});
			expect(res.ok).toBe(false);
		}
	});

	it('blocks non-HTTPS, embedded credentials, localhost, private/link-local IPv4, IPv6 ULA/link-local, and ::ffff: mapped IPv4', () => {
		const unsafeUrls = [
			'http://images.nasa.gov/item/1',
			'javascript:alert(1)',
			'data:text/html,hi',
			'https://user:pass@images.nasa.gov/item/1',
			'https://@images.nasa.gov/item',
			'https://localhost/item/1',
			'https://sub.localhost/item/1',
			'https://archive.local/item/1',
			'https://metadata.google.internal/computeMetadata/v1/',
			'https://10.0.0.5/item',
			'https://127.0.0.1/item',
			'https://169.254.169.254/latest/meta-data/',
			'https://172.16.0.1/item',
			'https://172.31.255.255/item',
			'https://192.168.1.10/item',
			'https://100.64.0.1/item',
			'https://0.0.0.0/item',
			'https://[::1]/item',
			'https://[::7f00:1]/item',
			'https://[::127.0.0.1]/item',
			'https://[fc00::1]/item',
			'https://[fd12:3456::1]/item',
			'https://[fe80::1]/item',
			'https://[::ffff:127.0.0.1]/item',
			'https://[::ffff:0:127.0.0.1]/item',
			'https://[::ffff:169.254.169.254]/item',
			'https://[64:ff9b::127.0.0.1]/item',
			'https://[64:ff9b:1::127.0.0.1]/item',
			'https://[2002:7f00:1::]/item',
			'https://[2002:a9fe:a9fe::]/item'
		];

		for (const badUrl of unsafeUrls) {
			const resOrigin = validateOriginAttribution(makeValidOrigin({ originUrl: badUrl }));
			expect(resOrigin.ok).toBe(false);
			const resLicense = validateOriginAttribution(makeValidOrigin({ licenseUrl: badUrl }));
			expect(resLicense.ok).toBe(false);
		}
	});

	it('enforces control-character rejection, year bounds, strict keys, and prototype-pollution guards', () => {
		expect(validateOriginAttribution(makeValidOrigin({ originAgencyOrAuthor: 'NASA\x00' })).ok).toBe(false);
		expect(validateOriginAttribution(makeValidOrigin({ originTitle: 'Title\nLine2' })).ok).toBe(false);
		expect(validateOriginAttribution(makeValidOrigin({ archiveIdentifier: 'ID\x7f' })).ok).toBe(false);
		expect(validateOriginAttribution(makeValidOrigin({ originSource: 'NASA_BAD' })).ok).toBe(false);

		expect(validateOriginAttribution(makeValidOrigin({ originYear: 1800 })).ok).toBe(true);
		expect(validateOriginAttribution(makeValidOrigin({ originYear: 2100 })).ok).toBe(true);
		expect(validateOriginAttribution(makeValidOrigin({ originYear: 1799 })).ok).toBe(false);
		expect(validateOriginAttribution(makeValidOrigin({ originYear: 2101 })).ok).toBe(false);
		expect(validateOriginAttribution(makeValidOrigin({ originYear: 1999.5 })).ok).toBe(false);

		const protoPolluted = JSON.parse(
			`{"__proto__":{"polluted":true},${JSON.stringify(makeValidOrigin()).slice(1)}`
		);
		expect(validateOriginAttribution(protoPolluted).ok).toBe(false);
		expect(validateOriginAttribution({ ...makeValidOrigin(), unexpectedField: 'nope' }).ok).toBe(false);
	});
});

describe('.origin.json Sidecar Loader', () => {
	it('returns found: false when no sidecar exists and respects deterministic precedence when both exist', () => {
		const root = makeTempDir('ocs-sidecar-root-');
		const mediaPath = join(root, 'apollo.mp4');
		writeFileSync(mediaPath, Buffer.from('mock-video'));

		expect(loadValidatedOriginSidecar(mediaPath, root)).toEqual({ found: false });

		writeFileSync(
			join(root, 'apollo.origin.json'),
			JSON.stringify(makeValidOrigin({ archiveIdentifier: 'STEM-ID' }))
		);
		const stemOnly = loadValidatedOriginSidecar(mediaPath, root);
		expect(stemOnly.found).toBe(true);
		expect(stemOnly.found && stemOnly.ok && stemOnly.originAttribution.archiveIdentifier).toBe('STEM-ID');

		writeFileSync(
			join(root, 'apollo.mp4.origin.json'),
			JSON.stringify(makeValidOrigin({ archiveIdentifier: 'EXACT-FILE-ID' }))
		);
		const exactWins = loadValidatedOriginSidecar(mediaPath, root);
		expect(exactWins.found).toBe(true);
		expect(exactWins.found && exactWins.ok && exactWins.originAttribution.archiveIdentifier).toBe(
			'EXACT-FILE-ID'
		);
	});

	it('quarantines invalid-license sidecars and refuses symlink escapes outside mediaRoot', () => {
		const root = makeTempDir('ocs-sidecar-quarantine-');
		const outsideDir = makeTempDir('ocs-sidecar-outside-');
		const mediaPath = join(root, 'clip.mp4');
		writeFileSync(mediaPath, Buffer.from('mock-video'));

		// Invalid license in exact sidecar (even if stem sidecar is valid, exact sidecar fails closed)
		writeFileSync(join(root, 'clip.origin.json'), JSON.stringify(makeValidOrigin()));
		writeFileSync(
			join(root, 'clip.mp4.origin.json'),
			JSON.stringify({ ...makeValidOrigin(), licenseCode: 'CC-BY-NC-4.0' })
		);
		const badLicense = loadValidatedOriginSidecar(mediaPath, root);
		expect(badLicense).toMatchObject({ found: true, ok: false });

		// Symlink escape outside mediaRoot
		const outsideSidecar = join(outsideDir, 'secret.origin.json');
		writeFileSync(outsideSidecar, JSON.stringify(makeValidOrigin()));
		const escapedMedia = join(root, 'escaped.mp4');
		writeFileSync(escapedMedia, Buffer.from('mock-video-2'));
		symlinkSync(outsideSidecar, join(root, 'escaped.mp4.origin.json'));

		const escapedRes = loadValidatedOriginSidecar(escapedMedia, root);
		expect(escapedRes.found).toBe(true);
		expect(escapedRes.found && !escapedRes.ok && escapedRes.error).toBe('origin_sidecar_outside_media_root');
	});
});

describe('OCME Publish & Bulk Port Origin Attribution Integration', () => {
	it('fails closed before upload on invalid originAttribution and forwards valid originAttribution to finalize, publish, and provenance', async () => {
		const root = makeTempDir('ocs-origin-upload-');
		process.env.OPEN_CREATOR_MEDIA_ROOT = root;
		const filePath = join(root, 'archive-master.mp4');
		writeFileSync(filePath, Buffer.from('mock-archive-master-bytes'));

		const uncalledFetch = vi.fn();
		const invalidRes = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Blocked NC Upload',
			allocations: [{ creatorEmail: 'custodian@example.com', percentage: 100, role: 'primary' }],
			originAttribution: { ...makeValidOrigin(), licenseCode: 'CC-BY-NC-4.0' as 'CC-BY-4.0' },
			attachRenditions: false,
			token: 'test-jwt',
			fetchImpl: uncalledFetch as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(invalidRes.ok).toBe(false);
		expect(invalidRes.error).toContain('invalid_origin_attribution:');
		expect(uncalledFetch).not.toHaveBeenCalled();

		const gatewayUrl = resolveOcmeGatewayUrl(DEFAULT_CUBI_SITE_URL);
		let finalizeMetadata: Record<string, unknown> | undefined;
		let publishPayload: Record<string, unknown> | undefined;
		let provenanceToolArgs: Record<string, unknown> | undefined;

		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${gatewayUrl}/api/upload/check-duplicate`) {
				return new Response(JSON.stringify({ success: true, data: { isDuplicate: false } }), {
					status: 200
				});
			}
			if (url === `${gatewayUrl}/api/upload/init`) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							uploadId: 'up-origin-1',
							storageKey: 'uploads/archive-master.mp4',
							chunkSize: 8 * 1024 * 1024,
							totalChunks: 1,
							presignedUrls: [{ partNumber: 1, url: 'https://r2.example.com/part-1' }]
						}
					}),
					{ status: 200 }
				);
			}
			if (url === 'https://r2.example.com/part-1') {
				return new Response(null, { status: 200, headers: { etag: '"etag-1"' } });
			}
			if (url === `${gatewayUrl}/api/upload/finalize`) {
				const body = JSON.parse(String(init?.body)) as { metadata: Record<string, unknown> };
				finalizeMetadata = body.metadata;
				return new Response(
					JSON.stringify({
						success: true,
						data: { draftId: 'content:draft-origin-1', mediaDid: 'did:webvh:ocmeregistry.com:media:o1' }
					}),
					{ status: 200 }
				);
			}
			if (url === `${gatewayUrl}/api/content/${encodeURIComponent('content:draft-origin-1')}/publish`) {
				publishPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							contentDid: 'did:webvh:ocmeregistry.com:content:origin-1',
							splitSheetDid: 'did:webvh:ocmeregistry.com:splitsheet:origin-1'
						}
					}),
					{ status: 200 }
				);
			}
			if (url === `${DEFAULT_CUBI_SITE_URL}/api/mcp`) {
				const rpc = JSON.parse(String(init?.body)) as {
					params?: { name?: string; arguments?: Record<string, unknown> };
				};
				if (rpc.params?.name === 'cubi_record_media_provenance') {
					provenanceToolArgs = rpc.params.arguments;
				}
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
					}),
					{ status: 200 }
				);
			}
			if (url === `${DEFAULT_CUBI_SITE_URL}/api/content/sync`) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 500 });
		});

		const validOrigin = makeValidOrigin();
		const res = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: filePath,
			title: 'Apollo 11 Launch Film Reel',
			allocations: [{ creatorEmail: 'custodian@example.com', percentage: 100, role: 'primary' }],
			originAttribution: validOrigin,
			attachRenditions: false,
			token: 'test-jwt',
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(res.ok).toBe(true);
		expect(res.originAttributionRecorded).toBe(true);
		expect(finalizeMetadata?.originAttribution).toMatchObject({
			originSource: 'nasa_av',
			licenseCode: 'US-GOV-PD',
			custodianRole: 'archivist_custodian'
		});
		expect(publishPayload?.originAttribution).toMatchObject({
			originSource: 'nasa_av',
			archiveIdentifier: 'NARA-255-APOLLO-11'
		});
		expect(provenanceToolArgs).toMatchObject({
			contentDid: 'did:webvh:ocmeregistry.com:content:origin-1',
			rawMetadata: {
				originAttribution: {
					originSource: 'nasa_av',
					licenseCode: 'US-GOV-PD',
					custodianRole: 'archivist_custodian'
				}
			}
		});
	});

	it('quarantines invalid or symlink-escaped sidecars in bulkPortLocalFilesToOcme without uploading them', async () => {
		const root = makeTempDir('ocs-bulk-origin-');
		const outsideDir = makeTempDir('ocs-bulk-outside-');
		process.env.OPEN_CREATOR_MEDIA_ROOT = root;

		const folder = join(root, 'archive-batch');
		mkdirSync(folder, { recursive: true });

		const goodTrack = join(folder, '01_valid_nasa.mp3');
		const badTrack = join(folder, '02_blocked_nc.mp3');
		const escapedTrack = join(folder, '03_escaped_symlink.mp3');
		writeFileSync(goodTrack, Buffer.from('good-mp3-bytes'));
		writeFileSync(badTrack, Buffer.from('bad-mp3-bytes'));
		writeFileSync(escapedTrack, Buffer.from('escaped-mp3-bytes'));

		writeFileSync(
			join(folder, '01_valid_nasa.mp3.origin.json'),
			JSON.stringify(makeValidOrigin({ archiveIdentifier: 'VALID-01' }))
		);
		writeFileSync(
			join(folder, '02_blocked_nc.mp3.origin.json'),
			JSON.stringify({ ...makeValidOrigin(), licenseCode: 'CC-BY-NC-4.0' })
		);
		const outsideSidecar = join(outsideDir, 'outside.origin.json');
		writeFileSync(outsideSidecar, JSON.stringify(makeValidOrigin()));
		symlinkSync(outsideSidecar, join(folder, '03_escaped_symlink.mp3.origin.json'));

		const scan = scanLocalFolderForBulkPort(folder);
		expect(scan.ok).toBe(true);
		expect(scan.files).toHaveLength(3);
		expect(scan.sidecarAttributedCount).toBe(1);
		expect(scan.quarantinedCount).toBe(2);

		const uploadedCheckDupCount = { count: 0 };
		const provenanceCalls: Array<Record<string, unknown>> = [];
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith('/api/upload/check-duplicate')) {
				uploadedCheckDupCount.count += 1;
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							isDuplicate: true,
							isPartialUpload: false,
							existingContentDid: 'did:webvh:ocmeregistry.com:content:bulk-valid-01'
						}
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/mcp')) {
				const rpc = JSON.parse(String(init?.body)) as {
					params?: { name?: string; arguments?: Record<string, unknown> };
				};
				if (rpc.params?.name === 'cubi_record_media_provenance' && rpc.params.arguments) {
					provenanceCalls.push(rpc.params.arguments);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/content/sync')) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 500 });
		});

		const batch = await bulkPortLocalFilesToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			folderPath: folder,
			allocations: [{ creatorEmail: 'custodian@example.com', percentage: 100, role: 'primary' }],
			token: 'test-jwt',
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(batch.ok).toBe(true);
		expect(batch.totalFiles).toBe(3);
		expect(batch.succeededCount).toBe(1);
		expect(batch.failedCount).toBe(2);
		expect(batch.quarantinedCount).toBe(2);
		expect(batch.sidecarAttributedCount).toBe(1);
		expect(uploadedCheckDupCount.count).toBe(1);
		expect(provenanceCalls).toHaveLength(1);
		expect(batch.results[0].ok).toBe(true);
		expect(batch.results[0].originSource).toBe('nasa_av');
		expect(batch.results[1].quarantined).toBe(true);
		expect(batch.results[1].error).toContain('quarantined_origin_sidecar:');
		expect(batch.results[2].quarantined).toBe(true);
		expect(batch.results[2].error).toContain('origin_sidecar_outside_media_root');
	});

	it('validates originAttribution in Agent-OS publish and bulk port action schemas', () => {
		const validOrigin = makeValidOrigin();
		for (const actionName of [
			'studio_ocme_upload_publish',
			'studio_publish_release_pipeline',
			'studio_bulk_port_folder'
		]) {
			const action = getStudioAction(actionName);
			expect(action).toBeTruthy();
			const baseArgs =
				actionName === 'studio_bulk_port_folder'
					? { folderPath: '/tmp/folder' }
					: {
							projectId: 'proj-1',
							filePath: '/tmp/master.mp4',
							title: 'Archive Track',
							allocations: [{ creatorEmail: 'a@example.com', percentage: 100, role: 'primary' }]
						};
			expect(action!.schema.safeParse({ ...baseArgs, originAttribution: validOrigin }).success).toBe(true);
			expect(
				action!.schema.safeParse({
					...baseArgs,
					originAttribution: { ...validOrigin, licenseCode: 'CC-BY-SA-3.0-IGO' }
				}).success
			).toBe(false);
		}
	});

	it('rejects invalid originAttribution on POST /api/publish/cubi for ocme_upload_publish and bulk_port_execute', async () => {
		const postCubi = (payload: Record<string, unknown>) =>
			cubiPublishPost({
				request: new Request('http://127.0.0.1:5185/api/publish/cubi', {
					method: 'POST',
					headers: {
						host: '127.0.0.1:5185',
						origin: 'http://127.0.0.1:5185',
						[OPERATOR_NONCE_HEADER]: getOperatorNonce(),
						'content-type': 'application/json'
					},
					body: JSON.stringify(payload)
				})
			} as Parameters<typeof cubiPublishPost>[0]);

		const badOrigin = { ...makeValidOrigin(), licenseCode: 'CC-BY-NC-4.0' };

		const uploadRes = await postCubi({
			action: 'ocme_upload_publish',
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: '/tmp/nonexistent.mp4',
			title: 'Blocked',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, role: 'primary' }],
			originAttribution: badOrigin
		});
		expect(uploadRes.status).toBe(400);
		const uploadBody = (await uploadRes.json()) as { ok: boolean; error: string };
		expect(uploadBody.ok).toBe(false);
		expect(uploadBody.error).toContain('licenseCode');

		const bulkRes = await postCubi({
			action: 'bulk_port_execute',
			siteUrl: DEFAULT_CUBI_SITE_URL,
			folderPath: '/tmp/nonexistent-folder',
			allocations: [{ creatorEmail: 'a@example.com', percentage: 100, role: 'primary' }],
			originAttribution: badOrigin
		});
		expect(bulkRes.status).toBe(400);
		const bulkBody = (await bulkRes.json()) as { ok: boolean; error: string };
		expect(bulkBody.ok).toBe(false);
		expect(bulkBody.error).toContain('licenseCode');
	});

	it('auto-loads valid sibling .origin.json sidecar in uploadAndPublishToOcme and blocks invalid sidecars before upload', async () => {
		const root = makeTempDir('ocs-auto-sidecar-');
		process.env.OPEN_CREATOR_MEDIA_ROOT = root;

		const badFile = join(root, 'bad-sidecar.mp4');
		writeFileSync(badFile, Buffer.from('mock-bad-video'));
		writeFileSync(
			join(root, 'bad-sidecar.mp4.origin.json'),
			JSON.stringify({ ...makeValidOrigin(), originUrl: 'https://127.0.0.1/private' })
		);

		const uncalledFetch = vi.fn();
		const blocked = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: badFile,
			title: 'Blocked Auto Sidecar',
			allocations: [{ creatorEmail: 'custodian@example.com', percentage: 100, role: 'primary' }],
			attachRenditions: false,
			token: 'test-jwt',
			fetchImpl: uncalledFetch as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(blocked.ok).toBe(false);
		expect(blocked.error).toContain('invalid_origin_sidecar:');
		expect(uncalledFetch).not.toHaveBeenCalled();

		const goodFile = join(root, 'good-sidecar.mp4');
		writeFileSync(goodFile, Buffer.from('mock-good-video'));
		writeFileSync(
			join(root, 'good-sidecar.origin.json'),
			JSON.stringify(makeValidOrigin({ licenseCode: 'PDM-1.0', archiveIdentifier: 'AUTO-PDM-1' }))
		);

		let recordedRawMetadata: Record<string, unknown> | undefined;
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith('/api/upload/check-duplicate')) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							isDuplicate: true,
							isPartialUpload: false,
							existingContentDid: 'did:webvh:ocmeregistry.com:content:auto-sidecar-1'
						}
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/mcp')) {
				const rpc = JSON.parse(String(init?.body)) as {
					params?: { name?: string; arguments?: { rawMetadata?: Record<string, unknown> } };
				};
				if (rpc.params?.name === 'cubi_record_media_provenance') {
					recordedRawMetadata = rpc.params.arguments?.rawMetadata;
				}
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ error: `unexpected ${url}` }), { status: 500 });
		});

		const okRes = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			localFilePath: goodFile,
			title: 'Auto Sidecar Master',
			allocations: [{ creatorEmail: 'custodian@example.com', percentage: 100, role: 'primary' }],
			attachRenditions: false,
			token: 'test-jwt',
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(okRes.ok).toBe(true);
		expect(okRes.originAttribution?.licenseCode).toBe('PDM-1.0');
		expect(okRes.originAttributionRecorded).toBe(true);
		expect(recordedRawMetadata?.originAttribution).toMatchObject({
			licenseCode: 'PDM-1.0',
			archiveIdentifier: 'AUTO-PDM-1'
		});
	});

	it('fails closed when bulkPortLocalFilesToOcme receives both files and unsafe/nonexistent folderPath, and validates originAttribution in recordCubiMediaProvenance', async () => {
		const root = makeTempDir('ocs-bulk-both-');
		const outsideDir = makeTempDir('ocs-bulk-both-out-');
		process.env.OPEN_CREATOR_MEDIA_ROOT = root;

		const track = join(root, 'track.mp3');
		writeFileSync(track, Buffer.from('mock-mp3'));
		const outsideSidecar = join(outsideDir, 'escape.origin.json');
		writeFileSync(outsideSidecar, JSON.stringify(makeValidOrigin()));
		symlinkSync(outsideSidecar, join(root, 'track.mp3.origin.json'));

		const uncalledFetch = vi.fn();
		const rootBypassAttempt = await bulkPortLocalFilesToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			files: [{ localPath: track }],
			folderPath: '/',
			allocations: [{ creatorEmail: 'custodian@example.com', percentage: 100, role: 'primary' }],
			token: 'test-jwt',
			fetchImpl: uncalledFetch as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(rootBypassAttempt.ok).toBe(false);
		expect(rootBypassAttempt.error).toBe('bulk_port_path_outside_allowed_roots');
		expect(uncalledFetch).not.toHaveBeenCalled();

		const missingFolderAttempt = await bulkPortLocalFilesToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			files: [{ localPath: track }],
			folderPath: join(root, 'does-not-exist'),
			allocations: [{ creatorEmail: 'custodian@example.com', percentage: 100, role: 'primary' }],
			token: 'test-jwt',
			fetchImpl: uncalledFetch as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(missingFolderAttempt.ok).toBe(false);
		expect(missingFolderAttempt.error).toBe('folder_not_found');
		expect(uncalledFetch).not.toHaveBeenCalled();

		const invalidProv = await recordCubiMediaProvenance(
			DEFAULT_CUBI_SITE_URL,
			{
				contentDid: 'did:webvh:ocmeregistry.com:content:1',
				fileHash: 'a'.repeat(64),
				originAttribution: { ...makeValidOrigin(), licenseCode: 'CC-BY-NC-4.0' as 'CC-BY-4.0' }
			},
			{ token: 'test-jwt', fetchImpl: uncalledFetch as unknown as typeof fetch }
		);
		expect(invalidProv.ok).toBe(false);
		expect(invalidProv.status).toBe(400);
		expect(invalidProv.error).toContain('invalid_origin_attribution:');
		expect(uncalledFetch).not.toHaveBeenCalled();
	});
});

describe('C2PA Dual-Binding Claim Origin Attribution', () => {
	it('preserves byte-exact determinism when originAttribution is omitted and embeds dc/ocme/ingredient fields when present', () => {
		const bytes = new TextEncoder().encode('c2pa-origin-test-payload');
		const baseA = buildC2paDualBindingClaim({
			title: 'Apollo 11 Launch',
			format: 'video/mp4',
			assetBytes: bytes,
			ocmeContentId: 'ocme_cnt_origin_1',
			createdAt: '2026-12-13T00:00:00.000Z'
		});
		const baseB = buildC2paDualBindingClaim({
			title: 'Apollo 11 Launch',
			format: 'video/mp4',
			assetBytes: bytes,
			ocmeContentId: 'ocme_cnt_origin_1',
			createdAt: '2026-12-13T00:00:00.000Z',
			originAttribution: null
		});
		expect(baseA.assertions).toHaveLength(2);
		expect(baseA.claimSha256).toBe(baseB.claimSha256);
		expect(baseA.claimCborHex).toBe(baseB.claimCborHex);

		const origin = makeValidOrigin();
		const attributed = buildC2paDualBindingClaim({
			title: 'Apollo 11 Launch',
			format: 'video/mp4',
			assetBytes: bytes,
			ocmeContentId: 'ocme_cnt_origin_1',
			createdAt: '2026-12-13T00:00:00.000Z',
			originAttribution: origin
		});

		expect(attributed.assertions).toHaveLength(3);
		expect(attributed.assertions[2].label).toBe('c2pa.ingredient');
		expect(attributed.claim['dc:source']).toBe(origin.originUrl);
		expect(attributed.claim['dc:creator']).toBe(origin.originAgencyOrAuthor);
		expect(attributed.claim['dc:rights']).toBe(`${origin.licenseCode} (${origin.licenseUrl})`);
		expect(attributed.claim['ocme:originAttribution']).toMatchObject({
			originSource: origin.originSource,
			licenseCode: 'US-GOV-PD',
			custodianRole: 'archivist_custodian'
		});
		expect(attributed.claimSha256).not.toBe(baseA.claimSha256);
	});
});

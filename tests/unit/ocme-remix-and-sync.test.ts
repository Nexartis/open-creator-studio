// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateHamiltonBasisPoints, TOTAL_BASIS_POINTS } from '@open-creator-studio/platform-ports';
import { createIsolatedStudioStore, resetStudioStoreSingleton } from '../../src/lib/server/studio-store';
import {
	bindReleaseToCubiCollection,
	bulkPortLocalFilesToOcme,
	callCubiMcpTool,
	planAndCommitBulkIngest,
	pollOrVerifySentinelSession,
	proposeShowrunnerPublish,
	publishContentToOcmeShowrunnerTarget,
	recordCubiMediaProvenance,
	refreshSentinelToken,
	resolveCubiBearerToken,
	scanLocalFolderForBulkPort,
	setOcmeRemixLicense,
	startSentinelLogin,
	syncCubiManifest,
	uploadAndPublishToOcme
} from '../../src/lib/server/creator-cubi-client';
import {
	importOcmeRemixAsset,
	searchOcmeRemixCatalog,
	validateRemixMediaUrl,
	type OcmeRemixCatalogItem
} from '../../src/lib/server/ocme-remix-catalog';
import { STUDIO_MCP_TOOL_NAMES } from '../../mcp/server';

// Protocol fixtures use opaque byte buffers. Real probe and decode cases live in verified-upload.test.ts.
vi.mock('$lib/server/upload-measurement', async (original) => ({
	...await original<typeof import('$lib/server/upload-measurement')>(),
	probeMediaMetadata: () => ({ durationSeconds: 12, width: 320, height: 240 })
}));

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, val: string | undefined) {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (val === undefined) delete process.env[key];
	else process.env[key] = val;
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	resetStudioStoreSingleton();
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
		delete savedEnv[k];
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeMockCatalogItem(overrides?: Partial<OcmeRemixCatalogItem>): OcmeRemixCatalogItem {
	return {
		contentDid: 'did:webvh:ocmeregistry.com:content:remix-track-1',
		fileHash: 'a'.repeat(64),
		shortCode: 'rmx1',
		title: 'Midnight Analog Bassline',
		description: '122 BPM stereo analog sub stem cleared for remixing',
		genre: 'Deep House',
		keywords: ['house', 'bass', 'stem'],
		mediaType: 'audio',
		durationSeconds: 32,
		shareScale: 10000,
		c2paStatus: 'verified',
		creator: {
			name: 'Nova Synth',
			email: 'nova@example.com',
			did: 'did:webvh:ocmeregistry.com:creator:nova'
		},
		sourceSite: {
			slug: 'nova',
			title: 'Nova Studio',
			origin: 'https://nova.cubicube.test',
			showcaseUrl: 'https://nova.cubicube.test/work/rmx1'
		},
		audioMetadata: { bpm: 122, musicalKey: 'Am' },
		media: {
			fileName: 'midnight-bass.m4a',
			mimeType: 'audio/mp4',
			fileSize: 64,
			sha256: 'a'.repeat(64),
			streamUrl: 'https://nova.cubicube.test/media/midnight-bass.m4a',
			downloadUrl: 'https://nova.cubicube.test/media/midnight-bass.m4a',
			peaksUrl: 'https://nova.cubicube.test/media/midnight-bass.peaks.json',
			posterUrl: null,
			hasArchivalMaster: true,
			trustedMediaAccessPath: '/api/media/rmx1'
		},
		licenseRule: {
			contentDid: 'did:webvh:ocmeregistry.com:content:remix-track-1',
			policyVersion: 'ocme-license-v1',
			governanceFramework: 'ocme-revenue-splits-v1',
			remixEnabled: true,
			allowDjSetDerivative: true,
			allowMusicVideoSync: true,
			allowOcmeBroadcast: true,
			allowLosslessDownload: true,
			allowAiTraining: false,
			revShareMode: 'pro_rata_audible',
			minAudioPoolBps: 3000,
			minVisualPoolBps: 2000,
			territoryScope: 'global',
			attributionRequired: true,
			attributionTemplate: 'Contains "Midnight Analog Bassline" by Nova Synth',
			licenseRuleId: 'lic-rule-nova-01',
			consentReceiptSha256: 'b'.repeat(64)
		},
		...overrides
	};
}

describe('Phase 3.3 & 4.2 — SQLite schema, Creator Cubi v2 sync, Federated OCME Remix Catalog & MCP parity', () => {
	it('creates WAL SQLite tables (attribution_grants, published_releases, ocme_catalog_sites) and runs full CRUD cleanly', () => {
		const dir = makeTempDir('ocs-db-');
		const store = createIsolatedStudioStore(join(dir, 'studio.db'));

		// 1. Catalog Sites CRUD
		const siteA = store.upsertCatalogSite({
			origin: 'https://alpha.cubicube.test/',
			label: 'Alpha Cubi',
			enabled: true
		});
		expect(siteA.origin).toBe('https://alpha.cubicube.test');
		expect(store.listCatalogSites()).toHaveLength(1);

		const disabled = store.setCatalogSiteEnabled(siteA.id, false);
		expect(disabled?.enabled).toBe(false);
		expect(store.listCatalogSites({ enabledOnly: true })).toHaveLength(0);

		store.setCatalogSiteEnabled(siteA.origin, true);
		expect(store.listCatalogSites({ enabledOnly: true })).toHaveLength(1);
		expect(store.removeCatalogSite(siteA.id)).toBe(true);
		expect(store.listCatalogSites()).toHaveLength(0);

		// 2. Attribution Grants CRUD
		const grant = store.saveAttributionGrant({
			id: 'grant-1',
			projectId: 'proj-creator-launch',
			assetId: 'asset-rmx-1',
			contentDid: 'did:webvh:ocmeregistry.com:content:1',
			sourceSiteOrigin: 'https://alpha.cubicube.test',
			sourceSiteTitle: 'Alpha Cubi',
			creatorName: 'Nova Synth',
			creatorEmail: 'nova@example.com',
			creatorDid: 'did:webvh:ocmeregistry.com:creator:nova',
			licenseRuleId: 'lic-1',
			policyVersion: 'ocme-license-v1',
			consentReceiptSha256: 'c'.repeat(64),
			revShareMode: 'pro_rata_audible',
			minAudioPoolBps: 5000,
			minVisualPoolBps: 2500,
			allowDjSetDerivative: true,
			allowMusicVideoSync: true,
			allowOcmeBroadcast: true,
			allowAiTraining: false,
			attributionText: 'Sampled Nova Synth',
			upstreamSplits: [{ creatorEmail: 'nova@example.com', bps: 5000 }],
			importedSha256: 'd'.repeat(64),
			createdAt: new Date().toISOString()
		});
		expect(grant.assetId).toBe('asset-rmx-1');
		expect(store.listAttributionGrants('proj-creator-launch')).toHaveLength(1);

		// 3. Published Releases CRUD
		const rel = store.savePublishedRelease({
			id: 'rel-1',
			projectId: 'proj-creator-launch',
			renderReceiptId: 'rcpt-1',
			contentDid: 'did:webvh:ocmeregistry.com:content:release-1',
			splitSheetDid: 'did:webvh:ocmeregistry.com:splitsheet:release-1',
			cubiSiteUrl: 'https://creatorcubi.link',
			collectionSlug: 'launch-mix',
			title: 'Launch Track',
			mediaType: 'video',
			remixEnabled: false,
			publishedShowrunnerSites: [],
			provenanceManifestSha256: 'e'.repeat(64)
		});
		expect(rel.contentDid).toBe('did:webvh:ocmeregistry.com:content:release-1');

		const updated = store.updatePublishedReleaseShowrunners(
			rel.contentDid,
			['did:webvh:ocmeregistry.com:showrunner:aimvc:site:main'],
			{ remixEnabled: true }
		);
		expect(updated?.remixEnabled).toBe(true);
		expect(updated?.publishedShowrunnerSites).toEqual([
			'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main'
		]);
		expect(store.listPublishedReleases('proj-creator-launch')).toHaveLength(1);
	});

	it('resolves cubi-bridge session.json and completes Sentinel passwordless login + 401 refresh retry', async () => {
		const xdgDir = makeTempDir('ocs-xdg-');
		const bridgeDir = join(xdgDir, 'nexartis-cubi-bridge');
		mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
		writeFileSync(
			join(bridgeDir, 'session.json'),
			JSON.stringify({
				accessToken: 'bridge-jwt-token-1234567890abcdef',
				refreshToken: 'bridge-refresh-token-1234567890',
				email: 'creator@example.com'
			}),
			{ mode: 0o600 }
		);
		setEnv('XDG_CONFIG_HOME', xdgDir);
		setEnv('CUBI_BEARER_TOKEN', undefined);
		setEnv('CUBI_REFRESH_TOKEN', 'bridge-refresh-token-1234567890');

		const resolved = resolveCubiBearerToken('https://creatorcubi.link');
		// If local machine has a keyring entry, source may be keyring; verify session.json fallback when env/bridge used
		expect(resolved.status.configured).toBe(true);
		expect(resolved.status.hasRefreshToken).toBe(true);

		// In-app Sentinel start-login + poll -> claim
		const authFetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/api/auth/start-login')) {
				return new Response(
					JSON.stringify({ success: true, message: 'Magic link sent' }),
					{
						status: 200,
						headers: {
							'set-cookie': 'login_transaction_id=tx_123; Path=/; HttpOnly'
						}
					}
				);
			}
			if (url.endsWith('/api/auth/poll')) {
				return new Response(JSON.stringify({ status: 'verified', verified: true }), { status: 200 });
			}
			if (url.endsWith('/api/auth/claim')) {
				return new Response(
					JSON.stringify({
						success: true,
						access_token: 'claimed-sentinel-jwt-0123456789abcdef',
						refresh_token: 'claimed-refresh-token-0123456789'
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/auth/refresh')) {
				return new Response(
					JSON.stringify({
						success: true,
						access_token: 'rotated-sentinel-jwt-0123456789abcdef',
						refresh_token: 'rotated-refresh-token-0123456789'
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
		});

		const started = await startSentinelLogin('https://creatorcubi.test', 'creator@example.com', {
			fetchImpl: authFetch as unknown as typeof fetch
		});
		expect(started.ok).toBe(true);
		expect(started.loginSessionId).toBeTruthy();

		const verified = await pollOrVerifySentinelSession('https://creatorcubi.test', {
			loginSessionId: started.loginSessionId,
			clientToken: 'cli_tok_1',
			persistToKeyring: false,
			fetchImpl: authFetch as unknown as typeof fetch
		});
		expect(verified.ok).toBe(true);
		expect(verified.authenticated).toBe(true);
		expect(verified.hasRefreshToken).toBe(true);

		const refreshed = await refreshSentinelToken('https://creatorcubi.test', {
			refreshToken: 'claimed-refresh-token-0123456789',
			persistToKeyring: false,
			fetchImpl: authFetch as unknown as typeof fetch
		});
		expect(refreshed.ok).toBe(true);
		expect(refreshed.token).toBe('rotated-sentinel-jwt-0123456789abcdef');

		// Verify 401/403 retry inside callCubiMcpTool when a refresh token is configured
		let mcpAttempts = 0;
		const retryFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/api/mcp')) {
				mcpAttempts += 1;
				const authHdr = (init?.headers as Record<string, string> | undefined)?.authorization;
				if (mcpAttempts === 1) {
					return new Response(JSON.stringify({ error: 'token_expired' }), { status: 401 });
				}
				expect(authHdr).toBe('Bearer rotated-jwt-after-401-retry-012345');
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: { content: [{ type: 'text', text: JSON.stringify({ collections: [] }) }] }
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/auth/refresh')) {
				return new Response(
					JSON.stringify({
						success: true,
						access_token: 'rotated-jwt-after-401-retry-012345'
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
		});

		const retried = await callCubiMcpTool(
			'https://creatorcubi.test',
			'cubi_list_collections',
			{},
			{
				token: 'expired-jwt-token-0123456789',
				fetchImpl: retryFetch as unknown as typeof fetch
			}
		);
		expect(retried.ok).toBe(true);
		expect(retried.tokenRefreshed).toBe(true);
		expect(mcpAttempts).toBe(2);
	});

	it('performs federated parallel search with contentDid dedup, relative URL resolution, and SSRF rejection', async () => {
		const dir = makeTempDir('ocs-fed-');
		const store = createIsolatedStudioStore(join(dir, 'studio.db'));
		store.upsertCatalogSite({ origin: 'https://site-a.cubicube.test', label: 'Site A', enabled: true });
		store.upsertCatalogSite({ origin: 'https://site-b.cubicube.test', label: 'Site B', enabled: true });
		store.upsertCatalogSite({ origin: 'https://offline.cubicube.test', label: 'Offline', enabled: true });

		const requestedUrls: string[] = [];
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input.toString();
			requestedUrls.push(url);
			if (url.startsWith('https://site-a.cubicube.test/api/remix-catalog')) {
				return new Response(
					JSON.stringify({
						schema: 'ocme-remix-catalog-v1',
						site: { title: 'Site A Studio', origin: 'https://site-a.cubicube.test' },
						items: [
							{
								contentDid: 'did:webvh:ocmeregistry.com:content:shared-1',
								title: 'Shared Track',
								mediaType: 'audio',
								creator: { name: 'Alice', email: 'alice@example.com' },
								sourceSite: { origin: 'https://site-a.cubicube.test', showcaseUrl: '/work/shared-1' },
								media: {
									streamUrl: '/media/shared-1.m4a',
									downloadUrl: '/media/shared-1.flac'
								},
								licenseRule: {
									licenseRuleId: 'lic-a1',
									revShareMode: 'pro_rata_audible',
									minAudioPoolBps: 5000
								}
							}
						]
					}),
					{ status: 200 }
				);
			}
			if (url.startsWith('https://site-b.cubicube.test/api/remix-catalog')) {
				return new Response(
					JSON.stringify({
						schema: 'ocme-remix-catalog-v1',
						site: { title: 'Site B Visuals', origin: 'https://site-b.cubicube.test' },
						items: [
							// Duplicate contentDid should be deduplicated
							{
								contentDid: 'did:webvh:ocmeregistry.com:content:shared-1',
								title: 'Shared Track Duplicate',
								mediaType: 'audio',
								creator: { name: 'Alice', email: 'alice@example.com' },
								media: { streamUrl: '/dup.m4a' }
							},
							{
								contentDid: 'did:webvh:ocmeregistry.com:content:vid-2',
								title: 'Neon Stage Loop',
								mediaType: 'video',
								creator: { name: 'Bob', email: 'bob@example.com' },
								media: { streamUrl: '/media/neon.mp4', downloadUrl: '/media/neon.mp4' },
								licenseRule: {
									licenseRuleId: 'lic-b2',
									revShareMode: 'fixed_pool_bps',
									minVisualPoolBps: 2500
								}
							}
						]
					}),
					{ status: 200 }
				);
			}
			throw new Error('ECONNREFUSED');
		});

		const res = await searchOcmeRemixCatalog({
			query: 'neon',
			sites: [
				'https://site-a.cubicube.test',
				'https://site-b.cubicube.test',
				'https://offline.cubicube.test',
				'http://169.254.169.254/latest/meta-data',
				'https://192.168.1.50',
				'http://plaintext.public.example'
			],
			store,
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(res.ok).toBe(true);
		expect(res.succeededSites).toEqual(['https://site-a.cubicube.test', 'https://site-b.cubicube.test']);
		expect(res.failedSites).toHaveLength(4);
		expect(res.totalItems).toBe(2);
		// Relative URLs resolved against sourceSite.origin
		expect(res.items[0].media.streamUrl).toBe('https://site-a.cubicube.test/media/shared-1.m4a');
		expect(res.items[0].media.downloadUrl).toBe('https://site-a.cubicube.test/media/shared-1.flac');
		expect(res.items[0].sourceSite.showcaseUrl).toBe('https://site-a.cubicube.test/work/shared-1');
		expect(res.items[1].contentDid).toBe('did:webvh:ocmeregistry.com:content:vid-2');
		// SSRF targets NEVER fetched
		expect(requestedUrls.some((u) => u.includes('169.254.169.254') || u.includes('192.168.1.50') || u.includes('plaintext.public.example'))).toBe(false);

		// Direct SSRF validator checks
		expect(() => validateRemixMediaUrl('http://169.254.169.254/latest')).toThrow();
		expect(() => validateRemixMediaUrl('https://10.0.0.1/secret.mp4')).toThrow();
		expect(() => validateRemixMediaUrl('file:///etc/passwd')).toThrow();
		expect(validateRemixMediaUrl('http://127.0.0.1:5173/media/demo.m4a')).toBe('http://127.0.0.1:5173/media/demo.m4a');
	});

	it('imports cleared OCME asset, saves attribution_grants, merges 10,000-bps splits, inserts timeline clip, and attaches derivations on publish', async () => {
		const root = makeTempDir('ocs-import-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', root);
		const store = createIsolatedStudioStore(join(root, 'studio.db'));

		// 1. SSRF / redirect rejection on import
		const badItem = makeMockCatalogItem({
			media: {
				...makeMockCatalogItem().media,
				downloadUrl: 'http://169.254.169.254/latest/meta-data'
			}
		});
		const ssrfRes = await importOcmeRemixAsset({
			projectId: 'proj-creator-launch',
			item: badItem,
			store
		});
		expect(ssrfRes.ok).toBe(false);
		expect(ssrfRes.error).toContain('unsafe_remix_media_url');

		// 2. Valid cleared import + timeline insert + Hamilton split merge
		const item = makeMockCatalogItem();
		const downloadFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			expect(init?.redirect).toBe('error');
			return new Response(Buffer.from('mock-cleared-audio-bytes-ocme-remix'), { status: 200 });
		});

		const imported = await importOcmeRemixAsset({
			projectId: 'proj-creator-launch',
			item,
			addToTimeline: true,
			targetBus: 'music',
			store,
			fetchImpl: downloadFetch as unknown as typeof fetch
		});

		expect(imported.ok).toBe(true);
		expect(imported.asset?.engine).toBe('ocme-remix');
		expect(imported.asset?.outputPath).toContain(join('assets', 'ocme-remix'));
		expect(existsSync(imported.asset!.outputPath)).toBe(true);
		expect(imported.grant?.contentDid).toBe(item.contentDid);
		expect(imported.grant?.licenseRuleId).toBe('lic-rule-nova-01');
		expect(imported.splitsMerged).toBe(true);

		// Verify 10,000-bps Hamilton invariant after upstream merge
		const updatedProject = store.getProject('proj-creator-launch')!;
		const upstreamRow = updatedProject.splits.find((s) => s.email === 'nova@example.com');
		expect(upstreamRow).toBeTruthy();
		expect(upstreamRow?.did).toBe('did:webvh:ocmeregistry.com:creator:nova');
		const allocated = allocateHamiltonBasisPoints(
			updatedProject.splits.map((s) => ({ id: s.id, weight: s.weight }))
		);
		expect(allocated.reduce((sum, a) => sum + a.basisPoints, 0)).toBe(TOTAL_BASIS_POINTS);

		// Verify timeline clip appended
		const tl = store.getTimeline('proj-creator-launch');
		expect(tl.audioClips).toHaveLength(1);
		expect(tl.audioClips[0].sourcePath).toBe(imported.asset!.outputPath);
		expect(tl.audioClips[0].bus).toBe('music');

		// 3. Publish a master for this project -> auto-pulls derivations[] & attributionSegments[], sets remix license, binds collection, syncs manifest, saves published_releases
		const masterPath = join(root, 'final-remix-master.mp4');
		writeFileSync(masterPath, Buffer.from('mock-remix-master-mp4-bytes'));
		let capturedPublishPayload: Record<string, unknown> | null = null;
		const mcpCalls: string[] = [];
		let manifestSyncedHit = false;

		const publishFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/api/upload/check-duplicate')) {
				return new Response(JSON.stringify({ success: true, data: { isDuplicate: false } }), { status: 200 });
			}
			if (url.endsWith('/api/upload/init')) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							uploadId: 'up_remix_1',
							storageKey: 'content/final-remix-master.mp4',
							chunkSize: 1024,
							totalChunks: 1,
							presignedUrls: ['https://r2.test/chunk-1']
						}
					}),
					{ status: 200 }
				);
			}
			if (url === 'https://r2.test/chunk-1') {
				return new Response(null, { status: 200, headers: { ETag: '"etag-1"' } });
			}
			if (url.endsWith('/api/upload/finalize')) {
				return new Response(
					JSON.stringify({ success: true, data: { draftId: 'draft:rmx-master' } }),
					{ status: 200 }
				);
			}
			if (url.includes('/api/content/') && url.endsWith('/publish')) {
				capturedPublishPayload = JSON.parse(String(init?.body)) as Record<string, unknown>;
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							contentDid: 'did:webvh:ocmeregistry.com:content:derivative-99',
							splitSheetDid: 'did:webvh:ocmeregistry.com:splitsheet:derivative-99'
						}
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/mcp')) {
				const rpc = JSON.parse(String(init?.body)) as { params?: { name?: string } };
				const name = rpc.params?.name ?? '';
				mcpCalls.push(name);
				if (name === 'cubi_list_collections') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: { content: [{ type: 'text', text: JSON.stringify({ data: { collections: [] } }) }] }
						}),
						{ status: 200 }
					);
				}
				if (name === 'cubi_upsert_collection') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: { content: [{ type: 'text', text: JSON.stringify({ data: { id: 'col_99', slug: 'remixes' } }) }] }
						}),
						{ status: 200 }
					);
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
				manifestSyncedHit = true;
				return new Response(JSON.stringify({ ok: true, synced: 1 }), { status: 200 });
			}
			return new Response(JSON.stringify({ error: `unexpected:${url}` }), { status: 500 });
		});

		const pub = await uploadAndPublishToOcme({
			siteUrl: 'https://creatorcubi.link',
			projectId: 'proj-creator-launch',
			localFilePath: masterPath,
			title: 'Derivative Remix Video',
			collectionSlug: 'remixes',
			remixLicense: { remixEnabled: true, revShareMode: 'pro_rata_audible', minAudioPoolBps: 5000 },
			allocations: [
				{ creatorEmail: 'lead@example.com', percentage: 70, basisPoints: 7000, role: 'primary' },
				{ creatorEmail: 'nova@example.com', percentage: 30, basisPoints: 3000, role: 'collaborator' }
			],
			attachRenditions: false,
			store,
			token: 'test-jwt-1234567890abcdef',
			fetchImpl: publishFetch as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(pub.ok).toBe(true);
		expect(pub.derivationsCount).toBe(1);
		expect(pub.attributionSegmentsCount).toBe(1);
		expect(pub.remixLicenseApplied).toBe(true);
		expect(pub.collectionBound).toBe(true);
		expect(pub.manifestSynced).toBe(true);
		expect(manifestSyncedHit).toBe(true);
		expect(mcpCalls).toEqual([
			'cubi_set_content_visibility',
			'cubi_set_remix_license',
			'cubi_list_collections',
			'cubi_upsert_collection',
			'cubi_reorder_collection_items'
		]);
		expect(capturedPublishPayload).toMatchObject({
			derivations: [
				expect.objectContaining({
					sourceContentDid: item.contentDid,
					derivationType: 'dj_set_mix',
					licenseRuleId: 'lic-rule-nova-01',
					totalAudibleMs: 32000
				})
			],
			attributionSegments: [
				expect.objectContaining({
					sourceContentDid: item.contentDid,
					derivationType: 'dj_set_mix',
					derivedStartMs: 0,
					derivedEndMs: 32000,
					channelLayer: 'A1',
					detectionMethod: 'daw_edl'
				})
			]
		});
		const savedReleases = store.listPublishedReleases('proj-creator-launch');
		expect(savedReleases).toHaveLength(1);
		expect(savedReleases[0].contentDid).toBe('did:webvh:ocmeregistry.com:content:derivative-99');
		expect(savedReleases[0].collectionSlug).toBe('remixes');
		expect(savedReleases[0].remixEnabled).toBe(true);
	});

	it('supports 2-Phase Showrunner HITL Proposal vs Direct Publish Target and deep Cubi MCP tools', async () => {
		const badProposal = await proposeShowrunnerPublish(
			'https://creatorcubi.link',
			{ contentDid: 'did:webvh:ocmeregistry.com:content:1', siteDid: 'not-a-did' },
			{ token: 'test-jwt' }
		);
		expect(badProposal.ok).toBe(false);
		expect(badProposal.status).toBe(400);

		const calledTools: string[] = [];
		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/api/mcp')) {
				const rpc = JSON.parse(String(init?.body)) as { params?: { name?: string } };
				const name = rpc.params?.name ?? '';
				calledTools.push(name);
				if (name === 'cubi_propose_publish_to_showrunner') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: {
								content: [
									{
										type: 'text',
										text: JSON.stringify({
											mode: 'proposal_created',
											proposalId: 'prop_sr_42',
											approvalPath: '/workspace/proposals/prop_sr_42',
											approvalUrl: 'https://creatorcubi.link/workspace/proposals/prop_sr_42',
											pollTool: 'cubi_get_proposal_status'
										})
									}
								]
							}
						}),
						{ status: 200 }
					);
				}
				if (name === 'cubi_plan_bulk_ingest') {
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: { content: [{ type: 'text', text: JSON.stringify({ data: { jobId: 'job_bulk_1' } }) }] }
						}),
						{ status: 200 }
					);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: { content: [{ type: 'text', text: JSON.stringify({ data: { id: 'col_1', ok: true } }) }] }
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/content/sync')) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url.includes('/publish-target')) {
				return Response.json({
					success: true,
					data: {
						status: 'published',
						published_sites: ['did:webvh:ocmeregistry.com:showrunner:aimvc:site:main']
					}
				});
			}
			return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
		});

		const proposal = await proposeShowrunnerPublish(
			'https://creatorcubi.link',
			{
				contentDid: 'did:webvh:ocmeregistry.com:content:1',
				siteDid: 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main',
				showrunnerLabel: 'AIMVC'
			},
			{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
		);
		expect(proposal.ok).toBe(true);
		expect(proposal.proposalId).toBe('prop_sr_42');
		expect(proposal.approvalUrl).toBe('https://creatorcubi.link/workspace/proposals/prop_sr_42');

		const direct = await publishContentToOcmeShowrunnerTarget({
			siteUrl: 'https://creatorcubi.link',
			contentDid: 'did:webvh:ocmeregistry.com:content:1',
			siteDid: 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main',
			action: 'publish',
			token: 'test-jwt',
			fetchImpl: fetchMock as unknown as typeof fetch
		});
		expect(direct.ok).toBe(true);

		const rl = await setOcmeRemixLicense(
			'https://creatorcubi.link',
			{ contentDid: 'did:webvh:ocmeregistry.com:content:1', remixEnabled: true },
			{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
		);
		expect(rl.ok).toBe(true);

		const prov = await recordCubiMediaProvenance(
			'https://creatorcubi.link',
			{ contentDid: 'did:webvh:ocmeregistry.com:content:1', fileHash: 'f'.repeat(64), c2paPresent: true },
			{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
		);
		expect(prov.ok).toBe(true);

		const bulk = await planAndCommitBulkIngest(
			'https://creatorcubi.link',
			{
				collectionSlug: 'album-1',
				items: [
					{
						localRef: 't1',
						title: 'Track 1',
						fileName: '01-track.flac',
						fileSizeBytes: 1024,
						fileHash: 'a'.repeat(64),
						contentDid: 'did:webvh:ocmeregistry.com:content:t1'
					}
				]
			},
			{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
		);
		expect(bulk.ok).toBe(true);
		expect(bulk.jobId).toBe('job_bulk_1');
		expect(bulk.committed).toHaveLength(1);

		const bind = await bindReleaseToCubiCollection(
			'https://creatorcubi.link',
			'launch-set',
			'did:webvh:ocmeregistry.com:content:1',
			{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
		);
		expect(bind.ok).toBe(true);

		const sync = await syncCubiManifest('https://creatorcubi.link', {
			token: 'test-jwt',
			fetchImpl: fetchMock as unknown as typeof fetch
		});
		expect(sync.ok).toBe(true);
		expect(calledTools).toContain('cubi_propose_publish_to_showrunner');
		expect(calledTools).toContain('cubi_set_remix_license');
		expect(calledTools).toContain('cubi_record_media_provenance');
		expect(calledTools).toContain('cubi_plan_bulk_ingest');
		expect(calledTools).toContain('cubi_commit_bulk_ingest_item');
	});

	it('scans confined folders for Desktop Bulk Catalog Porter, blocks system directories, and batch-ports files', async () => {
		const root = makeTempDir('ocs-bulk-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', root);
		const albumDir = join(root, 'My-EP');
		mkdirSync(albumDir, { recursive: true });
		writeFileSync(join(albumDir, '01_Sunrise_Groove.mp3'), Buffer.from('mock-mp3-data-01'));
		writeFileSync(join(albumDir, '02_Velvet_Visual.mp4'), Buffer.from('mock-mp4-data-02'));
		writeFileSync(join(albumDir, 'readme.txt'), 'ignore me');

		// Refuse system directory (/etc on POSIX, %SystemRoot% on Windows)
		const systemDir = process.platform === 'win32' ? process.env.SystemRoot || 'C:\\Windows' : '/etc';
		const refused = scanLocalFolderForBulkPort(systemDir);
		expect(refused.ok).toBe(false);
		expect(refused.error).toBe('bulk_port_path_outside_allowed_roots');

		// Scan allowed album folder
		const scan = scanLocalFolderForBulkPort(albumDir);
		expect(scan.ok).toBe(true);
		expect(scan.files).toHaveLength(2);
		expect(scan.skippedCount).toBe(1);
		expect(scan.files[0].title).toBe('Sunrise Groove');
		expect(scan.files[0].mediaType).toBe('audio');
		expect(scan.files[1].title).toBe('Velvet Visual');
		expect(scan.files[1].mediaType).toBe('video');

		// Execute bulk port batch
		const store = createIsolatedStudioStore(join(root, 'studio.db'));
		let dupSeq = 0;
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input.toString();
			if (url.endsWith('/api/upload/check-duplicate')) {
				dupSeq += 1;
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							isDuplicate: true,
							isPartialUpload: false,
							existingContentDid: `did:webvh:ocmeregistry.com:content:bulk-${dupSeq}`
						}
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/mcp')) {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: { content: [{ type: 'text', text: JSON.stringify({ data: { id: 'col_ep', ok: true } }) }] }
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/content/sync')) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ error: `unexpected:${url}` }), { status: 500 });
		});

		const batch = await bulkPortLocalFilesToOcme({
			siteUrl: 'https://creatorcubi.link',
			folderPath: albumDir,
			collectionSlug: 'my-ep',
			collectionTitle: 'My EP',
			allocations: [{ creatorEmail: 'artist@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			projectId: 'proj-creator-launch',
			store,
			token: 'test-jwt-bulk-123456',
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(batch.ok).toBe(true);
		expect(batch.totalFiles).toBe(2);
		expect(batch.succeededCount).toBe(2);
		expect(batch.failedCount).toBe(0);
		expect(batch.manifestSynced).toBe(true);
		expect(store.listPublishedReleases('proj-creator-launch')).toHaveLength(2);
	});

	it('registers all 6 new Phase 3.3 / 4.2 MCP parity tools on the Human Creativity Studio MCP server', () => {
		const expectedNewTools = [
			'studio_search_ocme_catalog',
			'studio_import_ocme_asset',
			'studio_publish_showrunner',
			'studio_set_remix_license',
			'studio_sync_collection_release',
			'studio_bulk_port_folder'
		];
		for (const name of expectedNewTools) {
			expect(STUDIO_MCP_TOOL_NAMES).toContain(name);
		}
	});
});

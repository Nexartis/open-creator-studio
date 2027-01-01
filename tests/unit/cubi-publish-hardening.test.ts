// SPDX-License-Identifier: MIT
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeStudioAction } from '../../src/lib/server/agent-os/studio-actions';
import {
	normalizeCubiOrigin,
	proposeShowrunnerPublish,
	publishContentToOcmeShowrunnerTarget,
	registerTrustedCubiOrigin,
	resolveOcmeGatewayUrl,
	uploadAndPublishToOcme,
	validateOcmeDid
} from '../../src/lib/server/creator-cubi-client';
import { getOperatorNonce, OPERATOR_NONCE_HEADER } from '../../src/lib/server/loopback-guard';
import { createIsolatedStudioStore, getStudioStore, resetStudioStoreSingleton } from '../../src/lib/server/studio-store';
import {
	dispatchBatchPublishShowrunners,
	summarizeDirectMediaSyncOutcome
} from '../../src/lib/studio/showrunner-sync';
import { POST as cubiPublishPost } from '../../src/routes/api/publish/cubi/+server';

// Protocol fixtures use opaque byte buffers. Real probe and decode cases live in verified-upload.test.ts.
vi.mock('$lib/server/upload-measurement', async (original) => ({
	...await original<typeof import('$lib/server/upload-measurement')>(),
	probeMediaMetadata: () => ({ durationSeconds: 12, width: 320, height: 240 })
}));

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, val: string | undefined): void {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (val === undefined) delete process.env[key];
	else process.env[key] = val;
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function setupIsolatedEnv(): { dataDir: string; mediaDir: string; xdgDir: string } {
	const root = makeTempDir('ocs-publish-hardening-');
	const dataDir = join(root, 'data');
	const mediaDir = join(root, 'media');
	const xdgDir = join(root, 'xdg');
	setEnv('OPEN_CREATOR_DATA_DIR', dataDir);
	setEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
	setEnv('OPEN_CREATOR_DISABLE_OS_KEYRING', '1');
	setEnv('XDG_CONFIG_HOME', xdgDir);
	resetStudioStoreSingleton();
	return { dataDir, mediaDir, xdgDir };
}

function postCubiRequest(body: Record<string, unknown>) {
	return cubiPublishPost({
		request: new Request('http://127.0.0.1:5185/api/publish/cubi', {
			method: 'POST',
			headers: {
				host: '127.0.0.1:5185',
				origin: 'http://127.0.0.1:5185',
				[OPERATOR_NONCE_HEADER]: getOperatorNonce(),
				'content-type': 'application/json'
			},
			body: JSON.stringify(body)
		})
	} as Parameters<typeof cubiPublishPost>[0]);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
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

describe('Cubi Showrunner publish-target routing, origin trust, 401 refresh & multi-target pipeline', () => {
	it('routes POST/DELETE /publish-target strictly through Creator Cubi without Gateway bypass or publishedSites clobber', async () => {
		const contentDid = 'did:webvh:ocmeregistry.com:content:track-1';
		const srExisting = 'did:webvh:ocmeregistry.com:showrunner:existing:site:main';
		const srTarget = 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main';
		const calls: Array<{ url: string; method: string; auth: string | null; body: Record<string, unknown> }> = [];

		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			const headers = new Headers(init?.headers);
			const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization'), body });
			if (init?.method === 'DELETE') {
				return new Response(
					JSON.stringify({
						success: true,
						data: { status: 'unpublished', publishedSites: [srExisting] }
					}),
					{ status: 200 }
				);
			}
			return new Response(
				JSON.stringify({
					success: true,
					data: { status: 'published', publishedSites: [srExisting, srTarget] }
				}),
				{ status: 200 }
			);
		});

		const pubRes = await publishContentToOcmeShowrunnerTarget({
			siteUrl: 'https://creatorcubi.link/workspace',
			contentDid,
			siteDid: srTarget,
			action: 'publish',
			token: 'sentinel-jwt-token-0123456789',
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(pubRes.ok).toBe(true);
		expect(pubRes.publishedSites).toEqual([srExisting, srTarget]);
		expect(calls[0].method).toBe('POST');
		expect(calls[0].url).toBe(
			`https://creatorcubi.link/api/content/${encodeURIComponent(contentDid)}/publish-target`
		);
		expect(calls[0].url).not.toContain('gateway.theric.link');
		expect(calls[0].auth).toBe('Bearer sentinel-jwt-token-0123456789');
		expect(calls[0].body).not.toHaveProperty('publishedSites');
		expect(calls[0].body).toMatchObject({
			siteDid: srTarget,
			action: 'publish'
		});

		const delRes = await publishContentToOcmeShowrunnerTarget({
			siteUrl: 'https://creatorcubi.link',
			contentDid,
			siteDid: srTarget,
			action: 'unpublish',
			token: 'sentinel-jwt-token-0123456789',
			fetchImpl: fetchMock as unknown as typeof fetch
		});

		expect(delRes.ok).toBe(true);
		expect(delRes.publishedSites).toEqual([srExisting]);
		expect(calls[1].method).toBe('DELETE');
		expect(calls[1].url).toBe(
			`https://creatorcubi.link/api/content/${encodeURIComponent(contentDid)}/publish-target`
		);
		expect(calls[1].body).not.toHaveProperty('publishedSites');
		expect(calls[1].body).toMatchObject({
			siteDid: srTarget,
			action: 'unpublish'
		});
	});

	it('refuses malformed, negative and contradictory placement replies without changing the local mirror', async () => {
		setupIsolatedEnv();
		const store = getStudioStore();
		const update = vi.spyOn(store, 'updatePublishedReleaseShowrunners');
		const prior = 'did:webvh:ocmeregistry.com:showrunner:prior:site:main';
		const target = 'did:webvh:ocmeregistry.com:showrunner:target:site:main';
		for (const [status, body] of [
			[200, 'not JSON'],
			[200, 'null'],
			[200, '{}'],
			[200, '{"ok":false}'],
			[200, '{"success":true,"data":{"ok":false,"status":"published"}}'],
			[200, '{"success":true,"data":{"status":"unpublished"}}'],
			[200, '{"success":true,"data":{"status":"published"}}'],
			[200, '{"ok":true,"status":200,"publishedSites":[]}'],
			[200, JSON.stringify({ ok: true, publishedSites: [target, null] })],
			[200, JSON.stringify({ ok: true, publishedSites: [target], data: { published_sites: [] } })],
			[200, JSON.stringify({ ok: true, content: { published_sites: [] }, data: { publishedSites: [target] } })],
			[200, JSON.stringify({
				ok: true,
				data: { status: 200 },
				content: { siteDid: prior, action: 'unpublish', publishedSites: [target] }
			})],
			[200, JSON.stringify({ ok: true, data: { content: { site_did: prior, published_sites: [target] } } })],
			[200, JSON.stringify({ ok: true, data: { content: { ok: false, publishedSites: [target] } } })],
			[200, JSON.stringify({ ok: true, data: null, publishedSites: [target] })],
			[200, JSON.stringify({ ok: true, content: { did: 'did:ocme:other', publishedSites: [target] } })],
			[200, JSON.stringify({ ok: true, siteDid: prior, publishedSites: [target] })],
			[200, JSON.stringify({ ok: true, data: { contentDid: 'did:ocme:other', publishedSites: [target] } })],
			[200, JSON.stringify({ ok: true, data: { action: 'unpublish', publishedSites: [target] } })],
			[200, JSON.stringify({ ok: true, reviewPending: true, publishedSites: [target] })],
			[206, JSON.stringify({ ok: true, publishedSites: [target] })],
			[202, '{"ok":false}'],
			[202, 'not JSON']
		] as const) {
			const result = await publishContentToOcmeShowrunnerTarget({
				siteUrl: 'https://creatorcubi.link',
				contentDid: 'did:webvh:ocmeregistry.com:content:track-1',
				siteDid: target,
				action: 'publish',
				publishedSites: [prior],
				store,
				token: 'test-jwt',
				fetchImpl: async () => new Response(body, { status })
			});
			expect(result, body).toMatchObject({ ok: false, status: 502, publishedSites: [prior] });
		}
		expect(update).not.toHaveBeenCalled();
	});

	it('requires an explicit removal snapshot and preserves the last placement while review is pending', async () => {
		setupIsolatedEnv();
		const store = getStudioStore();
		const contentDid = 'did:webvh:ocmeregistry.com:content:track-1';
		const siteDid = 'did:webvh:ocmeregistry.com:showrunner:target:site:main';
		const update = vi.spyOn(store, 'updatePublishedReleaseShowrunners').mockReturnValue(null);
		vi.spyOn(store, 'getPublishedShowrunnerSites').mockReturnValue([siteDid]);
		const remove = (data: Record<string, unknown>, status = 200) =>
			publishContentToOcmeShowrunnerTarget({
				siteUrl: 'https://creatorcubi.link',
				contentDid,
				siteDid,
				action: 'unpublish',
				store,
				token: 'test-jwt',
				fetchImpl: async () => Response.json({ success: true, data }, { status })
			});
		for (const data of [
			{ status: 'unpublished' },
			{ status: 'unpublished', publishedSites: null },
			{ status: 'unpublished', publishedSites: [siteDid] }
		]) {
			expect(await remove(data)).toMatchObject({
				ok: false,
				status: 502,
				error: 'publish_target_unconfirmed',
				publishedSites: [siteDid]
			});
		}
		expect(await remove({ status: 'pending_review' }, 202)).toMatchObject({
			ok: true,
			reviewPending: true,
			publishedSites: [siteDid]
		});
		expect(update).not.toHaveBeenCalled();
		expect(await remove({ status: 'unpublished', content: { published_sites: '[]' } })).toMatchObject({
			ok: true,
			publishedSites: []
		});
		expect(update).toHaveBeenCalledExactlyOnceWith(contentDid, []);
	});

	it.each([
		{ first: 'publish', removalStatus: 202, sameSite: false },
		{ first: 'unpublish', removalStatus: 202, sameSite: false },
		{ first: 'publish', removalStatus: 200, sameSite: false },
		{ first: 'unpublish', removalStatus: 200, sameSite: false },
		{ first: 'publish', removalStatus: 200, sameSite: true },
		{ first: 'unpublish', removalStatus: 200, sameSite: true }
	])('keeps the first receipt across connections ($first, $removalStatus, same site $sameSite)', async ({
		first, removalStatus, sameSite
	}) => {
		setupIsolatedEnv();
		const store = getStudioStore();
		const contentDid = 'did:webvh:ocmeregistry.com:content:concurrent';
		const prior = 'did:webvh:ocmeregistry.com:showrunner:prior:site:main';
		const target = 'did:webvh:ocmeregistry.com:showrunner:target:site:main';
		const siteUrl = 'https://creatorcubi.link';
		// A final removal can confirm the same empty list the delayed publish observed.
		// Conversely a final publish may confirm a site that was already listed.
		const initial = sameSite ? (first === 'publish' ? [target] : []) : [prior];
		const publishedSites = sameSite ? [target] : [prior, target];
		const removedSites = removalStatus === 202 ? initial : [];
		store.savePublishedRelease({
			id: 'rel-concurrent',
			projectId: 'proj-concurrent',
			renderReceiptId: null,
			contentDid,
			splitSheetDid: null,
			cubiSiteUrl: siteUrl,
			collectionSlug: null,
			title: 'Concurrent placements',
			mediaType: 'video',
			remixEnabled: false,
			publishedShowrunnerSites: initial,
			provenanceManifestSha256: 'a'.repeat(64)
		});

		const other = createIsolatedStudioStore(store.dbPath);
		const dispatch = (action: 'publish' | 'unpublish', siteDid: string) => {
			let respond!: (response: Response) => void;
			const reply = new Promise<Response>((resolve) => {
				respond = resolve;
			});
			const send = vi.fn(async () => reply);
			const result = publishContentToOcmeShowrunnerTarget({
				siteUrl, contentDid, siteDid, action, store: action === 'publish' ? store : other,
				token: 'test-jwt', fetchImpl: send
			});
			return { respond, result, send };
		};
		const publish = () => dispatch('publish', target);
		const remove = () => dispatch('unpublish', sameSite ? target : prior);
		const delayed = first === 'publish' ? remove() : publish();
		const lead = first === 'publish' ? publish() : remove();
		expect(store.sqlite.inTransaction).toBe(false);
		expect(other.sqlite.inTransaction).toBe(false);
		const published = Response.json({ ok: true, status: 200, publishedSites });
		const removed = Response.json(
			{ ok: true, status: removalStatus, publishedSites: removedSites },
			{ status: removalStatus }
		);
		const expected = first === 'publish' ? publishedSites : removedSites;
		lead.respond(first === 'publish' ? published : removed);
		expect(await lead.result).toMatchObject({ ok: true, publishedSites: expected });
		delayed.respond(first === 'publish' ? removed : published);
		expect(await delayed.result).toMatchObject({
			ok: false, status: 409, error: 'publish_target_unconfirmed', publishedSites: expected
		});
		expect(lead.send).toHaveBeenCalledTimes(1);
		expect(delayed.send).toHaveBeenCalledTimes(1);
		resetStudioStoreSingleton();
		expect(getStudioStore().getPublishedShowrunnerSites(contentDid)).toEqual(expected);
	});

	it('keeps v2 placement review pending and reconciles authoritative sites including an empty list', async () => {
		setupIsolatedEnv();
		const store = getStudioStore();
		const update = vi.spyOn(store, 'updatePublishedReleaseShowrunners').mockReturnValue(null);
		const contentDid = 'did:webvh:ocmeregistry.com:content:track-1';
		const siteDid = 'did:webvh:ocmeregistry.com:showrunner:target:site:main';
		const review = { requestId: 'review-1', authority: 'showrunner' };
		const target = { siteUrl: 'https://creatorcubi.link', contentDid, siteDid, store, token: 'test-jwt' };
		const queued = await publishContentToOcmeShowrunnerTarget({
			...target,
			action: 'unpublish',
			fetchImpl: async () => Response.json({ ok: true, status: 202, publishedSites: [siteDid], review }, { status: 202 })
		});
		expect(queued).toMatchObject({ ok: true, status: 202, reviewPending: true, publishedSites: [siteDid], data: { review } });
		expect(update).toHaveBeenLastCalledWith(contentDid, [siteDid]);
		const empty = await publishContentToOcmeShowrunnerTarget({
			...target,
			action: 'publish',
			publishedSites: [siteDid],
			fetchImpl: async () => Response.json({ ok: true, status: 202, publishedSites: [] }, { status: 202 })
		});
		expect(empty).toMatchObject({ ok: true, reviewPending: true, publishedSites: [] });
		expect(update).toHaveBeenLastCalledWith(contentDid, []);
	});

	it('fails closed when Creator Cubi origin is missing or fails isTrustedCubiTokenOrigin', async () => {
		setupIsolatedEnv();
		setEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-secret-1234567890');
		const fetchMock = vi.fn(async () => {
			throw new Error('must_not_call_fetch');
		});
		vi.stubGlobal('fetch', fetchMock);

		const srDid = 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main';
		const contentDid = 'did:webvh:ocmeregistry.com:content:1';

		// 1. Direct client missing origin
		const missingDirect = await publishContentToOcmeShowrunnerTarget({
			siteUrl: '   ',
			contentDid,
			siteDid: srDid,
			action: 'publish',
			token: 'test-jwt',
			fetchImpl: fetchMock as unknown as typeof fetch
		});
		expect(missingDirect.ok).toBe(false);
		expect(missingDirect.status).toBe(400);
		expect(missingDirect.error).toBe('missing_cubi_origin');

		// 2. Direct client untrusted / preview origin (even when explicit token is supplied)
		for (const badOrigin of [
			'https://untrusted.example.com',
			'https://evil--preview.cubicube.com',
			'https://tenant.creatorcubi.link'
		]) {
			const untrustedDirect = await publishContentToOcmeShowrunnerTarget({
				siteUrl: badOrigin,
				contentDid,
				siteDid: srDid,
				action: 'publish',
				token: 'test-jwt',
				fetchImpl: fetchMock as unknown as typeof fetch
			});
			expect(untrustedDirect.ok).toBe(false);
			expect(untrustedDirect.status).toBe(403);
			expect(untrustedDirect.error).toBe('untrusted_cubi_token_origin');
		}

		// 3. API route /api/publish/cubi fails closed for publish_target & batch_publish_showrunners
		const emptyApi = await postCubiRequest({
			action: 'publish_target',
			siteUrl: '',
			contentDid,
			siteDid: srDid
		});
		expect(emptyApi.status).toBe(400);

		const untrustedApi = await postCubiRequest({
			action: 'publish_target',
			siteUrl: 'https://evil--preview.cubicube.com',
			contentDid,
			siteDid: srDid
		});
		expect(untrustedApi.status).toBe(403);
		expect((await untrustedApi.json()).error).toBe('untrusted_cubi_token_origin');

		const untrustedBatchApi = await postCubiRequest({
			action: 'batch_publish_showrunners',
			siteUrl: 'https://attacker.example',
			contentDids: [contentDid],
			siteDids: [srDid]
		});
		expect(untrustedBatchApi.status).toBe(403);
		expect((await untrustedBatchApi.json()).error).toBe('untrusted_cubi_token_origin');

		// 4. Studio MCP actions fail closed on missing or untrusted siteUrl
		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);

		const prep = await executeStudioAction(
			'studio_publish_showrunner',
			{ siteUrl: 'https://attacker.example', contentDid, siteDid: srDid },
			{ hub, consent }
		);
		expect(prep.blockedBy).toBe('approval_required');
		hub.decideApproval(prep.approvalPrompt!.id, 'approved');
		const blockedAction = await executeStudioAction(
			'studio_publish_showrunner',
			{ siteUrl: 'https://attacker.example', contentDid, siteDid: srDid },
			{ hub, consent, approvalPromptId: prep.approvalPrompt!.id }
		);
		expect(blockedAction.ok).toBe(false);
		expect(blockedAction.error).toContain('untrusted_cubi_token_origin');

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('preserves existing Showrunners in SQLite and remote content.published_sites across API, MCP action, and duplicate re-sync', async () => {
		const { mediaDir } = setupIsolatedEnv();
		setEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-secret-1234567890');
		const store = getStudioStore();

		const contentDid = 'did:webvh:ocmeregistry.com:content:preserve-1';
		const srAlpha = 'did:webvh:ocmeregistry.com:showrunner:alpha:site:main';
		const srBeta = 'did:webvh:ocmeregistry.com:showrunner:beta:site:main';
		const srGamma = 'did:webvh:ocmeregistry.com:showrunner:gamma:site:main';

		store.savePublishedRelease({
			id: 'rel-preserve-1',
			projectId: 'proj-preserve',
			renderReceiptId: null,
			contentDid,
			splitSheetDid: 'did:webvh:ocmeregistry.com:splitsheet:preserve-1',
			cubiSiteUrl: 'https://creatorcubi.link',
			collectionSlug: null,
			title: 'Preserve Showrunners Track',
			mediaType: 'video',
			remixEnabled: false,
			publishedShowrunnerSites: [srAlpha],
			provenanceManifestSha256: 'a'.repeat(64)
		});

		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes('/publish-target')) {
				const body = JSON.parse(String(init?.body ?? '{}')) as { siteDid?: string };
				expect(body).not.toHaveProperty('publishedSites');
				// The first reply omits the snapshot. The later reply confirms all three sites.
				if (body.siteDid === srBeta) {
					return new Response(JSON.stringify({ success: true, data: { status: 'published' } }), {
						status: 200
					});
				}
				return new Response(
					JSON.stringify({
						success: true,
						data: { status: 'published', published_sites: [srAlpha, srBeta, srGamma] }
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/upload/check-duplicate')) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							isDuplicate: true,
							isPartialUpload: false,
							existingContentDid: contentDid
						}
					}),
					{ status: 200 }
				);
			}
			if (url.endsWith('/api/content/sync')) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ error: `unexpected:${url}` }), { status: 500 });
		});
		vi.stubGlobal('fetch', fetchMock);

		// The caller cannot supply missing confirmation, even when it includes the requested site.
		const apiRes = await postCubiRequest({
			action: 'publish_target',
			siteUrl: 'https://creatorcubi.link',
			contentDid,
			siteDid: srBeta,
			targetAction: 'publish',
			publishedSites: [srBeta]
		});
		expect(apiRes.status).toBe(502);
		expect(await apiRes.json()).toMatchObject({
			ok: false,
			error: 'publish_target_unconfirmed',
			publishedSites: [srAlpha]
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		resetStudioStoreSingleton();
		const reopened = getStudioStore();
		expect(reopened.getPublishedShowrunnerSites(contentDid)).toEqual([srAlpha]);

		// A separate approved action can reconcile the complete snapshot after restart.
		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		const prep = await executeStudioAction(
			'studio_publish_showrunner',
			{ siteUrl: 'https://creatorcubi.link', contentDid, siteDid: srGamma, action: 'publish' },
			{ hub, consent }
		);
		hub.decideApproval(prep.approvalPrompt!.id, 'approved');
		const actionRes = await executeStudioAction(
			'studio_publish_showrunner',
			{ siteUrl: 'https://creatorcubi.link', contentDid, siteDid: srGamma, action: 'publish' },
			{ hub, consent, approvalPromptId: prep.approvalPrompt!.id }
		);
		expect(actionRes.ok).toBe(true);
		expect(reopened.getPublishedShowrunnerSites(contentDid)).toEqual([srAlpha, srBeta, srGamma]);

		// C. Duplicate re-upload via uploadAndPublishToOcme MUST NOT clobber existing Showrunners to []!
		const masterDir = makeTempDir('ocs-master-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', masterDir);
		const masterPath = join(masterDir, 'master.mp4');
		writeFileSync(masterPath, Buffer.from('mock-master-bytes'));
		expect(mediaDir).toBeTruthy();

		const dupPub = await uploadAndPublishToOcme({
			siteUrl: 'https://creatorcubi.link',
			projectId: 'proj-preserve',
			localFilePath: masterPath,
			title: 'Preserve Showrunners Track',
			allocations: [{ creatorEmail: 'artist@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }],
			attachRenditions: false,
			store: reopened,
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(dupPub.ok).toBe(true);
		expect(reopened.getPublishedShowrunnerSites(contentDid)).toEqual([srAlpha, srBeta, srGamma]);
	});

	it('refreshes expired Sentinel JWT against normalized Cubi origin (never hardcoded cubicube.com/dev.cubicube.com) on 401', async () => {
		setupIsolatedEnv();
		const customOrigin = 'https://artist.customcubi.example';
		registerTrustedCubiOrigin(customOrigin);

		const mediaDir = makeTempDir('ocs-refresh-media-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
		setEnv('CUBI_BEARER_TOKEN', 'expired-sentinel-jwt-token-0000');
		setEnv('CUBI_REFRESH_TOKEN', 'valid-refresh-token-1234567890');

		const masterPath = join(mediaDir, 'track.mp4');
		writeFileSync(masterPath, Buffer.from('mock-video-bytes-401-refresh'));

		const gatewayUrl = resolveOcmeGatewayUrl(customOrigin);
		const refreshUrls: string[] = [];
		let dupCalls = 0;

		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			const auth = new Headers(init?.headers).get('authorization');

			if (url.endsWith('/api/auth/refresh')) {
				refreshUrls.push(url);
				expect(url).toBe(`${customOrigin}/api/auth/refresh`);
				return new Response(
					JSON.stringify({
						success: true,
						access_token: 'rotated-fresh-sentinel-jwt-9999',
						refresh_token: 'rotated-refresh-token-9999'
					}),
					{ status: 200 }
				);
			}
			if (url === `${gatewayUrl}/api/upload/check-duplicate`) {
				dupCalls += 1;
				if (dupCalls === 1) {
					expect(auth).toBe('Bearer expired-sentinel-jwt-token-0000');
					return new Response(JSON.stringify({ error: 'token_expired' }), { status: 401 });
				}
				expect(auth).toBe('Bearer rotated-fresh-sentinel-jwt-9999');
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							isDuplicate: true,
							isPartialUpload: false,
							existingContentDid: 'did:webvh:ocmeregistry.com:content:refreshed-1'
						}
					}),
					{ status: 200 }
				);
			}
			if (url === `${customOrigin}/api/content/sync`) {
				expect(auth).toBe('Bearer rotated-fresh-sentinel-jwt-9999');
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ error: `unexpected:${url}` }), { status: 500 });
		});

		const res = await uploadAndPublishToOcme({
			siteUrl: `${customOrigin}/studio`,
			localFilePath: masterPath,
			title: 'Origin Aware Refresh Track',
			allocations: [{ creatorEmail: 'artist@example.com', percentage: 100, role: 'primary' }],
			attachRenditions: false,
			fetchImpl: fetchMock as unknown as typeof fetch,
			pollDelayMs: 0
		});

		expect(res.ok).toBe(true);
		expect(res.contentDid).toBe('did:webvh:ocmeregistry.com:content:refreshed-1');
		expect(refreshUrls).toEqual([`${customOrigin}/api/auth/refresh`]);
		expect(refreshUrls.some((u) => new URL(u).hostname === 'cubicube.com')).toBe(false);
	});

	it('stages multiple Showrunner proposals via studio_publish_release_pipeline showrunnerTargets while preserving showrunnerTarget compatibility', async () => {
		setupIsolatedEnv();
		const mediaDir = makeTempDir('ocs-pipeline-media-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
		setEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-pipeline-1234567890');

		const masterPath = join(mediaDir, 'pipeline-master.mp4');
		writeFileSync(masterPath, Buffer.from('mock-pipeline-master-bytes'));

		const sr1 = 'did:webvh:ocmeregistry.com:showrunner:one:site:main';
		const sr2 = 'did:webvh:ocmeregistry.com:showrunner:two:site:main';
		const proposedSiteDids: string[] = [];

		const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith('/api/upload/check-duplicate')) {
				return new Response(
					JSON.stringify({
						success: true,
						data: {
							isDuplicate: true,
							isPartialUpload: false,
							existingContentDid: 'did:webvh:ocmeregistry.com:content:pipeline-1'
						}
					}),
					{ status: 200 }
				);
			}
			if (url === 'https://creatorcubi.link/api/content/sync') {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (url === 'https://creatorcubi.link/api/mcp') {
				const rpc = JSON.parse(String(init?.body ?? '{}')) as {
					params?: { name?: string; arguments?: Record<string, unknown> };
				};
				if (rpc.params?.name === 'cubi_propose_publish_to_showrunner') {
					const siteDid = String(rpc.params.arguments?.siteDid ?? '');
					proposedSiteDids.push(siteDid);
					const idx = proposedSiteDids.length;
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: idx,
							result: {
								structuredContent: {
									proposalId: `prop_${idx}`,
									approvalPath: `/workspace/proposals/prop_${idx}`
								}
							}
						}),
						{ status: 200 }
					);
				}
			}
			return new Response(JSON.stringify({ error: `unexpected:${url}` }), { status: 500 });
		});
		vi.stubGlobal('fetch', fetchMock);

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		const args = {
			siteUrl: 'https://creatorcubi.link',
			projectId: 'proj-pipeline',
			filePath: masterPath,
			title: 'Multi Target Pipeline Release',
			allocations: [{ creatorEmail: 'artist@example.com', shares: 10000, role: 'primary' }],
			showrunnerTarget: { siteDid: sr1, showrunnerLabel: 'Channel One' },
			showrunnerTargets: [
				{ siteDid: sr1, showrunnerLabel: 'Channel One' },
				{ siteDid: sr2, showrunnerLabel: 'Channel Two' }
			]
		};

		const promptRes = await executeStudioAction('studio_publish_release_pipeline', args, { hub, consent });
		expect(promptRes.blockedBy).toBe('approval_required');
		hub.decideApproval(promptRes.approvalPrompt!.id, 'approved');

		const res = await executeStudioAction('studio_publish_release_pipeline', args, {
			hub,
			consent,
			approvalPromptId: promptRes.approvalPrompt!.id
		});

		expect(res.ok).toBe(true);
		const data = res.data as {
			ok: boolean;
			showrunnerProposal: { proposalId?: string; siteDid?: string } | null;
			showrunnerProposals: Array<{ siteDid: string; showrunnerLabel?: string; proposalId?: string; ok: boolean }>;
			tasks: Array<{ step: string; state: string; detail?: string }>;
			next: Array<{ label: string; url?: string }>;
		};
		expect(data.ok).toBe(true);
		expect(proposedSiteDids).toEqual([sr1, sr2]);
		expect(data.tasks.find((task) => task.step === 'renditions_attach')).toMatchObject({
			state: 'failed', detail: expect.stringContaining('stream.mp4')
		});
		expect(data.showrunnerProposal?.proposalId).toBe('prop_1');
		expect(data.showrunnerProposals).toHaveLength(2);
		expect(data.showrunnerProposals[0]).toMatchObject({
			siteDid: sr1,
			showrunnerLabel: 'Channel One',
			proposalId: 'prop_1',
			ok: true
		});
		expect(data.showrunnerProposals[1]).toMatchObject({
			siteDid: sr2,
			showrunnerLabel: 'Channel Two',
			proposalId: 'prop_2',
			ok: true
		});
		expect(data.tasks.filter((t) => t.step === 'showrunner_proposal')).toHaveLength(2);
		expect(data.next.filter((n) => n.url?.includes('/workspace/proposals/'))).toHaveLength(2);
	});

	it('surfaces HTTP, payload, partial-failure, and network errors in BlankCanvas Showrunner batch helper instead of rendering false success', async () => {
		// 1. Non-OK HTTP status (e.g. 401/403)
		const httpErr = await dispatchBatchPublishShowrunners(
			{
				siteUrl: 'https://creatorcubi.link',
				contentDids: ['did:content:1'],
				siteDids: ['did:sr:1', 'did:sr:2']
			},
			(async () =>
				new Response(JSON.stringify({ ok: false, error: 'untrusted_cubi_token_origin' }), {
					status: 403
				})) as unknown as typeof fetch
		);
		expect(httpErr.ok).toBe(false);
		expect(httpErr.error).toBe('untrusted_cubi_token_origin');
		const httpSummary = summarizeDirectMediaSyncOutcome({
			totalChosen: 1,
			uploadFailures: 0,
			cubiDomain: 'creatorcubi.link',
			selectedShowrunnerCount: 2,
			showrunnerDispatch: httpErr
		});
		expect(httpSummary.status).toBe('completed');
		expect(httpSummary.detail).not.toContain('Showrunner(s)');
		expect(httpSummary.error).toContain('untrusted_cubi_token_origin');

		// 2. HTTP 200 with ok: false payload
		const payloadErr = await dispatchBatchPublishShowrunners(
			{
				siteUrl: 'https://creatorcubi.link',
				contentDids: ['did:content:1'],
				siteDids: ['did:sr:1']
			},
			(async () =>
				new Response(
					JSON.stringify({
						ok: false,
						totalDispatches: 1,
						succeededCount: 0,
						failedCount: 1,
						results: [{ contentDid: 'did:content:1', siteDid: 'did:sr:1', ok: false, error: 'missing_cubi_bearer_token' }]
					}),
					{ status: 200 }
				)) as unknown as typeof fetch
		);
		expect(payloadErr.ok).toBe(false);
		expect(payloadErr.error).toBe('missing_cubi_bearer_token');
		const payloadSummary = summarizeDirectMediaSyncOutcome({
			totalChosen: 1,
			uploadFailures: 0,
			cubiDomain: 'creatorcubi.link',
			selectedShowrunnerCount: 1,
			showrunnerDispatch: payloadErr
		});
		expect(payloadSummary.detail).not.toContain('+ 1 Showrunner(s)');
		expect(payloadSummary.error).toContain('missing_cubi_bearer_token');

		// 3. Partial failure (1 succeeded, 1 failed)
		const partial = await dispatchBatchPublishShowrunners(
			{
				siteUrl: 'https://creatorcubi.link',
				contentDids: ['did:content:1'],
				siteDids: ['did:sr:1', 'did:sr:2']
			},
			(async () =>
				new Response(
					JSON.stringify({
						ok: true,
						totalDispatches: 2,
						succeededCount: 1,
						failedCount: 1,
						results: [
							{ contentDid: 'did:content:1', siteDid: 'did:sr:1', ok: true },
							{ contentDid: 'did:content:1', siteDid: 'did:sr:2', ok: false, error: 'publish_target_http_502' }
						]
					}),
					{ status: 200 }
				)) as unknown as typeof fetch
		);
		expect(partial.ok).toBe(true);
		expect(partial.partialFailure).toBe(true);
		const partialSummary = summarizeDirectMediaSyncOutcome({
			totalChosen: 1,
			uploadFailures: 0,
			cubiDomain: 'creatorcubi.link',
			selectedShowrunnerCount: 2,
			showrunnerDispatch: partial
		});
		expect(partialSummary.detail).not.toContain('+ 2 Showrunner(s)');
		expect(partialSummary.detail).toContain('partially succeeded');
		expect(partialSummary.error).toContain('publish_target_http_502');

		// 4. Thrown network error
		const netErr = await dispatchBatchPublishShowrunners(
			{
				siteUrl: 'https://creatorcubi.link',
				contentDids: ['did:content:1'],
				siteDids: ['did:sr:1']
			},
			(async () => {
				throw new Error('ECONNRESET');
			}) as unknown as typeof fetch
		);
		expect(netErr.ok).toBe(false);
		expect(netErr.error).toBe('ECONNRESET');
		const netSummary = summarizeDirectMediaSyncOutcome({
			totalChosen: 1,
			uploadFailures: 0,
			cubiDomain: 'creatorcubi.link',
			selectedShowrunnerCount: 1,
			showrunnerDispatch: netErr
		});
		expect(netSummary.detail).not.toContain('+ 1 Showrunner(s)');
		expect(netSummary.error).toContain('ECONNRESET');

		// 5. Full success renders + N Showrunner(s) without error
		const fullOk = await dispatchBatchPublishShowrunners(
			{
				siteUrl: 'https://creatorcubi.link',
				contentDids: ['did:content:1'],
				siteDids: ['did:sr:1', 'did:sr:2']
			},
			(async () =>
				new Response(
					JSON.stringify({
						ok: true,
						totalDispatches: 2,
						succeededCount: 2,
						failedCount: 0,
						reviewPendingCount: 0,
						results: [
							{ contentDid: 'did:content:1', siteDid: 'did:sr:1', ok: true },
							{ contentDid: 'did:content:1', siteDid: 'did:sr:2', ok: true }
						]
					}),
					{ status: 200 }
				)) as unknown as typeof fetch
		);
		const okSummary = summarizeDirectMediaSyncOutcome({
			totalChosen: 1,
			uploadFailures: 0,
			cubiDomain: 'creatorcubi.link',
			selectedShowrunnerCount: 2,
			showrunnerDispatch: fullOk
		});
		expect(okSummary.status).toBe('completed');
		expect(okSummary.detail).toBe('Synced 1 file to creatorcubi.link + 2 Showrunner(s).');
		expect(okSummary.error).toBeUndefined();
	});

	it('rejects path-traversal, dot-segment, delimiter, and non-did identifiers across client, API route, and MCP actions', async () => {
		setupIsolatedEnv();
		setEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-secret-1234567890');
		const fetchMock = vi.fn(async () => {
			throw new Error('must_not_call_fetch');
		});
		vi.stubGlobal('fetch', fetchMock);

		const validContentDid = 'did:webvh:ocmeregistry.com:content:safe-1';
		const validSiteDid = 'did:webvh:ocmeregistry.com:showrunner:safe:site:main';
		const badIdentifiers = [
			'..',
			'.',
			'did:webvh:x/../y',
			'did:webvh:x:..:y',
			'did:webvh:x:.:y',
			'did:webvh:x?admin=1',
			'did:webvh:x#frag',
			'did:webvh:x%2e%2e',
			'not-a-did'
		];

		for (const badId of badIdentifiers) {
			expect(validateOcmeDid(badId, 'contentDid').ok).toBe(false);

			const directTarget = await publishContentToOcmeShowrunnerTarget({
				siteUrl: 'https://creatorcubi.link',
				contentDid: badId,
				siteDid: validSiteDid,
				action: 'publish',
				token: 'test-jwt',
				fetchImpl: fetchMock as unknown as typeof fetch
			});
			expect(directTarget.ok).toBe(false);
			expect(directTarget.status).toBe(400);

			const directProp = await proposeShowrunnerPublish(
				'https://creatorcubi.link',
				{ contentDid: badId, siteDid: validSiteDid },
				{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
			);
			expect(directProp.ok).toBe(false);
			expect(directProp.status).toBe(400);

			const apiTarget = await postCubiRequest({
				action: 'publish_target',
				siteUrl: 'https://creatorcubi.link',
				contentDid: badId,
				siteDid: validSiteDid
			});
			expect(apiTarget.status).toBe(400);

			const apiProp = await postCubiRequest({
				action: 'propose_showrunner_publish',
				siteUrl: 'https://creatorcubi.link',
				contentDid: badId,
				siteDid: validSiteDid
			});
			expect(apiProp.status).toBe(400);

			const apiBatch = await postCubiRequest({
				action: 'batch_publish_showrunners',
				siteUrl: 'https://creatorcubi.link',
				contentDids: [validContentDid, badId],
				siteDids: [validSiteDid]
			});
			expect(apiBatch.status).toBe(400);
		}

		// Also reject traversal in siteDid across API route and MCP actions
		const apiBadSite = await postCubiRequest({
			action: 'batch_publish_showrunners',
			siteUrl: 'https://creatorcubi.link',
			contentDids: [validContentDid],
			siteDids: ['did:webvh:x/../y']
		});
		expect(apiBadSite.status).toBe(400);

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);

		const badShowrunnerAction = await executeStudioAction(
			'studio_publish_showrunner',
			{ siteUrl: 'https://creatorcubi.link', contentDid: '..', siteDid: validSiteDid },
			{ hub, consent }
		);
		expect(badShowrunnerAction.ok).toBe(false);
		expect(badShowrunnerAction.blockedBy).toBe('validation_error');

		const badBatchAction = await executeStudioAction(
			'studio_batch_publish_showrunners',
			{ siteUrl: 'https://creatorcubi.link', contentDids: [validContentDid], siteDids: ['did:webvh:x/../y'] },
			{ hub, consent }
		);
		expect(badBatchAction.ok).toBe(false);
		expect(badBatchAction.blockedBy).toBe('validation_error');

		const badPipelineAction = await executeStudioAction(
			'studio_publish_release_pipeline',
			{
				siteUrl: 'https://creatorcubi.link',
				projectId: 'proj-sec',
				filePath: '/tmp/nonexistent.mp4',
				title: 'Traversal Guard',
				allocations: [{ creatorEmail: 'artist@example.com', shares: 10000, role: 'primary' }],
				showrunnerTargets: [{ siteDid: 'did:webvh:x/../y' }]
			},
			{ hub, consent }
		);
		expect(badPipelineAction.ok).toBe(false);
		expect(badPipelineAction.blockedBy).toBe('validation_error');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects untrusted, plaintext HTTP, and metadata/link-local IPv6 origins across propose, batch, and pipeline actions', async () => {
		const mediaDir = makeTempDir('ocs-origin-media-');
		setupIsolatedEnv();
		setEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
		setEnv('CUBI_BEARER_TOKEN', 'sentinel-jwt-secret-1234567890');
		const masterPath = join(mediaDir, 'origin-guard.mp4');
		writeFileSync(masterPath, Buffer.from('origin-guard-bytes'));

		const fetchMock = vi.fn(async () => {
			throw new Error('must_not_call_fetch');
		});
		vi.stubGlobal('fetch', fetchMock);

		// Verify 4-hex link-local IPv6 is blocked by normalizeCubiOrigin / isPrivateOrMetadataHostname
		expect(() => normalizeCubiOrigin('https://[fe80::1]')).toThrow(/Private or metadata/);
		expect(() => normalizeCubiOrigin('https://[fe8a:1234::1]')).toThrow(/Private or metadata/);
		expect(() => normalizeCubiOrigin('https://169.254.169.254')).toThrow(/Private or metadata/);
		expect(() => normalizeCubiOrigin('http://creatorcubi.link')).toThrow(/loopback/i);

		const badOrigins = [
			'http://creatorcubi.link',
			'https://169.254.169.254',
			'https://[fe80::1]',
			'https://[fe8a:1234::1]',
			'https://attacker.example',
			'https://evil--preview.cubicube.com'
		];
		const validContentDid = 'did:webvh:ocmeregistry.com:content:1';
		const validSiteDid = 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main';
		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);

		for (const badOrigin of badOrigins) {
			const propRes = await proposeShowrunnerPublish(
				badOrigin,
				{ contentDid: validContentDid, siteDid: validSiteDid },
				{ token: 'test-jwt', fetchImpl: fetchMock as unknown as typeof fetch }
			);
			expect(propRes.ok).toBe(false);
			expect([400, 403]).toContain(propRes.status);

			const batchPrompt = await executeStudioAction(
				'studio_batch_publish_showrunners',
				{ siteUrl: badOrigin, contentDids: [validContentDid], siteDids: [validSiteDid] },
				{ hub, consent }
			);
			hub.decideApproval(batchPrompt.approvalPrompt!.id, 'approved');
			const batchRes = await executeStudioAction(
				'studio_batch_publish_showrunners',
				{ siteUrl: badOrigin, contentDids: [validContentDid], siteDids: [validSiteDid] },
				{ hub, consent, approvalPromptId: batchPrompt.approvalPrompt!.id }
			);
			expect(batchRes.ok).toBe(false);

			const pipeArgs = {
				siteUrl: badOrigin,
				projectId: 'proj-origin',
				filePath: masterPath,
				title: 'Origin Guard Pipeline',
				allocations: [{ creatorEmail: 'artist@example.com', shares: 10000, role: 'primary' }]
			};
			const pipePrompt = await executeStudioAction('studio_publish_release_pipeline', pipeArgs, { hub, consent });
			hub.decideApproval(pipePrompt.approvalPrompt!.id, 'approved');
			const pipeRes = await executeStudioAction('studio_publish_release_pipeline', pipeArgs, {
				hub,
				consent,
				approvalPromptId: pipePrompt.approvalPrompt!.id
			});
			expect(pipeRes.ok).toBe(false);
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('preserves existing Showrunners across partial batch failures, HTTP 202 reviewPending, network flakes, and bounds 401 refresh retries', async () => {
		setupIsolatedEnv();
		const mediaDir = makeTempDir('ocs-bound-media-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
		setEnv('CUBI_BEARER_TOKEN', 'expired-jwt-token-0000');
		setEnv('CUBI_REFRESH_TOKEN', 'valid-refresh-token-123456');
		const store = getStudioStore();

		const contentDid = 'did:webvh:ocmeregistry.com:content:batch-preserve-1';
		const srExisting = 'did:webvh:ocmeregistry.com:showrunner:existing:site:main';
		const srReview = 'did:webvh:ocmeregistry.com:showrunner:review:site:main';
		const srFlake = 'did:webvh:ocmeregistry.com:showrunner:flake:site:main';
		const srSuccess = 'did:webvh:ocmeregistry.com:showrunner:success:site:main';

		store.savePublishedRelease({
			id: 'rel-batch-preserve-1',
			projectId: 'proj-batch-preserve',
			renderReceiptId: null,
			contentDid,
			splitSheetDid: null,
			cubiSiteUrl: 'https://creatorcubi.link',
			collectionSlug: null,
			title: 'Batch Resilience Track',
			mediaType: 'video',
			remixEnabled: false,
			publishedShowrunnerSites: [srExisting],
			provenanceManifestSha256: 'b'.repeat(64)
		});

		// 1. Direct publishContentToOcmeShowrunnerTarget catches fetch rejection cleanly with status 502
		const directFlake = await publishContentToOcmeShowrunnerTarget({
			siteUrl: 'https://creatorcubi.link',
			contentDid,
			siteDid: srFlake,
			action: 'publish',
			store,
			fetchImpl: (async () => {
				throw new Error('network_timeout');
			}) as unknown as typeof fetch
		});
		expect(directFlake.ok).toBe(false);
		expect(directFlake.status).toBe(502);
		expect(directFlake.error).toContain('network_timeout');
		expect(directFlake.publishedSites).toEqual([srExisting]);
		expect(store.getPublishedShowrunnerSites(contentDid)).toEqual([srExisting]);

		// 2. studio_batch_publish_showrunners handles HTTP 202 reviewPending + thrown network flake + 200 success without aborting or clobbering
		const batchFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes('/publish-target')) {
				const body = JSON.parse(String(init?.body ?? '{}')) as { siteDid?: string };
				if (body.siteDid === srReview) {
					return new Response(JSON.stringify({ success: true, data: { status: 'pending_review' } }), {
						status: 202
					});
				}
				if (body.siteDid === srFlake) {
					throw new Error('socket_hang_up');
				}
				if (body.siteDid === srSuccess) {
					return new Response(
						JSON.stringify({
							success: true,
							data: { status: 'published', published_sites: [srExisting, srSuccess] }
						}),
						{ status: 200 }
					);
				}
			}
			return new Response(JSON.stringify({ error: `unexpected:${url}` }), { status: 500 });
		});
		vi.stubGlobal('fetch', batchFetch);

		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore(null);
		const batchArgs = {
			siteUrl: 'https://creatorcubi.link',
			contentDids: [contentDid],
			siteDids: [srReview, srFlake, srSuccess],
			mode: 'publish' as const
		};
		const prompt = await executeStudioAction('studio_batch_publish_showrunners', batchArgs, { hub, consent });
		hub.decideApproval(prompt.approvalPrompt!.id, 'approved');
		const batchRes = await executeStudioAction('studio_batch_publish_showrunners', batchArgs, {
			hub,
			consent,
			approvalPromptId: prompt.approvalPrompt!.id
		});
		expect(batchRes.ok).toBe(true);
		const batchData = batchRes.data as {
			ok: boolean;
			totalDispatches: number;
			succeededCount: number;
			failedCount: number;
			results: Array<{ siteDid: string; ok: boolean; reviewPending?: boolean; error?: string }>;
		};
		expect(batchData.ok).toBe(true);
		expect(batchData.totalDispatches).toBe(3);
		expect(batchData.succeededCount).toBe(2);
		expect(batchData.failedCount).toBe(1);
		expect(batchData.results[0]).toMatchObject({ siteDid: srReview, ok: true, reviewPending: true });
		expect(batchData.results[1]).toMatchObject({ siteDid: srFlake, ok: false, error: 'socket_hang_up' });
		expect(batchData.results[2]).toMatchObject({ siteDid: srSuccess, ok: true });
		// Existing srExisting preserved, srReview not prematurely added, srSuccess added
		expect(store.getPublishedShowrunnerSites(contentDid)).toEqual([srExisting, srSuccess]);

		// 3. Single-retry bound on persistent 401 in uploadAndPublishToOcme (refresh called at most once!)
		const masterPath = join(mediaDir, 'persistent-401.mp4');
		writeFileSync(masterPath, Buffer.from('persistent-401-bytes'));
		const customOrigin = 'https://artist.customcubi.example';
		registerTrustedCubiOrigin(customOrigin);
		const gatewayUrl = resolveOcmeGatewayUrl(customOrigin);

		let refreshCalls = 0;
		let dup401Calls = 0;
		let init401Calls = 0;
		const persistent401Fetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${customOrigin}/api/auth/refresh`) {
				refreshCalls += 1;
				return new Response(
					JSON.stringify({ success: true, access_token: 'still-rejected-jwt-123456' }),
					{ status: 200 }
				);
			}
			if (url === `${gatewayUrl}/api/upload/check-duplicate`) {
				dup401Calls += 1;
				return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
			}
			if (url === `${gatewayUrl}/api/upload/init`) {
				init401Calls += 1;
				return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
			}
			return new Response(JSON.stringify({ error: `unexpected:${url}` }), { status: 500 });
		});

		const upload401 = await uploadAndPublishToOcme({
			siteUrl: customOrigin,
			localFilePath: masterPath,
			title: 'Persistent 401 Bound',
			allocations: [{ creatorEmail: 'artist@example.com', percentage: 100, role: 'primary' }],
			attachRenditions: false,
			fetchImpl: persistent401Fetch as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(upload401.ok).toBe(false);
		expect(upload401.error).toBe('unauthorized');
		expect(refreshCalls).toBe(1);
		expect(dup401Calls).toBe(2);
		expect(init401Calls).toBe(1);
	});
});

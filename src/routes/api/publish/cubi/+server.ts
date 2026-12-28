// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import {
	bindReleaseToCubiCollection,
	bulkPortLocalFilesToOcme,
	callCubiMcpTool,
	clearCubiAuthTokens,
	clearCubiSession,
	fetchCubiCloudSnapshot,
	normalizeCubiOrigin,
	normalizeOcmeDerivationsAndSegmentsForPublish,
	type OcmeAttributionSegmentInput,
	type OcmeDerivationInput,
	type OcmeRemixLicenseInput,
	pollOrVerifySentinelSession,
	probeCreatorCubiSite,
	proposeShowrunnerPublish,
	publishContentToOcmeShowrunnerTarget,
	refreshSentinelToken,
	registerTrustedCubiOrigin,
	resendOcmeCollabInvites,
	resolveCubiBearerToken,
	resolveCubiPlane,
	resolveTrustedCubiSiteOrigin,
	saveCubiBearerToken,
	scanLocalFolderForBulkPort,
	searchOcmeCreators,
	setOcmeRemixLicense,
	startSentinelLogin,
	syncCubiManifest,
	uploadAndPublishToOcme,
	uploadRenditionToCreatorCubi,
	validateOcmeDid
} from '$lib/server/creator-cubi-client';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	importOcmeRemixAsset,
	type OcmeRemixCatalogItem,
	searchOcmeRemixCatalog,
	validateRemixMediaUrl
} from '$lib/server/ocme-remix-catalog';
import { type CanonicalOriginAttribution, validateOriginAttribution } from '$lib/server/origin-attribution';
import { runStudioOwnedMediaUpload } from '$lib/server/owned-media-upload';
import {
	completeCubiPairingHandoff,
	consumeAutoConnectBootstrapFile
} from '$lib/server/studio-pairing-client';
import { getStudioStore } from '$lib/server/studio-store';
import { resolveDefaultCubiSiteUrl } from '$lib/studio/config';
import {
	type RawExplicitOcmeAllocation,
	validateExplicitOcmeAllocations
} from '$lib/studio/split-validation';
import type { RequestHandler } from './$types';

function parseValidatedOcmeDidArray(
	raw: unknown,
	fieldName: string
): { ok: true; dids: string[] } | { ok: false; error: string } {
	if (!Array.isArray(raw)) return { ok: true, dids: [] };
	const deduped = new Set<string>();
	for (const entry of raw) {
		const check = validateOcmeDid(entry, fieldName);
		if (!check.ok) return { ok: false, error: check.error };
		deduped.add(check.did);
	}
	return { ok: true, dids: Array.from(deduped) };
}

/**
 * Seed batch Showrunner dispatch with the release's existing placements so local
 * SQLite state never drops Showrunners it was already published to.
 */
function priorShowrunnerSites(store: ReturnType<typeof getStudioStore>, contentDid: string): string[] {
	try {
		return store.getPublishedShowrunnerSites(contentDid);
	} catch {
		return [];
	}
}

interface BatchShowrunnerDispatchResult {
	contentDid: string;
	siteDid: string;
	ok: boolean;
	reviewPending?: boolean;
	approvalUrl?: string;
	proposalId?: string;
	error?: string;
}

async function dispatchShowrunnersBatch(params: {
	origin: string;
	contentDids: string[];
	siteDids: string[];
	mode: 'propose' | 'publish';
	labels: Record<string, string>;
	store: ReturnType<typeof getStudioStore>;
}): Promise<{
	mode: 'propose' | 'publish';
	totalDispatches: number;
	succeededCount: number;
	failedCount: number;
	reviewPendingCount: number;
	results: BatchShowrunnerDispatchResult[];
}> {
	const results: BatchShowrunnerDispatchResult[] = [];
	let succeededCount = 0;
	let reviewPendingCount = 0;

	for (const contentDid of params.contentDids) {
		let publishedSites: string[] = priorShowrunnerSites(params.store, contentDid);
		for (const siteDid of params.siteDids) {
			try {
				if (params.mode === 'propose') {
					const res = await proposeShowrunnerPublish(params.origin, {
						contentDid,
						siteDid,
						showrunnerLabel: params.labels[siteDid]
					});
					if (res.ok) succeededCount += 1;
					results.push({
						contentDid,
						siteDid,
						ok: res.ok,
						...(res.approvalUrl ? { approvalUrl: res.approvalUrl } : {}),
						...(res.proposalId ? { proposalId: res.proposalId } : {}),
						...(res.error ? { error: res.error } : {})
					});
				} else {
					const res = await publishContentToOcmeShowrunnerTarget({
						siteUrl: params.origin,
						contentDid,
						siteDid,
						action: 'publish',
						publishedSites,
						store: params.store
					});
					if (res.ok) {
						succeededCount += 1;
						if (res.reviewPending) reviewPendingCount += 1;
						if (Array.isArray(res.publishedSites)) {
							publishedSites = res.publishedSites;
						}
					}
					results.push({
						contentDid,
						siteDid,
						ok: res.ok,
						...(res.reviewPending ? { reviewPending: true } : {}),
						...(res.error ? { error: res.error } : {})
					});
				}
			} catch (err) {
				results.push({
					contentDid,
					siteDid,
					ok: false,
					error: err instanceof Error ? err.message : String(err)
				});
			}
		}
	}

	return {
		mode: params.mode,
		totalDispatches: results.length,
		succeededCount,
		failedCount: results.length - succeededCount,
		reviewPendingCount,
		results
	};
}

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/publish/cubi' });
	if (blocked) return blocked;
	const siteUrl = url.searchParams.get('siteUrl')?.trim() || undefined;
	const projectId = url.searchParams.get('projectId')?.trim() || undefined;
	const { status } = resolveCubiBearerToken(siteUrl);
	const store = getStudioStore();
	return json({
		ok: true,
		auth: status,
		catalogSites: store.listCatalogSites(),
		publishedReleases: store.listPublishedReleases(projectId),
		attributionGrants: store.listAttributionGrants(projectId)
	});
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/publish/cubi' });
	if (blocked) return blocked;
	const { request } = event;
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}

	const action = String(body.action ?? '');
	const store = getStudioStore();

	if (action === 'save_token') {
		const siteUrl = typeof body.siteUrl === 'string' && body.siteUrl.trim() ? body.siteUrl.trim() : undefined;
		const res = saveCubiBearerToken(String(body.token ?? ''), siteUrl);
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'trust_paired_site') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		if (!siteUrl) {
			return json({ ok: false, error: 'siteUrl_required' }, { status: 400 });
		}
		let origin: string;
		try {
			origin = normalizeCubiOrigin(siteUrl);
		} catch (err) {
			return json(
				{ ok: false, error: err instanceof Error ? err.message : 'invalid_site_url' },
				{ status: 400 }
			);
		}
		if (new URL(origin).hostname.toLowerCase().includes('--preview.')) {
			return json({ ok: false, error: 'preview_origin_not_allowed' }, { status: 400 });
		}
		const canonicalPlaneOrigin =
			resolveCubiPlane(origin) === 'dev' ? 'https://dev.cubicube.com' : 'https://cubicube.com';
		const { status } = resolveCubiBearerToken(canonicalPlaneOrigin);
		if (!status.configured && !status.hasRefreshToken) {
			return json({ ok: false, error: 'not_authenticated' }, { status: 401 });
		}
		registerTrustedCubiOrigin(origin);
		return json({ ok: true, origin }, { headers: { 'cache-control': 'no-store' } });
	}

	if (action === 'clear_token' || action === 'disconnect') {
		const siteUrl = typeof body.siteUrl === 'string' && body.siteUrl.trim() ? body.siteUrl.trim() : undefined;
		const res = clearCubiAuthTokens(siteUrl);
		return json(res, { status: res.ok ? 200 : 500 });
	}

	if (action === 'disconnect_site') {
		const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
		clearCubiSession();
		if (projectId) {
			try {
				const existing = store.getProject(projectId);
				if (existing) {
					store.updateProjectMeta(projectId, existing.revision, {
						cubiSiteUrl: resolveDefaultCubiSiteUrl()
					});
				}
			} catch {
				// best-effort reset
			}
		}
		return json({ ok: true, disconnected: true }, { headers: { 'cache-control': 'no-store' } });
	}

	if (action === 'check_auto_connect') {
		const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
		const res = await consumeAutoConnectBootstrapFile();
		if (res.connected && res.siteUrl && projectId) {
			try {
				const existing = store.getProject(projectId);
				if (existing) {
					store.updateProjectMeta(projectId, existing.revision, { cubiSiteUrl: res.siteUrl });
				}
			} catch {
				// best-effort project URL sync
			}
		}
		return json({ ok: true, ...res }, { headers: { 'cache-control': 'no-store' } });
	}

	if (action === 'sentinel_start_login') {
		const siteUrl = String(body.siteUrl ?? resolveDefaultCubiSiteUrl()).trim();
		const email = String(body.email ?? '').trim();
		if (!email) return json({ ok: false, error: 'email_required' }, { status: 400 });
		try {
			const res = await startSentinelLogin(siteUrl, email, {
				rememberMe: body.rememberMe !== false
			});
			return json(res, { status: res.ok ? 200 : 400 });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'sentinel_verify') {
		const siteUrl = String(body.siteUrl ?? resolveDefaultCubiSiteUrl()).trim();
		try {
			const res = await pollOrVerifySentinelSession(siteUrl, {
				loginSessionId: typeof body.loginSessionId === 'string' ? body.loginSessionId : undefined,
				transactionId: typeof body.transactionId === 'string' ? body.transactionId : undefined,
				clientToken: typeof body.clientToken === 'string' ? body.clientToken : undefined,
				accessToken: typeof body.accessToken === 'string' ? body.accessToken : undefined,
				refreshToken: typeof body.refreshToken === 'string' ? body.refreshToken : undefined
			});
			// Connect Cubi modal only: after an operator-initiated, magic-link-verified sign-in,
			// trust exactly this origin (never a wildcard) so the stored token is usable for it.
			if (res.ok && body.trustOrigin === true) {
				try {
					registerTrustedCubiOrigin(normalizeCubiOrigin(siteUrl));
				} catch {
					// ignore invalid origin
				}
			}
			return json(res, { status: res.ok ? 200 : 400 });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'sentinel_refresh') {
		const siteUrl = String(body.siteUrl ?? resolveDefaultCubiSiteUrl()).trim();
		try {
			const res = await refreshSentinelToken(siteUrl, {
				refreshToken: typeof body.refreshToken === 'string' ? body.refreshToken : undefined
			});
			return json(res, { status: res.ok ? 200 : 401 });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'search_creators') {
		const siteUrl = String(body.siteUrl ?? resolveDefaultCubiSiteUrl()).trim();
		const query = String(body.query ?? '').trim();
		const limit = Number(body.limit ?? 8);
		const res = await searchOcmeCreators(siteUrl, query, limit);
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'resend_collab_invites') {
		const siteUrl = String(body.siteUrl ?? resolveDefaultCubiSiteUrl()).trim();
		const contentDid = String(body.contentDid ?? '').trim();
		const emails = Array.isArray(body.emails) ? (body.emails as string[]) : undefined;
		if (!contentDid) return json({ ok: false, error: 'contentDid_required' }, { status: 400 });
		const res = await resendOcmeCollabInvites({ siteUrl, contentDid, emails });
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'probe') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		if (!siteUrl) return json({ ok: false, error: 'site_url_required' }, { status: 400 });
		try {
			const result = await probeCreatorCubiSite(siteUrl);
			return json(result);
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'cloud_snapshot') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const gatewayUrl = typeof body.gatewayUrl === 'string' ? body.gatewayUrl : undefined;
		const projectId = typeof body.projectId === 'string' ? body.projectId : undefined;
		if (!siteUrl) return json({ ok: false, error: 'site_url_required' }, { status: 400 });
		try {
			const result = await fetchCubiCloudSnapshot(siteUrl, gatewayUrl);
			if (result.ok) {
				store.runTransaction(() => {
					for (const release of result.releases) {
						const did = String(release.contentDid ?? release.content_did ?? release.did ?? '').trim();
						for (const hash of [release.fileHash, release.file_hash, release.sha256]) {
							if (typeof hash === 'string') store.rememberReleaseHash(result.origin, did, hash.trim());
						}
					}
				});
			}
			return json({
				...result,
				publishedReleases: store.listPublishedReleases(projectId),
				attributionGrants: store.listAttributionGrants(projectId),
				catalogSites: store.listCatalogSites()
			});
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'list_published_releases') {
		const projectId = typeof body.projectId === 'string' ? body.projectId.trim() || undefined : undefined;
		return json({
			ok: true,
			publishedReleases: store.listPublishedReleases(projectId),
			attributionGrants: store.listAttributionGrants(projectId)
		});
	}

	if (action === 'upsert_collection') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const rawSlug = String(body.slug ?? '').trim();
		const slug = rawSlug
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '');
		const title = String(body.title ?? '').trim();
		const kind = String(body.kind ?? 'video_series');
		const visibility = String(body.visibility ?? 'draft');
		const description = typeof body.description === 'string' ? body.description : undefined;
		if (!siteUrl || !slug || !title) {
			return json({ ok: false, error: 'siteUrl, valid slug, and title are required' }, { status: 400 });
		}
		const res = await callCubiMcpTool(siteUrl, 'cubi_upsert_collection', {
			slug,
			title,
			kind,
			visibility,
			...(description ? { description } : {})
		});
		return json(res, { status: res.ok ? 200 : res.status });
	}

	if (action === 'bind_collection') {
		const siteUrl = String(body.siteUrl ?? resolveDefaultCubiSiteUrl()).trim();
		const collectionSlug = String(body.collectionSlug ?? body.slug ?? '').trim();
		const contentDid = String(body.contentDid ?? '').trim();
		if (!collectionSlug || !contentDid) {
			return json({ ok: false, error: 'collectionSlug and contentDid are required' }, { status: 400 });
		}
		try {
			const res = await bindReleaseToCubiCollection(siteUrl, collectionSlug, contentDid, {
				collectionId: typeof body.collectionId === 'string' ? body.collectionId : undefined,
				title: typeof body.title === 'string' ? body.title : undefined,
				kind: typeof body.kind === 'string' ? (body.kind as 'video_series' | 'album') : undefined,
				visibility:
					typeof body.visibility === 'string'
						? (body.visibility as 'public' | 'draft' | 'unlisted' | 'fans_only')
						: undefined,
				existingContentDids: Array.isArray(body.existingContentDids)
					? (body.existingContentDids as string[])
					: undefined,
				customTitle: typeof body.customTitle === 'string' ? body.customTitle : undefined
			});
			let manifestSynced = false;
			if (res.ok && body.syncManifest !== false) {
				const syncRes = await syncCubiManifest(siteUrl);
				manifestSynced = syncRes.ok;
			}
			return json({ ...res, manifestSynced }, { status: res.ok ? 200 : 400 });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'complete_pairing') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const pairCode = String(body.pairCode ?? '').trim();
		const ephemeralKey = String(body.ephemeralKey ?? '').trim();
		const allowCustomOrigin = body.allowCustomOrigin === true;
		const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
		if (!siteUrl || !pairCode || !ephemeralKey) {
			return json(
				{ ok: false, error: 'siteUrl, pairCode, and ephemeralKey are required' },
				{ status: 400, headers: { 'cache-control': 'no-store' } }
			);
		}
		try {
			const result = await completeCubiPairingHandoff({
				siteUrl,
				pairCode,
				ephemeralKey,
				allowCustomOrigin
			});
			if (result.ok && projectId) {
				try {
					const existing = store.getProject(projectId);
					if (existing) {
						store.updateProjectMeta(projectId, existing.revision, { cubiSiteUrl: result.siteUrl });
					}
				} catch {
					// Best-effort project URL sync; OS keyring is already updated.
				}
			}
			return json(result, {
				status: result.ok ? 200 : 400,
				headers: { 'cache-control': 'no-store' }
			});
		} catch (err) {
			return json(
				{ ok: false, error: err instanceof Error ? err.message : String(err) },
				{ status: 500, headers: { 'cache-control': 'no-store' } }
			);
		}
	}

	if (action === 'set_visibility') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const contentDid = String(body.contentDid ?? '').trim();
		const fileHash = String(body.fileHash ?? '')
			.trim()
			.toLowerCase();
		const isPublic =
			typeof body.isPublic === 'boolean'
				? body.isPublic
				: String(body.visibility ?? 'public')
						.trim()
						.toLowerCase() === 'public';
		const isFeatured = typeof body.isFeatured === 'boolean' ? body.isFeatured : undefined;
		if (!siteUrl || !contentDid) {
			return json({ ok: false, error: 'siteUrl and contentDid are required' }, { status: 400 });
		}
		if (!/^[a-f0-9]{64}$/.test(fileHash)) {
			return json(
				{ ok: false, error: 'fileHash (64-character lowercase SHA-256 hex) is required' },
				{ status: 400 }
			);
		}
		const res = await callCubiMcpTool(siteUrl, 'cubi_set_content_visibility', {
			contentDid,
			fileHash,
			isPublic,
			...(isFeatured !== undefined ? { isFeatured } : {})
		});
		return json(res, { status: res.ok ? 200 : res.status });
	}

	if (action === 'set_remix_license') {
		const siteUrl = String(body.siteUrl ?? resolveDefaultCubiSiteUrl()).trim();
		const contentDid = String(body.contentDid ?? '').trim();
		if (!contentDid) {
			return json({ ok: false, error: 'contentDid is required' }, { status: 400 });
		}
		try {
			const payload: OcmeRemixLicenseInput = {
				contentDid,
				remixEnabled: body.remixEnabled !== false,
				allowDjSetDerivative:
					typeof body.allowDjSetDerivative === 'boolean' ? body.allowDjSetDerivative : true,
				allowMusicVideoSync: typeof body.allowMusicVideoSync === 'boolean' ? body.allowMusicVideoSync : true,
				allowOcmeBroadcast: typeof body.allowOcmeBroadcast === 'boolean' ? body.allowOcmeBroadcast : true,
				allowLosslessDownload: Boolean(body.allowLosslessDownload),
				allowAiTraining: Boolean(body.allowAiTraining),
				revShareMode:
					typeof body.revShareMode === 'string'
						? (body.revShareMode as OcmeRemixLicenseInput['revShareMode'])
						: 'pro_rata_audible',
				minAudioPoolBps: typeof body.minAudioPoolBps === 'number' ? body.minAudioPoolBps : 5000,
				minVisualPoolBps: typeof body.minVisualPoolBps === 'number' ? body.minVisualPoolBps : 2500,
				territoryScope: typeof body.territoryScope === 'string' ? body.territoryScope : 'global',
				attributionTemplate:
					typeof body.attributionTemplate === 'string' ? body.attributionTemplate : undefined
			};
			const res = await setOcmeRemixLicense(siteUrl, payload, { store });
			return json(res, { status: res.ok ? 200 : res.status });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'list_catalog_sites') {
		const enabledOnly = Boolean(body.enabledOnly);
		return json({ ok: true, sites: store.listCatalogSites({ enabledOnly }) });
	}

	if (action === 'upsert_catalog_site') {
		const rawOrigin = String(body.origin ?? '').trim();
		if (!rawOrigin) return json({ ok: false, error: 'origin_required' }, { status: 400 });
		try {
			const normalized = normalizeCubiOrigin(rawOrigin);
			validateRemixMediaUrl(normalized);
			const site = store.upsertCatalogSite({
				origin: normalized,
				label: typeof body.label === 'string' ? body.label : undefined,
				enabled: typeof body.enabled === 'boolean' ? body.enabled : true
			});
			return json({ ok: true, site, sites: store.listCatalogSites() });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'remove_catalog_site') {
		const key = String(body.id ?? body.origin ?? '').trim();
		if (!key) return json({ ok: false, error: 'id_or_origin_required' }, { status: 400 });
		const removed = store.removeCatalogSite(key);
		return json({ ok: removed, removed, sites: store.listCatalogSites() }, { status: removed ? 200 : 404 });
	}

	if (action === 'toggle_catalog_site') {
		const key = String(body.id ?? body.origin ?? '').trim();
		if (!key) return json({ ok: false, error: 'id_or_origin_required' }, { status: 400 });
		const site = store.setCatalogSiteEnabled(key, Boolean(body.enabled));
		return json({ ok: Boolean(site), site, sites: store.listCatalogSites() }, { status: site ? 200 : 404 });
	}

	if (action === 'search_remix_catalog') {
		try {
			const res = await searchOcmeRemixCatalog({
				query: typeof body.query === 'string' ? body.query : typeof body.q === 'string' ? body.q : '',
				sites: Array.isArray(body.sites) ? (body.sites as string[]) : undefined,
				cubiSiteUrl:
					typeof body.cubiSiteUrl === 'string'
						? body.cubiSiteUrl
						: typeof body.siteUrl === 'string'
							? body.siteUrl
							: undefined,
				mediaType: typeof body.mediaType === 'string' ? body.mediaType : 'all',
				purpose: typeof body.purpose === 'string' ? body.purpose : 'any',
				genre: typeof body.genre === 'string' ? body.genre : undefined,
				bpmMin: typeof body.bpmMin === 'number' && Number.isFinite(body.bpmMin) ? body.bpmMin : undefined,
				bpmMax: typeof body.bpmMax === 'number' && Number.isFinite(body.bpmMax) ? body.bpmMax : undefined,
				musicalKey: typeof body.musicalKey === 'string' ? body.musicalKey : undefined,
				revShareMode: typeof body.revShareMode === 'string' ? body.revShareMode : undefined,
				limit: typeof body.limit === 'number' ? body.limit : 30,
				store
			});
			return json(res);
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'import_remix_asset') {
		const projectId = String(body.projectId ?? '').trim();
		const item = body.item as OcmeRemixCatalogItem | undefined;
		if (!projectId || !item?.contentDid) {
			return json({ ok: false, error: 'projectId and item.contentDid are required' }, { status: 400 });
		}
		try {
			const res = await importOcmeRemixAsset({
				projectId,
				sceneId: typeof body.sceneId === 'string' ? body.sceneId : null,
				item,
				addToTimeline: Boolean(body.addToTimeline),
				targetBus: body.targetBus === 'voice' || body.targetBus === 'sfx' ? body.targetBus : 'music',
				store
			});
			return json(res, { status: res.ok ? 200 : 400 });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'ocme_upload_publish') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const localFilePath = String(body.localFilePath ?? '').trim();
		const title = String(body.title ?? '').trim();
		if (!siteUrl || !localFilePath || !title) {
			return json({ ok: false, error: 'siteUrl, localFilePath, and title are required' }, { status: 400 });
		}
		const rawAllocations = Array.isArray(body.allocations)
			? (body.allocations as RawExplicitOcmeAllocation[])
			: [];
		const validated = validateExplicitOcmeAllocations(rawAllocations);
		if (!validated.ok) {
			return json(
				{
					ok: false,
					error: validated.error,
					invalidCollaborators: validated.invalidCollaborators
				},
				{ status: 400 }
			);
		}
		const allocations = validated.allocations;
		let validatedDerivations: OcmeDerivationInput[] | undefined;
		let validatedAttributionSegments: OcmeAttributionSegmentInput[] | undefined;
		if (body.derivations !== undefined && !Array.isArray(body.derivations)) {
			return json({ ok: false, error: 'derivations must be an array' }, { status: 400 });
		}
		if (body.attributionSegments !== undefined && !Array.isArray(body.attributionSegments)) {
			return json({ ok: false, error: 'attributionSegments must be an array' }, { status: 400 });
		}
		if (Array.isArray(body.derivations) || Array.isArray(body.attributionSegments)) {
			try {
				const normalizedProvenance = normalizeOcmeDerivationsAndSegmentsForPublish(
					Array.isArray(body.derivations) ? (body.derivations as OcmeDerivationInput[]) : undefined,
					Array.isArray(body.attributionSegments)
						? (body.attributionSegments as OcmeAttributionSegmentInput[])
						: undefined
				);
				validatedDerivations = normalizedProvenance.derivations;
				validatedAttributionSegments = normalizedProvenance.attributionSegments;
			} catch (err) {
				return json(
					{ ok: false, error: err instanceof Error ? err.message : 'Invalid provenance payload' },
					{ status: 400 }
				);
			}
		}
		const remixLicense =
			body.remixLicense && typeof body.remixLicense === 'object'
				? (body.remixLicense as Omit<OcmeRemixLicenseInput, 'contentDid'> & { enabled?: boolean })
				: undefined;
		let validatedOriginAttribution: CanonicalOriginAttribution | undefined;
		if (body.originAttribution !== undefined && body.originAttribution !== null) {
			const originCheck = validateOriginAttribution(body.originAttribution);
			if (!originCheck.ok) {
				return json({ ok: false, error: originCheck.error }, { status: 400 });
			}
			validatedOriginAttribution = originCheck.originAttribution;
		}
		try {
			const res = await uploadAndPublishToOcme({
				siteUrl,
				gatewayUrl: typeof body.gatewayUrl === 'string' ? body.gatewayUrl : undefined,
				localFilePath,
				audioProxyPath: typeof body.audioProxyPath === 'string' ? body.audioProxyPath : null,
				peaksPath: typeof body.peaksPath === 'string' ? body.peaksPath : null,
				title,
				description: typeof body.description === 'string' ? body.description : undefined,
				genre: typeof body.genre === 'string' ? body.genre : 'music_video',
				keywords: Array.isArray(body.keywords) ? (body.keywords as string[]) : [],
				allocations,
				derivations: validatedDerivations,
				attributionSegments: validatedAttributionSegments,
				originAttribution: validatedOriginAttribution,
				collectionSlug: typeof body.collectionSlug === 'string' ? body.collectionSlug : undefined,
				collectionTitle: typeof body.collectionTitle === 'string' ? body.collectionTitle : undefined,
				remixLicense,
				syncManifest: typeof body.syncManifest === 'boolean' ? body.syncManifest : undefined,
				projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
				expectedSha256: typeof body.expectedSha256 === 'string' ? body.expectedSha256 : undefined,
				renderReceiptId: typeof body.renderReceiptId === 'string' ? body.renderReceiptId : undefined,
				attachRenditions: body.attachRenditions !== false,
				store
			});
			return json(res, { status: res.ok ? 200 : 400 });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'upload_rendition') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const localFilePath = String(body.localFilePath ?? '').trim();
		const contentDid = String(body.contentDid ?? '').trim();
		const hint = String(body.hint ?? 'video_proxy') as 'audio_proxy' | 'video_proxy' | 'peaks_json' | 'image';
		const fileHash = typeof body.fileHash === 'string' ? body.fileHash : undefined;

		if (!siteUrl || !localFilePath || !contentDid) {
			return json(
				{ ok: false, error: 'siteUrl, localFilePath, and contentDid are required' },
				{ status: 400 }
			);
		}
		try {
			const result = await uploadRenditionToCreatorCubi({
				siteUrl,
				localFilePath,
				hint,
				contentDid,
				renderReceiptId: typeof body.renderReceiptId === 'string' ? body.renderReceiptId : undefined,
				store,
				fileHash
			});
			return json(result, { status: result.ok ? 200 : result.status });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'publish_target') {
		const originCheck = resolveTrustedCubiSiteOrigin(body.siteUrl, store);
		if (!originCheck.ok) {
			return json({ ok: false, error: originCheck.error }, { status: originCheck.status });
		}
		const contentDidCheck = validateOcmeDid(body.contentDid, 'contentDid');
		if (!contentDidCheck.ok) {
			return json({ ok: false, error: contentDidCheck.error }, { status: 400 });
		}
		const siteDidCheck = validateOcmeDid(body.siteDid, 'Showrunner siteDid');
		if (!siteDidCheck.ok) {
			return json({ ok: false, error: siteDidCheck.error }, { status: 400 });
		}
		const contentDid = contentDidCheck.did;
		const siteDid = siteDidCheck.did;
		const targetAction = body.targetAction === 'unpublish' ? 'unpublish' : 'publish';
		const seededSites = Array.from(
			new Set([
				...priorShowrunnerSites(store, contentDid),
				...(Array.isArray(body.publishedSites)
					? (body.publishedSites as unknown[])
							.map((s) => (typeof s === 'string' ? s.trim() : ''))
							.filter(Boolean)
					: [])
			])
		);
		try {
			const res = await publishContentToOcmeShowrunnerTarget({
				siteUrl: originCheck.origin,
				contentDid,
				siteDid,
				action: targetAction,
				showrunnerDid: typeof body.showrunnerDid === 'string' ? body.showrunnerDid : undefined,
				showrunnerSlug: typeof body.showrunnerSlug === 'string' ? body.showrunnerSlug : undefined,
				publishedSites: seededSites,
				reason: typeof body.reason === 'string' ? body.reason : undefined,
				requesterEmail: typeof body.requesterEmail === 'string' ? body.requesterEmail : undefined,
				store
			});
			return json(res, { status: res.status });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'propose_showrunner_publish') {
		const originCheck = resolveTrustedCubiSiteOrigin(body.siteUrl, store);
		if (!originCheck.ok) {
			return json({ ok: false, error: originCheck.error }, { status: originCheck.status });
		}
		const contentDidCheck = validateOcmeDid(body.contentDid, 'contentDid');
		if (!contentDidCheck.ok) {
			return json({ ok: false, error: contentDidCheck.error }, { status: 400 });
		}
		const siteDidCheck = validateOcmeDid(body.siteDid, 'Showrunner siteDid');
		if (!siteDidCheck.ok) {
			return json({ ok: false, error: siteDidCheck.error }, { status: 400 });
		}
		const contentDid = contentDidCheck.did;
		const siteDid = siteDidCheck.did;
		try {
			const res = await proposeShowrunnerPublish(originCheck.origin, {
				contentDid,
				siteDid,
				showrunnerLabel: typeof body.showrunnerLabel === 'string' ? body.showrunnerLabel : undefined
			});
			return json(res, { status: res.ok ? 200 : res.status });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'batch_publish_showrunners') {
		const originCheck = resolveTrustedCubiSiteOrigin(body.siteUrl, store);
		if (!originCheck.ok) {
			return json({ ok: false, error: originCheck.error }, { status: originCheck.status });
		}
		const contentDidsCheck = parseValidatedOcmeDidArray(body.contentDids, 'contentDid');
		if (!contentDidsCheck.ok) {
			return json({ ok: false, error: contentDidsCheck.error }, { status: 400 });
		}
		const siteDidsCheck = parseValidatedOcmeDidArray(body.siteDids, 'Showrunner siteDid');
		if (!siteDidsCheck.ok) {
			return json({ ok: false, error: siteDidsCheck.error }, { status: 400 });
		}
		const contentDids = contentDidsCheck.dids;
		const siteDids = siteDidsCheck.dids;
		const mode: 'propose' | 'publish' = body.mode === 'propose' ? 'propose' : 'publish';
		const labels =
			body.showrunnerLabels && typeof body.showrunnerLabels === 'object'
				? (body.showrunnerLabels as Record<string, string>)
				: {};
		if (contentDids.length === 0 || siteDids.length === 0) {
			return json(
				{ ok: false, error: 'At least one contentDid and one concrete Showrunner siteDid are required' },
				{ status: 400 }
			);
		}

		const batch = await dispatchShowrunnersBatch({
			origin: originCheck.origin,
			contentDids,
			siteDids,
			mode,
			labels,
			store
		});

		return json({
			ok: batch.succeededCount > 0,
			...batch
		});
	}

	if (action === 'bulk_port_scan') {
		const folderPath = String(body.folderPath ?? '').trim();
		if (!folderPath) return json({ ok: false, error: 'folderPath_required' }, { status: 400 });
		const res = scanLocalFolderForBulkPort(folderPath, {
			maxFiles: typeof body.maxFiles === 'number' ? body.maxFiles : 100,
			maxDepth: typeof body.maxDepth === 'number' ? body.maxDepth : 3
		});
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'bulk_port_execute') {
		const originCheck = resolveTrustedCubiSiteOrigin(body.siteUrl, store);
		if (!originCheck.ok) {
			return json({ ok: false, error: originCheck.error }, { status: originCheck.status });
		}
		const showrunnerSiteDidsCheck = parseValidatedOcmeDidArray(body.showrunnerSiteDids, 'Showrunner siteDid');
		if (!showrunnerSiteDidsCheck.ok) {
			return json({ ok: false, error: showrunnerSiteDidsCheck.error }, { status: 400 });
		}
		const siteUrl = originCheck.origin;
		const rawAllocations = Array.isArray(body.allocations)
			? (body.allocations as RawExplicitOcmeAllocation[])
			: [];
		const validated = validateExplicitOcmeAllocations(rawAllocations);
		if (!validated.ok) {
			return json(
				{
					ok: false,
					error: validated.error,
					invalidCollaborators: validated.invalidCollaborators
				},
				{ status: 400 }
			);
		}
		const remixLicense =
			body.remixLicense && typeof body.remixLicense === 'object'
				? (body.remixLicense as Omit<OcmeRemixLicenseInput, 'contentDid'> & { enabled?: boolean })
				: undefined;
		let validatedOriginAttribution: CanonicalOriginAttribution | undefined;
		if (body.originAttribution !== undefined && body.originAttribution !== null) {
			const originCheck = validateOriginAttribution(body.originAttribution);
			if (!originCheck.ok) {
				return json({ ok: false, error: originCheck.error }, { status: 400 });
			}
			validatedOriginAttribution = originCheck.originAttribution;
		}
		try {
			const res = await bulkPortLocalFilesToOcme({
				siteUrl,
				gatewayUrl: typeof body.gatewayUrl === 'string' ? body.gatewayUrl : undefined,
				folderPath: typeof body.folderPath === 'string' ? body.folderPath : undefined,
				files: Array.isArray(body.files)
					? (body.files as Array<{ localPath: string; title?: string; genre?: string }>)
					: undefined,
				allocations: validated.allocations,
				collectionSlug: typeof body.collectionSlug === 'string' ? body.collectionSlug : undefined,
				collectionTitle: typeof body.collectionTitle === 'string' ? body.collectionTitle : undefined,
				collectionKind:
					typeof body.collectionKind === 'string'
						? (body.collectionKind as 'album' | 'ep' | 'single' | 'mix' | 'video_series' | 'playlist')
						: 'album',
				remixLicense,
				originAttribution: validatedOriginAttribution,
				genre: typeof body.genre === 'string' ? body.genre : 'audio_release',
				keywords: Array.isArray(body.keywords) ? (body.keywords as string[]) : [],
				projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
				store
			});

			const showrunnerSiteDids = showrunnerSiteDidsCheck.dids;
			const showrunnerMode: 'propose' | 'publish' = body.showrunnerMode === 'propose' ? 'propose' : 'publish';
			const showrunnerLabels =
				body.showrunnerLabels && typeof body.showrunnerLabels === 'object'
					? (body.showrunnerLabels as Record<string, string>)
					: {};

			let showrunnerDispatches: Awaited<ReturnType<typeof dispatchShowrunnersBatch>> | undefined;

			if (res.ok && showrunnerSiteDids.length > 0) {
				const mintedDids = res.results.filter((r) => r.ok && r.contentDid).map((r) => r.contentDid!);
				if (mintedDids.length > 0) {
					showrunnerDispatches = await dispatchShowrunnersBatch({
						origin: siteUrl,
						contentDids: mintedDids,
						siteDids: showrunnerSiteDids,
						mode: showrunnerMode,
						labels: showrunnerLabels,
						store
					});
				}
			}

			return json(showrunnerDispatches ? { ...res, showrunnerDispatches } : res, {
				status: res.ok ? 200 : 400
			});
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'upload_owned_media') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const localFilePath = String(body.localFilePath ?? body.filePath ?? '').trim();
		if (!siteUrl || !localFilePath) {
			return json({ ok: false, error: 'siteUrl and localFilePath are required' }, { status: 400 });
		}
		try {
			const res = await runStudioOwnedMediaUpload({
				siteUrl,
				localFilePath,
				fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
				projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
				partSizeBytes:
					typeof body.partSizeBytes === 'number' && Number.isFinite(body.partSizeBytes)
						? body.partSizeBytes
						: undefined,
				autoWaitOnRateLimit: body.autoWaitOnRateLimit === true,
				async: body.async !== false
			});
			return json(res, { status: res.async ? 202 : 200 });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const status = message.includes('auth_required') ? 401 : 400;
			return json({ ok: false, error: message }, { status });
		}
	}

	return json({ ok: false, error: `unsupported_action:${action}` }, { status: 400 });
};

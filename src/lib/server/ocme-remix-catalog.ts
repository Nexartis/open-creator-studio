// SPDX-License-Identifier: MIT
// Federated OCME Remix Catalog Search (`ocme-remix-catalog-v1` / `ocme-license-v1`)
// and Cleared Derivative Asset Importer for Open Creator Studio.

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { extname, join } from 'node:path';
import { allocateHamiltonBasisPoints, TOTAL_BASIS_POINTS } from '@open-creator-studio/platform-ports';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { normalizeCubiOrigin } from '$lib/server/creator-cubi-client';
import {
	getStudioStore,
	resolveMediaRoot,
	type AttributionGrantRecord,
	type StudioStore
} from '$lib/server/studio-store';
import type {
	CreatorProject,
	LocalAssetRecord,
	SplitCollaborator,
	StudioTimeline,
	TimelineAudioClip,
	TimelineVideoClip
} from '$lib/studio/types';

export const OCME_REMIX_CATALOG_SCHEMA = 'ocme-remix-catalog-v1';
export const OCME_REMIX_POLICY_VERSION = 'ocme-license-v1';

export type OcmeRemixRevShareMode =
	| 'pro_rata_audible'
	| 'fixed_pool_bps'
	| 'equal_split'
	| 'negotiated';

export type OcmeRemixPurpose =
	| 'any'
	| 'dj_set_derivative'
	| 'music_video_sync'
	| 'ocme_broadcast'
	| 'lossless_download';

export interface OcmeRemixLicenseRule {
	contentDid: string;
	policyVersion: string;
	governanceFramework: string;
	remixEnabled: boolean;
	allowDjSetDerivative: boolean;
	allowMusicVideoSync: boolean;
	allowOcmeBroadcast: boolean;
	allowLosslessDownload: boolean;
	allowAiTraining: boolean;
	revShareMode: OcmeRemixRevShareMode | string;
	minAudioPoolBps: number;
	minVisualPoolBps: number;
	territoryScope: string;
	attributionRequired: boolean;
	attributionTemplate: string | null;
	licenseRuleId: string;
	consentReceiptSha256: string;
}

export interface OcmeRemixCatalogItem {
	contentDid: string;
	fileHash: string;
	shortCode: string | null;
	title: string;
	description: string | null;
	genre: string | null;
	keywords: string[];
	mediaType: 'audio' | 'video' | string;
	durationSeconds: number | null;
	shareScale: number;
	c2paStatus: 'verified' | 'self_asserted' | 'none' | string;
	creator: {
		name: string;
		email: string;
		did: string | null;
	};
	sourceSite: {
		slug: string | null;
		title: string | null;
		origin: string;
		showcaseUrl: string | null;
	};
	audioMetadata: Record<string, unknown> | null;
	media: {
		fileName: string | null;
		mimeType: string | null;
		fileSize: number | null;
		sha256: string | null;
		streamUrl: string | null;
		downloadUrl: string | null;
		peaksUrl: string | null;
		posterUrl: string | null;
		hasArchivalMaster: boolean;
		trustedMediaAccessPath: string | null;
	};
	licenseRule: OcmeRemixLicenseRule;
}

export interface SearchOcmeRemixCatalogOptions {
	query?: string;
	sites?: string[];
	cubiSiteUrl?: string;
	mediaType?: 'all' | 'audio' | 'video' | string;
	purpose?: OcmeRemixPurpose | string;
	genre?: string;
	bpmMin?: number;
	bpmMax?: number;
	musicalKey?: string;
	revShareMode?: OcmeRemixRevShareMode | 'any' | string;
	limit?: number;
	timeoutMs?: number;
	store?: StudioStore;
	fetchImpl?: typeof fetch;
}

export interface SearchOcmeRemixCatalogResult {
	ok: boolean;
	schema: string;
	items: OcmeRemixCatalogItem[];
	sitesQueried: string[];
	succeededSites: string[];
	failedSites: string[];
	totalItems: number;
	errors: Array<{ site: string; error: string }>;
}

function isLoopbackHost(hostname: string): boolean {
	const norm = hostname.replace(/^\[|\]$/g, '').toLowerCase();
	return norm === 'localhost' || norm === '127.0.0.1' || norm === '::1';
}

function isPrivateOrMetadataHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (isLoopbackHost(host)) return false;
	// IPv4 private, link-local, metadata, unspecified ranges
	if (/^10\./.test(host)) return true;
	if (/^127\./.test(host)) return true;
	if (/^0\./.test(host)) return true;
	if (/^169\.254\./.test(host)) return true;
	if (/^192\.168\./.test(host)) return true;
	if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true;
	if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return true;
	// IPv6 link-local / unique-local / unspecified / mapped IPv4 (ONLY for true IPv6 literals containing ':')
	if (host.includes(':')) {
		if (
			host === '::' ||
			/^fe[89ab][0-9a-f]?:/i.test(host) ||
			/^f[cd][0-9a-f]{0,2}:/i.test(host) ||
			host.startsWith('::ffff:')
		) {
			return true;
		}
	}
	if (host === 'metadata.google.internal' || host.endsWith('.internal')) return true;
	return false;
}

/**
 * Strict SSRF guard for OCME Remix Catalog site origins and media download/stream URLs.
 * Allows https:// on public hosts or http(s):// on loopback hosts; refuses private/metadata IPs
 * and embedded credentials.
 */
export function validateRemixMediaUrl(rawUrl: string, fallbackOrigin?: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) throw new Error('Empty media URL.');
	const parsed = fallbackOrigin ? new URL(trimmed, fallbackOrigin) : new URL(trimmed);
	if (parsed.username || parsed.password) {
		throw new Error('Credentials in media URL are not allowed.');
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
	}
	if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
		throw new Error('Plaintext http:// media URLs are only allowed for loopback hosts.');
	}
	if (isPrivateOrMetadataHost(parsed.hostname)) {
		throw new Error(`Private or link-local host refused: ${parsed.hostname}`);
	}
	return parsed.toString();
}

function resolveOptionalSafeUrl(raw: unknown, baseOrigin: string): string | null {
	if (typeof raw !== 'string' || !raw.trim()) return null;
	try {
		return validateRemixMediaUrl(raw.trim(), baseOrigin);
	} catch {
		return null;
	}
}

function normalizeCatalogItem(raw: Record<string, unknown>, siteOrigin: string, siteTitle: string | null): OcmeRemixCatalogItem | null {
	const contentDid = String(raw.contentDid ?? raw.did ?? '').trim();
	if (!contentDid) return null;

	const rawCreator = (raw.creator && typeof raw.creator === 'object' ? raw.creator : {}) as Record<string, unknown>;
	const rawSourceSite = (raw.sourceSite && typeof raw.sourceSite === 'object' ? raw.sourceSite : {}) as Record<string, unknown>;
	const rawMedia = (raw.media && typeof raw.media === 'object' ? raw.media : {}) as Record<string, unknown>;
	const rawLicense = (raw.licenseRule && typeof raw.licenseRule === 'object' ? raw.licenseRule : {}) as Record<string, unknown>;

	let itemSiteOrigin = siteOrigin;
	if (typeof rawSourceSite.origin === 'string' && rawSourceSite.origin.trim()) {
		try {
			itemSiteOrigin = normalizeCubiOrigin(rawSourceSite.origin.trim());
		} catch {
			itemSiteOrigin = siteOrigin;
		}
	}

	const title = String(raw.title ?? contentDid).trim();
	const mediaTypeRaw = String(raw.mediaType ?? 'audio').trim().toLowerCase();
	const mediaType = mediaTypeRaw === 'video' ? 'video' : 'audio';

	const licenseRule: OcmeRemixLicenseRule = {
		contentDid: String(rawLicense.contentDid ?? contentDid).trim(),
		policyVersion: String(rawLicense.policyVersion ?? OCME_REMIX_POLICY_VERSION),
		governanceFramework: String(rawLicense.governanceFramework ?? 'ocme-revenue-splits-v1'),
		remixEnabled: rawLicense.remixEnabled !== false,
		allowDjSetDerivative: rawLicense.allowDjSetDerivative !== false,
		allowMusicVideoSync: rawLicense.allowMusicVideoSync !== false,
		allowOcmeBroadcast: rawLicense.allowOcmeBroadcast !== false,
		allowLosslessDownload: Boolean(rawLicense.allowLosslessDownload),
		allowAiTraining: Boolean(rawLicense.allowAiTraining),
		revShareMode: String(rawLicense.revShareMode ?? 'pro_rata_audible'),
		minAudioPoolBps: Math.max(0, Math.min(10_000, Math.round(Number(rawLicense.minAudioPoolBps ?? 5000) || 0))),
		minVisualPoolBps: Math.max(0, Math.min(10_000, Math.round(Number(rawLicense.minVisualPoolBps ?? 2500) || 0))),
		territoryScope: String(rawLicense.territoryScope ?? 'global'),
		attributionRequired: rawLicense.attributionRequired !== false,
		attributionTemplate:
			typeof rawLicense.attributionTemplate === 'string' && rawLicense.attributionTemplate.trim()
				? rawLicense.attributionTemplate.trim()
				: null,
		licenseRuleId: String(rawLicense.licenseRuleId ?? `rule-${contentDid}`),
		consentReceiptSha256: String(
			rawLicense.consentReceiptSha256 ??
				createHash('sha256').update(`${contentDid}:${itemSiteOrigin}`).digest('hex')
		)
	};

	const durationNum = Number(raw.durationSeconds);

	return {
		contentDid,
		fileHash: String(raw.fileHash ?? rawMedia.sha256 ?? '').trim(),
		shortCode: typeof raw.shortCode === 'string' ? raw.shortCode : null,
		title,
		description: typeof raw.description === 'string' ? raw.description : null,
		genre: typeof raw.genre === 'string' ? raw.genre : null,
		keywords: Array.isArray(raw.keywords)
			? raw.keywords.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
			: [],
		mediaType,
		durationSeconds: Number.isFinite(durationNum) && durationNum > 0 ? durationNum : null,
		shareScale: Number(raw.shareScale ?? TOTAL_BASIS_POINTS) || TOTAL_BASIS_POINTS,
		c2paStatus: String(raw.c2paStatus ?? 'none'),
		creator: {
			name: String(rawCreator.name ?? 'OCME Creator').trim() || 'OCME Creator',
			email: String(rawCreator.email ?? '').trim().toLowerCase(),
			did: typeof rawCreator.did === 'string' && rawCreator.did.trim() ? rawCreator.did.trim() : null
		},
		sourceSite: {
			slug: typeof rawSourceSite.slug === 'string' ? rawSourceSite.slug : null,
			title:
				(typeof rawSourceSite.title === 'string' && rawSourceSite.title.trim()) ||
				siteTitle ||
				new URL(itemSiteOrigin).host,
			origin: itemSiteOrigin,
			showcaseUrl: resolveOptionalSafeUrl(rawSourceSite.showcaseUrl, itemSiteOrigin)
		},
		audioMetadata:
			raw.audioMetadata && typeof raw.audioMetadata === 'object'
				? (raw.audioMetadata as Record<string, unknown>)
				: null,
		media: {
			fileName: typeof rawMedia.fileName === 'string' ? rawMedia.fileName : null,
			mimeType: typeof rawMedia.mimeType === 'string' ? rawMedia.mimeType : null,
			fileSize: Number.isFinite(Number(rawMedia.fileSize)) ? Number(rawMedia.fileSize) : null,
			sha256: typeof rawMedia.sha256 === 'string' ? rawMedia.sha256 : null,
			streamUrl: resolveOptionalSafeUrl(rawMedia.streamUrl, itemSiteOrigin),
			downloadUrl: resolveOptionalSafeUrl(rawMedia.downloadUrl, itemSiteOrigin),
			peaksUrl: resolveOptionalSafeUrl(rawMedia.peaksUrl, itemSiteOrigin),
			posterUrl: resolveOptionalSafeUrl(rawMedia.posterUrl, itemSiteOrigin),
			hasArchivalMaster: Boolean(rawMedia.hasArchivalMaster),
			trustedMediaAccessPath:
				typeof rawMedia.trustedMediaAccessPath === 'string' ? rawMedia.trustedMediaAccessPath : null
		},
		licenseRule
	};
}

/**
 * Federated parallel fan-out search across enabled Creator Cubi v2 `ocme-remix-catalog-v1` endpoints.
 */
export async function searchOcmeRemixCatalog(
	options: SearchOcmeRemixCatalogOptions
): Promise<SearchOcmeRemixCatalogResult> {
	const store = options.store ?? getStudioStore();
	const fetchImpl = options.fetchImpl ?? fetch;
	const timeoutMs = Math.max(1000, Math.min(20_000, options.timeoutMs ?? 8000));
	const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 30)));

	const rawCandidates: string[] = [];
	if (Array.isArray(options.sites) && options.sites.length > 0) {
		rawCandidates.push(...options.sites);
	} else {
		for (const site of store.listCatalogSites({ enabledOnly: true })) {
			rawCandidates.push(site.origin);
		}
		if (options.cubiSiteUrl?.trim()) {
			rawCandidates.push(options.cubiSiteUrl.trim());
		}
	}

	const validOrigins: string[] = [];
	const seenOrigins = new Set<string>();
	const failedSites: string[] = [];
	const errors: Array<{ site: string; error: string }> = [];

	for (const rawSite of rawCandidates) {
		const trimmed = rawSite.trim();
		if (!trimmed) continue;
		try {
			const origin = normalizeCubiOrigin(trimmed);
			// Also apply private/metadata host check
			validateRemixMediaUrl(origin);
			if (!seenOrigins.has(origin)) {
				seenOrigins.add(origin);
				validOrigins.push(origin);
			}
		} catch (err) {
			failedSites.push(trimmed);
			errors.push({ site: trimmed, error: err instanceof Error ? err.message : String(err) });
		}
	}

	const buildQueryUrl = (origin: string): string => {
		const params = new URLSearchParams();
		if (options.query?.trim()) params.set('q', options.query.trim());
		if (options.mediaType && options.mediaType !== 'all') params.set('mediaType', options.mediaType);
		if (options.purpose && options.purpose !== 'any') params.set('purpose', options.purpose);
		if (options.genre?.trim()) params.set('genre', options.genre.trim());
		if (typeof options.bpmMin === 'number' && Number.isFinite(options.bpmMin)) {
			params.set('bpmMin', String(options.bpmMin));
		}
		if (typeof options.bpmMax === 'number' && Number.isFinite(options.bpmMax)) {
			params.set('bpmMax', String(options.bpmMax));
		}
		if (options.musicalKey?.trim()) params.set('musicalKey', options.musicalKey.trim());
		if (options.revShareMode && options.revShareMode !== 'any') {
			params.set('revShareMode', options.revShareMode);
		}
		params.set('limit', String(limit));
		return `${origin}/api/remix-catalog?${params.toString()}`;
	};

	const settled = await Promise.allSettled(
		validOrigins.map(async (origin) => {
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), timeoutMs);
			try {
				const res = await fetchImpl(buildQueryUrl(origin), {
					method: 'GET',
					headers: { accept: 'application/json' },
					redirect: 'error',
					signal: ctrl.signal
				});
				if (!res.ok) {
					throw new Error(`catalog_http_${res.status}`);
				}
				const payload = (await res.json()) as {
					schema?: string;
					site?: { title?: string | null; origin?: string | null };
					items?: Array<Record<string, unknown>>;
				};
				const siteTitle = typeof payload.site?.title === 'string' ? payload.site.title : null;
				const rawItems = Array.isArray(payload.items) ? payload.items : [];
				const normalized = rawItems
					.map((entry) => normalizeCatalogItem(entry, origin, siteTitle))
					.filter((item): item is OcmeRemixCatalogItem => Boolean(item));
				return { origin, siteTitle, items: normalized };
			} finally {
				clearTimeout(timer);
			}
		})
	);

	const succeededSites: string[] = [];
	const dedupByDid = new Map<string, OcmeRemixCatalogItem>();
	const persistedOrigins = new Set(store.listCatalogSites().map((s) => s.origin));
	const nowIso = new Date().toISOString();

	for (let i = 0; i < settled.length; i++) {
		const origin = validOrigins[i];
		const outcome = settled[i];
		if (outcome.status === 'fulfilled') {
			succeededSites.push(origin);
			for (const item of outcome.value.items) {
				if (!dedupByDid.has(item.contentDid)) {
					dedupByDid.set(item.contentDid, item);
				}
			}
			if (persistedOrigins.has(origin)) {
				store.upsertCatalogSite({
					origin,
					...(outcome.value.siteTitle ? { label: outcome.value.siteTitle } : {}),
					lastProbedAt: nowIso,
					lastItemCount: outcome.value.items.length
				});
			}
		} else {
			failedSites.push(origin);
			errors.push({
				site: origin,
				error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
			});
		}
	}

	const items = Array.from(dedupByDid.values()).slice(0, limit);
	return {
		ok: succeededSites.length > 0 || (validOrigins.length === 0 && failedSites.length === 0),
		schema: OCME_REMIX_CATALOG_SCHEMA,
		items,
		sitesQueried: [...validOrigins, ...failedSites.filter((s) => !validOrigins.includes(s))],
		succeededSites,
		failedSites,
		totalItems: items.length,
		errors
	};
}

function probeDurationSeconds(filePath: string, fallbackSeconds: number): number {
	const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	try {
		const res = spawnSync(
			ffprobePath,
			['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
			{ encoding: 'utf8', timeout: 5000 }
		);
		if (res.status === 0) {
			const parsed = Number.parseFloat((res.stdout || '').trim());
			if (Number.isFinite(parsed) && parsed > 0) return Number(parsed.toFixed(2));
		}
	} catch {
		// fallback to metadata duration
	}
	return Number.isFinite(fallbackSeconds) && fallbackSeconds > 0 ? Number(fallbackSeconds.toFixed(2)) : 5;
}

function inferExtensionFromItem(item: OcmeRemixCatalogItem, sourceUrl: string): string {
	const mime = (item.media.mimeType || '').toLowerCase();
	if (mime.includes('audio/flac')) return '.flac';
	if (mime.includes('audio/wav') || mime.includes('audio/x-wav')) return '.wav';
	if (mime.includes('audio/mpeg')) return '.mp3';
	if (mime.includes('audio/mp4') || mime.includes('audio/aac')) return '.m4a';
	if (mime.includes('audio/ogg')) return '.ogg';
	if (mime.includes('audio/opus')) return '.opus';
	if (mime.includes('video/mp4')) return '.mp4';
	if (mime.includes('video/webm')) return '.webm';
	if (mime.includes('video/quicktime')) return '.mov';

	const fromName = item.media.fileName ? extname(item.media.fileName).toLowerCase() : '';
	if (fromName && /^\.[a-z0-9]{2,5}$/.test(fromName)) return fromName;

	try {
		const fromUrl = extname(new URL(sourceUrl).pathname).toLowerCase();
		if (fromUrl && /^\.[a-z0-9]{2,5}$/.test(fromUrl)) return fromUrl;
	} catch {
		// ignore
	}
	return item.mediaType === 'video' ? '.mp4' : '.m4a';
}

function sanitizeFileSlug(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 48) || 'ocme-remix-asset'
	);
}

export type MergeUpstreamSplitsResult =
	| { ok: true; splits: SplitCollaborator[]; merged: boolean }
	| { ok: false; error: string };

function matchesCreator(
	row: { did?: string | null; email?: string | null },
	creatorDid?: string | null,
	creatorEmail?: string | null
): boolean {
	const d1 = row.did?.trim();
	const d2 = creatorDid?.trim();
	if (d1 && d2 && d1 === d2) return true;
	const e1 = row.email?.trim().toLowerCase();
	const e2 = creatorEmail?.trim().toLowerCase();
	if (e1 && e2 && e1 === e2) return true;
	return false;
}

export function mergeUpstreamCreatorIntoSplits(
	existingSplits: SplitCollaborator[],
	item: OcmeRemixCatalogItem,
	existingGrants: ReadonlyArray<AttributionGrantRecord> = []
): MergeUpstreamSplitsResult {
	const creatorEmail = item.creator.email?.trim().toLowerCase() || '';
	const creatorDid = item.creator.did?.trim() || undefined;
	const creatorName = item.creator.name?.trim() || 'OCME Upstream Creator';

	const rawPoolBps =
		item.mediaType === 'video'
			? Number(item.licenseRule.minVisualPoolBps)
			: Number(item.licenseRule.minAudioPoolBps);
	if (!Number.isFinite(rawPoolBps) || rawPoolBps < 0 || rawPoolBps > TOTAL_BASIS_POINTS) {
		return {
			ok: false,
			error: `invalid_upstream_licensed_pool_bps:${rawPoolBps}`
		};
	}
	// Honor full licensed pool minimums up to 10,000 bps (NEVER clamp >5000 down to 5000).
	const upstreamTargetBps = rawPoolBps > 0 ? Math.round(rawPoolBps) : 2500;

	// Compute required licensed minimums across already-imported upstream attribution grants
	const existingMinByRowId = new Map<string, number>();
	let existingUpstreamMinTotal = 0;
	const countedOtherGrantKeys = new Set<string>();

	for (const grant of existingGrants) {
		if (grant.contentDid === item.contentDid) continue;
		const grantReqBps = Math.max(
			0,
			Math.min(
				TOTAL_BASIS_POINTS,
				Math.round(
					Number(grant.minAudioPoolBps) > 0
						? Number(grant.minAudioPoolBps)
						: Number(grant.minVisualPoolBps) > 0
							? Number(grant.minVisualPoolBps)
							: 0
				)
			)
		);
		if (grantReqBps <= 0) continue;

		const matchingRow = existingSplits.find((row) =>
			matchesCreator(row, grant.creatorDid, grant.creatorEmail)
		);
		if (matchingRow) {
			const prev = existingMinByRowId.get(matchingRow.id) ?? 0;
			if (grantReqBps > prev) {
				existingUpstreamMinTotal += grantReqBps - prev;
				existingMinByRowId.set(matchingRow.id, grantReqBps);
			}
		} else {
			const grantKey = grant.creatorDid?.trim() || grant.creatorEmail?.trim().toLowerCase() || grant.contentDid;
			if (!countedOtherGrantKeys.has(grantKey)) {
				countedOtherGrantKeys.add(grantKey);
				existingUpstreamMinTotal += grantReqBps;
			}
		}
	}

	const existingMatch = existingSplits.find((s) => matchesCreator(s, creatorDid, creatorEmail));
	if (existingMatch) {
		const prevFloor = existingMinByRowId.get(existingMatch.id) ?? 0;
		const delta = Math.max(0, upstreamTargetBps - prevFloor);
		if (existingUpstreamMinTotal + delta > TOTAL_BASIS_POINTS) {
			return {
				ok: false,
				error: `combined_upstream_license_minimums_exceed_10000_bps:${existingUpstreamMinTotal + delta}`
			};
		}
		return { ok: true, splits: existingSplits, merged: false };
	}

	if (existingUpstreamMinTotal + upstreamTargetBps > TOTAL_BASIS_POINTS) {
		return {
			ok: false,
			error: `combined_upstream_license_minimums_exceed_10000_bps:${existingUpstreamMinTotal + upstreamTargetBps}`
		};
	}

	const upstreamRow: SplitCollaborator = {
		id: `upstream-${sanitizeFileSlug(creatorName)}-${Date.now().toString(36).slice(-4)}`,
		label: `${creatorName} (OCME Remix)`,
		...(creatorEmail ? { email: creatorEmail } : {}),
		role: `Upstream ${item.mediaType === 'video' ? 'Visual' : 'Audio'} Licensor`,
		ocmeRole: 'collaborator',
		...(creatorDid ? { did: creatorDid, registered: true } : {}),
		weight: upstreamTargetBps
	};

	if (existingSplits.length === 0) {
		return {
			ok: true,
			splits: [{ ...upstreamRow, weight: TOTAL_BASIS_POINTS, ocmeRole: 'primary' }],
			merged: true
		};
	}

	// Preserve existing weight <= 0 rows strictly as 0 (NEVER convert 0 to 1!).
	const lockedRows: Array<{ row: SplitCollaborator; minBps: number }> = [];
	const flexibleRows: Array<{ row: SplitCollaborator; weight: number }> = [];

	for (const row of existingSplits) {
		const minBps = existingMinByRowId.get(row.id) ?? 0;
		const w = Number(row.weight);
		if (minBps > 0) {
			lockedRows.push({ row, minBps });
		} else if (Number.isFinite(w) && w > 0) {
			flexibleRows.push({ row, weight: w });
		}
	}

	const lockedTotal = lockedRows.reduce((sum, x) => sum + x.minBps, 0);
	const remainingForFlexible = TOTAL_BASIS_POINTS - upstreamTargetBps - lockedTotal;

	const allocatedById = new Map<string, number>();
	for (const { row, minBps } of lockedRows) {
		allocatedById.set(row.id, minBps);
	}

	if (flexibleRows.length === 0) {
		// No positive flexible rows: give all remaining bps to the new upstream creator (at least upstreamTargetBps)
		allocatedById.set(upstreamRow.id, TOTAL_BASIS_POINTS - lockedTotal);
	} else if (remainingForFlexible <= 0) {
		allocatedById.set(upstreamRow.id, upstreamTargetBps);
		for (const { row } of flexibleRows) {
			allocatedById.set(row.id, 0);
		}
	} else {
		const flexSum = flexibleRows.reduce((s, x) => s + x.weight, 0);
		const scaledInputs = [
			...flexibleRows.map(({ row, weight }) => ({
				id: row.id,
				label: row.label,
				did: row.did,
				weight: (weight / flexSum) * remainingForFlexible
			})),
			...lockedRows.map(({ row, minBps }) => ({
				id: row.id,
				label: row.label,
				did: row.did,
				weight: minBps
			})),
			{
				id: upstreamRow.id,
				label: upstreamRow.label,
				did: upstreamRow.did,
				weight: upstreamTargetBps
			}
		];
		const hamilton = allocateHamiltonBasisPoints(scaledInputs);
		for (const h of hamilton) {
			allocatedById.set(h.id, h.basisPoints);
		}
	}

	const nextSplits: SplitCollaborator[] = [
		...existingSplits.map((row) => ({
			...row,
			weight: Number(row.weight) <= 0 && !existingMinByRowId.has(row.id) ? 0 : (allocatedById.get(row.id) ?? 0)
		})),
		{
			...upstreamRow,
			weight: allocatedById.get(upstreamRow.id) ?? upstreamTargetBps
		}
	];
	return { ok: true, splits: nextSplits, merged: true };
}

export interface ImportOcmeRemixAssetOptions {
	projectId: string;
	sceneId?: string | null;
	item: OcmeRemixCatalogItem;
	addToTimeline?: boolean;
	targetBus?: 'music' | 'voice' | 'sfx';
	maxBytes?: number;
	store?: StudioStore;
	fetchImpl?: typeof fetch;
}

export interface ImportOcmeRemixAssetResult {
	ok: boolean;
	asset?: LocalAssetRecord;
	grant?: AttributionGrantRecord;
	project?: CreatorProject;
	timeline?: StudioTimeline;
	timelineClip?: TimelineVideoClip | TimelineAudioClip;
	splitsMerged?: boolean;
	error?: string;
}

/**
 * Downloads a remix-cleared OCME catalog asset with SSRF & redirect protection,
 * stores local_assets + attribution_grants in SQLite, merges the upstream creator
 * into the project's 10,000-bps split sheet via Hamilton allocation, and optionally
 * appends a clip directly onto the multitrack timeline.
 */
export async function importOcmeRemixAsset(
	options: ImportOcmeRemixAssetOptions
): Promise<ImportOcmeRemixAssetResult> {
	const store = options.store ?? getStudioStore();
	const fetchImpl = options.fetchImpl ?? fetch;
	const maxBytes = options.maxBytes ?? 250 * 1024 * 1024;

	const project = store.getProject(options.projectId);
	if (!project) {
		return { ok: false, error: `project_not_found:${options.projectId}` };
	}

	const item = options.item;
	if (!item?.contentDid) {
		return { ok: false, error: 'item_contentDid_required' };
	}

	// Fail closed BEFORE downloading if licensed upstream pool minimums exceed 10,000 bps
	const existingGrants = store.listAttributionGrants(project.id);
	const preflightMerge = mergeUpstreamCreatorIntoSplits(project.splits, item, existingGrants);
	if (!preflightMerge.ok) {
		return { ok: false, error: preflightMerge.error };
	}

	const rawMediaUrl = item.media?.downloadUrl || item.media?.streamUrl;
	if (!rawMediaUrl) {
		return { ok: false, error: 'remix_item_missing_media_url' };
	}

	let safeUrl: string;
	try {
		safeUrl = validateRemixMediaUrl(rawMediaUrl, item.sourceSite?.origin);
	} catch (err) {
		return {
			ok: false,
			error: `unsafe_remix_media_url:${err instanceof Error ? err.message : String(err)}`
		};
	}

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 30_000);
	let bytes: Buffer;
	try {
		const res = await fetchImpl(safeUrl, {
			method: 'GET',
			redirect: 'error',
			signal: ctrl.signal
		});
		if (res.status >= 300 && res.status < 400) {
			return { ok: false, error: 'remix_download_redirect_refused' };
		}
		if (!res.ok) {
			return { ok: false, error: `remix_download_http_${res.status}` };
		}
		const contentLen = Number(res.headers.get('content-length') ?? '0');
		if (Number.isFinite(contentLen) && contentLen > maxBytes) {
			ctrl.abort();
			return { ok: false, error: 'remix_asset_exceeds_max_size' };
		}

		// Stream chunks incrementally enforcing maxBytes (NEVER buffer unbounded arrayBuffer())
		if (res.body && typeof res.body.getReader === 'function') {
			const reader = res.body.getReader();
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					if (value && value.byteLength > 0) {
						totalBytes += value.byteLength;
						if (totalBytes > maxBytes) {
							await reader.cancel('remix_asset_exceeds_max_size').catch(() => {});
							ctrl.abort();
							return { ok: false, error: 'remix_asset_exceeds_max_size' };
						}
						chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
					}
				}
			} finally {
				reader.releaseLock();
			}
			if (totalBytes === 0) {
				return { ok: false, error: 'remix_download_empty_body' };
			}
			bytes = Buffer.concat(chunks, totalBytes);
		} else {
			const arr = new Uint8Array(await res.arrayBuffer());
			if (arr.byteLength === 0) {
				return { ok: false, error: 'remix_download_empty_body' };
			}
			if (arr.byteLength > maxBytes) {
				return { ok: false, error: 'remix_asset_exceeds_max_size' };
			}
			bytes = Buffer.from(arr);
		}
	} catch (err) {
		return {
			ok: false,
			error: `remix_download_failed:${err instanceof Error ? err.message : String(err)}`
		};
	} finally {
		clearTimeout(timer);
	}

	const sha256 = createHash('sha256').update(bytes).digest('hex');
	const ext = inferExtensionFromItem(item, safeUrl);
	const destDir = join(resolveMediaRoot(), 'projects', project.slug, 'assets', 'ocme-remix');
	mkdirSync(destDir, { recursive: true });
	const safeName = `${sanitizeFileSlug(item.title)}-${sha256.slice(0, 10)}${ext}`;
	const outputPath = join(destDir, safeName);
	writeFileAtomic(outputPath, bytes);

	const durationSeconds = probeDurationSeconds(outputPath, item.durationSeconds ?? 5);
	const nowIso = new Date().toISOString();
	const assetId = `asset-remix-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
	const kind: LocalAssetRecord['kind'] = item.mediaType === 'video' ? 'video' : 'audio';

	const asset: LocalAssetRecord = {
		id: assetId,
		projectId: project.id,
		sceneId: options.sceneId ?? project.scenes[0]?.id ?? null,
		engine: 'ocme-remix',
		kind,
		prompt: `${item.title} · ${item.creator.name}`,
		outputPath,
		sha256,
		durationSeconds,
		elapsedSeconds: 0,
		hearted: false,
		meta: {
			source: 'ocme-remix-catalog-v1',
			contentDid: item.contentDid,
			sourceSiteOrigin: item.sourceSite.origin,
			sourceSiteTitle: item.sourceSite.title,
			creatorName: item.creator.name,
			creatorEmail: item.creator.email,
			creatorDid: item.creator.did,
			licenseRuleId: item.licenseRule.licenseRuleId,
			policyVersion: item.licenseRule.policyVersion,
			revShareMode: item.licenseRule.revShareMode,
			minAudioPoolBps: item.licenseRule.minAudioPoolBps,
			minVisualPoolBps: item.licenseRule.minVisualPoolBps,
			downloadedFrom: safeUrl
		},
		createdAt: nowIso
	};

	const attributionText =
		item.licenseRule.attributionTemplate ||
		`"${item.title}" by ${item.creator.name} (${item.contentDid}) via ${item.sourceSite.origin}`;

	let txResult: {
		ok: boolean;
		grant: AttributionGrantRecord;
		project: CreatorProject;
		splitsMerged: boolean;
		timeline?: StudioTimeline;
		timelineClip?: TimelineVideoClip | TimelineAudioClip;
	};
	try {
		txResult = store.runTransaction(() => {
			store.saveLocalAsset(asset);
			const grant: AttributionGrantRecord = store.saveAttributionGrant({
				id: `grant-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
				projectId: project.id,
				assetId: asset.id,
				contentDid: item.contentDid,
				sourceSiteOrigin: item.sourceSite.origin,
				sourceSiteTitle: item.sourceSite.title,
				creatorName: item.creator.name,
				creatorEmail: item.creator.email,
				creatorDid: item.creator.did,
				licenseRuleId: item.licenseRule.licenseRuleId,
				policyVersion: item.licenseRule.policyVersion,
				consentReceiptSha256: item.licenseRule.consentReceiptSha256,
				revShareMode: item.licenseRule.revShareMode,
				minAudioPoolBps: item.licenseRule.minAudioPoolBps,
				minVisualPoolBps: item.licenseRule.minVisualPoolBps,
				allowDjSetDerivative: item.licenseRule.allowDjSetDerivative,
				allowMusicVideoSync: item.licenseRule.allowMusicVideoSync,
				allowOcmeBroadcast: item.licenseRule.allowOcmeBroadcast,
				allowAiTraining: item.licenseRule.allowAiTraining,
				attributionText,
				upstreamSplits: [
					{
						creatorName: item.creator.name,
						creatorEmail: item.creator.email,
						creatorDid: item.creator.did,
						minAudioPoolBps: item.licenseRule.minAudioPoolBps,
						minVisualPoolBps: item.licenseRule.minVisualPoolBps
					}
				],
				importedSha256: sha256,
				createdAt: nowIso
			});

			let updatedProject = store.getProject(project.id) ?? project;
			let splitsMerged = false;
			if (preflightMerge.merged) {
				const liveMerge = mergeUpstreamCreatorIntoSplits(updatedProject.splits, item, existingGrants);
				if (!liveMerge.ok) {
					throw new Error(`__remix_abort__:${liveMerge.error}`);
				}
				if (liveMerge.merged) {
					const patched = store.updateProjectMeta(updatedProject.id, updatedProject.revision, {
						splits: liveMerge.splits
					});
					if (!patched.ok) {
						throw new Error(`__remix_abort__:split_sheet_update_conflict:${patched.status}`);
					}
					updatedProject = patched.project;
					splitsMerged = true;
				}
			}

			let updatedTimeline: StudioTimeline | undefined;
			let timelineClip: TimelineVideoClip | TimelineAudioClip | undefined;
			if (options.addToTimeline) {
				const tl = store.getTimeline(project.id);
				if (kind === 'video') {
					const startSeconds = tl.videoClips.reduce((acc, c) => acc + c.durationSeconds, 0);
					const clip: TimelineVideoClip = {
						id: `v-remix-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
						label: item.title.slice(0, 32),
						sourcePath: outputPath,
						kind: 'video',
						startSeconds,
						durationSeconds: Math.max(1, durationSeconds),
						transitionIn: tl.videoClips.length === 0 ? 'cut' : 'fade',
						caption: ''
					};
					timelineClip = clip;
					updatedTimeline = store.saveTimeline({
						...tl,
						videoClips: [...tl.videoClips, clip]
					});
				} else {
					const bus = options.targetBus ?? 'music';
					const busClips = tl.audioClips.filter((c) => c.bus === bus);
					const startSeconds = busClips.reduce(
						(maxEnd, c) => Math.max(maxEnd, c.startSeconds + c.durationSeconds),
						0
					);
					const clip: TimelineAudioClip = {
						id: `a-remix-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`,
						bus,
						label: item.title.slice(0, 32),
						sourcePath: outputPath,
						startSeconds,
						durationSeconds: Math.max(1, durationSeconds),
						gainDb: 0,
						muted: false
					};
					timelineClip = clip;
					updatedTimeline = store.saveTimeline({
						...tl,
						audioClips: [...tl.audioClips, clip]
					});
				}
			}

			return {
				ok: true,
				grant,
				project: updatedProject,
				splitsMerged,
				timeline: updatedTimeline,
				timelineClip
			};
		});
	} catch (err) {
		try {
			if (existsSync(outputPath)) unlinkSync(outputPath);
		} catch {
			// best-effort rollback of staged file
		}
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.startsWith('__remix_abort__:')) {
			return {
				ok: false,
				project: store.getProject(project.id) ?? project,
				splitsMerged: false,
				error: msg.slice('__remix_abort__:'.length)
			};
		}
		throw err;
	}

	const { grant, project: updatedProject, splitsMerged, timeline: updatedTimeline, timelineClip } = txResult;

	return {
		ok: true,
		asset,
		grant,
		project: updatedProject,
		...(updatedTimeline ? { timeline: updatedTimeline } : {}),
		...(timelineClip ? { timelineClip } : {}),
		splitsMerged
	};
}

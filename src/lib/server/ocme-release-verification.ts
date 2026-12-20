// SPDX-License-Identifier: MIT
import { z } from 'zod';
import {
	type CubiPlane,
	callCubiMcpTool,
	readOcmeOwnerMetadata,
	resolveCubiPlane,
	resolveTrustedCubiSiteOrigin,
	validateOcmeDid
} from '$lib/server/creator-cubi-client';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';

export const ocmeReleaseVerificationSchema = z.strictObject({
	siteUrl: z.string().trim().min(1).max(2048),
	contentDid: z.string().trim().min(1).max(512).optional(),
	expectedCreatorDid: z.string().trim().min(1).max(512).optional()
});

type Row = Record<string, unknown>;
const row = (value: unknown): value is Row =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (value: unknown) =>
	typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null;
const isPublicStatus = (value: unknown) => value === 'active' || value === 'published';

// Accept legacy and SCID-first identifiers. Never infer an alias or rewrite a DID.
function isDid(value: unknown, kind: 'content' | 'creator', plane: CubiPlane): value is string {
	if (typeof value !== 'string' || !validateOcmeDid(value).ok) return false;
	const match =
		/^did:webvh:(?:z?[1-9A-HJ-NP-Za-km-z]{44,48}:)?(dev|prod|did)\.ocmeregistry\.com:(content|creator):[A-Za-z0-9_.:-]+$/.exec(
			value
		);
	return !!match && match[2] === kind && (match[1] === 'dev' ? 'dev' : 'prod') === plane;
}

// Compare each bound DID, role, rights side and share. A valid sheet can
// have a combined 10,000 bps, or one 10,000 bps pool per rights side.
function credits(sheet: Row, plane: CubiPlane, gateway: boolean): string[] | null {
	if (!Array.isArray(sheet.allocations) || !sheet.allocations.length) return null;
	const totals = new Map<string, number>();
	const keys = new Set<string>();
	const entries: string[] = [];
	for (const item of sheet.allocations) {
		if (
			!row(item) ||
			!isDid(item.creatorDid, 'creator', plane) ||
			item.pendingInvite === true ||
			item.allocationStatus === 'pending_invite'
		)
			return null;
		const { rightsSide, role } = item;
		if (typeof rightsSide !== 'string' || !rightsSide.trim() || typeof role !== 'string' || !role.trim())
			return null;
		const key = JSON.stringify([rightsSide, item.creatorDid]);
		if (keys.has(key)) return null;
		keys.add(key);
		let bps = item.sharesBps;
		if (gateway) {
			const scale = item.shareScale ?? sheet.shareScale;
			if (
				(scale !== 100 && scale !== 10000) ||
				typeof item.shares !== 'number' ||
				(sheet.shareScale !== undefined && sheet.shareScale !== scale)
			)
				return null;
			bps = item.shares * (10000 / scale);
		}
		if (typeof bps !== 'number' || !Number.isInteger(bps) || bps <= 0 || bps > 10000) return null;
		totals.set(rightsSide, (totals.get(rightsSide) ?? 0) + bps);
		entries.push(JSON.stringify([key, role, bps]));
	}
	const pools = Array.from(totals.values());
	if (pools.reduce((sum, n) => sum + n, 0) !== 10000 && pools.some((n) => n !== 10000)) return null;
	return entries.sort();
}

// Creator v2 resolves the showcase DID against current, public files for oEmbed.
// Compare the same-origin embed target as text. Never open the iframe or media.
async function publicShowcase(origin: string, did: string, hash: string, signal: AbortSignal) {
	const url = new URL('/api/oembed', origin);
	url.searchParams.set('url', `${origin}/showcase/${encodeURIComponent(did)}`);
	try {
		const response = await fetch(url.href, { credentials: 'omit', redirect: 'error', signal });
		if (!response.ok) return response.status === 404 ? 'not_public' : 'unavailable';
		const item = await response.json();
		return item?.provider_url === origin &&
			item.version === '1.0' &&
			item.type === 'rich' &&
			typeof item.html === 'string' &&
			item.html.startsWith(`<iframe src="${origin}/embed/${hash}"`)
			? 'matched'
			: 'mismatch';
	} catch {
		return 'unavailable';
	}
}

export async function verifyOcmeRelease(
	args: z.infer<typeof ocmeReleaseVerificationSchema>,
	caller?: AbortSignal
) {
	const target = resolveTrustedCubiSiteOrigin(args.siteUrl);
	if (!target.ok) return { ok: false, error: 'untrusted_or_invalid_cubi_origin' };
	const { origin } = target;
	if (
		!origin.startsWith('https://') ||
		new URL(origin).port ||
		(args.siteUrl !== origin && args.siteUrl !== `${origin}/`)
	) {
		return { ok: false, error: 'exact_https_origin_required' };
	}
	const plane = resolveCubiPlane(origin);
	if (
		(args.contentDid && !isDid(args.contentDid, 'content', plane)) ||
		(args.expectedCreatorDid && !isDid(args.expectedCreatorDid, 'creator', plane))
	) {
		return { ok: false, error: 'invalid_or_cross_environment_did' };
	}
	if (caller?.aborted) return { ok: false, error: 'cancelled' };
	try {
		await assertSafeOutboundUrl(origin, { resolveDns: true, allowOfflineDnsFailure: false });
	} catch {
		return { ok: false, error: 'unsafe_or_unresolved_cubi_origin' };
	}
	const signal = caller ?? AbortSignal.timeout(30000);
	async function tenant(name: string, params: Row): Promise<Row | null> {
		if (signal.aborted) return null;
		const result = await callCubiMcpTool(origin, name, params, {
			allowRefreshRetry: false,
			fetchImpl: (url, init) =>
				fetch(url, {
					...init,
					signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
				})
		});
		const body = result.data;
		return result.ok && row(body) && body.ok === true && body.mode === 'executed' && row(body.data)
			? body.data
			: null;
	}
	const list = await tenant('cubi_list_releases', { onlyPublic: true, limit: 200 });
	if (!Array.isArray(list?.releases)) {
		return {
			ok: false,
			origin,
			error: signal.aborted ? 'cancelled' : 'authenticated_release_list_unavailable'
		};
	}
	const eligible = list.releases.filter(
		(entry): entry is Row =>
			row(entry) &&
			entry.isOwner === true &&
			entry.isPublic === true &&
			isPublicStatus(entry.status) &&
			isDid(entry.did, 'content', plane) &&
			(!args.contentDid || entry.did === args.contentDid)
	);
	const release = eligible[0];
	const did = release && typeof release.did === 'string' ? release.did : null;
	if (did && list.releases.filter((entry) => entry?.did === did).length !== 1) {
		return { ok: false, origin, error: 'ambiguous_tenant_work' };
	}
	const hash = sha256(release?.fileHash);
	// Individual read deadlines retain independent tenant evidence during a gateway outage.
	const metadataSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
	const [gateway, showcase, audit, proof] = await Promise.all([
		readOcmeOwnerMetadata(origin, did, metadataSignal).catch(() => ({ profile: null, work: null })),
		did && hash ? publicShowcase(origin, did, hash, metadataSignal) : 'unavailable',
		did ? tenant('cubi_audit_split_sheet', { contentDid: did }) : null,
		did ? tenant('cubi_get_media_provenance', { contentDid: did }) : null
	]);
	if (signal.aborted) return { ok: false, origin, error: 'cancelled' };
	const { profile, work } = gateway;
	const creatorDid = isDid(profile?.did, 'creator', plane) ? profile.did : null;
	const ownerMatches =
		creatorDid !== null && (!args.expectedCreatorDid || args.expectedCreatorDid === creatorDid);
	const workMatches =
		work &&
		work.did === did &&
		work.isOwner === true &&
		isPublicStatus(work.status) &&
		creatorDid &&
		work.creatorDid === creatorDid &&
		hash &&
		Array.isArray(work.mediaFiles) &&
		work.mediaFiles.some((file) => row(file) && sha256(file.fileHash) === hash);
	const sheet = row(audit?.splitSheet) ? audit.splitSheet : null;
	const tenantCredits =
		sheet &&
		audit?.contentDid === did &&
		audit.status === release?.status &&
		sheet.valid === true &&
		sheet.hasAllocations === true &&
		sheet.totalBps === 10000 &&
		sheet.shareScale === 10000
			? credits(sheet, plane, false)
			: null;
	const gatewayCredits =
		row(work?.splitSheet) &&
		work.did === did &&
		work.isOwner === true &&
		(work.pendingCollaborators === undefined ||
			(Array.isArray(work.pendingCollaborators) && !work.pendingCollaborators.length))
			? credits(work.splitSheet, plane, true)
			: null;
	const record = row(proof?.record) ? proof.record : null;
	const status = release?.c2paStatus;
	const c2paStatus = status === 'verified' || status === 'self_asserted' || status === 'none' ? status : null;
	const proofMatches =
		record &&
		record.contentDid === did &&
		hash &&
		sha256(record.fileHash) === hash &&
		c2paStatus &&
		audit?.c2paStatus === c2paStatus &&
		typeof record.c2paPresent === 'boolean' &&
		typeof record.c2paValid === 'boolean' &&
		(c2paStatus === 'verified') === record.c2paValid &&
		(!record.c2paValid || record.c2paPresent) &&
		(c2paStatus !== 'none' || !record.c2paPresent);
	const checks = {
		tenantRelease: !did ? 'no_eligible_public_work' : hash ? 'matched' : 'missing_sha256',
		publicShowcase: showcase,
		gatewayCreator: !creatorDid ? 'unavailable' : ownerMatches ? 'matched' : 'mismatch',
		gatewayWork: !work || !creatorDid || !hash ? 'unavailable' : workMatches ? 'matched' : 'mismatch',
		tenantSplits: !sheet ? 'unavailable' : tenantCredits ? 'matched' : 'invalid_or_unbound',
		gatewaySplits:
			!gatewayCredits || !tenantCredits
				? 'unavailable'
				: JSON.stringify(tenantCredits) === JSON.stringify(gatewayCredits)
					? 'matched'
					: 'mismatch',
		provenance: !record || !audit ? 'unavailable' : proofMatches ? 'matched' : 'mismatch'
	};
	return {
		ok: Object.values(checks).every((value) => value === 'matched'),
		scope: 'metadata_only',
		origin,
		creatorDid,
		contentDid: did,
		fileHash: hash,
		c2paStatus,
		checks
	};
}

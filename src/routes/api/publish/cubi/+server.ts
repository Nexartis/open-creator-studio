// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	callCubiMcpTool,
	fetchCubiCloudSnapshot,
	probeCreatorCubiSite,
	publishContentToOcmeShowrunnerTarget,
	resendOcmeCollabInvites,
	resolveCubiBearerToken,
	saveCubiBearerToken,
	searchOcmeCreators,
	uploadAndPublishToOcme,
	uploadRenditionToCreatorCubi
} from '$lib/server/creator-cubi-client';

export const GET: RequestHandler = async ({ url }) => {
	const siteUrl = url.searchParams.get('siteUrl')?.trim() || undefined;
	const { status } = resolveCubiBearerToken(siteUrl);
	return json({ ok: true, auth: status });
};

export const POST: RequestHandler = async ({ request }) => {
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}

	const action = String(body.action ?? '');

	if (action === 'save_token') {
		const res = saveCubiBearerToken(String(body.token ?? ''));
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'search_creators') {
		const siteUrl = String(body.siteUrl ?? 'https://dev.creatorcubi.link').trim();
		const query = String(body.query ?? '').trim();
		const limit = Number(body.limit ?? 8);
		const res = await searchOcmeCreators(siteUrl, query, limit);
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'resend_collab_invites') {
		const siteUrl = String(body.siteUrl ?? 'https://dev.creatorcubi.link').trim();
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
		if (!siteUrl) return json({ ok: false, error: 'site_url_required' }, { status: 400 });
		try {
			const result = await fetchCubiCloudSnapshot(siteUrl, gatewayUrl);
			return json(result);
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 400 });
		}
	}

	if (action === 'upsert_collection') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const slug = String(body.slug ?? '').trim();
		const title = String(body.title ?? '').trim();
		const kind = String(body.kind ?? 'video_series');
		const visibility = String(body.visibility ?? 'draft');
		const description = typeof body.description === 'string' ? body.description : undefined;
		if (!siteUrl || !slug || !title) {
			return json({ ok: false, error: 'siteUrl, slug, and title are required' }, { status: 400 });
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

	if (action === 'set_visibility') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const contentDid = String(body.contentDid ?? '').trim();
		const visibility = String(body.visibility ?? 'public');
		if (!siteUrl || !contentDid) {
			return json({ ok: false, error: 'siteUrl and contentDid are required' }, { status: 400 });
		}
		const res = await callCubiMcpTool(siteUrl, 'cubi_set_content_visibility', {
			contentDid,
			visibility
		});
		return json(res, { status: res.ok ? 200 : res.status });
	}

	if (action === 'ocme_upload_publish') {
		const siteUrl = String(body.siteUrl ?? '').trim();
		const localFilePath = String(body.localFilePath ?? '').trim();
		const title = String(body.title ?? '').trim();
		if (!siteUrl || !localFilePath || !title) {
			return json({ ok: false, error: 'siteUrl, localFilePath, and title are required' }, { status: 400 });
		}
		const allocations = Array.isArray(body.allocations)
			? (body.allocations as Array<{
					creatorEmail: string;
					creatorName?: string;
					creatorDid?: string;
					percentage: number;
					shares?: number;
					basisPoints?: number;
					role: 'primary' | 'collaborator' | 'featured';
				}>)
			: [];
		if (allocations.length === 0) {
			return json({ ok: false, error: 'at_least_one_split_allocation_required' }, { status: 400 });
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
				attachRenditions: body.attachRenditions !== false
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
				fileHash
			});
			return json(result, { status: result.ok ? 200 : result.status });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	if (action === 'publish_target') {
		const siteUrl = String(body.siteUrl ?? 'https://dev.creatorcubi.link').trim();
		const contentDid = String(body.contentDid ?? '').trim();
		const siteDid = String(body.siteDid ?? '').trim();
		const targetAction = body.targetAction === 'unpublish' ? 'unpublish' : 'publish';
		if (!contentDid || !siteDid) {
			return json(
				{ ok: false, error: 'contentDid and concrete siteDid are required' },
				{ status: 400 }
			);
		}
		try {
			const res = await publishContentToOcmeShowrunnerTarget({
				siteUrl,
				gatewayUrl: typeof body.gatewayUrl === 'string' ? body.gatewayUrl : undefined,
				contentDid,
				siteDid,
				action: targetAction,
				showrunnerDid: typeof body.showrunnerDid === 'string' ? body.showrunnerDid : undefined,
				showrunnerSlug: typeof body.showrunnerSlug === 'string' ? body.showrunnerSlug : undefined,
				publishedSites: Array.isArray(body.publishedSites)
					? (body.publishedSites as string[])
					: undefined,
				reason: typeof body.reason === 'string' ? body.reason : undefined,
				requesterEmail: typeof body.requesterEmail === 'string' ? body.requesterEmail : undefined
			});
			return json(res, { status: res.ok ? res.status : res.status });
		} catch (err) {
			return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
		}
	}

	return json({ ok: false, error: `unsupported_action:${action}` }, { status: 400 });
};

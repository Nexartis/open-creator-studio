// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	probeCreatorCubiSite,
	resolveCubiBearerToken,
	saveCubiBearerToken,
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

	return json({ ok: false, error: `unsupported_action:${action}` }, { status: 400 });
};

// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { handleAssetMultipartPost } from '$lib/server/asset-multipart-stream';
import { getStudioStore } from '$lib/server/studio-store';

export const GET: RequestHandler = async ({ url }) => {
	const projectId = url.searchParams.get('projectId')?.trim() || undefined;
	const sceneId = url.searchParams.get('sceneId')?.trim() || undefined;
	const id = url.searchParams.get('assetId');
	const assets = id
		? [getStudioStore().getLocalAsset(id)].filter(Boolean)
		: getStudioStore().listLocalAssets(projectId, sceneId);
	return json({ ok: true, assets });
};

export const POST: RequestHandler = async ({ request }) => {
	const ct = request.headers.get('content-type') || '';

	if (ct.includes('multipart/form-data')) {
		return handleAssetMultipartPost(request);
	}

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}

	if (body.action === 'heart') {
		const assetId = String(body.assetId ?? '');
		const hearted = Boolean(body.hearted);
		const ok = getStudioStore().setAssetHearted(assetId, hearted);
		return json({ ok, assetId, hearted }, { status: ok ? 200 : 404 });
	}

	return json({ ok: false, error: 'unsupported_asset_action' }, { status: 400 });
};

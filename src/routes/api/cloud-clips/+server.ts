// SPDX-License-Identifier: MIT
// Cloud video clips (fal, BYOK) — key in OS keychain, daily spend-ceiling ledger,
// finished clips land in the project's local Assets.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	clearFalKey,
	cloudClipOverview,
	listCloudClipJobs,
	saveFalKey,
	setDailyCeilingUsd,
	submitCloudClip
} from '$lib/server/cloud-clip-service';

const NO_STORE = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/cloud-clips' });
	if (blocked) return blocked;
	const projectId = url.searchParams.get('projectId')?.trim() || undefined;
	const overview = cloudClipOverview();
	return json(
		{ ok: true, ...overview, jobs: listCloudClipJobs(projectId) },
		{ headers: NO_STORE }
	);
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/cloud-clips' });
	if (blocked) return blocked;

	let body: Record<string, unknown>;
	try {
		body = (await event.request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}
	const action = String(body.action ?? '');

	if (action === 'save_key') {
		const res = saveFalKey(String(body.key ?? ''));
		return json(res, { status: res.ok ? 200 : 400, headers: NO_STORE });
	}

	if (action === 'clear_key') {
		return json(clearFalKey(), { headers: NO_STORE });
	}

	if (action === 'set_ceiling') {
		const res = setDailyCeilingUsd(Number(body.ceilingUsd));
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'submit') {
		const res = await submitCloudClip({
			projectId: String(body.projectId ?? ''),
			sceneId: typeof body.sceneId === 'string' ? body.sceneId : null,
			modelId: String(body.modelId ?? ''),
			customFalEndpoint: typeof body.customFalEndpoint === 'string' ? body.customFalEndpoint : undefined,
			prompt: String(body.prompt ?? ''),
			startAssetId: String(body.startAssetId ?? ''),
			durationSeconds: typeof body.durationSeconds === 'number' ? body.durationSeconds : undefined,
			aspect: typeof body.aspect === 'string' ? body.aspect : undefined,
			resolution: typeof body.resolution === 'string' ? body.resolution : undefined,
			negativePrompt: typeof body.negativePrompt === 'string' ? body.negativePrompt : undefined
		});
		const status = res.ok
			? 202
			: res.code === 'spend_ceiling_exceeded'
				? 402
				: res.code === 'fal_key_missing'
					? 412
					: 400;
		return json(res, { status, headers: NO_STORE });
	}

	return json({ ok: false, error: `unsupported_action:${action}` }, { status: 400 });
};

// SPDX-License-Identifier: MIT
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import { renderSceneProof } from '$lib/server/visual-engines';

const RenderProofSchema = z.object({
	projectId: z.string().trim().min(1).default('proj-creator-launch'),
	sceneId: z.string().trim().min(1).default('sc-01-music-video'),
	durationSeconds: z.coerce.number().finite().min(1).max(60).default(5)
});

export const GET: RequestHandler = async ({ locals }) => {
	const store = locals?.store ?? getStudioStore();
	return apiOk({ receipts: store.listRenderReceipts() }, { requestId: locals?.requestId });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, RenderProofSchema);
		const receipt = await renderSceneProof(body);
		return apiOk({ receipt }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

// SPDX-License-Identifier: MIT
// Loopback-guarded REST API for hybrid FTS5 + vector RRF archive search.

import { z } from 'zod';
import type { RequestHandler } from './$types';
import { searchArchive } from '$lib/server/archive-service';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { getStudioStore } from '$lib/server/studio-store';

const SearchArchiveSchema = z.object({
	query: z.string().max(500).optional().default(''),
	limit: z.coerce.number().int().min(1).max(100).optional().default(20),
	language: z.string().trim().min(2).max(12).optional(),
	commercialSafeOnly: z.boolean().optional().default(true),
	minDurationMs: z.coerce.number().int().min(0).optional(),
	maxDurationMs: z.coerce.number().int().min(1).optional(),
	topic: z.string().trim().max(120).optional(),
	includeVisualSearch: z.boolean().optional().default(true),
	rerank: z.boolean().optional().default(false)
});

export const GET: RequestHandler = async ({ request, url, locals }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/archive/search' });
	if (blocked) return blocked;

	try {
		const store = locals?.store ?? getStudioStore();
		const commercialSafeParam = url.searchParams.get('commercialSafeOnly');
		const minDurRaw = url.searchParams.get('minDurationMs');
		const maxDurRaw = url.searchParams.get('maxDurationMs');
		const limitRaw = Number(url.searchParams.get('limit') || 20);

		const res = await searchArchive(store, {
			query: url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
			limit: Number.isFinite(limitRaw) ? limitRaw : 20,
			language: url.searchParams.get('language') ?? undefined,
			commercialSafeOnly: commercialSafeParam !== 'false',
			minDurationMs: minDurRaw !== null ? Number(minDurRaw) : undefined,
			maxDurationMs: maxDurRaw !== null ? Number(maxDurRaw) : undefined,
			topic: url.searchParams.get('topic') ?? undefined,
			includeVisualSearch: url.searchParams.get('includeVisualSearch') !== 'false',
			rerank: url.searchParams.get('rerank') === 'true'
		});
		return apiOk({ ...res }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

export const POST: RequestHandler = async ({ request, locals }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/archive/search' });
	if (blocked) return blocked;

	try {
		const body = await parseJsonBody(request, SearchArchiveSchema);
		const store = locals?.store ?? getStudioStore();
		const res = await searchArchive(store, body);
		return apiOk({ ...res }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

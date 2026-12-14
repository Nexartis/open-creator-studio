// SPDX-License-Identifier: MIT
// Loopback-guarded REST API for listing and scanning local archive media sources.

import { z } from 'zod';
import type { RequestHandler } from './$types';
import type { ArchiveLicenseStatus } from '@open-creator-studio/media-intelligence';
import { listArchiveSources, scanLinkedArchiveFolder } from '$lib/server/archive-service';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import { addLinkedFolder } from '$lib/server/linked-folders';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import { getStudioStore } from '$lib/server/studio-store';

const ScanArchiveSchema = z.object({
	folderPath: z.string().trim().min(1).max(1024),
	label: z.string().trim().max(120).optional(),
	linkFolder: z.boolean().optional().default(false),
	defaultLanguage: z.string().trim().min(2).max(12).optional().default('en'),
	maxFiles: z.coerce.number().int().min(1).max(5000).optional()
});

export const GET: RequestHandler = async ({ request, url, locals }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/archive/sources' });
	if (blocked) return blocked;

	try {
		const store = locals?.store ?? getStudioStore();
		const licenseStatus = url.searchParams.get('licenseStatus')?.trim() as ArchiveLicenseStatus | undefined;
		const language = url.searchParams.get('language')?.trim() || undefined;
		const status = url.searchParams.get('status')?.trim() || undefined;
		const limitRaw = Number(url.searchParams.get('limit') || 200);
		const limit = Number.isFinite(limitRaw) ? limitRaw : 200;

		const sources = listArchiveSources(store, {
			...(licenseStatus ? { licenseStatus } : {}),
			...(language ? { language } : {}),
			...(status ? { status } : {}),
			limit
		});
		return apiOk({ sources, count: sources.length }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/archive/sources' });
	if (blocked) return blocked;

	try {
		const body = await parseJsonBody(event.request, ScanArchiveSchema);
		const store = event.locals?.store ?? getStudioStore();

		if (body.linkFolder) {
			const linked = addLinkedFolder(body.folderPath, body.label);
			if (!linked.ok) {
				return apiError(new Error(linked.error), event.locals?.requestId);
			}
		}

		const result = await scanLinkedArchiveFolder(store, body.folderPath, {
			defaultLanguage: body.defaultLanguage,
			maxFiles: body.maxFiles
		});

		return apiOk({ ...result }, { requestId: event.locals?.requestId });
	} catch (err) {
		return apiError(err, event.locals?.requestId);
	}
};

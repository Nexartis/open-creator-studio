// SPDX-License-Identifier: MIT
// Pioneer / Rekordbox USB Volume Discovery, Plan & Atomic Apply API (`GET/POST /api/usb`).

import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import {
	applyUsbExportPlan,
	discoverRemovableVolumes,
	planUsbExport
} from '$lib/server/usb-export-service';

const UsbPostSchema = z.discriminatedUnion('action', [
	z.object({
		action: z.literal('plan'),
		projectId: z.string().trim().min(1, 'project_id_required'),
		volumeId: z.string().trim().min(1),
		tracks: z
			.array(
				z.object({
					id: z.string().min(1).max(120),
					title: z.string().min(1).max(160),
					sourcePath: z.string().min(1).max(1024)
				})
			)
			.min(1)
			.max(200)
	}),
	z.object({
		action: z.literal('apply'),
		planId: z.string().trim().min(1)
	})
]);

export const GET: RequestHandler = async ({ url, locals }) => {
	const store = locals?.store ?? getStudioStore();
	const projectId = url.searchParams.get('projectId') ?? undefined;
	const volumes = await discoverRemovableVolumes();
	const plans = store.listUsbExportPlans(projectId);
	return apiOk({ volumes, plans }, { requestId: locals?.requestId });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, UsbPostSchema);
		if (body.action === 'plan') {
			const plan = await planUsbExport({
				projectId: body.projectId,
				volumeId: body.volumeId,
				tracks: body.tracks
			});
			return apiOk({ plan }, { requestId: locals?.requestId });
		}
		const result = await applyUsbExportPlan(body.planId);
		return apiOk({ ...result }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

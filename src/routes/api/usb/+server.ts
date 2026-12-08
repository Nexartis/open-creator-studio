// SPDX-License-Identifier: MIT
// Pioneer / Rekordbox USB Volume Discovery, Plan & Atomic Apply API (`GET/POST /api/usb`).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	applyUsbExportPlan,
	discoverRemovableVolumes,
	planUsbExport,
	UsbExportError
} from '$lib/server/usb-export-service';
import { getStudioStore } from '$lib/server/studio-store';

export const GET: RequestHandler = async ({ url }) => {
	const projectId = url.searchParams.get('projectId') ?? undefined;
	const volumes = await discoverRemovableVolumes();
	const plans = getStudioStore().listUsbExportPlans(projectId);
	return json({ ok: true, volumes, plans });
};

export const POST: RequestHandler = async ({ request }) => {
	try {
		const body = (await request.json()) as Record<string, unknown>;
		const action = String(body.action ?? '');

		if (action === 'plan') {
			const projectId = String(body.projectId ?? '').trim();
			if (!projectId) {
				return json({ ok: false, code: 'project_id_required', error: 'projectId is required.' }, { status: 400 });
			}
			const plan = await planUsbExport({
				projectId,
				volumeId: String(body.volumeId ?? ''),
				tracks: Array.isArray(body.tracks)
					? (body.tracks as Array<{ id: string; title: string; sourcePath: string }>)
					: []
			});
			return json({ ok: true, plan });
		}

		if (action === 'apply') {
			const result = await applyUsbExportPlan(String(body.planId ?? ''));
			return json({ ok: true, ...result });
		}

		return json({ ok: false, error: `unsupported_usb_action:${action}` }, { status: 400 });
	} catch (err) {
		if (err instanceof UsbExportError) {
			return json({ ok: false, code: err.code, error: err.message }, { status: err.httpStatus });
		}
		return json(
			{ ok: false, code: 'usb_failed', error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

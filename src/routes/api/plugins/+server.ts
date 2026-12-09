// SPDX-License-Identifier: MIT
// Plugin & Extension Registry Inspection API (`GET /api/plugins`).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getStudioExtensionSummary } from '$lib/server/plugins/registry';

export const GET: RequestHandler = async () => {
	return json({
		ok: true,
		...getStudioExtensionSummary()
	});
};

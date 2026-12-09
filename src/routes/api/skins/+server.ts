// SPDX-License-Identifier: MIT
// Open Skin Registry API (`GET /api/skins`) serving built-in + `<mediaRoot>/skins/*.json`.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listAllSkins } from '$lib/server/plugins/registry';

export const GET: RequestHandler = async () => {
	const { skins, errors } = listAllSkins();
	return json({
		ok: true,
		skins,
		errors
	});
};

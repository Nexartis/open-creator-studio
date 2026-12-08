// SPDX-License-Identifier: MIT
// Built-in Vulkan GLSL Shader Preset Listing API (`GET /api/shaders`).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listAvailableShaders } from '$lib/server/shaders';

export const GET: RequestHandler = async () => {
	return json({
		ok: true,
		shaders: listAvailableShaders()
	});
};

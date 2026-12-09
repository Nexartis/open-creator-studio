// SPDX-License-Identifier: MIT
// Unified Vulkan GLSL Shader Preset & Custom Shader Registry API (`GET /api/shaders`).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listUnifiedShaders } from '$lib/server/plugins/registry';
import { listAvailableShaders } from '$lib/server/shaders';
import { discoverCustomShaders } from '$lib/server/timeline-render';

export const GET: RequestHandler = async () => {
	const builtin = listAvailableShaders();
	const custom = discoverCustomShaders();
	const unified = listUnifiedShaders(custom);
	return json({
		ok: true,
		shaders: builtin,
		customShaders: custom,
		registry: unified
	});
};

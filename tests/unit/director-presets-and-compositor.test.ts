// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
	DIRECTOR_PRESETS,
	getDirectorPreset,
	listDirectorPresets
} from '$lib/server/director-presets';
import { resolveShaderPresetPath } from '$lib/server/shaders';
import { listMcpToolDefinitions } from '$lib/server/agent-os/studio-actions';

describe('Sprint A3 Director Presets & V5 Kinetic Compositor Wiring', () => {
	it('exposes all 10 distinct Director Presets with valid built-in GLSL shaders', () => {
		const presets = listDirectorPresets();
		expect(presets).toHaveLength(10);
		const ids = presets.map((p) => p.id);
		for (const expected of [
			'cyber',
			'noir',
			'vhs',
			'monochrome',
			'goldcel',
			'swiss',
			'brutalist',
			'miniature',
			'imax',
			'beatgrid'
		]) {
			expect(ids).toContain(expected);
			const preset = getDirectorPreset(expected);
			expect(preset).toBeDefined();
			expect(resolveShaderPresetPath(preset!.defaultShader)).toBeTruthy();
		}
		expect(DIRECTOR_PRESETS.every((p) => p.targetLufs < 0 && p.fps >= 30)).toBe(true);
	});

	it('registers studio_list_director_presets and studio_render_director_cut MCP tools', () => {
		const tools = listMcpToolDefinitions();
		const listTool = tools.find((t) => t.name === 'studio_list_director_presets');
		const renderTool = tools.find((t) => t.name === 'studio_render_director_cut');
		expect(listTool).toBeDefined();
		expect(listTool?.annotations?.readOnlyHint).toBe(true);
		expect(renderTool).toBeDefined();
	});
});

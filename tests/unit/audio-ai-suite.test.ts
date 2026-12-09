// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { listMcpToolDefinitions } from '$lib/server/agent-os/studio-actions';
import { studioRegistries } from '$lib/server/plugins/registry';

describe('Sprint A2 Audio AI Suite, Sidechain Mastering & Cyber Strobe FX', () => {
	it('registers all 6 curated Audio AI Suite MCP tools', () => {
		const tools = listMcpToolDefinitions();
		const names = tools.map((t) => t.name);
		expect(names).toContain('studio_generate_qwen_voice');
		expect(names).toContain('studio_upscale_audio_48k');
		expect(names).toContain('studio_separate_stems');
		expect(names).toContain('studio_rank_audio_clap');
		expect(names).toContain('studio_generate_foley_tangoflux');
		expect(names).toContain('studio_generate_dialogue_dia');
		const clap = tools.find((t) => t.name === 'studio_rank_audio_clap');
		expect(clap?.annotations?.readOnlyHint).toBe(true);
	});

	it('registers cyber-strobe video FX preset with beat-synced filter chain', () => {
		const fx = studioRegistries.videoFx.get('cyber-strobe');
		expect(fx).toBeDefined();
		const filters = fx?.buildFilters({ width: 1920, height: 1080, fps: 60, bpm: 128, durationSeconds: 4 });
		expect(filters?.length).toBeGreaterThan(0);
		expect(filters?.join(',')).toContain('rgbashift');
	});
});

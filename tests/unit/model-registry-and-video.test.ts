// SPDX-License-Identifier: MIT
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	CURATED_STUDIO_MODELS,
	DeclarativeEngineManifestSchema,
	getStudioModelRegistryReport,
	loadDeclarativeEngineManifests
} from '$lib/server/model-registry';
import { listMcpToolDefinitions } from '$lib/server/agent-os/studio-actions';

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) {
		const d = cleanupDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
	delete process.env.OPEN_CREATOR_ENGINES_DIRS;
});

describe('Sprint A1 Declarative Model Registry & Local Video MCP Surface', () => {
	it('declares all 14 curated open-weight models across image, video, music, sfx, voice, stems & QA', () => {
		const ids = CURATED_STUDIO_MODELS.map((m) => m.id);
		expect(ids).toContain('z-image-turbo');
		expect(ids).toContain('wan-2-2-ti2v-5b');
		expect(ids).toContain('acestep-1-5-xl');
		expect(ids).toContain('acemusic-v1-flash');
		expect(ids).toContain('sa3-suite');
		expect(ids).toContain('kokoro-82m');
		expect(ids).toContain('qwen3-tts-1-7b');
		expect(ids).toContain('dia-1-6b');
		expect(ids).toContain('flashsr-48k');
		expect(ids).toContain('roformer-htdemucs');
		expect(ids).toContain('laion-clap');
		expect(ids).toContain('rife-ncnn-vulkan');
		expect(ids).toContain('llama-cpp-director');
	});

	it('loads valid ocs.engine.v1 and squircle.engine.v1 drop-in manifests while skipping invalid JSON', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-engines-d-'));
		cleanupDirs.push(dir);
		writeFileSync(
			join(dir, 'custom-synth.json'),
			JSON.stringify({
				schemaVersion: 'ocs.engine.v1',
				id: 'custom-test-synth',
				displayName: 'Custom Test Synth',
				category: 'audio.generate',
				capabilities: ['test'],
				transport: { type: 'http-loopback', url: 'http://127.0.0.1:9999', args: [] },
				models: [],
				parameters: []
			}),
			'utf8'
		);
		writeFileSync(join(dir, 'broken.json'), '{not-valid-json', 'utf8');

		process.env.OPEN_CREATOR_ENGINES_DIRS = dir;
		const manifests = loadDeclarativeEngineManifests();
		const found = manifests.find((m) => m.manifest.id === 'custom-test-synth');
		expect(found).toBeDefined();
		expect(found?.ready).toBe(true);

		const parsed = DeclarativeEngineManifestSchema.safeParse({
			schemaVersion: 'squircle.engine.v1',
			id: 'wan22-ti2v',
			displayName: 'Wan 2.2 TI2V 5B',
			category: 'video.generate',
			transport: { type: 'oneshot-cli', program: '/bin/echo', args: [] }
		});
		expect(parsed.success).toBe(true);
	});

	it('registers studio_model_registry and studio_generate_video in MCP tool surface', () => {
		const tools = listMcpToolDefinitions();
		const registryTool = tools.find((t) => t.name === 'studio_model_registry');
		const videoTool = tools.find((t) => t.name === 'studio_generate_video');
		expect(registryTool).toBeDefined();
		expect(registryTool?.annotations?.readOnlyHint).toBe(true);
		expect(videoTool).toBeDefined();

		const report = getStudioModelRegistryReport();
		expect(report.totalCurated).toBe(CURATED_STUDIO_MODELS.length);
		expect(Array.isArray(report.toolboxRoots)).toBe(true);
		expect(Array.isArray(report.modelsRoots)).toBe(true);
	});
});

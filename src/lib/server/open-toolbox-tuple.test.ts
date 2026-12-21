// SPDX-License-Identifier: MIT
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
	models: new Map<string, number>(),
	toolboxFiles: new Set<string>()
}));

// Model file tests should not launch dozens of PATH lookups or contact local services.
vi.mock('node:child_process', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:child_process')>()),
	spawnSync: () => ({ status: 1, stdout: '' })
}));
vi.mock('$lib/server/acemusic-client', () => ({ probeAceMusic: async () => ({ ready: false }) }));

vi.mock('$lib/server/model-registry', async (importOriginal) => {
	const actual = await importOriginal<typeof import('$lib/server/model-registry')>();
	return {
		...actual,
		resolveToolboxRoots: () => ['/mock/toolbox'],
		resolveModelsRoots: () => ['/mock/models'],
		findInToolbox: (relPath: string) => {
			const normalized = relPath.replaceAll('\\', '/');
			if (mockState.toolboxFiles.has(normalized)) {
				return join('/mock/toolbox', relPath);
			}
			return null;
		},
		findInModels: (relPath: string, minBytes = 1024) => {
			const normalized = relPath.replaceAll('\\', '/');
			const size = mockState.models.get(normalized);
			if (typeof size === 'number' && size >= minBytes) {
				return join('/mock/models', relPath);
			}
			return null;
		}
	};
});

import { probeOpenToolbox } from '$lib/server/open-toolbox';

const SD_CLI_REL = 'stable-diffusion.cpp/build/bin/sd-cli';

describe('probeOpenToolbox full weight-tuple hardening', () => {
	const originalOllama = process.env.OLLAMA_HOST;
	const originalComfy = process.env.COMFYUI_URL;

	beforeEach(() => {
		mockState.models.clear();
		mockState.toolboxFiles.clear();
		// Point loopback probes at an unused port via invalid/unreachable loopback so tests stay fast
		process.env.OLLAMA_HOST = 'http://127.0.0.1:1';
		process.env.COMFYUI_URL = 'http://127.0.0.1:1';
	});

	afterEach(() => {
		if (originalOllama === undefined) delete process.env.OLLAMA_HOST;
		else process.env.OLLAMA_HOST = originalOllama;
		if (originalComfy === undefined) delete process.env.COMFYUI_URL;
		else process.env.COMFYUI_URL = originalComfy;
	});

	it('marks sd-zimage modelsReady=true only when DiT, Qwen3 LLM, and ae.safetensors all meet minBytes', async () => {
		// Complete tuple -> modelsReady=true
		mockState.models.set('sd/z_image_turbo-Q4_K.gguf', 200_000_000);
		mockState.models.set('sd/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', 200_000_000);
		mockState.models.set('sd/ae.safetensors', 20_000_000);

		const full = await probeOpenToolbox();
		const fullCap = full.capabilities.find((c) => c.id === 'sd-zimage');
		expect(fullCap?.modelsReady).toBe(true);

		// Missing Qwen3 LLM -> modelsReady=false and ready=false
		mockState.models.delete('sd/Qwen3-4B-Instruct-2507-Q4_K_M.gguf');
		const missingLlm = await probeOpenToolbox();
		const missingLlmCap = missingLlm.capabilities.find((c) => c.id === 'sd-zimage');
		expect(missingLlmCap?.modelsReady).toBe(false);
		expect(missingLlmCap?.ready).toBe(false);
		expect(missingLlmCap?.notes).toContain('Qwen3-4B-Instruct-2507-Q4_K_M.gguf');

		// Restore Qwen3 LLM, drop ae.safetensors -> modelsReady=false
		mockState.models.set('sd/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', 200_000_000);
		mockState.models.delete('sd/ae.safetensors');
		const missingVae = await probeOpenToolbox();
		const missingVaeCap = missingVae.capabilities.find((c) => c.id === 'sd-zimage');
		expect(missingVaeCap?.modelsReady).toBe(false);
		expect(missingVaeCap?.ready).toBe(false);

		// Restore ae.safetensors, drop DiT -> modelsReady=false
		mockState.models.set('sd/ae.safetensors', 20_000_000);
		mockState.models.delete('sd/z_image_turbo-Q4_K.gguf');
		const missingDit = await probeOpenToolbox();
		const missingDitCap = missingDit.capabilities.find((c) => c.id === 'sd-zimage');
		expect(missingDitCap?.modelsReady).toBe(false);
		expect(missingDitCap?.ready).toBe(false);
	});

	it('marks sd-wan modelsReady=true only when matching DiT + VAE + umt5-xxl encoder tuple is present', async () => {
		// Full Wan 2.2 tuple -> modelsReady=true
		mockState.models.set('sd/Wan2.2-TI2V-5B-Q4_K_M.gguf', 200_000_000);
		mockState.models.set('sd/wan2.2_vae.safetensors', 80_000_000);
		mockState.models.set('sd/umt5-xxl-encoder-Q4_K_M.gguf', 200_000_000);

		const fullWan22 = await probeOpenToolbox();
		expect(fullWan22.capabilities.find((c) => c.id === 'sd-wan')?.modelsReady).toBe(true);

		// Missing wan2.2_vae.safetensors -> modelsReady=false
		mockState.models.delete('sd/wan2.2_vae.safetensors');
		const missingWan22Vae = await probeOpenToolbox();
		const missingVaeCap = missingWan22Vae.capabilities.find((c) => c.id === 'sd-wan');
		expect(missingVaeCap?.modelsReady).toBe(false);
		expect(missingVaeCap?.ready).toBe(false);

		// Mismatched Wan 2.2 DiT + Wan 2.1 VAE -> modelsReady=false
		mockState.models.set('sd/wan_2.1_vae.safetensors', 80_000_000);
		const mismatchedVae = await probeOpenToolbox();
		expect(mismatchedVae.capabilities.find((c) => c.id === 'sd-wan')?.modelsReady).toBe(false);

		// Full Wan 2.1 tuple (DiT + wan_2.1_vae + umt5-xxl) -> modelsReady=true
		mockState.models.set('sd/wan2.1_t2v_1.3B_fp16.safetensors', 200_000_000);
		const fullWan21 = await probeOpenToolbox();
		expect(fullWan21.capabilities.find((c) => c.id === 'sd-wan')?.modelsReady).toBe(true);

		// Missing umt5-xxl encoder invalidates both Wan 2.2 and Wan 2.1 -> modelsReady=false
		mockState.models.set('sd/wan2.2_vae.safetensors', 80_000_000);
		mockState.models.delete('sd/umt5-xxl-encoder-Q4_K_M.gguf');
		const missingT5 = await probeOpenToolbox();
		const missingT5Cap = missingT5.capabilities.find((c) => c.id === 'sd-wan');
		expect(missingT5Cap?.modelsReady).toBe(false);
		expect(missingT5Cap?.ready).toBe(false);
		expect(missingT5Cap?.notes).toContain('umt5-xxl-encoder-Q4_K_M.gguf');
	});

	it('requires both sd-cli binary and complete tuple for ready=true', async () => {
		mockState.models.set('sd/z_image_turbo-Q4_K.gguf', 200_000_000);
		mockState.models.set('sd/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', 200_000_000);
		mockState.models.set('sd/ae.safetensors', 20_000_000);
		mockState.toolboxFiles.add(SD_CLI_REL);

		// /mock/toolbox/... does not exist on disk, so existsSync filters it and PATH lookup is stubbed
		const result = await probeOpenToolbox();
		const cap = result.capabilities.find((c) => c.id === 'sd-zimage');
		expect(cap?.modelsReady).toBe(true);
		expect(cap?.ready).toBe(Boolean(cap?.binaryReady) && Boolean(cap?.modelsReady));
		expect(existsSync('/mock/toolbox/stable-diffusion.cpp/build/bin/sd-cli')).toBe(false);
	});
});

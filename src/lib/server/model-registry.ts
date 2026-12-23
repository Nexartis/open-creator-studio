// SPDX-License-Identifier: MIT
// Declarative Curated Model & Engine Registry + Drop-In `engines.d/*.json` Loader (Sprint A1).
//
// Single source of truth for local & cloud open-weight models across Open Creator Studio:
//   - Multi-root auto-discovery for toolbox binaries & model weights (zero hardcoded personal paths)
//   - Declarative capability catalog covering Image, Video, Music, SFX, Voice/Dialogue TTS,
//     Audio Upscaling, Stem Separation, Semantic QA, Frame Interpolation, 3D, and Local LLM
//   - Drop-in JSON manifest loader (`engines.d/*.json`, compatible with `ocs.engine.v1` and
//     `squircle.engine.v1`) so creators can plug in new engines without modifying core code.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, totalmem } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { AceMusicProbeStatus } from './acemusic-client';
import { resolveMediaRoot } from '$lib/server/studio-store';

export const MAX_ENGINE_MANIFEST_BYTES = 64 * 1024; // 64 KiB

const DENIED_ENGINE_PROGRAMS = new Set([
	'sh',
	'bash',
	'zsh',
	'dash',
	'ksh',
	'csh',
	'tcsh',
	'fish',
	'ash',
	'cmd',
	'cmd.exe',
	'powershell',
	'powershell.exe',
	'pwsh',
	'eval',
	'sudo',
	'su',
	'doas',
	'pkexec',
	'env'
]);

const ALLOWED_SYSTEM_ENGINE_BINARIES = new Set([
	'ffmpeg',
	'ffprobe',
	'python3',
	'python',
	'blender',
	'sox',
	'magick',
	'convert',
	'acemusic'
]);

export type ModelModality =
	| 'image'
	| 'video'
	| 'music'
	| 'sfx'
	| 'voice'
	| 'dialogue'
	| 'stems'
	| 'upscale-audio'
	| 'enhance-video'
	| 'audio-qa'
	| '3d'
	| 'llm';

export type ModelRuntime =
	| 'builtin'
	| 'ggml-vulkan'
	| 'ncnn-vulkan'
	| 'onnx'
	| 'python-venv'
	| 'blender'
	| 'http-loopback'
	| 'cloud-mcp'
	| 'cloud-api';

export interface CuratedModelSpec {
	id: string;
	name: string;
	modality: ModelModality;
	runtime: ModelRuntime;
	license: string;
	vramFootprintGb: number;
	gpuExclusive: boolean;
	binaryCandidates: string[];
	modelFiles: Array<{ relPath: string; minBytes: number; optional?: boolean }>;
	capabilities: string[];
	notes: string;
	mcpTool?: string;
	apiAction?: string;
	installHint?: string;
	parameterHints?: Record<string, string>;
}

export interface CuratedModelStatus extends CuratedModelSpec {
	ready: boolean;
	binaryReady: boolean;
	modelsReady: boolean;
	resolvedBinary: string | null;
	resolvedModelsDir: string | null;
}

const EngineManifestParameterSchema = z.object({
	id: z.string().min(1),
	label: z.string().optional(),
	kind: z.string().min(1),
	defaultValue: z.unknown().optional(),
	required: z.boolean().optional(),
	minValue: z.number().optional(),
	maxValue: z.number().optional(),
	step: z.number().optional(),
	unit: z.string().optional(),
	isMacro: z.boolean().optional()
});

export const DeclarativeEngineManifestSchema = z.object({
	schemaVersion: z.enum(['ocs.engine.v1', 'squircle.engine.v1']),
	id: z.string().min(1),
	displayName: z.string().min(1),
	description: z.string().optional(),
	category: z.string().min(1),
	capabilities: z.array(z.string()).default([]),
	transport: z.object({
		type: z.enum(['oneshot-cli', 'http-loopback', 'python-script', 'stdio-jsonrpc']),
		program: z.string().optional(),
		url: z.string().optional(),
		args: z.array(z.string()).default([]),
		allowExtraArgs: z.boolean().optional(),
		idleTtlMs: z.number().optional(),
		startupTimeoutMs: z.number().optional()
	}),
	allowExtraArgs: z.boolean().optional(),
	resources: z
		.object({
			accelerator: z.string().optional(),
			minVramMiB: z.number().optional(),
			exclusiveGpu: z.boolean().optional(),
			pool: z.string().optional()
		})
		.optional(),
	models: z
		.array(
			z.object({
				id: z.string(),
				path: z.string(),
				format: z.string().optional(),
				minBytes: z.number().optional(),
				license: z.string().optional()
			})
		)
		.default([]),
	parameters: z.array(EngineManifestParameterSchema).default([])
});

export type DeclarativeEngineManifest = z.infer<typeof DeclarativeEngineManifestSchema>;

export interface LoadedDeclarativeEngine {
	manifest: DeclarativeEngineManifest;
	sourcePath: string;
	ready: boolean;
	resolvedProgram: string | null;
	missingModels: string[];
}

function uniqueExistingDirs(candidates: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of candidates) {
		if (!raw) continue;
		const resolved = resolve(raw);
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		if (existsSync(resolved)) out.push(resolved);
	}
	return out;
}

function listEnvDirs(varName: string): string[] {
	const raw = process.env[varName]?.trim();
	if (!raw) return [];
	const sep = process.platform === 'win32' ? ';' : ':';
	return raw
		.split(sep)
		.map((s) => s.trim())
		.filter(Boolean);
}

/**
 * Resolves ordered local toolbox directories (explicit env → Studio data dir → user Projects/toolbox).
 */
export function resolveToolboxRoots(): string[] {
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const xdgBase = xdgData && xdgData.length > 0 ? xdgData : join(homedir(), '.local', 'share');
	const explicit = [
		...listEnvDirs('OPEN_CREATOR_TOOLBOX_DIR'),
		...listEnvDirs('OPEN_CREATOR_TOOLBOX_ROOT')
	].map((p) => resolve(p));
	const fallbackCandidates = [
		...listEnvDirs('OPEN_CREATOR_EXTRA_TOOLBOX_DIRS'),
		join(xdgBase, 'open-creator-studio', 'toolbox'),
		...(process.platform === 'darwin'
			? [join(homedir(), 'Library', 'Application Support', 'Open Creator Studio', 'toolbox')]
			: []),
		join(homedir(), '.local', 'share', 'open-creator-studio', 'toolbox'),
		join(homedir(), 'Media', 'open-creator-studio', 'toolbox'),
		join(homedir(), 'Projects', 'toolbox')
	];
	const existingFallbacks = uniqueExistingDirs(fallbackCandidates).filter(
		(p) => !explicit.includes(p)
	);
	const merged = [...explicit, ...existingFallbacks];
	return merged.length > 0 ? merged : [resolve(join(xdgBase, 'open-creator-studio', 'toolbox'))];
}

/**
 * Resolves ordered local model directories (explicit env → Studio media/models → sibling ~/Media/star/models).
 */
export function resolveModelsRoots(): string[] {
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const xdgBase = xdgData && xdgData.length > 0 ? xdgData : join(homedir(), '.local', 'share');
	const explicit = listEnvDirs('OPEN_CREATOR_MODELS_ROOT').map((p) => resolve(p));
	const siblingMediaModels: string[] = [];
	const mediaBase = join(homedir(), 'Media');
	if (existsSync(mediaBase)) {
		try {
			for (const entry of readdirSync(mediaBase, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const candidate = join(mediaBase, entry.name, 'models');
				if (existsSync(candidate)) siblingMediaModels.push(candidate);
			}
		} catch {
			// Ignore unreadable directories
		}
	}

	const fallbackCandidates = [
		...listEnvDirs('OPEN_CREATOR_EXTRA_MODEL_DIRS'),
		join(resolveMediaRoot(), 'models'),
		join(xdgBase, 'open-creator-studio', 'models'),
		...(process.platform === 'darwin'
			? [join(homedir(), 'Library', 'Application Support', 'Open Creator Studio', 'models')]
			: []),
		join(homedir(), '.local', 'share', 'open-creator-studio', 'models'),
		...siblingMediaModels.sort()
	];
	const existingFallbacks = uniqueExistingDirs(fallbackCandidates).filter(
		(p) => !explicit.includes(p)
	);
	const merged = [...explicit, ...existingFallbacks];
	return merged.length > 0 ? merged : [resolve(join(resolveMediaRoot(), 'models'))];
}

export function hasFileMinBytes(filePath: string, minBytes = 1024): boolean {
	try {
		return existsSync(filePath) && statSync(filePath).size >= minBytes;
	} catch {
		return false;
	}
}

export function findInToolbox(relPath: string): string | null {
	for (const root of resolveToolboxRoots()) {
		const candidate = join(root, relPath);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export function findInModels(relPath: string, minBytes = 1024): string | null {
	for (const root of resolveModelsRoots()) {
		const candidate = join(root, relPath);
		if (hasFileMinBytes(candidate, minBytes)) return candidate;
	}
	return null;
}

export function findModelsSubdir(subDir: string, requiredFile?: string, minBytes = 1024): string | null {
	for (const root of resolveModelsRoots()) {
		const dir = join(root, subDir);
		if (!existsSync(dir)) continue;
		if (!requiredFile || hasFileMinBytes(join(dir, requiredFile), minBytes)) {
			return dir;
		}
	}
	return null;
}

// ACE-Step accepts a single --models directory. Avoid combining partial installs across roots.
export function resolveAceStepWeights(preferred?: string, roots = resolveModelsRoots()) {
	const variants = ['xl-turbo', 'xl-sft', 'xl-base', 'turbo', 'sft', 'base'];
	if (preferred && variants.includes(preferred)) {
		variants.splice(variants.indexOf(preferred), 1);
		variants.unshift(preferred);
	}
	for (const root of roots) {
		const dir = join(root, 'acestep');
		const has = (name: string, min = 50_000_000) => hasFileMinBytes(join(dir, name), min);
		if (!has('vae-BF16.gguf') || !has('Qwen3-Embedding-0.6B-Q8_0.gguf')) continue;
		const lmModel = ['4B', '1.7B', '0.6B']
			.map((size) => `acestep-5Hz-lm-${size}-Q8_0.gguf`)
			.find((file) => has(file));
		const chosenDit = variants
			.map((key) => ({
				key,
				file: `acestep-v15-${key}-Q8_0.gguf`,
				defaultSteps: key.includes('turbo') ? 8 : 28
			}))
			.find((variant) => has(variant.file, 100_000_000));
		if (lmModel && chosenDit) return { dir, lmModel, chosenDit };
	}
	return null;
}

export function readHostAvailableMemoryGb(): number {
	if (process.platform === 'linux') {
		try {
			const meminfo = readFileSync('/proc/meminfo', 'utf8');
			const match = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(meminfo);
			if (match) return Number(match[1]) / (1024 * 1024);
		} catch {
			// Fall back to totalmem estimate
		}
	}
	return totalmem() / 1024 ** 3;
}

export function isLowVramHost(): boolean {
	if (process.env.OPEN_CREATOR_LOW_VRAM === '1') return true;
	return totalmem() < 16 * 1024 ** 3;
}

export const CURATED_STUDIO_MODELS: readonly CuratedModelSpec[] = [
	{
		id: 'z-image-turbo',
		name: 'Z-Image-Turbo (stable-diffusion.cpp)',
		modality: 'image',
		runtime: 'ggml-vulkan',
		license: 'Apache-2.0',
		vramFootprintGb: 4.5,
		gpuExclusive: true,
		binaryCandidates: ['stable-diffusion.cpp/build/bin/sd-cli'],
		modelFiles: [
			{ relPath: 'sd/z_image_turbo-Q4_K.gguf', minBytes: 100_000_000 },
			{ relPath: 'sd/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', minBytes: 100_000_000 },
			{ relPath: 'sd/ae.safetensors', minBytes: 10_000_000 }
		],
		capabilities: ['text-to-image', '8-step-turbo', 'vulkan-gguf'],
		notes: 'Fast 8-step open-weight 16:9 keyframe & brand art generator.',
		mcpTool: 'studio_generate_image',
		apiAction: 'generate_image',
		installHint: 'Build stable-diffusion.cpp (`sd-cli`) and place Z-Image-Turbo GGUF weights under models/sd.',
		parameterHints: { prompt: 'string', preferOpenModel: 'boolean' }
	},
	{
		id: 'wan-2-2-ti2v-5b',
		name: 'Wan 2.2 TI2V 5B (stable-diffusion.cpp)',
		modality: 'video',
		runtime: 'ggml-vulkan',
		license: 'Apache-2.0',
		vramFootprintGb: 9.0,
		gpuExclusive: true,
		binaryCandidates: ['stable-diffusion.cpp/build/bin/sd-cli'],
		modelFiles: [
			{ relPath: 'sd/Wan2.2-TI2V-5B-Q4_K_M.gguf', minBytes: 100_000_000 },
			{ relPath: 'sd/wan2.2_vae.safetensors', minBytes: 50_000_000 },
			{ relPath: 'sd/umt5-xxl-encoder-Q4_K_M.gguf', minBytes: 100_000_000 }
		],
		capabilities: ['text-to-video', 'image-to-video', '24fps', 'vulkan-gguf'],
		notes: 'Flagship local cinema T2V & I2V motion synthesis (832x480@24fps).',
		mcpTool: 'studio_generate_video',
		apiAction: 'generate_video',
		installHint: 'Place Wan2.2-TI2V-5B-Q4_K_M.gguf + wan2.2_vae.safetensors + umt5-xxl-encoder-Q4_K_M.gguf in models/sd.',
		parameterHints: { prompt: 'string', initImagePath: 'string', frames: '17..65', steps: '8..30', seed: 'int' }
	},
	{
		id: 'wan-2-1-t2v-1-3b',
		name: 'Wan 2.1 T2V 1.3B (stable-diffusion.cpp)',
		modality: 'video',
		runtime: 'ggml-vulkan',
		license: 'Apache-2.0',
		vramFootprintGb: 5.5,
		gpuExclusive: true,
		binaryCandidates: ['stable-diffusion.cpp/build/bin/sd-cli'],
		modelFiles: [
			{ relPath: 'sd/wan2.1_t2v_1.3B_fp16.safetensors', minBytes: 100_000_000 },
			{ relPath: 'sd/wan_2.1_vae.safetensors', minBytes: 50_000_000 },
			{ relPath: 'sd/umt5-xxl-encoder-Q4_K_M.gguf', minBytes: 100_000_000 }
		],
		capabilities: ['text-to-video', 'fast-draft', 'vulkan-gguf'],
		notes: 'Lightweight fast local T2V fallback for quick drafts.',
		mcpTool: 'studio_generate_video',
		apiAction: 'generate_video',
		installHint: 'Place wan2.1_t2v_1.3B_fp16.safetensors + wan_2.1_vae.safetensors in models/sd.',
		parameterHints: { preferWan21: 'true', frames: '17..65', steps: '8..30', seed: 'int' }
	},
	{
		id: 'acestep-1-5-xl',
		name: 'ACE-Step 1.5 XL & Turbo (acestep.cpp)',
		modality: 'music',
		runtime: 'ggml-vulkan',
		license: 'Apache-2.0',
		vramFootprintGb: 8.5,
		gpuExclusive: true,
		binaryCandidates: ['acestep/ace-synth', 'acestep/ace-lm'],
		modelFiles: [
			{ relPath: 'acestep/acestep-v15-xl-turbo-Q8_0.gguf', minBytes: 100_000_000, optional: true },
			{ relPath: 'acestep/acestep-v15-turbo-Q8_0.gguf', minBytes: 100_000_000 },
			{ relPath: 'acestep/vae-BF16.gguf', minBytes: 50_000_000 },
			{ relPath: 'acestep/Qwen3-Embedding-0.6B-Q8_0.gguf', minBytes: 50_000_000 }
		],
		capabilities: ['full-song', 'vocals', 'instrumental', '48khz-wav24', 'xl-turbo', 'xl-sft'],
		notes: '48 kHz 24-bit full songs & vocals with Mesa Vulkan --no-fa --clamp-fp16 protection.',
		mcpTool: 'studio_generate_song_acestep',
		apiAction: 'acestep',
		installHint: 'Install ace-lm and ace-synth. Put the VAE, Qwen3 embedding, 5Hz LM and a v15 DiT variant together in models/acestep.',
		parameterHints: {
			caption: 'string',
			lyrics: 'string ([Instrumental] or [Verse]/[Chorus])',
			durationSeconds: '10..240',
			bpm: '60..200',
			keyscale: 'string',
			variant: 'xl-turbo|xl-sft|xl-base|turbo|sft|base',
			steps: '4..50',
			seed: 'int'
		}
	},
	{
		id: 'acemusic-v1-flash',
		name: 'ACE-Music V1 Flash (Looped Qwen3.5 2B + 2B DiT)',
		modality: 'music',
		runtime: 'http-loopback',
		license: 'Apache-2.0 / ACE Music Community',
		vramFootprintGb: 8.0,
		gpuExclusive: true,
		binaryCandidates: ['acemusic/acemusic'],
		modelFiles: [
			{ relPath: 'acemusic/dit/weights.safetensors', minBytes: 50_000_000 },
			{ relPath: 'acemusic/decoder/weights.safetensors', minBytes: 10_000_000 },
			{ relPath: 'acemusic/drafter/model.safetensors', minBytes: 10_000_000, optional: true }
		],
		capabilities: [
			'full-song',
			'vocals',
			'instrumental',
			'48khz-wav24',
			'abc-score',
			'30-languages',
			'streaming',
			'10-min'
		],
		notes:
			'48 kHz stereo full songs up to 10 min in 30 languages with optional ABC score via local loopback daemon (127.0.0.1:23765) or acemusic CLI.',
		mcpTool: 'studio_generate_song_acemusic',
		apiAction: 'acemusic',
		installHint: 'Install from https://github.com/ACE-Music/ACE-Music-V1-Flash and run `acemusic service start`.',
		parameterHints: {
			caption: 'string',
			lyrics: 'string',
			durationSeconds: '10..600',
			bpm: '40..260',
			keyscale: 'string',
			abc: 'boolean',
			wholeSong: 'boolean',
			coverAudioPath: 'string',
			seed: 'int'
		}
	},
	{
		id: 'sa3-suite',
		name: 'Stable Audio 3 Suite + Foundation-1 (sa3.cpp)',
		modality: 'sfx',
		runtime: 'ggml-vulkan',
		license: 'Community / Open Weights',
		vramFootprintGb: 4.0,
		gpuExclusive: true,
		binaryCandidates: ['sa3/sa3-generate'],
		modelFiles: [
			{ relPath: 'sa3/stable-audio-3-small-music-dit-0.5B-v1.0-Q8_0.gguf', minBytes: 10_000_000 },
			{ relPath: 'sa3/stable-audio-3-small-sfx-dit-0.5B-v1.0-Q8_0.gguf', minBytes: 10_000_000, optional: true },
			{ relPath: 'sa3/stable-audio-3-medium-dit-1.5B-v1.0-F16.gguf', minBytes: 100_000_000, optional: true },
			{ relPath: 'sa3/foundation-1-dit-1.1B-v1.0-F16.gguf', minBytes: 100_000_000, optional: true }
		],
		capabilities: ['music-bed', 'tactical-sfx', 'small-music', 'small-sfx', 'medium-1.5b', 'foundation-1'],
		notes: 'Ultra-fast (<3s) local music beds, cinematic drones, and tactical SFX.',
		mcpTool: 'studio_generate_audio',
		apiAction: 'generate_audio',
		installHint: 'Install sa3-generate under toolbox/sa3 and GGUF models under models/sa3.',
		parameterHints: {
			prompt: 'string',
			durationSeconds: '2..47',
			bpm: '60..200',
			sa3Model: 'small-music|small-sfx|medium|foundation-1',
			steps: '8..50',
			seed: 'int'
		}
	},
	{
		id: 'tangoflux-515m',
		name: 'TangoFlux 515M Flow-Matching Foley',
		modality: 'sfx',
		runtime: 'python-venv',
		license: 'Apache-2.0',
		vramFootprintGb: 5.0,
		gpuExclusive: true,
		binaryCandidates: ['audio-ai/bin/tangoflux-gen.py'],
		modelFiles: [{ relPath: 'tangoflux/tangoflux.safetensors', minBytes: 100_000_000 }],
		capabilities: ['foley', 'cinematic-sfx', 'flow-matching'],
		notes: 'High-realism acoustic foley & environmental soundscapes.',
		mcpTool: 'studio_generate_foley_tangoflux',
		parameterHints: { prompt: 'string', durationSeconds: '2..30', steps: '10..100', seed: 'int' }
	},
	{
		id: 'kokoro-82m',
		name: 'Kokoro-82M Character TTS (ONNX INT8)',
		modality: 'voice',
		runtime: 'onnx',
		license: 'Apache-2.0',
		vramFootprintGb: 0.4,
		gpuExclusive: false,
		binaryCandidates: ['kokoro/.venv/bin/python'],
		modelFiles: [
			{ relPath: 'kokoro/kokoro-v1.0.int8.onnx', minBytes: 10_000_000 },
			{ relPath: 'kokoro/voices-v1.0.bin', minBytes: 1_000_000 }
		],
		capabilities: ['tts', 'voice-blending', 'formant-shaping', 'cpu-fast'],
		notes: 'Sub-second CPU ONNX narration with 256-dim voice blending & pitch/formant control.',
		mcpTool: 'studio_generate_voice',
		apiAction: 'generate_voice',
		parameterHints: { text: 'string', voice: 'string', speed: '0.5..2.0', pitchSemitones: '-12..12' }
	},
	{
		id: 'qwen3-tts-1-7b',
		name: 'Qwen3-TTS 1.7B VoiceDesign & CustomVoice',
		modality: 'voice',
		runtime: 'ggml-vulkan',
		license: 'Apache-2.0',
		vramFootprintGb: 3.5,
		gpuExclusive: true,
		binaryCandidates: ['qwentts/qwen-tts'],
		modelFiles: [
			{ relPath: 'qwentts/qwen-talker-1.7b-voicedesign-Q8_0.gguf', minBytes: 100_000_000 },
			{ relPath: 'qwentts/qwen-tokenizer-12hz-BF16.gguf', minBytes: 10_000_000 }
		],
		capabilities: ['voice-design', 'custom-voice', 'instruct-style', 'vulkan-gguf'],
		notes: 'Natural language voice direction (`--instruct`) & studio presenter voices.',
		mcpTool: 'studio_generate_qwen_voice',
		apiAction: 'generate_qwen_voice',
		parameterHints: { text: 'string', mode: 'voicedesign|customvoice', instruct: 'string', speaker: 'string', upscale48k: 'boolean' }
	},
	{
		id: 'dia-1-6b',
		name: 'Dia 1.6B Multi-Speaker Dialogue',
		modality: 'dialogue',
		runtime: 'python-venv',
		license: 'Apache-2.0',
		vramFootprintGb: 7.0,
		gpuExclusive: true,
		binaryCandidates: ['audio-ai/bin/dia-dialogue.py'],
		modelFiles: [{ relPath: 'dia/model.safetensors', minBytes: 100_000_000 }],
		capabilities: ['multi-speaker', 'podcast', 'nonverbal-tags'],
		notes: 'Two-speaker [S1]/[S2] natural studio banter with laughter & pauses.',
		mcpTool: 'studio_generate_dialogue_dia',
		parameterHints: { script: '[S1] ... [S2] ...' }
	},
	{
		id: 'flashsr-48k',
		name: 'FlashSR 48 kHz Neural Voice Upscaler (ONNX)',
		modality: 'upscale-audio',
		runtime: 'onnx',
		license: 'MIT',
		vramFootprintGb: 0.3,
		gpuExclusive: false,
		binaryCandidates: ['audio-ai/bin/flashsr-upscale.py'],
		modelFiles: [{ relPath: 'flashsr/onnx/model.onnx', minBytes: 100_000 }],
		capabilities: ['audio-sr', '48khz-wav24', 'voice-polish'],
		notes: 'Upscales 16/24 kHz TTS voices into broadcast 48 kHz 24-bit WAV.',
		mcpTool: 'studio_upscale_audio_48k'
	},
	{
		id: 'roformer-htdemucs',
		name: 'Mel-Band RoFormer & HTDemucs Stem Separation',
		modality: 'stems',
		runtime: 'python-venv',
		license: 'MIT',
		vramFootprintGb: 4.0,
		gpuExclusive: true,
		binaryCandidates: ['audio-ai/bin/separate-stems.py'],
		modelFiles: [{ relPath: 'roformer/vocals_mel_band_roformer.ckpt', minBytes: 50_000_000 }],
		capabilities: ['vocals', '4stem', '6stem', 'dereverb'],
		notes: 'Studio-grade vocal isolation, 4/6-stem splitting, and vocal de-reverb.',
		mcpTool: 'studio_separate_stems',
		apiAction: 'separate_stems',
		parameterHints: { inputAudioPath: 'string', mode: 'vocals|4stem|6stem|dereverb' }
	},
	{
		id: 'laion-clap',
		name: 'LAION-CLAP Semantic Audio QA (ONNX)',
		modality: 'audio-qa',
		runtime: 'onnx',
		license: 'MIT',
		vramFootprintGb: 0.8,
		gpuExclusive: false,
		binaryCandidates: ['audio-ai/bin/clap-embed.py'],
		modelFiles: [
			{ relPath: 'clap/onnx/audio_model.onnx', minBytes: 10_000_000 },
			{ relPath: 'clap/onnx/text_model.onnx', minBytes: 10_000_000 }
		],
		capabilities: ['semantic-ranking', 'take-selection', 'audio-qa'],
		notes: 'Scientifically ranks candidate audio takes against text prompts via 512-dim cosine similarity.',
		mcpTool: 'studio_rank_audio_clap',
		apiAction: 'rank_audio_clap'
	},
	{
		id: 'rife-ncnn-vulkan',
		name: 'RIFE v4.6 / UHD / Anime 60fps Interpolation',
		modality: 'enhance-video',
		runtime: 'ncnn-vulkan',
		license: 'MIT',
		vramFootprintGb: 2.0,
		gpuExclusive: true,
		binaryCandidates: ['ncnn-vulkan/rife-ncnn-vulkan'],
		modelFiles: [],
		capabilities: ['60fps-interpolation', 'rife-v4.6', 'rife-UHD', 'rife-anime'],
		notes: 'Vulkan optical-flow interpolation from 16/24fps AI clips to silky 60fps.',
		mcpTool: 'studio_enhance_video',
		apiAction: 'enhance_video'
	},
	{
		id: 'llama-cpp-director',
		name: 'llama.cpp Local Script & Lyric Director',
		modality: 'llm',
		runtime: 'ggml-vulkan',
		license: 'MIT',
		vramFootprintGb: 3.5,
		gpuExclusive: true,
		binaryCandidates: ['llama-cpp/llama-cli'],
		modelFiles: [{ relPath: 'sd/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', minBytes: 100_000_000 }],
		capabilities: ['lyrics', 'dialogue-script', 'prompt-refinement', 'gbnf-json'],
		notes: 'Zero-cloud Vulkan script, lyric, and prompt ideation via Qwen3-4B.'
	}
];

function interpolateManifestVars(input: string, toolboxRoot: string, modelsRoot: string): string {
	return input
		// biome-ignore lint/suspicious/noTemplateCurlyInString: manifest variable placeholder
		.replaceAll('${toolboxRoot}', toolboxRoot)
		// biome-ignore lint/suspicious/noTemplateCurlyInString: manifest variable placeholder
		.replaceAll('${modelsRoot}', modelsRoot)
		// biome-ignore lint/suspicious/noTemplateCurlyInString: manifest variable placeholder
		.replaceAll('${mediaRoot}', resolveMediaRoot());
}

export function resolveEnginesManifestDirs(): string[] {
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const xdgBase = xdgData && xdgData.length > 0 ? xdgData : join(homedir(), '.local', 'share');
	return uniqueExistingDirs([
		...listEnvDirs('OPEN_CREATOR_ENGINES_DIRS'),
		join(resolveMediaRoot(), 'engines.d'),
		join(xdgBase, 'open-creator-studio', 'engines.d'),
		join(xdgBase, 'squircle', 'engines.d')
	]);
}

function isInsideDirectory(candidateRealPath: string, rootRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isDeniedEngineBinaryName(name: string): boolean {
	const lower = name.trim().toLowerCase();
	if (!lower) return true;
	const withoutExe = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
	return DENIED_ENGINE_PROGRAMS.has(lower) || DENIED_ENGINE_PROGRAMS.has(withoutExe);
}

/**
 * Validates that an engine manifest `transport.program` is NOT a shell/interpreter escape
 * (`sh`, `bash`, `cmd.exe`, `powershell`, `eval`, etc.) and resides inside configured
 * `toolboxRoots` (after realpath resolution) or the verified system media binary allowlist.
 */
export function isAllowedEngineProgram(
	programPath: string,
	toolboxRoots: string[] = resolveToolboxRoots()
): { allowed: boolean; realPath?: string; reason?: string } {
	const trimmed = typeof programPath === 'string' ? programPath.trim() : '';
	if (!trimmed || trimmed.includes('\0')) {
		return { allowed: false, reason: 'invalid_program_path' };
	}

	const rawBase = basename(trimmed.replace(/\\/gu, '/'));
	if (isDeniedEngineBinaryName(rawBase)) {
		return { allowed: false, reason: `denied_shell_program:${rawBase}` };
	}

	if (!existsSync(trimmed)) {
		return { allowed: false, reason: 'program_not_found' };
	}

	let realProg: string;
	try {
		realProg = realpathSync(trimmed);
		const st = lstatSync(realProg);
		if (!st.isFile()) {
			return { allowed: false, reason: 'program_not_a_file' };
		}
	} catch {
		return { allowed: false, reason: 'program_realpath_failed' };
	}

	const realBase = basename(realProg);
	if (isDeniedEngineBinaryName(realBase)) {
		return { allowed: false, reason: `denied_shell_program:${realBase}` };
	}

	// 1. Confined inside any configured toolbox root (after realpath resolution)
	for (const root of toolboxRoots) {
		if (!existsSync(root)) continue;
		try {
			const realRoot = realpathSync(root);
			if (isInsideDirectory(realProg, realRoot)) {
				return { allowed: true, realPath: realProg };
			}
		} catch {
			// Skip unreadable root
		}
	}

	// 2. Verified system media binary allowlist (e.g. /usr/bin/ffmpeg, /usr/bin/python3)
	const lowerRealBase = realBase.toLowerCase();
	const normalizedRealBase = lowerRealBase.endsWith('.exe')
		? lowerRealBase.slice(0, -4)
		: lowerRealBase;
	if (
		ALLOWED_SYSTEM_ENGINE_BINARIES.has(lowerRealBase) ||
		ALLOWED_SYSTEM_ENGINE_BINARIES.has(normalizedRealBase)
	) {
		return { allowed: true, realPath: realProg };
	}

	// 3. In Vitest unit tests, allow the current Node runtime executable (`process.execPath`)
	if (process.env.VITEST === 'true') {
		try {
			if (realProg === realpathSync(process.execPath)) {
				return { allowed: true, realPath: realProg };
			}
		} catch {
			// Fall through to denial
		}
	}

	return { allowed: false, reason: `program_outside_toolbox_roots:${realBase}` };
}

/**
 * Loads drop-in declarative `engines.d/*.json` plugin manifests (supports both `ocs.engine.v1`
 * and `squircle.engine.v1`). Invalid, oversized (>64 KiB), symlink-escaped, or `.disabled`
 * files are safely skipped.
 */
export function loadDeclarativeEngineManifests(): LoadedDeclarativeEngine[] {
	const toolboxRoots = resolveToolboxRoots();
	const modelsRoots = resolveModelsRoots();
	const primaryToolbox = toolboxRoots[0] ?? '';
	const primaryModels = modelsRoots[0] ?? '';
	const loaded: LoadedDeclarativeEngine[] = [];
	const seenIds = new Set<string>();

	for (const dir of resolveEnginesManifestDirs()) {
		let realDir: string;
		let entries: string[];
		try {
			realDir = realpathSync(dir);
			entries = readdirSync(dir)
				.filter((f) => f.endsWith('.json'))
				.sort();
		} catch {
			continue;
		}
		for (const file of entries) {
			const fullPath = join(dir, file);
			try {
				const lst = lstatSync(fullPath);
				if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_ENGINE_MANIFEST_BYTES) {
					continue;
				}
				const realFile = realpathSync(fullPath);
				if (!isInsideDirectory(realFile, realDir)) {
					continue;
				}

				const rawText = readFileSync(realFile, 'utf8');
				if (Buffer.byteLength(rawText, 'utf8') > MAX_ENGINE_MANIFEST_BYTES) {
					continue;
				}
				const raw = JSON.parse(rawText);
				const parsed = DeclarativeEngineManifestSchema.safeParse(raw);
				if (!parsed.success) continue;
				if (seenIds.has(parsed.data.id)) continue;
				seenIds.add(parsed.data.id);

				let resolvedProgram: string | null = null;
				if (parsed.data.transport.program) {
					for (const tb of toolboxRoots) {
						const cand = interpolateManifestVars(parsed.data.transport.program, tb, primaryModels);
						const progCheck = isAllowedEngineProgram(cand, toolboxRoots);
						if (progCheck.allowed && progCheck.realPath) {
							resolvedProgram = progCheck.realPath;
							break;
						}
					}
				}

				const missingModels: string[] = [];
				for (const m of parsed.data.models) {
					let found = false;
					for (const mr of modelsRoots) {
						const cand = interpolateManifestVars(m.path, primaryToolbox, mr);
						if (!hasFileMinBytes(cand, m.minBytes ?? 1024)) continue;
						try {
							const realModel = realpathSync(cand);
							const realMr = realpathSync(mr);
							if (isInsideDirectory(realModel, realMr)) {
								found = true;
								break;
							}
						} catch {
							// Reject unreadable or broken symlink model
						}
					}
					if (!found) missingModels.push(m.id);
				}

				const programOk =
					parsed.data.transport.type === 'http-loopback' || Boolean(resolvedProgram);
				loaded.push({
					manifest: parsed.data,
					sourcePath: realFile,
					ready: programOk && missingModels.length === 0,
					resolvedProgram,
					missingModels
				});
			} catch {
				// Skip malformed manifest cleanly
			}
		}
	}

	return loaded;
}

// A live daemon manages its own weights. Standalone CLI use requires a separate, complete install.
export function aceMusicRuntime(probe: AceMusicProbeStatus | null) {
	const service = Boolean(
		probe?.ready && probe.serviceRunning && ['ready', 'cold', 'warming'].includes(probe.readiness ?? '')
	);
	const cli = Boolean(probe?.ready && probe.binaryReady && probe.modelsReady);
	return {
		ready: service || cli,
		service,
		cli,
		binaryReady: service || Boolean(probe?.binaryReady),
		modelsReady: service || Boolean(probe?.modelsReady)
	};
}

export function getStudioModelRegistryReport(options?: {
	aceMusicReady?: boolean;
	aceMusicCapability?: { ready: boolean; binaryReady: boolean; modelsReady: boolean };
}): {
	toolboxRoots: string[];
	modelsRoots: string[];
	engineManifestDirs: string[];
	lowVramHost: boolean;
	totalCurated: number;
	readyCurated: number;
	curated: CuratedModelStatus[];
	declarativeEngines: LoadedDeclarativeEngine[];
} {
	const flash = options?.aceMusicCapability;
	const flashReady = flash?.ready ?? (options?.aceMusicReady === true);
	const curated: CuratedModelStatus[] = CURATED_STUDIO_MODELS.map((spec) => {
		const resolvedBinary =
			spec.binaryCandidates.map((rel) => findInToolbox(rel)).find((p): p is string => Boolean(p)) ??
			null;
		// ACE-Step invokes both the prompt model and synthesizer. Other entries use alternative binaries.
		const aceStep = spec.id === 'acestep-1-5-xl';
		let binaryReady = aceStep
			? spec.binaryCandidates.every((rel) => Boolean(findInToolbox(rel)))
			: spec.binaryCandidates.length === 0 || Boolean(resolvedBinary);
		const requiredModels = spec.modelFiles.filter((m) => !m.optional);
		let resolvedModelsDir: string | null = null;
		let modelsReady = !aceStep && requiredModels.every((m) => {
			const found = findInModels(m.relPath, m.minBytes);
			if (found && !resolvedModelsDir) {
				resolvedModelsDir = resolve(found, '..');
			}
			return Boolean(found);
		});

		if (aceStep) {
			resolvedModelsDir = resolveAceStepWeights()?.dir ?? null;
			modelsReady = Boolean(resolvedModelsDir);
		}
		if (spec.id === 'acemusic-v1-flash') {
			binaryReady = flash?.binaryReady ?? (flashReady || binaryReady);
			modelsReady = flash?.modelsReady ?? (flashReady || modelsReady);
		}

		return {
			...spec,
			// File detection alone cannot prove a service is ready or create a missing action.
			ready:
				Boolean(spec.mcpTool) &&
				binaryReady &&
				modelsReady &&
				(spec.id !== 'acemusic-v1-flash' || flashReady),
			binaryReady,
			modelsReady,
			resolvedBinary,
			resolvedModelsDir
		};
	});

	const declarativeEngines = loadDeclarativeEngineManifests();

	return {
		toolboxRoots: resolveToolboxRoots(),
		modelsRoots: resolveModelsRoots(),
		engineManifestDirs: resolveEnginesManifestDirs(),
		lowVramHost: isLowVramHost(),
		totalCurated: curated.length,
		readyCurated: curated.filter((m) => m.ready).length,
		curated,
		declarativeEngines
	};
}

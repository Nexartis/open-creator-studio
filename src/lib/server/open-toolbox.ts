// SPDX-License-Identifier: MIT
// Open-Model Local Media Toolbox for Open Creator Studio.
// Auto-discovers & runs open-source local generators on macOS Apple Silicon and Linux Omarchy:
//   - Built-in $0 generators (always ready): Procedural Cover Art (Sharp/SVG), Still-to-Motion
//     (FFmpeg Ken Burns zoompan), and Procedural Beat/Synth Audio Loop (FFmpeg lavfi).
//   - Optional Open-Weight AI Engines (auto-detected when installed locally):
//     * stable-diffusion.cpp (`sd-cli`) — Z-Image-Turbo / FLUX keyframes & Wan2.2 / Wan2.1 video
//     * sa3.cpp (`sa3-generate`) — Stable Audio 3 music & SFX
//     * acestep.cpp (`ace-lm` + `ace-synth`) — ACE-Step 1.5 Turbo 48 kHz full songs
//     * Kokoro-82M ONNX — fast local CPU/ONNX voice narration
//     * ComfyUI (`127.0.0.1:8188`) — local open-model workflow server
//     * Ollama (`127.0.0.1:11434`) — local open LLM prompt & caption assistant
//     * ncnn-vulkan (`rife-ncnn-vulkan` / `realesrgan-ncnn-vulkan`) — 60fps & super-res

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import { assertSafeLocalServiceUrl, escapeXml, sanitizeHexColor } from '$lib/server/net-guard';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap,
	defaultGpuWorkerMemoryCap,
	streamSha256File,
	withGpuLock,
	type MemoryCapOptions
} from '$lib/server/process-guard';
import type { LocalAssetRecord, OpenToolCapability, OpenToolboxStatus } from '$lib/studio/types';

export function resolveToolboxRoot(): string {
	const explicit =
		process.env.OPEN_CREATOR_TOOLBOX_DIR?.trim() || process.env.OPEN_CREATOR_TOOLBOX_ROOT?.trim();
	if (explicit) return resolve(explicit);
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const xdgBase = xdgData && xdgData.length > 0 ? xdgData : join(homedir(), '.local', 'share');
	const candidates = [
		join(xdgBase, 'open-creator-studio', 'toolbox'),
		...(process.platform === 'darwin'
			? [join(homedir(), 'Library', 'Application Support', 'Open Creator Studio', 'toolbox')]
			: []),
		join(homedir(), '.local', 'share', 'open-creator-studio', 'toolbox'),
		join(homedir(), 'Media', 'open-creator-studio', 'toolbox')
	];
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	return candidates[0];
}

export function resolveModelsRoot(): string {
	const explicit = process.env.OPEN_CREATOR_MODELS_ROOT?.trim();
	if (explicit) return resolve(explicit);
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const xdgBase = xdgData && xdgData.length > 0 ? xdgData : join(homedir(), '.local', 'share');
	const candidates = [
		join(resolveMediaRoot(), 'models'),
		join(xdgBase, 'open-creator-studio', 'models'),
		...(process.platform === 'darwin'
			? [join(homedir(), 'Library', 'Application Support', 'Open Creator Studio', 'models')]
			: []),
		join(homedir(), '.local', 'share', 'open-creator-studio', 'models')
	];
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	return candidates[0];
}

function hasFile(path: string, minBytes = 1024): boolean {
	try {
		return existsSync(path) && statSync(path).size >= minBytes;
	} catch {
		return false;
	}
}

function whichBin(name: string): string | null {
	const locator = process.platform === 'win32' ? 'where.exe' : 'which';
	const res = spawnSync(locator, [name], { encoding: 'utf8', timeout: 1200 });
	if (res.status !== 0 || !res.stdout.trim()) return null;
	const firstLine = res.stdout
		.split(/\r?\n/u)
		.map((s) => s.trim())
		.find(Boolean);
	return firstLine ?? null;
}

function resolveVulkanBinary(toolboxRoot: string, name: 'rife-ncnn-vulkan' | 'realesrgan-ncnn-vulkan'): string | null {
	const exe = process.platform === 'win32' ? `${name}.exe` : name;
	return (
		[
			join(toolboxRoot, 'ncnn-vulkan', exe),
			join(toolboxRoot, name, exe),
			whichBin(name)
		].find((p): p is string => Boolean(p && existsSync(p))) ?? null
	);
}

function resolveBundledScript(scriptName: string): string | null {
	const runtimeRoot = process.env.OPEN_CREATOR_RUNTIME_ROOT?.trim();
	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		...(runtimeRoot ? [join(runtimeRoot, 'scripts', scriptName)] : []),
		resolve(scriptDir, '..', '..', '..', 'scripts', scriptName),
		resolve(process.cwd(), 'scripts', scriptName)
	];
	return candidates.find((p) => existsSync(p)) ?? null;
}

function runCommand(
	cmd: string,
	args: string[],
	options?: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; memoryCap?: MemoryCapOptions }
): Promise<{ stdout: string; stderr: string; elapsedSeconds: number }> {
	const guarded = buildMemoryCappedSpawn(cmd, args, options?.memoryCap);
	return new Promise((resolvePromise, rejectPromise) => {
		const t0 = performance.now();
		const child = spawn(guarded.cmd, guarded.args, {
			cwd: options?.cwd,
			env: options?.env ?? process.env,
			stdio: ['ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		let settled = false;
		const timer = options?.timeoutMs
			? setTimeout(() => {
					if (!settled) {
						settled = true;
						child.kill('SIGTERM');
						setTimeout(() => {
							try {
								child.kill('SIGKILL');
							} catch {
								// already exited
							}
						}, 5_000).unref();
						rejectPromise(new Error(`command_timeout:${cmd}`));
					}
				}, options.timeoutMs)
			: null;

		child.stdout.on('data', (c) => (stdout = appendBoundedTail(stdout, c)));
		child.stderr.on('data', (c) => (stderr = appendBoundedTail(stderr, c)));
		child.on('error', (err) => {
			if (timer) clearTimeout(timer);
			if (!settled) {
				settled = true;
				rejectPromise(err);
			}
		});
		child.on('close', (code, signal) => {
			if (timer) clearTimeout(timer);
			if (settled) return;
			settled = true;
			const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
			if (code === 137 || signal === 'SIGKILL') {
				rejectPromise(new Error(`${cmd}_memory_limit: ${(stderr || stdout).trim().slice(-400)}`));
			} else if (code !== 0) {
				rejectPromise(new Error(`${cmd}_exit_${code}: ${(stderr || stdout).trim().slice(-400)}`));
			} else {
				resolvePromise({ stdout, stderr, elapsedSeconds });
			}
		});
	});
}

function probeDurationSeconds(filePath: string): number {
	const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	const res = spawnSync(
		ffprobePath,
		['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
		{ encoding: 'utf8', timeout: 4000 }
	);
	if (res.status === 0) {
		const val = Number.parseFloat((res.stdout || '').trim());
		if (Number.isFinite(val) && val > 0) return Number(val.toFixed(2));
	}
	return 0;
}

async function probeLoopbackJson(url: string, timeoutMs = 400): Promise<Record<string, unknown> | null> {
	let parsed: URL;
	try {
		parsed = assertSafeLocalServiceUrl(url, 'toolbox_probe');
	} catch {
		return null;
	}
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetch(parsed.toString(), { redirect: 'error', signal: ctrl.signal });
		if (!res.ok) return null;
		return (await res.json()) as Record<string, unknown>;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

export async function probeOpenToolbox(): Promise<OpenToolboxStatus> {
	const toolboxRoot = resolveToolboxRoot();
	const modelsRoot = resolveModelsRoot();

	const ffmpegBin = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || whichBin('ffmpeg');
	const sdBin =
		[join(toolboxRoot, 'stable-diffusion.cpp', 'build', 'bin', 'sd-cli'), whichBin('sd-cli')].find(
			(p): p is string => Boolean(p && existsSync(p))
		) ?? null;
	const sdModelsDir = join(modelsRoot, 'sd');
	const zImageOk =
		hasFile(join(sdModelsDir, 'z_image_turbo-Q4_K.gguf'), 100_000_000) &&
		hasFile(join(sdModelsDir, 'ae.safetensors'), 10_000_000);
	const wanOk =
		hasFile(join(sdModelsDir, 'Wan2.2-TI2V-5B-Q4_K_M.gguf'), 100_000_000) ||
		hasFile(join(sdModelsDir, 'wan2.1_t2v_1.3B_fp16.safetensors'), 100_000_000);

	const sa3Bin =
		[join(toolboxRoot, 'sa3', 'sa3-generate'), whichBin('sa3-generate')].find((p): p is string =>
			Boolean(p && existsSync(p))
		) ?? null;
	const sa3ModelsOk =
		hasFile(join(modelsRoot, 'sa3', 'stable-audio-3-small-music-dit-0.5B-v1.0-Q8_0.gguf'), 10_000_000) ||
		hasFile(join(modelsRoot, 'sa3', 'stable-audio-3-small-sfx-dit-0.5B-v1.0-Q8_0.gguf'), 10_000_000);

	const aceLmBin = join(toolboxRoot, 'acestep', 'ace-lm');
	const aceSynthBin = join(toolboxRoot, 'acestep', 'ace-synth');
	const aceBinOk = existsSync(aceLmBin) && existsSync(aceSynthBin);
	const aceModelsOk = hasFile(join(modelsRoot, 'acestep', 'acestep-v15-turbo-Q8_0.gguf'), 100_000_000);

	const kokoroPython = join(toolboxRoot, 'kokoro', '.venv', 'bin', 'python');
	const kokoroModel = join(modelsRoot, 'kokoro', 'kokoro-v1.0.int8.onnx');
	const kokoroBinOk = existsSync(kokoroPython);
	const kokoroModelsOk = hasFile(kokoroModel, 10_000_000);

	const rifeBin = resolveVulkanBinary(toolboxRoot, 'rife-ncnn-vulkan');
	const esrganBin = resolveVulkanBinary(toolboxRoot, 'realesrgan-ncnn-vulkan');

	const ollamaUrl = process.env.OLLAMA_HOST?.trim() || 'http://127.0.0.1:11434';
	const comfyUrl = process.env.COMFYUI_URL?.trim() || 'http://127.0.0.1:8188';
	const [ollamaTags, comfyStats] = await Promise.all([
		probeLoopbackJson(`${ollamaUrl}/api/tags`),
		probeLoopbackJson(`${comfyUrl}/system_stats`)
	]);
	const ollamaModels = Array.isArray(ollamaTags?.models) ? ollamaTags.models.length : 0;

	const capabilities: OpenToolCapability[] = [
		{
			id: 'builtin-still-motion',
			name: 'Still-to-Motion & Cover Synth (Built-in)',
			category: 'video',
			license: 'MIT + FFmpeg LGPL',
			ready: Boolean(ffmpegBin),
			binaryReady: Boolean(ffmpegBin),
			modelsReady: true,
			backend: process.platform === 'darwin' ? 'VideoToolbox + Sharp' : 'FFmpeg BT.709 + Sharp',
			notes: 'Generates high-contrast 16:9 keyframes and smooth Ken Burns zoom/pan BT.709 MP4 clips ($0, zero model download).',
			installHint: 'Included out of the box with FFmpeg.'
		},
		{
			id: 'builtin-audio-synth',
			name: 'Beat-Locked Audio & Waveform Synth (Built-in)',
			category: 'audio',
			license: 'MIT + FFmpeg LGPL',
			ready: Boolean(ffmpegBin),
			binaryReady: Boolean(ffmpegBin),
			modelsReady: true,
			backend: 'FFmpeg lavfi 48 kHz + AAC Proxy + peaks.json',
			notes: 'Synthesizes tempo-locked stereo audio beds, exports .m4a proxies, and computes 160-bin peaks.json.',
			installHint: 'Included out of the box with FFmpeg.'
		},
		{
			id: 'sd-zimage',
			name: 'Z-Image-Turbo / FLUX (stable-diffusion.cpp)',
			category: 'image',
			license: 'MIT / Apache-2.0',
			ready: Boolean(sdBin) && zImageOk,
			binaryReady: Boolean(sdBin),
			modelsReady: zImageOk,
			backend: process.platform === 'darwin' ? 'GGML Metal' : 'GGML Vulkan / CPU',
			notes: zImageOk
				? 'Local 8-step open-weight keyframe generator ready.'
				: 'Place z_image_turbo-Q4_K.gguf + ae.safetensors in OPEN_CREATOR_MODELS_ROOT/sd.',
			installHint: 'Build stable-diffusion.cpp (`sd-cli`) and download open GGUF weights.'
		},
		{
			id: 'sd-wan',
			name: 'Wan2.2 5B / Wan2.1 Video (stable-diffusion.cpp)',
			category: 'video',
			license: 'Apache-2.0',
			ready: Boolean(sdBin) && wanOk,
			binaryReady: Boolean(sdBin),
			modelsReady: wanOk,
			backend: process.platform === 'darwin' ? 'GGML Metal' : 'GGML Vulkan',
			notes: wanOk
				? 'Local open-weight text-to-video & image-to-video ready.'
				: 'Add Wan2.2-TI2V-5B-Q4_K_M.gguf or Wan2.1 weights to OPEN_CREATOR_MODELS_ROOT/sd.',
			installHint: 'Uses the same `sd-cli` binary as Z-Image-Turbo.'
		},
		{
			id: 'acestep',
			name: 'ACE-Step 1.5 Turbo (acestep.cpp)',
			category: 'audio',
			license: 'Apache-2.0',
			ready: aceBinOk && aceModelsOk,
			binaryReady: aceBinOk,
			modelsReady: aceModelsOk,
			backend: process.platform === 'darwin' ? 'GGML Metal' : 'GGML Vulkan',
			notes: aceModelsOk
				? 'Local 48 kHz stereo song & vocal generator ready.'
				: 'Install acestep.cpp binaries & acestep-v15-turbo-Q8_0.gguf.',
			installHint: 'Build acestep.cpp with Metal (macOS) or Vulkan (Linux).'
		},
		{
			id: 'sa3',
			name: 'Stable Audio 3 (sa3.cpp)',
			category: 'audio',
			license: 'Community / Open Weights',
			ready: Boolean(sa3Bin) && sa3ModelsOk,
			binaryReady: Boolean(sa3Bin),
			modelsReady: sa3ModelsOk,
			backend: process.platform === 'darwin' ? 'GGML Metal' : 'GGML Vulkan',
			notes: sa3ModelsOk
				? 'Local music & SFX GGUF generator ready.'
				: 'Add sa3-generate and Q8_0 GGUF weights to OPEN_CREATOR_MODELS_ROOT/sa3.',
			installHint: 'Place sa3-generate under toolbox/sa3 or on PATH.'
		},
		{
			id: 'kokoro',
			name: 'Kokoro-82M TTS Voice (ONNX)',
			category: 'voice',
			license: 'Apache-2.0',
			ready: kokoroBinOk && kokoroModelsOk,
			binaryReady: kokoroBinOk,
			modelsReady: kokoroModelsOk,
			backend: 'ONNX Runtime INT8 (CPU <1s)',
			notes: kokoroModelsOk
				? 'Fast local 24 kHz voice-over narration ready.'
				: 'Install kokoro-onnx + kokoro-v1.0.int8.onnx in OPEN_CREATOR_MODELS_ROOT/kokoro.',
			installHint: 'pip install kokoro-onnx soundfile'
		},
		{
			id: 'comfyui',
			name: 'ComfyUI Local Bridge',
			category: 'video',
			license: 'GPL-3.0 (External Process)',
			ready: Boolean(comfyStats),
			binaryReady: Boolean(comfyStats),
			modelsReady: Boolean(comfyStats),
			backend: `HTTP Loopback (${comfyUrl})`,
			notes: comfyStats
				? 'Local ComfyUI workflow server detected and reachable.'
				: 'Start ComfyUI on 127.0.0.1:8188 to bridge custom open-model graphs.',
			installHint: 'Run ComfyUI locally or set COMFYUI_URL.'
		},
		{
			id: 'ollama',
			name: 'Ollama Local LLM Prompt Co-Pilot',
			category: 'llm',
			license: 'MIT',
			ready: ollamaModels > 0,
			binaryReady: Boolean(ollamaTags),
			modelsReady: ollamaModels > 0,
			backend: `HTTP Loopback (${ollamaUrl})`,
			notes:
				ollamaModels > 0
					? `${ollamaModels} local open LLM model(s) ready for prompt & script refinement.`
					: 'Install Ollama (`ollama pull llama3.2` or `qwen2.5`) for offline prompt ideation.',
			installHint: 'https://ollama.com'
		},
		{
			id: 'ncnn-enhance',
			name: 'RIFE 60fps & Real-ESRGAN (ncnn-vulkan)',
			category: 'enhance',
			license: 'MIT / BSD-3-Clause',
			ready: Boolean(rifeBin || esrganBin),
			binaryReady: Boolean(rifeBin || esrganBin),
			modelsReady: Boolean(rifeBin || esrganBin),
			backend: 'ncnn Vulkan',
			notes: [rifeBin ? 'RIFE ready' : 'RIFE not installed', esrganBin ? 'Real-ESRGAN ready' : 'ESRGAN not installed'].join(' · '),
			installHint: 'Place rife-ncnn-vulkan / realesrgan-ncnn-vulkan on PATH or toolbox/ncnn-vulkan.'
		}
	];

	return {
		toolboxRoot,
		modelsRoot,
		readyCount: capabilities.filter((c) => c.ready).length,
		totalCount: capabilities.length,
		capabilities,
		checkedAt: new Date().toISOString()
	};
}

function ensureAssetDir(projectSlug: string, sub: string): string {
	const dir = join(resolveMediaRoot(), 'projects', projectSlug, 'assets', sub);
	mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * Generates a high-craft 1280x720 keyframe PNG locally via Sharp/SVG ($0, works on every machine),
 * or delegates to `sd-cli` (Z-Image-Turbo) when `preferOpenModel` is true and weights are present.
 */
export async function generateOpenImage(options: {
	projectId: string;
	sceneId: string;
	prompt: string;
	preferOpenModel?: boolean;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);
	const scene = project.scenes.find((s) => s.id === options.sceneId) ?? project.scenes[0];

	const outDir = ensureAssetDir(project.slug, 'images');
	const outPath = join(outDir, `${scene?.id ?? 'scene'}-keyframe-${Date.now()}.png`);
	const t0 = performance.now();

	const toolboxRoot = resolveToolboxRoot();
	const modelsRoot = resolveModelsRoot();
	const sdBin =
		[join(toolboxRoot, 'stable-diffusion.cpp', 'build', 'bin', 'sd-cli'), whichBin('sd-cli')].find(
			(p): p is string => Boolean(p && existsSync(p))
		) ?? null;
	const zDit = join(modelsRoot, 'sd', 'z_image_turbo-Q4_K.gguf');
	const zLlm = join(modelsRoot, 'sd', 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf');
	const zVae = join(modelsRoot, 'sd', 'ae.safetensors');

	let engine = 'procedural-keyframe';
	if (options.preferOpenModel && sdBin && hasFile(zDit, 100_000_000) && hasFile(zLlm, 100_000_000) && hasFile(zVae, 10_000_000)) {
		engine = 'z-image-turbo';
		await withGpuLock(() =>
			runCommand(
				sdBin,
				[
					'--diffusion-model',
					zDit,
					'--llm',
					zLlm,
					'--vae',
					zVae,
					'-p',
					options.prompt,
					'-W',
					'1024',
					'-H',
					'576',
					'--steps',
					'8',
					'--cfg-scale',
					'1.0',
					'-o',
					outPath
				],
				{ timeoutMs: 240_000, memoryCap: defaultGpuWorkerMemoryCap() }
			)
		);
	} else {
		// Deterministic studio keyframe artwork (1280x720 PNG) matching scene palette
		const rawPal = scene?.paletteAnchors ?? ['#09090B', '#1C1917', '#468BE8', '#22C55E'];
		const pal = [
			sanitizeHexColor(rawPal[0], '#09090B'),
			sanitizeHexColor(rawPal[1], '#1C1917'),
			sanitizeHexColor(rawPal[2], '#468BE8'),
			sanitizeHexColor(rawPal[3], '#22C55E')
		];
		const safeTitle = escapeXml((options.prompt || scene?.title || 'Open Creator Studio').trim().slice(0, 42));
		const safeBpm = Math.max(40, Math.min(260, Math.round(Number(scene?.bpm) || 120)));
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
  <defs>
    <radialGradient id="g1" cx="38%" cy="42%" r="72%">
      <stop offset="0%" stop-color="${pal[2]}" stop-opacity="0.42" />
      <stop offset="48%" stop-color="${pal[1]}" stop-opacity="0.92" />
      <stop offset="100%" stop-color="${pal[0]}" stop-opacity="1" />
    </radialGradient>
    <linearGradient id="g2" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${pal[2]}" stop-opacity="0.85" />
      <stop offset="100%" stop-color="${pal[3]}" stop-opacity="0.65" />
    </linearGradient>
  </defs>
  <rect width="1280" height="720" fill="url(#g1)" />
  <circle cx="640" cy="340" r="185" fill="none" stroke="url(#g2)" stroke-width="2.5" stroke-opacity="0.7" />
  <circle cx="640" cy="340" r="118" fill="${pal[0]}" fill-opacity="0.78" stroke="${pal[3]}" stroke-width="1.5" stroke-opacity="0.65" />
  <circle cx="640" cy="340" r="248" fill="none" stroke="${pal[2]}" stroke-width="1" stroke-dasharray="6 14" stroke-opacity="0.4" />
  <line x1="96" y1="596" x2="1184" y2="596" stroke="${pal[2]}" stroke-opacity="0.28" stroke-width="1" />
  <text x="96" y="640" fill="#EEEEEE" font-family="Inter, sans-serif" font-size="24" font-weight="600" letter-spacing="1.5">${safeTitle}</text>
  <text x="1184" y="640" text-anchor="end" fill="${pal[2]}" font-family="Inter, sans-serif" font-size="16" letter-spacing="2.2">OPEN CREATOR STUDIO · ${safeBpm} BPM</text>
</svg>`;
		await sharp(Buffer.from(svg)).png().toFile(outPath);
	}

	const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: scene?.id ?? null,
		engine,
		kind: 'image',
		prompt: options.prompt,
		outputPath: outPath,
		sha256: await streamSha256File(outPath),
		durationSeconds: 0,
		elapsedSeconds,
		hearted: false,
		meta: { width: 1280, height: 720 },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

/**
 * Editorial Still-to-Motion (Ken Burns camera move):
 * turns any local PNG/JPG/WebP into a smooth BT.709 1280x720 MP4 clip using local FFmpeg.
 */
export async function animateStillToMotion(options: {
	projectId: string;
	sceneId: string;
	imagePath: string;
	durationSeconds?: number;
	fps?: number;
	zoomEnd?: number;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);
	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const resolvedImg = assertPathWithinMediaRoots(options.imagePath, roots).realPath;

	const duration = Math.max(2, Math.min(12, options.durationSeconds ?? 4));
	const fps = options.fps ?? 30;
	const frames = Math.round(duration * fps);
	const zoomEnd = Math.max(1.02, Math.min(1.35, options.zoomEnd ?? 1.14));
	const outDir = ensureAssetDir(project.slug, 'video');
	const outMp4 = join(outDir, `${safeSceneId}-motion-${randomUUID().slice(0, 8)}.mp4`);
	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';

	const encoder = process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264';
	const codecArgs =
		encoder === 'h264_videotoolbox'
			? ['-c:v', 'h264_videotoolbox', '-b:v', '8M']
			: ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20'];

	const vf = [
		'scale=1280:720:force_original_aspect_ratio=increase',
		'crop=1280:720',
		'scale=2560:1440',
		`zoompan=z='1+(${(zoomEnd - 1).toFixed(4)})*on/${Math.max(1, frames - 1)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1280x720:fps=${fps}`,
		'scale=in_range=auto:out_range=tv:out_color_matrix=bt709',
		'format=yuv420p',
		'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'
	].join(',');

	const { elapsedSeconds } = await runCommand(
		ffmpegPath,
		[
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			'-loop',
			'1',
			'-i',
			resolvedImg,
			'-vf',
			vf,
			'-t',
			String(duration),
			...codecArgs,
			'-color_primaries',
			'bt709',
			'-color_trc',
			'bt709',
			'-colorspace',
			'bt709',
			'-color_range',
			'tv',
			'-movflags',
			'+faststart+write_colr',
			outMp4
		],
		{ timeoutMs: 120_000, memoryCap: defaultFfmpegMemoryCap() }
	);

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine: 'still-motion',
		kind: 'video',
		prompt: `Still-to-motion Ken Burns (${duration}s · ${zoomEnd.toFixed(2)}x)`,
		outputPath: outMp4,
		sha256: await streamSha256File(outMp4),
		durationSeconds: probeDurationSeconds(outMp4) || duration,
		elapsedSeconds,
		hearted: false,
		meta: { sourceImage: resolvedImg, fps, zoomEnd },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

/**
 * Generates a beat-locked stereo WAV loop via local FFmpeg lavfi ($0, always ready),
 * or delegates to `sa3-generate` (Stable Audio 3) when installed and requested.
 */
export async function generateOpenAudioLoop(options: {
	projectId: string;
	sceneId: string;
	prompt: string;
	bpm: number;
	durationSeconds?: number;
	preferOpenModel?: boolean;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const duration = Math.max(2, Math.min(20, options.durationSeconds ?? 6));
	const outDir = ensureAssetDir(project.slug, 'audio');
	const outWav = join(outDir, `${safeSceneId}-audio-${randomUUID().slice(0, 8)}.wav`);

	const toolboxRoot = resolveToolboxRoot();
	const modelsRoot = resolveModelsRoot();
	const sa3Bin =
		[join(toolboxRoot, 'sa3', 'sa3-generate'), whichBin('sa3-generate')].find((p): p is string =>
			Boolean(p && existsSync(p))
		) ?? null;
	const sa3ModelsDir = join(modelsRoot, 'sa3');
	const sa3Ready =
		Boolean(sa3Bin) &&
		hasFile(join(sa3ModelsDir, 'stable-audio-3-small-music-dit-0.5B-v1.0-Q8_0.gguf'), 10_000_000);

	let engine = 'synth-loop';
	let elapsedSeconds = 0;

	if (options.preferOpenModel && sa3Bin && sa3Ready) {
		engine = 'sa3-music';
		const res = await withGpuLock(() =>
			runCommand(
				sa3Bin,
				[
					'--model',
					'small-music',
					'--encoding',
					'q8_0',
					'--models-dir',
					sa3ModelsDir,
					'--prompt',
					options.prompt,
					'--duration',
					String(duration),
					'--steps',
					'20',
					'--out',
					outWav
				],
				{ timeoutMs: 240_000, memoryCap: defaultGpuWorkerMemoryCap() }
			)
		);
		elapsedSeconds = res.elapsedSeconds;
	} else {
		const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
		const bps = (Math.max(60, Math.min(200, options.bpm)) / 60).toFixed(4);
		const exprL = `0.36*sin(2*PI*55*t)*exp(-4.6*mod(t*${bps},1))+0.11*sin(2*PI*110*t)*exp(-2.4*mod(t*${bps},2))+0.05*sin(2*PI*220*t)`;
		const exprR = `0.36*sin(2*PI*55*t)*exp(-4.6*mod(t*${bps},1))+0.11*sin(2*PI*110.5*t)*exp(-2.4*mod(t*${bps},2))+0.05*sin(2*PI*330*t)`;
		const res = await runCommand(
			ffmpegPath,
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-y',
				'-f',
				'lavfi',
				'-i',
				`aevalsrc='${exprL}|${exprR}':s=48000:d=${duration}`,
				'-c:a',
				'pcm_s24le',
				'-ar',
				'48000',
				'-ac',
				'2',
				outWav
			],
			{ timeoutMs: 60_000, memoryCap: defaultFfmpegMemoryCap() }
		);
		elapsedSeconds = res.elapsedSeconds;
	}

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine,
		kind: 'audio',
		prompt: options.prompt,
		outputPath: outWav,
		sha256: await streamSha256File(outWav),
		durationSeconds: probeDurationSeconds(outWav) || duration,
		elapsedSeconds,
		hearted: false,
		meta: { bpm: options.bpm, sampleRate: 48000 },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

export async function generateAceStepSong(options: {
	projectId: string;
	sceneId: string;
	caption: string;
	lyrics?: string;
	bpm?: number;
	durationSeconds?: number;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const toolboxRoot = resolveToolboxRoot();
	const modelsRoot = resolveModelsRoot();
	const aceDir = join(toolboxRoot, 'acestep');
	const aceLmBin = join(aceDir, 'ace-lm');
	const aceSynthBin = join(aceDir, 'ace-synth');
	const aceModelsDir = join(modelsRoot, 'acestep');
	const aceDit = join(aceModelsDir, 'acestep-v15-turbo-Q8_0.gguf');
	const aceVae = join(aceModelsDir, 'vae-BF16.gguf');
	const aceEmb = join(aceModelsDir, 'Qwen3-Embedding-0.6B-Q8_0.gguf');
	const aceLm =
		['acestep-5Hz-lm-4B-Q8_0.gguf', 'acestep-5Hz-lm-1.7B-Q8_0.gguf', 'acestep-5Hz-lm-0.6B-Q8_0.gguf']
			.map((f) => join(aceModelsDir, f))
			.find((p) => hasFile(p, 50_000_000)) ?? '';

	if (!existsSync(aceLmBin) || !existsSync(aceSynthBin) || !hasFile(aceDit, 100_000_000) || !aceLm) {
		throw new Error('acestep_not_installed: install acestep.cpp binaries & GGUF weights, or use AethrMusik / built-in synth.');
	}

	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const duration = Math.max(15, Math.min(180, options.durationSeconds ?? 45));
	const outDir = ensureAssetDir(project.slug, 'audio');
	const outWav = join(outDir, `${safeSceneId}-acestep-${randomUUID().slice(0, 8)}.wav`);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ? `${aceDir}:${process.env.LD_LIBRARY_PATH}` : aceDir
	};

	const { elapsedSeconds } = await withGpuLock(() =>
		runCommand(
			aceSynthBin,
			[
				'--dit',
				aceDit,
				'--vae',
				aceVae,
				'--embedding',
				aceEmb,
				'--lm',
				aceLm,
				'--caption',
				options.caption,
				...(options.lyrics?.trim() ? ['--lyrics', options.lyrics.trim()] : []),
				...(options.bpm ? ['--bpm', String(options.bpm)] : []),
				'--duration',
				String(duration),
				'--out',
				outWav
			],
			{ env, timeoutMs: 420_000, memoryCap: defaultGpuWorkerMemoryCap() }
		)
	);

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine: 'acestep-1.5',
		kind: 'audio',
		prompt: options.caption,
		outputPath: outWav,
		sha256: await streamSha256File(outWav),
		durationSeconds: probeDurationSeconds(outWav) || duration,
		elapsedSeconds,
		hearted: false,
		meta: { bpm: options.bpm ?? 120, hasLyrics: Boolean(options.lyrics?.trim()) },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

/**
 * Optional Ollama local open-LLM prompt refiner (zero API keys, 100% local loopback).
 */
export async function refinePromptWithOllama(options: {
	prompt: string;
	goal: 'video' | 'music' | 'caption';
}): Promise<{ ok: boolean; refined?: string; model?: string; error?: string }> {
	const ollamaUrl = assertSafeLocalServiceUrl(
		process.env.OLLAMA_HOST?.trim() || 'http://127.0.0.1:11434',
		'ollama'
	).origin;
	const tags = await probeLoopbackJson(`${ollamaUrl}/api/tags`, 1000);
	const models = Array.isArray(tags?.models) ? (tags.models as Array<{ name?: string }>) : [];
	const model = models[0]?.name;
	if (!model) {
		return { ok: false, error: 'ollama_not_running_or_no_models' };
	}

	const system =
		options.goal === 'music'
			? 'Rewrite this into one concise 2-sentence studio music generation prompt specifying tempo, key, instrumentation, and mix clarity. Return only the prompt.'
			: options.goal === 'caption'
				? 'Rewrite this into one punchy 6-to-10 word on-screen broadcast caption. Return only the caption.'
				: 'Rewrite this into one concise 2-sentence cinematic video generation prompt with lighting, camera motion, and color palette. Return only the prompt.';

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 15_000);
	try {
		const res = await fetch(`${ollamaUrl}/api/generate`, {
			method: 'POST',
			redirect: 'error',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				model,
				prompt: `${system}\n\nInput: ${options.prompt}`,
				stream: false
			}),
			signal: ctrl.signal
		});
		if (!res.ok) return { ok: false, error: `ollama_http_${res.status}` };
		const body = (await res.json()) as { response?: string };
		const refined = (body.response || '').trim();
		return refined ? { ok: true, refined, model } : { ok: false, error: 'empty_ollama_response' };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Synthesizes a local voice narration WAV via Kokoro-82M ONNX (`scripts/kokoro-tts.py`).
 */
export async function generateLocalVoice(options: {
	projectId: string;
	sceneId: string;
	text: string;
	voice?: string;
	speed?: number;
	pitchSemitones?: number;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const text = options.text.trim();
	if (!text) throw new Error('voice_text_required');

	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const toolboxRoot = resolveToolboxRoot();
	const modelsRoot = resolveModelsRoot();
	const repoScript = resolveBundledScript('kokoro-tts.py');

	const pyCandidates = [
		join(toolboxRoot, 'kokoro', '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python'),
		whichBin(process.platform === 'win32' ? 'python' : 'python3') ?? 'python3'
	];
	const pythonBin = pyCandidates.find((p) => p === 'python3' || existsSync(p)) ?? 'python3';

	const modelPath = [
		join(modelsRoot, 'kokoro', 'kokoro-v1.0.int8.onnx'),
		join(modelsRoot, 'kokoro', 'kokoro-v1.0.onnx')
	].find((p) => existsSync(p));
	const voicesPath = join(modelsRoot, 'kokoro', 'voices-v1.0.bin');

	if (!repoScript || !modelPath || !existsSync(voicesPath)) {
		throw new Error(
			'kokoro_not_installed: install kokoro-onnx model & voices-v1.0.bin under your Open Creator models/kokoro directory.'
		);
	}

	const outDir = ensureAssetDir(project.slug, 'voice');
	const outWav = join(outDir, `${safeSceneId}-voice-${randomUUID().slice(0, 8)}.wav`);
	const voice = options.voice?.trim() || 'af_sky:0.55,af_nova:0.45';
	const speed = Number.isFinite(Number(options.speed))
		? Math.max(0.6, Math.min(1.6, Number(options.speed)))
		: 1.08;

	const args = [
		repoScript,
		'--model',
		modelPath,
		'--voices',
		voicesPath,
		'--voice',
		voice,
		'--speed',
		String(speed),
		'--text',
		text,
		'--out',
		outWav
	];
	if (typeof options.pitchSemitones === 'number' && Number.isFinite(options.pitchSemitones)) {
		args.push('--pitch-semitones', String(options.pitchSemitones));
	}

	const { elapsedSeconds } = await runCommand(pythonBin, args, {
		timeoutMs: 90_000,
		memoryCap: defaultFfmpegMemoryCap()
	});

	if (!existsSync(outWav)) {
		throw new Error('kokoro_output_missing');
	}

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine: 'kokoro-82m',
		kind: 'voice',
		prompt: text,
		outputPath: outWav,
		sha256: await streamSha256File(outWav),
		durationSeconds: probeDurationSeconds(outWav) || 2,
		elapsedSeconds,
		hearted: false,
		meta: { voice, speed },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

/**
 * Interpolates a local video clip to silky 60fps via `rife-ncnn-vulkan` (and optional 2x Real-ESRGAN).
 */
export async function enhanceVideoVulkan(options: {
	projectId: string;
	sceneId: string;
	inputVideoPath: string;
	targetFps?: number;
	upscale2x?: boolean;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const checked = assertPathWithinMediaRoots(options.inputVideoPath, roots);
	if (!existsSync(checked.realPath)) {
		throw new Error(`input_video_not_found:${options.inputVideoPath}`);
	}

	const toolboxRoot = resolveToolboxRoot();
	const rifeBin = resolveVulkanBinary(toolboxRoot, 'rife-ncnn-vulkan');
	if (!rifeBin) {
		throw new Error('rife_ncnn_vulkan_not_installed: install rife-ncnn-vulkan under your toolbox directory.');
	}

	const targetFps = Math.max(24, Math.min(120, Math.round(options.targetFps ?? 60)));
	const duration = Math.max(0.5, probeDurationSeconds(checked.realPath) || 4);
	const totalFrames = Math.max(12, Math.round(duration * targetFps));
	const ffmpegBin = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';

	const outDir = ensureAssetDir(project.slug, 'video');
	const outMp4 = join(outDir, `${safeSceneId}-rife-${targetFps}fps-${randomUUID().slice(0, 8)}.mp4`);
	const workDir = mkdtempSync(join(tmpdir(), 'ocs-rife-'));
	const rawFramesDir = join(workDir, 'raw');
	const interpFramesDir = join(workDir, 'interp');
	mkdirSync(rawFramesDir, { recursive: true });
	mkdirSync(interpFramesDir, { recursive: true });

	const t0 = performance.now();
	try {
		await runCommand(
			ffmpegBin,
			['-nostdin', '-hide_banner', '-loglevel', 'warning', '-y', '-i', checked.realPath, join(rawFramesDir, '%06d.png')],
			{ timeoutMs: 120_000, memoryCap: defaultFfmpegMemoryCap() }
		);

		const rifeModelDir = join(dirname(rifeBin), 'rife-v4.6');
		const rifeArgs = ['-i', rawFramesDir, '-o', interpFramesDir, '-n', String(totalFrames)];
		if (existsSync(rifeModelDir)) rifeArgs.push('-m', rifeModelDir);

		await withGpuLock(() =>
			runCommand(rifeBin, rifeArgs, {
				timeoutMs: 300_000,
				memoryCap: defaultGpuWorkerMemoryCap()
			})
		);

		let encodeDir = interpFramesDir;
		if (options.upscale2x) {
			const esrganBin = resolveVulkanBinary(toolboxRoot, 'realesrgan-ncnn-vulkan');
			if (esrganBin) {
				const upDir = join(workDir, 'up');
				mkdirSync(upDir, { recursive: true });
				await withGpuLock(() =>
					runCommand(esrganBin, ['-i', interpFramesDir, '-o', upDir, '-s', '2'], {
						timeoutMs: 420_000,
						memoryCap: defaultGpuWorkerMemoryCap()
					})
				);
				encodeDir = upDir;
			}
		}

		await runCommand(
			ffmpegBin,
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'warning',
				'-y',
				'-framerate',
				String(targetFps),
				'-i',
				join(encodeDir, '%08d.png'),
				'-c:v',
				'libx264',
				'-pix_fmt',
				'yuv420p',
				'-crf',
				'18',
				'-color_primaries',
				'bt709',
				'-color_trc',
				'bt709',
				'-colorspace',
				'bt709',
				'-color_range',
				'tv',
				'-movflags',
				'+faststart',
				outMp4
			],
			{ timeoutMs: 180_000, memoryCap: defaultFfmpegMemoryCap() }
		);

		const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
		const asset: LocalAssetRecord = {
			id: randomUUID(),
			projectId: project.id,
			sceneId: options.sceneId,
			engine: options.upscale2x ? 'rife+esrgan-vulkan' : 'rife-ncnn-vulkan',
			kind: 'video',
			prompt: `Enhanced ${targetFps}fps${options.upscale2x ? ' 2x' : ''} (${checked.realPath})`,
			outputPath: outMp4,
			sha256: await streamSha256File(outMp4),
			durationSeconds: probeDurationSeconds(outMp4) || duration,
			elapsedSeconds,
			hearted: false,
			meta: { targetFps, upscale2x: Boolean(options.upscale2x), sourcePath: checked.realPath },
			createdAt: new Date().toISOString()
		};
		store.saveLocalAsset(asset);
		return asset;
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

const SCAN_EXTENSIONS: Record<string, 'audio' | 'voice' | 'image' | 'video'> = {
	'.wav': 'audio',
	'.flac': 'audio',
	'.mp3': 'audio',
	'.m4a': 'audio',
	'.ogg': 'audio',
	'.png': 'image',
	'.jpg': 'image',
	'.jpeg': 'image',
	'.webp': 'image',
	'.mp4': 'video',
	'.mov': 'video',
	'.webm': 'video'
};

/**
 * Scans a project's local media assets folder on disk and registers any untracked
 * audio, voice, image, or video files into the Studio SQLite asset bin.
 */
export async function scanProjectMediaAssets(options: {
	projectId: string;
	sceneId?: string | null;
	store?: ReturnType<typeof getStudioStore>;
}): Promise<{ scanned: number; registered: number; assets: LocalAssetRecord[] }> {
	const store = options.store ?? getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const existing = store.listAllProjectAssetPaths(project.id);
	const baseDir = join(resolveMediaRoot(), 'projects', project.slug);
	if (!existsSync(baseDir)) {
		return { scanned: 0, registered: 0, assets: [] };
	}

	const discovered: string[] = [];
	const walk = (dir: string, depth = 0) => {
		if (depth > 4) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === 'auditions' || entry.name.startsWith('.')) continue;
				walk(full, depth + 1);
			} else if (entry.isFile()) {
				const ext = extname(entry.name).toLowerCase();
				if (SCAN_EXTENSIONS[ext]) discovered.push(full);
			}
		}
	};
	walk(baseDir);

	const created: LocalAssetRecord[] = [];
	for (const filePath of discovered) {
		if (existing.has(filePath)) continue;
		const info = statSync(filePath);
		if (info.size <= 0) continue;
		const ext = extname(filePath).toLowerCase();
		let kind = SCAN_EXTENSIONS[ext];
		const normalizedPath = filePath.replace(/\\/g, '/');
		if (kind === 'audio' && normalizedPath.includes('/voice/')) kind = 'voice';
		const dur = kind === 'image' ? 0 : probeDurationSeconds(filePath) || 0;
		const asset: LocalAssetRecord = {
			id: randomUUID(),
			projectId: project.id,
			sceneId: options.sceneId ?? project.scenes[0]?.id ?? null,
			engine: 'folder-scan',
			kind,
			prompt: normalizedPath.split('/').pop() ?? filePath,
			outputPath: filePath,
			sha256: await streamSha256File(filePath),
			durationSeconds: dur,
			elapsedSeconds: 0,
			hearted: false,
			meta: { importedByScan: true, byteLength: info.size },
			createdAt: new Date().toISOString()
		};
		store.saveLocalAsset(asset);
		existing.add(filePath);
		created.push(asset);
	}

	return { scanned: discovered.length, registered: created.length, assets: created };
}

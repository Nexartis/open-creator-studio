// SPDX-License-Identifier: MIT
// Curated Local Audio, Voice, Foley, Stem Separation & Semantic QA Suite (Sprint A2).
//
// Wires proven open-weight local models into Open Creator Studio:
//   - Qwen3-TTS 1.7B (`qwentts.cpp` Vulkan VoiceDesign & CustomVoice, --no-fa --clamp-fp16)
//   - FlashSR 48 kHz ONNX neural voice super-resolution (`flashsr-upscale.py`)
//   - Mel-Band RoFormer & HTDemucs stem separation + vocal de-reverb (`separate-stems.py`)
//   - LAION-CLAP ONNX 512-dim semantic audio take ranking (`clap-embed.py`)
//   - TangoFlux 515M flow-matching cinematic foley (`tangoflux-gen.py`)
//   - Dia 1.6B multi-speaker `[S1]/[S2]` studio dialogue (`dia-dialogue.py`)

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	MediaRootError,
	resolveMediaRoots,
	type MediaRootEntry
} from '@open-creator-studio/desktop-shell';
import { findInModels, findInToolbox, findModelsSubdir } from '$lib/server/model-registry';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap,
	defaultGpuWorkerMemoryCap,
	type MemoryCapOptions,
	streamSha256File,
	withGpuLock
} from '$lib/server/process-guard';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import type { LocalAssetRecord } from '$lib/studio/types';

function ensureAssetDir(projectSlug: string, sub: string): string {
	const safeSlug = assertSafePathSegment(projectSlug, 'projectSlug');
	const safeSub = assertSafePathSegment(sub, 'assetSubdir');
	const dir = join(resolveMediaRoot(), 'projects', safeSlug, 'assets', safeSub);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function assertOutputPathWithinMediaRoots(
	targetPath: string,
	roots: ReadonlyArray<MediaRootEntry>
): string {
	if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
		throw new MediaRootError('media_root_path_invalid', 'Audio output path is invalid.', 400);
	}
	const abs = resolve(targetPath);

	let probe = abs;
	while (!existsSync(probe)) {
		try {
			const st = lstatSync(probe);
			if (st.isSymbolicLink()) {
				throw new MediaRootError(
					'media_root_escape_refused',
					`Dangling symlink refused in audio output path: ${probe}`,
					403
				);
			}
		} catch (err) {
			if (err instanceof MediaRootError) throw err;
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}

	const checkedAncestor = assertPathWithinMediaRoots(probe, roots);
	if (probe === abs) {
		return checkedAncestor.realPath;
	}
	const rel = relative(probe, abs);
	if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
		throw new MediaRootError(
			'media_root_escape_refused',
			`Resolved audio output path escapes configured media roots: ${abs}`,
			403
		);
	}
	const safeTarget = join(checkedAncestor.realPath, rel);
	const verifyRel = relative(checkedAncestor.realPath, safeTarget);
	if (verifyRel.startsWith('..') || isAbsolute(verifyRel)) {
		throw new MediaRootError(
			'media_root_escape_refused',
			`Resolved audio output path escapes configured media roots: ${safeTarget}`,
			403
		);
	}
	return safeTarget;
}

function probeDurationSeconds(filePath: string): number {
	const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	const res = spawnSync(
		ffprobePath,
		[
			'-v',
			'error',
			'-show_entries',
			'format=duration',
			'-of',
			'default=noprint_wrappers=1:nokey=1',
			filePath
		],
		{ encoding: 'utf8', timeout: 4000 }
	);
	if (res.status === 0) {
		const val = Number.parseFloat((res.stdout || '').trim());
		if (Number.isFinite(val) && val > 0) return Number(val.toFixed(2));
	}
	return 0;
}

function runWorkerCommand(
	cmd: string,
	args: string[],
	options?: {
		env?: NodeJS.ProcessEnv;
		stdinText?: string;
		timeoutMs?: number;
		memoryCap?: MemoryCapOptions;
	}
): Promise<{ stdout: string; stderr: string; elapsedSeconds: number }> {
	const guarded = buildMemoryCappedSpawn(cmd, args, options?.memoryCap);
	return new Promise((resolvePromise, rejectPromise) => {
		const t0 = performance.now();
		const child = spawn(guarded.cmd, guarded.args, {
			env: options?.env ?? process.env,
			stdio: [options?.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
		});
		let stdout = '';
		let stderr = '';
		let settled = false;
		const timer = options?.timeoutMs
			? setTimeout(() => {
					if (!settled) {
						settled = true;
						child.kill('SIGTERM');
						rejectPromise(new Error(`command_timeout:${cmd}`));
					}
				}, options.timeoutMs)
			: null;

		if (options?.stdinText !== undefined && child.stdin) {
			child.stdin.write(options.stdinText, 'utf8');
			child.stdin.end();
		}

		child.stdout?.on('data', (c) => (stdout = appendBoundedTail(stdout, c)));
		child.stderr?.on('data', (c) => (stderr = appendBoundedTail(stderr, c)));
		child.on('error', (err) => {
			if (timer) clearTimeout(timer);
			if (!settled) {
				settled = true;
				rejectPromise(err);
			}
		});
		child.on('close', (code) => {
			if (timer) clearTimeout(timer);
			if (settled) return;
			settled = true;
			const elapsedSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
			if (code !== 0) {
				rejectPromise(new Error(`${cmd}_exit_${code}: ${(stderr || stdout).trim().slice(-400)}`));
			} else {
				resolvePromise({ stdout, stderr, elapsedSeconds });
			}
		});
	});
}

function parseLastJsonLine<T>(stdout: string): T | null {
	const lines = stdout
		.split(/\r?\n/u)
		.map((s) => s.trim())
		.filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		if (lines[i].startsWith('{')) {
			try {
				return JSON.parse(lines[i]) as T;
			} catch {
				// continue scanning
			}
		}
	}
	return null;
}

/**
 * Neural 48 kHz 24-bit audio super-resolution via FlashSR ONNX (`flashsr-upscale.py`).
 * Turns 16/24 kHz TTS voice takes into broadcast-grade 48 kHz 24-bit WAV.
 */
export async function upscaleAudioFlashSr(options: {
	inputAudioPath: string;
	outputPath?: string;
	projectId?: string;
	sceneId?: string;
}): Promise<{ outputPath: string; elapsedSeconds: number; report: Record<string, unknown> | null }> {
	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const checked = assertPathWithinMediaRoots(options.inputAudioPath, roots);
	if (!existsSync(checked.realPath)) {
		throw new Error(`input_audio_not_found:${options.inputAudioPath}`);
	}

	const rawOutPath =
		options.outputPath?.trim() ||
		checked.realPath.replace(/\.(?:wav|mp3|flac|m4a)$/iu, '-48k.wav');
	const outPath = assertOutputPathWithinMediaRoots(rawOutPath, roots);

	const scriptBin = findInToolbox(join('audio-ai', 'bin', 'flashsr-upscale.py'));
	const modelPath = findInModels(join('flashsr', 'onnx', 'model.onnx'), 100_000);
	if (!scriptBin || !modelPath) {
		throw new Error('flashsr_not_installed: install flashsr-upscale.py and flashsr/onnx/model.onnx.');
	}

	mkdirSync(dirname(outPath), { recursive: true });

	const { stdout, elapsedSeconds } = await runWorkerCommand(
		scriptBin,
		['--in', checked.realPath, '--out', outPath, '--model', modelPath, '--subtype', 'PCM_24', '--json'],
		{ timeoutMs: 120_000, memoryCap: defaultFfmpegMemoryCap() }
	);
	if (!existsSync(outPath)) {
		throw new Error('flashsr_output_missing');
	}
	const report = parseLastJsonLine<Record<string, unknown>>(stdout);

	if (options.projectId && options.sceneId) {
		const store = getStudioStore();
		const project = store.getProject(options.projectId);
		if (project) {
			store.saveLocalAsset({
				id: randomUUID(),
				projectId: project.id,
				sceneId: options.sceneId,
				engine: 'flashsr-48k',
				kind: 'voice',
				prompt: `FlashSR 48kHz upscale (${checked.realPath})`,
				outputPath: outPath,
				sha256: await streamSha256File(outPath),
				durationSeconds: probeDurationSeconds(outPath),
				elapsedSeconds,
				hearted: false,
				meta: { sourcePath: checked.realPath, ...(report ?? {}) },
				createdAt: new Date().toISOString()
			});
		}
	}

	return { outputPath: outPath, elapsedSeconds, report };
}

/**
 * Generates expressive directed speech via `qwentts.cpp` (`Qwen3-TTS 1.7B` Vulkan)
 * using VoiceDesign (`--instruct`) or CustomVoice (`--speaker`), with optional automatic
 * FlashSR 48 kHz 24-bit broadcast upscaling.
 */
export async function generateQwenTtsVoice(options: {
	projectId: string;
	sceneId: string;
	text: string;
	mode?: 'voicedesign' | 'customvoice';
	instruct?: string;
	speaker?: string;
	language?: string;
	seed?: number;
	upscale48k?: boolean;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const text = options.text.trim();
	if (!text) throw new Error('voice_text_required');
	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');

	const qwenBin = findInToolbox(join('qwentts', 'qwen-tts'));
	const mode = options.mode ?? 'voicedesign';
	const modelFile =
		mode === 'customvoice'
			? 'qwen-talker-1.7b-customvoice-Q8_0.gguf'
			: 'qwen-talker-1.7b-voicedesign-Q8_0.gguf';
	const talkerPath = findInModels(join('qwentts', modelFile), 100_000_000);
	const codecPath = findInModels(join('qwentts', 'qwen-tokenizer-12hz-BF16.gguf'), 10_000_000);
	if (!qwenBin || !talkerPath || !codecPath) {
		throw new Error(
			'qwentts_not_installed: install qwentts/qwen-tts binary & qwen-talker-1.7b GGUF weights.'
		);
	}

	const qwenDir = dirname(qwenBin);
	const outDir = ensureAssetDir(project.slug, 'voice');
	const rawWav = join(outDir, `${safeSceneId}-qwentts-${randomUUID().slice(0, 8)}.wav`);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ? `${qwenDir}:${process.env.LD_LIBRARY_PATH}` : qwenDir
	};

	const args = [
		'--model',
		talkerPath,
		'--codec',
		codecPath,
		'--format',
		'wav24',
		'--lang',
		options.language?.trim() || 'English',
		...(process.platform === 'linux' ? ['--device', 'Vulkan0', '--no-fa', '--clamp-fp16'] : []),
		...(mode === 'voicedesign'
			? [
					'--instruct',
					options.instruct?.trim() || 'Clear, warm, articulate studio narrator with cinematic presence'
				]
			: [
					...(options.speaker?.trim() ? ['--speaker', options.speaker.trim()] : []),
					...(options.instruct?.trim() ? ['--instruct', options.instruct.trim()] : [])
				]),
		...(options.seed !== undefined ? ['--seed', String(options.seed)] : []),
		'-o',
		rawWav
	];

	const { elapsedSeconds } = await withGpuLock(() =>
		runWorkerCommand(qwenBin, args, {
			env,
			stdinText: `${text}\n`,
			timeoutMs: 240_000,
			memoryCap: defaultGpuWorkerMemoryCap()
		})
	);
	if (!existsSync(rawWav)) {
		throw new Error('qwentts_output_missing');
	}

	let finalWav = rawWav;
	let upscaled48k = false;
	if (options.upscale48k !== false) {
		try {
			const up = await upscaleAudioFlashSr({ inputAudioPath: rawWav });
			finalWav = up.outputPath;
			upscaled48k = true;
			rmSync(rawWav, { force: true });
		} catch {
			// Fall back cleanly to native 24 kHz wav24 if FlashSR is unavailable
		}
	}

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine: upscaled48k ? 'qwen3-tts-1.7b+flashsr' : 'qwen3-tts-1.7b',
		kind: 'voice',
		prompt: text,
		outputPath: finalWav,
		sha256: await streamSha256File(finalWav),
		durationSeconds: probeDurationSeconds(finalWav) || 2,
		elapsedSeconds,
		hearted: false,
		meta: { mode, instruct: options.instruct ?? null, speaker: options.speaker ?? null, upscaled48k },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

/**
 * Separates audio stems (`vocals`, `4stem`, `6stem`, `dereverb`) via Mel-Band RoFormer / HTDemucs.
 */
export async function separateAudioStems(options: {
	projectId: string;
	sceneId: string;
	inputAudioPath: string;
	mode?: 'vocals' | '4stem' | '6stem' | 'dereverb';
}): Promise<{
	ok: boolean;
	mode: string;
	outDir: string;
	files: string[];
	elapsedSeconds: number;
	report: Record<string, unknown> | null;
}> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const checked = assertPathWithinMediaRoots(options.inputAudioPath, roots);
	if (!existsSync(checked.realPath)) {
		throw new Error(`input_audio_not_found:${options.inputAudioPath}`);
	}

	const scriptBin = findInToolbox(join('audio-ai', 'bin', 'separate-stems.py'));
	const modelDir = findModelsSubdir('roformer', 'vocals_mel_band_roformer.ckpt', 50_000_000);
	if (!scriptBin || !modelDir) {
		throw new Error('stem_separator_not_installed: install separate-stems.py and roformer/htdemucs weights.');
	}

	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const mode = options.mode ?? 'vocals';
	const outDir = join(
		ensureAssetDir(project.slug, 'stems'),
		`${safeSceneId}-${mode}-${randomUUID().slice(0, 6)}`
	);
	mkdirSync(outDir, { recursive: true });

	const { stdout, elapsedSeconds } = await withGpuLock(() =>
		runWorkerCommand(
			scriptBin,
			[
				'--in',
				checked.realPath,
				'--out-dir',
				outDir,
				'--mode',
				mode,
				'--model-dir',
				modelDir,
				'--format',
				'WAV',
				'--json'
			],
			{ timeoutMs: 420_000, memoryCap: defaultGpuWorkerMemoryCap() }
		)
	);
	const report = parseLastJsonLine<Record<string, unknown>>(stdout);
	const rawList = Array.isArray(report?.stems)
		? report.stems
		: Array.isArray(report?.files)
			? report.files
			: [];
	const rawFiles = (rawList as unknown[]).filter((f): f is string => typeof f === 'string');

	return { ok: true, mode, outDir, files: rawFiles, elapsedSeconds, report };
}

/**
 * Ranks candidate audio takes against a text prompt using LAION-CLAP 512-dim ONNX cosine similarity.
 */
export async function rankAudioTakesClap(options: {
	audioPaths: string[];
	prompt: string;
}): Promise<{
	ok: boolean;
	ranked: Array<{ path: string; score: number }>;
	elapsedSeconds: number;
	report: Record<string, unknown> | null;
}> {
	if (!options.audioPaths.length) throw new Error('clap_audio_paths_required');
	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const safePaths = options.audioPaths.map((p) => {
		const checked = assertPathWithinMediaRoots(p, roots);
		if (!existsSync(checked.realPath)) throw new Error(`audio_not_found:${p}`);
		return checked.realPath;
	});

	const scriptBin = findInToolbox(join('audio-ai', 'bin', 'clap-embed.py'));
	const modelDir = findModelsSubdir('clap');
	if (!scriptBin || !modelDir) {
		throw new Error('clap_not_installed: install clap-embed.py and clap/onnx models.');
	}

	const { stdout, elapsedSeconds } = await runWorkerCommand(
		scriptBin,
		['--batch-audio', ...safePaths, '--text', options.prompt, '--model-dir', modelDir, '--json'],
		{ timeoutMs: 120_000, memoryCap: defaultFfmpegMemoryCap() }
	);
	const report = parseLastJsonLine<Record<string, unknown>>(stdout);
	const rankingsRaw = Array.isArray(report?.items)
		? (report.items as Array<{
				file?: string;
				path?: string;
				audio?: string;
				cosine_similarity?: number;
				score?: number;
				similarity?: number;
			}>)
		: Array.isArray(report?.rankings)
			? (report.rankings as Array<{
					file?: string;
					path?: string;
					audio?: string;
					cosine_similarity?: number;
					score?: number;
					similarity?: number;
				}>)
			: [];
	const ranked = rankingsRaw
		.map((r) => ({
			path: String(r.file ?? r.path ?? r.audio ?? ''),
			score: Number(r.cosine_similarity ?? r.score ?? r.similarity ?? 0)
		}))
		.filter((r) => Boolean(r.path))
		.sort((a, b) => b.score - a.score);

	return { ok: true, ranked, elapsedSeconds, report };
}

/**
 * Generates realistic cinematic foley/SFX via TangoFlux 515M flow-matching (`tangoflux-gen.py`).
 */
export async function generateTangoFluxFoley(options: {
	projectId: string;
	sceneId: string;
	prompt: string;
	durationSeconds?: number;
	steps?: number;
	seed?: number;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const scriptBin = findInToolbox(join('audio-ai', 'bin', 'tangoflux-gen.py'));
	const modelDir = findModelsSubdir('tangoflux', 'tangoflux.safetensors', 100_000_000);
	if (!scriptBin || !modelDir) {
		throw new Error('tangoflux_not_installed: install tangoflux-gen.py and tangoflux weights.');
	}

	const duration = Math.max(2, Math.min(30, options.durationSeconds ?? 8));
	const steps = Math.max(10, Math.min(50, Math.round(options.steps ?? 25)));
	const outDir = ensureAssetDir(project.slug, 'audio');
	const outWav = join(outDir, `${safeSceneId}-tangoflux-${randomUUID().slice(0, 8)}.wav`);

	const { elapsedSeconds } = await withGpuLock(() =>
		runWorkerCommand(
			scriptBin,
			[
				'--prompt',
				options.prompt,
				'--duration',
				String(duration),
				'--steps',
				String(steps),
				'--model-dir',
				modelDir,
				...(options.seed !== undefined ? ['--seed', String(options.seed)] : []),
				'--out',
				outWav,
				'--json'
			],
			{ timeoutMs: 360_000, memoryCap: defaultGpuWorkerMemoryCap() }
		)
	);
	if (!existsSync(outWav)) throw new Error('tangoflux_output_missing');

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine: 'tangoflux-515m',
		kind: 'audio',
		prompt: options.prompt,
		outputPath: outWav,
		sha256: await streamSha256File(outWav),
		durationSeconds: probeDurationSeconds(outWav) || duration,
		elapsedSeconds,
		hearted: false,
		meta: { steps, seed: options.seed ?? null },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

/**
 * Generates multi-speaker `[S1]` / `[S2]` natural studio dialogue via Dia 1.6B (`dia-dialogue.py`).
 */
export async function generateDiaDialogue(options: {
	projectId: string;
	sceneId: string;
	script: string;
	maxTokens?: number;
	seed?: number;
	upscale48k?: boolean;
}): Promise<LocalAssetRecord> {
	const store = getStudioStore();
	const project = store.getProject(options.projectId);
	if (!project) throw new Error(`project_not_found:${options.projectId}`);

	const safeSceneId = assertSafePathSegment(options.sceneId, 'sceneId');
	const scriptBin = findInToolbox(join('audio-ai', 'bin', 'dia-dialogue.py'));
	const modelDir = findModelsSubdir('dia', 'model.safetensors', 100_000_000);
	if (!scriptBin || !modelDir) {
		throw new Error('dia_not_installed: install dia-dialogue.py and dia/model.safetensors.');
	}

	const outDir = ensureAssetDir(project.slug, 'voice');
	const rawWav = join(outDir, `${safeSceneId}-dia-${randomUUID().slice(0, 8)}.wav`);
	const maxTokens = Math.max(256, Math.min(3072, Math.round(options.maxTokens ?? 1024)));

	const { elapsedSeconds } = await withGpuLock(() =>
		runWorkerCommand(
			scriptBin,
			[
				'--script',
				options.script,
				'--out',
				rawWav,
				'--max-tokens',
				String(maxTokens),
				'--model-dir',
				modelDir,
				...(options.seed !== undefined ? ['--seed', String(options.seed)] : []),
				'--json'
			],
			{ timeoutMs: 420_000, memoryCap: defaultGpuWorkerMemoryCap() }
		)
	);
	if (!existsSync(rawWav)) throw new Error('dia_output_missing');

	let finalWav = rawWav;
	let upscaled48k = false;
	if (options.upscale48k !== false) {
		try {
			const up = await upscaleAudioFlashSr({ inputAudioPath: rawWav });
			finalWav = up.outputPath;
			upscaled48k = true;
			rmSync(rawWav, { force: true });
		} catch {
			// Keep native 44.1 kHz output if FlashSR is unavailable
		}
	}

	const asset: LocalAssetRecord = {
		id: randomUUID(),
		projectId: project.id,
		sceneId: options.sceneId,
		engine: upscaled48k ? 'dia-1.6b+flashsr' : 'dia-1.6b',
		kind: 'voice',
		prompt: options.script,
		outputPath: finalWav,
		sha256: await streamSha256File(finalWav),
		durationSeconds: probeDurationSeconds(finalWav) || 4,
		elapsedSeconds,
		hearted: false,
		meta: { maxTokens, upscaled48k },
		createdAt: new Date().toISOString()
	};
	store.saveLocalAsset(asset);
	return asset;
}

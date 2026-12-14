// SPDX-License-Identifier: MIT
// Cross-platform binary & model cache path resolver for FFmpeg, FFprobe, Whisper CLI, and ONNX models.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { MediaAnalysisPaths } from './contracts.ts';

export interface PlatformPathEnv {
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
	homeDir?: string;
}

function getEnv(opts?: PlatformPathEnv): {
	platform: NodeJS.Platform;
	env: Record<string, string | undefined>;
	home: string;
} {
	return {
		platform: opts?.platform ?? process.platform,
		env: opts?.env ?? process.env,
		home: opts?.homeDir ?? homedir()
	};
}

function findExecutableOnPath(
	binNames: readonly string[],
	env: Record<string, string | undefined>,
	platform: NodeJS.Platform
): string | null {
	const pathValue = env.PATH || env.Path || '';
	if (!pathValue) return null;
	const dirs = pathValue.split(delimiter).filter(Boolean);
	const suffixes = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];

	for (const dir of dirs) {
		for (const name of binNames) {
			for (const suffix of suffixes) {
				const candidate = join(dir, `${name}${suffix}`);
				if (existsSync(candidate)) {
					return candidate;
				}
			}
		}
	}
	return null;
}

export function resolveDataAppDirs(opts?: PlatformPathEnv): string[] {
	const { platform, env, home } = getEnv(opts);
	const dirs: string[] = [];

	if (platform === 'linux') {
		const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
		dirs.push(join(xdgData, 'open-creator-studio'));
		dirs.push(join(home, '.local', 'share', 'open-creator-studio'));
		dirs.push(join(xdgData, 'whisper'));
	} else if (platform === 'darwin') {
		dirs.push(join(home, 'Library', 'Application Support', 'Open Creator Studio'));
		dirs.push(join(home, 'Library', 'Application Support', 'open-creator-studio'));
	} else if (platform === 'win32') {
		const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
		dirs.push(join(localAppData, 'Open Creator Studio'));
		dirs.push(join(localAppData, 'open-creator-studio'));
	} else {
		const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
		dirs.push(join(xdgData, 'open-creator-studio'));
	}

	return Array.from(new Set(dirs));
}

export function resolveFfmpegBin(opts?: PlatformPathEnv): string {
	const { platform, env } = getEnv(opts);
	const envOverride =
		env.OPEN_CREATOR_FFMPEG_PATH?.trim() ||
		env.FFMPEG_PATH?.trim() ||
		env.MEDIA_STUDIO_FFMPEG_PATH?.trim();
	if (envOverride && (envOverride === 'ffmpeg' || existsSync(envOverride))) {
		return envOverride;
	}

	const onPath = findExecutableOnPath(['ffmpeg'], env, platform);
	if (onPath) return onPath;

	const platformFallbacks =
		platform === 'darwin'
			? ['/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']
			: platform === 'linux'
				? ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/snap/bin/ffmpeg']
				: [];

	for (const candidate of platformFallbacks) {
		if (existsSync(candidate)) return candidate;
	}
	return 'ffmpeg';
}

export function resolveFfprobeBin(opts?: PlatformPathEnv): string {
	const { platform, env } = getEnv(opts);
	const envOverride =
		env.OPEN_CREATOR_FFPROBE_PATH?.trim() ||
		env.FFPROBE_PATH?.trim() ||
		env.MEDIA_STUDIO_FFPROBE_PATH?.trim();
	if (envOverride && (envOverride === 'ffprobe' || existsSync(envOverride))) {
		return envOverride;
	}

	const onPath = findExecutableOnPath(['ffprobe'], env, platform);
	if (onPath) return onPath;

	const platformFallbacks =
		platform === 'darwin'
			? ['/opt/homebrew/opt/ffmpeg-full/bin/ffprobe', '/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe']
			: platform === 'linux'
				? ['/usr/bin/ffprobe', '/usr/local/bin/ffprobe']
				: [];

	for (const candidate of platformFallbacks) {
		if (existsSync(candidate)) return candidate;
	}
	return 'ffprobe';
}

export function resolveWhisperBin(opts?: PlatformPathEnv): string | null {
	const { platform, env, home } = getEnv(opts);
	const envCandidates = [
		env.WHISPER_CLI_PATH?.trim(),
		env.OPEN_CREATOR_WHISPER_PATH?.trim(),
		env.MEDIA_STUDIO_WHISPER_PATH?.trim()
	];
	for (const candidate of envCandidates) {
		if (candidate && existsSync(candidate)) return candidate;
	}

	const onPath = findExecutableOnPath(['whisper-cli', 'whisper-cpp', 'main'], env, platform);
	if (onPath) return onPath;

	const osCandidates: string[] = [];
	if (platform === 'linux') {
		const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
		osCandidates.push(
			join(home, '.local', 'bin', 'whisper-cli'),
			join(xdgData, 'open-creator-studio', 'bin', 'whisper-cli'),
			'/usr/local/bin/whisper-cli',
			'/usr/bin/whisper-cli'
		);
	} else if (platform === 'darwin') {
		osCandidates.push(
			'/opt/homebrew/bin/whisper-cli',
			'/usr/local/bin/whisper-cli',
			join(home, 'Library', 'Application Support', 'Open Creator Studio', 'bin', 'whisper-cli')
		);
	} else if (platform === 'win32') {
		const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
		osCandidates.push(
			join(localAppData, 'Open Creator Studio', 'bin', 'whisper-cli.exe'),
			join(localAppData, 'Programs', 'whisper.cpp', 'whisper-cli.exe')
		);
	}

	for (const candidate of osCandidates) {
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

export function resolveWhisperModelDirs(opts?: PlatformPathEnv): string[] {
	const { platform, env, home } = getEnv(opts);
	const dirs: string[] = [];

	const explicitDir = env.WHISPER_MODEL_DIR?.trim() || env.OPEN_CREATOR_WHISPER_MODEL_DIR?.trim();
	if (explicitDir) dirs.push(resolve(explicitDir));

	for (const base of resolveDataAppDirs(opts)) {
		dirs.push(join(base, 'models', 'whisper'));
	}

	if (platform === 'linux') {
		const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
		dirs.push(join(xdgData, 'whisper.cpp', 'models'));
		dirs.push(join(home, '.local', 'share', 'whisper.cpp', 'models'));
	} else if (platform === 'darwin') {
		dirs.push('/opt/homebrew/share/whisper-cpp');
	}

	return Array.from(new Set(dirs));
}

export function resolveWhisperCapabilities(opts?: PlatformPathEnv): {
	whisperBin: string | null;
	modelPath: string | null;
	modelName: string | null;
} {
	const { env } = getEnv(opts);
	const whisperBin = resolveWhisperBin(opts);
	const modelFiles: Array<{ file: string; name: string }> = [
		{ file: 'ggml-large-v3-turbo.bin', name: 'whisper-large-v3-turbo' },
		{ file: 'ggml-medium.bin', name: 'whisper-medium' },
		{ file: 'ggml-small.bin', name: 'whisper-small' },
		{ file: 'ggml-base.bin', name: 'whisper-base' },
		{ file: 'ggml-tiny.bin', name: 'whisper-tiny' }
	];

	const explicitModel =
		env.WHISPER_MODEL_PATH?.trim() ||
		env.OPEN_CREATOR_WHISPER_MODEL?.trim() ||
		env.MEDIA_STUDIO_WHISPER_MODEL?.trim();
	if (explicitModel && existsSync(explicitModel)) {
		return { whisperBin, modelPath: explicitModel, modelName: 'custom' };
	}

	const searchDirs = resolveWhisperModelDirs(opts);
	for (const dir of searchDirs) {
		for (const entry of modelFiles) {
			const candidate = join(dir, entry.file);
			if (existsSync(candidate)) {
				return { whisperBin, modelPath: candidate, modelName: entry.name };
			}
		}
	}

	return { whisperBin, modelPath: null, modelName: null };
}

export function resolveOnnxModelDir(override?: string, opts?: PlatformPathEnv): string {
	const { platform, env, home } = getEnv(opts);
	const explicit =
		override?.trim() ||
		env.OPEN_CREATOR_ONNX_MODEL_DIR?.trim() ||
		env.MEDIA_STUDIO_ONNX_MODEL_DIR?.trim();
	if (explicit) return resolve(explicit);

	if (platform === 'darwin') {
		return join(home, 'Library', 'Application Support', 'Open Creator Studio', 'models', 'onnx');
	}
	if (platform === 'win32') {
		const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
		return join(localAppData, 'Open Creator Studio', 'models', 'onnx');
	}
	const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share');
	return join(xdgData, 'open-creator-studio', 'models', 'onnx');
}

export function resolveMediaAnalysisPaths(artifactRoot: string, sha256: string): MediaAnalysisPaths {
	const root = resolve(artifactRoot);
	return {
		artifactRoot: root,
		intelligenceJsonPath: join(root, 'analysis', 'intelligence', `${sha256}.json`),
		contactSheetPath: join(root, 'catalog-keyframes', `${sha256}.jpg`)
	};
}

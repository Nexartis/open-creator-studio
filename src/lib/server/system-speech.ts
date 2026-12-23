// SPDX-License-Identifier: MIT
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import type { LocalAssetRecord, OpenToolCapability } from '$lib/studio/types';
import { getStudioStore, resolveMediaRoot } from './studio-store';
import { streamSha256File } from './process-guard';
import { assertStagingDiskSpace, commitPartFileAtomic, safeUnlink } from './stream-media-fs';

const say = '/usr/bin/say';
const maxSeconds = 240;
export const systemSpeechSchema = z.strictObject({
	projectId: z.string().trim().min(1).max(120),
	sceneId: z.string().trim().min(1).max(120),
	// The speech synthesizer accepts embedded commands in double brackets.
	lines: z
		.array(
			z
				.string()
				.trim()
				.min(1)
				.max(200)
				.regex(/^[^\p{Cc}\p{Zl}\p{Zp}[\]]+$/u)
		)
		.min(1)
		.max(12),
	rate: z.number().int().min(100).max(250).default(170)
});

function run(binary: string, args: string[], timeout: number, signal?: AbortSignal, text?: string) {
	return new Promise<string>((resolve, reject) => {
		const child = execFile(
			binary,
			args,
			{ timeout, signal, maxBuffer: 128 * 1024, encoding: 'utf8' },
			(error, stdout) => {
				if (error) reject(new Error('system_speech_process_failed'));
				else resolve(stdout);
			}
		);
		// Script text stays out of argv. No shell, filenames or voice flags from the operator.
		child.stdin?.on('error', () => reject(new Error('system_speech_input_failed')));
		child.stdin?.end(text);
	});
}

export function selectSpeechVoices(output: string) {
	const installed = output.split(/\r?\n/).flatMap((line) => {
		const m = /^(.+?)\s+en_[A-Z]{2}\s+#/.exec(line);
		return m && /^[\p{L}][\p{L} ()'-]{0,79}$/u.test(m[1]) ? [m[1]] : [];
	});
	const preferred = ['Samantha', 'Daniel', 'Karen', 'Moira', 'Alex', 'Tessa', 'Fred'];
	return [...new Set([...preferred.filter((name) => installed.includes(name)), ...installed])].slice(0, 2);
}

let cache: { until: number; voices: string[] } | undefined;
async function installedVoices() {
	if (process.platform !== 'darwin' || !existsSync(say)) return [];
	if (cache && cache.until > Date.now()) return cache.voices;
	const voices = selectSpeechVoices(await run(say, ['-v', '?'], 4000));
	cache = { until: Date.now() + 60000, voices };
	return voices;
}

export async function probeSystemSpeech(
	ffmpegReady: boolean,
	ffprobeReady: boolean
): Promise<OpenToolCapability> {
	const voices = await installedVoices().catch(() => []);
	const binaryReady = process.platform === 'darwin' && existsSync(say) && ffmpegReady && ffprobeReady;
	const ready = binaryReady && voices.length > 0;
	return {
		id: 'macos-say',
		name: 'macOS speech & dialogue',
		category: 'voice',
		license: 'macOS system voices',
		ready,
		binaryReady,
		modelsReady: voices.length > 0,
		backend: 'macOS Speech + FFmpeg',
		notes: ready
			? `English voices available locally · ${voices.join(' / ')}`
			: 'Requires local English voices, FFmpeg and ffprobe on macOS.',
		installHint: 'Enable an English system voice in macOS Accessibility settings.'
	};
}

function voiceDirectory(slug: string) {
	const root = resolveMediaRoot();
	mkdirSync(root, { recursive: true });
	const roots = resolveMediaRoots({}, root);
	let dir = root;
	for (const part of ['projects', assertSafePathSegment(slug, 'slug'), 'assets', 'voice']) {
		const next = join(dir, part);
		if (!existsSync(next)) mkdirSync(next, { mode: 0o700 });
		dir = assertPathWithinMediaRoots(next, roots).realPath;
	}
	return dir;
}

export async function generateSystemSpeech(
	input: z.input<typeof systemSpeechSchema>,
	signal?: AbortSignal
): Promise<LocalAssetRecord> {
	const { projectId, sceneId, lines, rate } = systemSpeechSchema.parse(input);
	const store = getStudioStore();
	const project = store.getProject(projectId);
	if (!project) throw Error('project_not_found');
	if (!project.scenes.some((s) => s.id === sceneId)) throw Error('scene_not_found');
	const voices = await installedVoices();
	if (!voices.length) throw Error('system_speech_unavailable');
	const started = performance.now();
	const dir = voiceDirectory(project.slug);
	assertStagingDiskSpace(dir, maxSeconds * 48_000 * 4);
	const staging = await mkdtemp(join(dir, '.speech-'));
	const id = randomUUID();
	const outputPath = join(dir, `${id}.wav`);
	const take = join(staging, 'take.wav');
	try {
		const sources: string[] = [];
		const filters: string[] = [];
		const labels: string[] = [];
		for (const [index, line] of lines.entries()) {
			signal?.throwIfAborted();
			const file = join(staging, `${index}.aiff`);
			await run(
				say,
				['-v', voices[index % voices.length], '-r', String(rate), '-o', file],
				15000,
				signal,
				line
			);
			sources.push('-protocol_whitelist', 'file', '-format_whitelist', 'aiff', '-i', file);
			const gap = index === lines.length - 1 ? '' : ',apad=pad_dur=0.18';
			filters.push(`[${index}:a]aresample=48000,aformat=channel_layouts=mono${gap}[v${index}]`);
			labels.push(`[v${index}]`);
		}
		filters.push(`${labels.join('')}concat=n=${lines.length}:v=0:a=1[out]`);
		await run(
			process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg',
			[
				'-v',
				'error',
				'-xerror',
				'-nostdin',
				'-n',
				...sources,
				'-filter_complex',
				filters.join(';'),
				'-map',
				'[out]',
				'-map_metadata',
				'-1',
				'-c:a',
				'pcm_s16le',
				'-t',
				String(maxSeconds + 1),
				take
			],
			20000,
			signal
		);
		const info = JSON.parse(
			await run(
				process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe',
				[
					'-v',
					'error',
					'-protocol_whitelist',
					'file',
					'-format_whitelist',
					'wav',
					'-show_entries',
					'format=duration:stream=codec_name,sample_rate,channels',
					'-of',
					'json',
					take
				],
				5000,
				signal
			)
		);
		const durationSeconds = Number(info.format?.duration);
		const track = info.streams?.[0];
		if (
			!Number.isFinite(durationSeconds) ||
			durationSeconds <= 0 ||
			durationSeconds > maxSeconds ||
			track?.codec_name !== 'pcm_s16le' ||
			track.channels !== 1 ||
			track.sample_rate !== '48000'
		)
			throw Error('system_speech_invalid_output');
		const asset: LocalAssetRecord = {
			id,
			projectId,
			sceneId,
			kind: 'voice',
			engine: 'macos-say',
			prompt: lines.join('\n'),
			outputPath,
			durationSeconds,
			sha256: await streamSha256File(take),
			elapsedSeconds: (performance.now() - started) / 1000,
			createdAt: new Date().toISOString(),
			hearted: false,
			meta: { voices: voices.slice(0, lines.length), rate, lineCount: lines.length }
		};
		signal?.throwIfAborted();
		commitPartFileAtomic(take, outputPath);
		try {
			store.saveLocalAsset(asset);
		} catch (e) {
			safeUnlink(outputPath);
			throw e;
		}
		return asset;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

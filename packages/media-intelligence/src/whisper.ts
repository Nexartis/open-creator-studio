// SPDX-License-Identifier: MIT
// Cross-platform local Whisper CLI transcription (`whisper-cli -l auto`) and hallucination sanitization.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { TranscriptSegment } from './contracts.ts';
import { resolveFfmpegBin, resolveWhisperCapabilities } from './paths.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_WHISPER_MAX_DURATION_SEC = 1200;

export interface LocalWhisperOptions {
	filePath: string;
	scratchDir: string;
	hasAudio: boolean;
	maxDurationSec?: number;
	language?: string;
	threads?: number;
	whisperBin?: string;
	modelPath?: string;
	runExec?: (bin: string, args: readonly string[], timeoutMs: number) => Promise<void>;
}

export interface LocalWhisperResult {
	text: string;
	language: string | null;
	wordCount: number;
	model: string;
	segments: TranscriptSegment[];
}

/**
 * Strip non-speech Whisper stage-direction noise (`(upbeat electronic music)`, `[BLANK_AUDIO]`, etc.)
 * and collapse repetitive hallucination loops while preserving real bilingual EN/ES speech & lyrics.
 */
export function sanitizeWhisperSegments(
	rawSegments: readonly TranscriptSegment[]
): { segments: TranscriptSegment[]; text: string; wordCount: number } {
	const segments: TranscriptSegment[] = [];
	const cleanChunks: string[] = [];
	let prevNorm = '';
	let sameSegStreak = 0;

	for (const seg of rawSegments) {
		const cleaned = String(seg.text ?? '')
			.replace(/\[[^\]]{1,60}\]/gu, ' ')
			.replace(
				/\([^()]{0,48}\b(?:music|singing|instrumental|applause|cheering|laughter|silence|synth|guitar|drums|piano|beat|vocals|humming|chimes|sound|audio|electronic|ambient|bass|melody|música|aplausos|silencio|risas)\b[^()]{0,48}\)/giu,
				' '
			)
			.replace(/\b((?:[\p{L}\p{N}']+\s+){0,3}[\p{L}\p{N}']+)(?:[\s,;]+\1){3,}\b/giu, '$1, $1')
			.replace(/\s+/gu, ' ')
			.trim();
		if (!cleaned || /^[\s♪♫.,!?\-–—()'"]+$/u.test(cleaned)) continue;

		const norm = cleaned.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, '').trim();
		if (!norm) continue;
		if (norm === prevNorm) {
			sameSegStreak += 1;
			if (sameSegStreak >= 2) continue;
		} else {
			prevNorm = norm;
			sameSegStreak = 0;
		}
		segments.push({
			startSec: seg.startSec,
			endSec: seg.endSec,
			text: cleaned,
			...(seg.language !== undefined ? { language: seg.language } : {})
		});
		cleanChunks.push(cleaned);
	}

	const text = cleanChunks
		.join(' ')
		.replace(/\b((?:[\p{L}\p{N}']+\s+){0,3}[\p{L}\p{N}']+)(?:[\s,;.]+\1){3,}\b/giu, '$1, $1')
		.replace(/\s+/gu, ' ')
		.trim();
	const wordCount = text ? text.split(/\s+/u).filter(Boolean).length : 0;
	return { segments, text, wordCount };
}

/** Extract 16kHz mono WAV and run local `whisper-cli -l auto` transcription (EN+ES native). */
export async function transcribeWithLocalWhisper(
	input: LocalWhisperOptions
): Promise<LocalWhisperResult | null> {
	if (!input.hasAudio) {
		return { text: '', language: null, wordCount: 0, model: 'no_audio', segments: [] };
	}
	const caps = resolveWhisperCapabilities();
	const whisperBin = input.whisperBin ?? caps.whisperBin;
	const modelPath = input.modelPath ?? caps.modelPath;
	const modelName = caps.modelName ?? (modelPath ? 'custom' : null);
	if (!whisperBin || !modelPath || !modelName) return null;

	const maxDurationSec = Math.max(
		10,
		Math.min(7200, Math.round(input.maxDurationSec ?? DEFAULT_WHISPER_MAX_DURATION_SEC))
	);
	const threads = Math.max(1, Math.min(16, Math.round(input.threads ?? 4)));
	const languageArg = input.language?.trim() || 'auto';

	mkdirSync(input.scratchDir, { recursive: true });
	const id = randomUUID().slice(0, 8);
	const wavPath = join(input.scratchDir, `whisper-${id}.wav`);
	const outPrefix = join(input.scratchDir, `whisper-${id}`);
	const jsonPath = `${outPrefix}.json`;

	const runExec =
		input.runExec ??
		(async (bin: string, args: readonly string[], timeoutMs: number) => {
			await execFileAsync(bin, [...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
		});

	try {
		await runExec(
			resolveFfmpegBin(),
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-y',
				'-i',
				input.filePath,
				'-t',
				String(maxDurationSec),
				'-vn',
				'-ac',
				'1',
				'-ar',
				'16000',
				'-c:a',
				'pcm_s16le',
				wavPath
			],
			180_000
		);
		if (!existsSync(wavPath)) return null;

		await runExec(
			whisperBin,
			[
				'-m',
				modelPath,
				'-f',
				wavPath,
				'-l',
				languageArg,
				'-mc',
				'0',
				'-sns',
				'-oj',
				'-of',
				outPrefix,
				'-t',
				String(threads),
				'--no-prints'
			],
			300_000
		);
		if (!existsSync(jsonPath)) return null;

		const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
			result?: { language?: string };
			transcription?: Array<{
				offsets?: { from?: number; to?: number };
				text?: string;
			}>;
		};
		const detectedLanguage = parsed.result?.language?.trim() || null;
		const rawSegments = parsed.transcription ?? [];
		const { segments, text, wordCount } = sanitizeWhisperSegments(
			rawSegments.map((seg) => ({
				startSec: Math.round(((seg.offsets?.from ?? 0) / 1000) * 10) / 10,
				endSec: Math.round(((seg.offsets?.to ?? 0) / 1000) * 10) / 10,
				text: String(seg.text ?? ''),
				...(detectedLanguage ? { language: detectedLanguage } : {})
			}))
		);

		return {
			text,
			language: detectedLanguage,
			wordCount,
			model: modelName,
			segments: segments.slice(0, 480)
		};
	} catch {
		return null;
	} finally {
		rmSync(wavPath, { force: true });
		rmSync(jsonPath, { force: true });
	}
}

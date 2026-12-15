// SPDX-License-Identifier: MIT
// Media stream probing, 3x3 1440x810 JPEG keyframe contact sheets, and SHA-256 disk sidecar I/O.

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	createReadStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import {
	CONTEXTUAL_INTELLIGENCE_SCHEMA,
	type MediaIntelligenceRecord,
	type MediaStreamProbe,
	SHA256_PATTERN
} from './contracts.ts';
import { resolveFfmpegBin, resolveFfprobeBin, resolveMediaAnalysisPaths } from './paths.ts';

const execFileAsync = promisify(execFile);

export async function computeFileSha256(filePath: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(filePath)) {
		hash.update(chunk);
	}
	return hash.digest('hex');
}

export async function probeMediaStreams(
	filePath: string,
	options?: {
		runProbe?: (args: readonly string[]) => Promise<{ stdout: string }>;
	}
): Promise<MediaStreamProbe> {
	try {
		const { stdout } = options?.runProbe
			? await options.runProbe(['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath])
			: await execFileAsync(
					resolveFfprobeBin(),
					['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
					{ timeout: 25_000, maxBuffer: 4 * 1024 * 1024 }
				);
		const parsed = JSON.parse(stdout) as {
			format?: { duration?: string };
			streams?: Array<{
				codec_type?: string;
				codec_name?: string;
				width?: number;
				height?: number;
				avg_frame_rate?: string;
				r_frame_rate?: string;
			}>;
		};
		const streams = parsed.streams ?? [];
		const v = streams.find((s) => s.codec_type === 'video');
		const a = streams.find((s) => s.codec_type === 'audio');
		let fps: number | null = null;
		const rateStr = v?.avg_frame_rate || v?.r_frame_rate;
		if (rateStr?.includes('/')) {
			const [num, den] = rateStr.split('/').map(Number);
			if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
				fps = Math.round((num / den) * 100) / 100;
			}
		}
		const dur = parsed.format?.duration ? Number(parsed.format.duration) : null;
		return {
			durationSeconds: dur && Number.isFinite(dur) && dur > 0 ? Math.round(dur * 100) / 100 : null,
			width: typeof v?.width === 'number' ? v.width : null,
			height: typeof v?.height === 'number' ? v.height : null,
			fps,
			videoCodec: v?.codec_name ?? null,
			audioCodec: a?.codec_name ?? null,
			hasAudio: Boolean(a)
		};
	} catch {
		return {
			durationSeconds: null,
			width: null,
			height: null,
			fps: null,
			videoCodec: null,
			audioCodec: null,
			hasAudio: true
		};
	}
}

export function readIntelligenceSidecarSync(
	artifactRoot: string,
	sha256: string
): MediaIntelligenceRecord | null {
	if (!SHA256_PATTERN.test(sha256)) return null;
	const { intelligenceJsonPath } = resolveMediaAnalysisPaths(artifactRoot, sha256);
	if (!existsSync(intelligenceJsonPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(intelligenceJsonPath, 'utf8')) as MediaIntelligenceRecord;
		if (parsed?.schema !== CONTEXTUAL_INTELLIGENCE_SCHEMA) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function writeIntelligenceSidecarSync(
	artifactRoot: string,
	sha256: string,
	record: MediaIntelligenceRecord
): string | null {
	if (!SHA256_PATTERN.test(sha256)) return null;
	const { intelligenceJsonPath } = resolveMediaAnalysisPaths(artifactRoot, sha256);
	mkdirSync(dirname(intelligenceJsonPath), { recursive: true });
	const tmp = `${intelligenceJsonPath}.${randomUUID().slice(0, 8)}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
	renameSync(tmp, intelligenceJsonPath);
	return intelligenceJsonPath;
}

/**
 * Generate a durable 3x3 1440x810 JPEG keyframe contact sheet across 9 evenly spaced beats.
 * Uses FFmpeg tile filter first, then normalizes to exact 1440x810 JPEG with `sharp`.
 */
export async function generateKeyframeContactSheet(input: {
	filePath: string;
	sha256: string;
	durationSeconds: number;
	artifactRoot: string;
	force?: boolean;
	runFfmpeg?: (args: readonly string[]) => Promise<unknown>;
}): Promise<string | null> {
	if (!SHA256_PATTERN.test(input.sha256)) return null;
	const { contactSheetPath: outPath } = resolveMediaAnalysisPaths(input.artifactRoot, input.sha256);
	mkdirSync(dirname(outPath), { recursive: true });
	if (!input.force && existsSync(outPath) && statSync(outPath).size > 2048) {
		return outPath;
	}

	const dur = Math.max(4, input.durationSeconds || 30);
	const sampleFps = (9 / dur).toFixed(5);
	const rawTmpPath = `${outPath}.raw-${randomUUID().slice(0, 8)}.jpg`;
	const finalTmpPath = `${outPath}.part-${randomUUID().slice(0, 8)}.jpg`;

	try {
		const args = [
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			...(dur > 30 ? ['-skip_frame', 'nokey'] : []),
			'-i',
			input.filePath,
			'-vf',
			`fps=${sampleFps},scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2:black,tile=3x3:padding=0:margin=0:color=black`,
			'-frames:v',
			'1',
			'-q:v',
			'4',
			rawTmpPath
		];

		if (input.runFfmpeg) {
			await input.runFfmpeg(args);
		} else {
			await execFileAsync(resolveFfmpegBin(), args, {
				timeout: 180_000,
				maxBuffer: 4 * 1024 * 1024
			});
		}

		if (!existsSync(rawTmpPath) || statSync(rawTmpPath).size < 256) {
			return null;
		}

		await sharp(rawTmpPath)
			.resize(1440, 810, { fit: 'cover' })
			.jpeg({ quality: 86, mozjpeg: true })
			.toFile(finalTmpPath);

		if (existsSync(finalTmpPath) && statSync(finalTmpPath).size > 512) {
			renameSync(finalTmpPath, outPath);
			return outPath;
		}
		return null;
	} catch {
		return null;
	} finally {
		rmSync(rawTmpPath, { force: true });
		rmSync(finalTmpPath, { force: true });
	}
}

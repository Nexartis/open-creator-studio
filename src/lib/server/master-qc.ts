// SPDX-License-Identifier: MIT
// Independent Mastering Quality Control (`verifyMasterFile`):
// 1. Strict FFmpeg full-file decode verification (`-v error -xerror -f null -`)
// 2. FFprobe stream, PTS sanity, BT.709 color tag, and A/V duration sync checks
// 3. EBU R128 loudness compliance measurement and verdict.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolveCanonicalMasteringProfile } from '@open-creator-studio/media-engine/loudness';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap
} from '$lib/server/process-guard';

export interface LoudnormMeasurements {
	inputI: number;
	inputTp: number;
	inputLra: number;
	inputThresh: number;
	targetOffset: number;
}

export interface MasterQcOptions {
	targetLufs?: number;
	targetTruePeak?: number;
	targetLra?: number;
	lufsTolerance?: number;
	truePeakTolerance?: number;
	requireBt709?: boolean;
	timeoutMs?: number;
}

export interface MasterQcReport {
	ok: boolean;
	filePath: string;
	decodeClean: boolean;
	decodeErrors: string[];
	durationSeconds: number;
	videoStream: {
		present: boolean;
		codec: string | null;
		width: number | null;
		height: number | null;
		colorRange: string | null;
		colorSpace: string | null;
		colorTransfer: string | null;
		colorPrimaries: string | null;
		startPts: number | null;
	};
	audioStream: {
		present: boolean;
		codec: string | null;
		sampleRate: number | null;
		channels: number | null;
		startPts: number | null;
	};
	bt709Compliant: boolean;
	ptsHealthy: boolean;
	avSyncDriftSeconds: number | null;
	loudness: {
		measured: LoudnormMeasurements | null;
		targetLufs: number;
		targetTruePeak: number;
		compliant: boolean;
	};
	issues: string[];
	checkedAt: string;
}

/**
 * Extracts the trailing JSON stats object printed by FFmpeg's `loudnorm=...:print_format=json`.
 */
export function parseLoudnormJson(stderr: string): LoudnormMeasurements | null {
	// File metadata can contain arbitrary JSON. Require a single filter diagnostic
	// in subprocess output, or a complete standalone stats object.
	const stats = [
		...stderr.matchAll(/^\[Parsed_loudnorm_\d+ @ [^\]\r\n]+\]\s*(\{\s*"input_i"\s*:[^{}]*\})/gm)
	];
	const json = stats.length === 1 ? stats[0][1] : stderr.trim();
	if (stats.length > 1 || !json.startsWith('{')) return null;
	try {
		const raw = JSON.parse(json) as Record<string, unknown>;
		const reading = (value: unknown) =>
			typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))
				? Number(value)
				: NaN;
		const inputI = reading(raw.input_i);
		const inputTp = reading(raw.input_tp);
		const inputLra = Number(raw.input_lra);
		const inputThresh = Number(raw.input_thresh);
		const targetOffset = Number(raw.target_offset ?? 0);
		if (!Number.isFinite(inputI) || !Number.isFinite(inputTp)) {
			return null;
		}
		return {
			inputI,
			inputTp,
			inputLra: Number.isFinite(inputLra) ? inputLra : 0,
			inputThresh: Number.isFinite(inputThresh) ? inputThresh : -70,
			targetOffset: Number.isFinite(targetOffset) ? targetOffset : 0
		};
	} catch {
		return null;
	}
}

function runGuardedFfmpegCapture(
	args: string[],
	timeoutMs = 120_000
): Promise<{ status: number; stderr: string }> {
	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	const guarded = buildMemoryCappedSpawn(
		ffmpegPath,
		['-nostdin', '-hide_banner', ...args],
		defaultFfmpegMemoryCap()
	);
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(guarded.cmd, guarded.args, { stdio: ['ignore', 'ignore', 'pipe'] });
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill('SIGTERM');
				rejectPromise(new Error('master_qc_ffmpeg_timeout'));
			}
		}, timeoutMs);
		child.stderr.on('data', (chunk) => {
			stderr = appendBoundedTail(stderr, chunk, 65_536);
		});
		child.on('error', (err) => {
			clearTimeout(timer);
			if (!settled) {
				settled = true;
				rejectPromise(err);
			}
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			if (!settled) {
				settled = true;
				resolvePromise({ status: code ?? 1, stderr });
			}
		});
	});
}

export async function verifyMasterFile(
	filePath: string,
	options?: MasterQcOptions
): Promise<MasterQcReport> {
	const targetLufs = options?.targetLufs ?? -14;
	const profile = resolveCanonicalMasteringProfile(null, targetLufs);
	const targetTruePeak = options?.targetTruePeak ?? profile.maxTruePeakDbtp;
	const targetLra = options?.targetLra ?? profile.targetLraLu;
	const lufsTolerance = options?.lufsTolerance ?? profile.toleranceLu;
	const truePeakTolerance = options?.truePeakTolerance ?? 0;
	const requireBt709 = options?.requireBt709 ?? true;
	const timeoutMs = options?.timeoutMs ?? 120_000;

	const issues: string[] = [];

	if (!existsSync(filePath)) {
		return {
			ok: false,
			filePath,
			decodeClean: false,
			decodeErrors: ['file_not_found'],
			durationSeconds: 0,
			videoStream: {
				present: false,
				codec: null,
				width: null,
				height: null,
				colorRange: null,
				colorSpace: null,
				colorTransfer: null,
				colorPrimaries: null,
				startPts: null
			},
			audioStream: {
				present: false,
				codec: null,
				sampleRate: null,
				channels: null,
				startPts: null
			},
			bt709Compliant: false,
			ptsHealthy: false,
			avSyncDriftSeconds: null,
			loudness: {
				measured: null,
				targetLufs,
				targetTruePeak,
				compliant: false
			},
			issues: ['file_not_found'],
			checkedAt: new Date().toISOString()
		};
	}

	// 1. Strict decode verification (`-v error -xerror -f null -`)
	const decodeRes = await runGuardedFfmpegCapture(
		['-v', 'error', '-xerror', '-i', filePath, '-f', 'null', '-'],
		timeoutMs
	);
	const decodeErrors = decodeRes.stderr
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const decodeClean = decodeRes.status === 0 && decodeErrors.length === 0;
	if (!decodeClean) {
		issues.push(`decode_failed:exit_${decodeRes.status}`);
	}

	// 2. FFprobe stream, PTS, and BT.709 metadata inspection
	const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	const probe = spawnSync(
		ffprobePath,
		[
			'-v',
			'error',
			'-show_entries',
			'format=duration:stream=index,codec_type,codec_name,width,height,color_range,color_space,color_transfer,color_primaries,sample_rate,channels,start_pts,duration',
			'-of',
			'json',
			filePath
		],
		{ encoding: 'utf8', timeout: 15_000 }
	);

	let durationSeconds = 0;
	let vStreamRaw: Record<string, unknown> | undefined;
	let aStreamRaw: Record<string, unknown> | undefined;
	if (probe.status === 0) {
		try {
			const parsed = JSON.parse(probe.stdout || '{}') as {
				format?: { duration?: string };
				streams?: Array<Record<string, unknown>>;
			};
			durationSeconds = Number(parsed.format?.duration ?? 0) || 0;
			const streams = parsed.streams ?? [];
			const video = streams.filter((s) => s.codec_type === 'video');
			const audio = streams.filter((s) => s.codec_type === 'audio');
			if (video.length > 1) issues.push('multiple_video_streams');
			if (audio.length > 1) issues.push('multiple_audio_streams');
			vStreamRaw = video[0];
			aStreamRaw = audio[0];
		} catch {
			issues.push('ffprobe_json_parse_error');
		}
	} else {
		issues.push(`ffprobe_failed:exit_${probe.status}`);
	}

	if (!vStreamRaw) issues.push('missing_video_stream');
	if (!aStreamRaw) issues.push('missing_audio_stream');

	const videoStream = {
		present: Boolean(vStreamRaw),
		codec: typeof vStreamRaw?.codec_name === 'string' ? vStreamRaw.codec_name : null,
		width: typeof vStreamRaw?.width === 'number' ? vStreamRaw.width : null,
		height: typeof vStreamRaw?.height === 'number' ? vStreamRaw.height : null,
		colorRange: typeof vStreamRaw?.color_range === 'string' ? vStreamRaw.color_range : null,
		colorSpace: typeof vStreamRaw?.color_space === 'string' ? vStreamRaw.color_space : null,
		colorTransfer: typeof vStreamRaw?.color_transfer === 'string' ? vStreamRaw.color_transfer : null,
		colorPrimaries: typeof vStreamRaw?.color_primaries === 'string' ? vStreamRaw.color_primaries : null,
		startPts: vStreamRaw?.start_pts !== undefined ? Number(vStreamRaw.start_pts) : null
	};

	const audioStream = {
		present: Boolean(aStreamRaw),
		codec: typeof aStreamRaw?.codec_name === 'string' ? aStreamRaw.codec_name : null,
		sampleRate: aStreamRaw?.sample_rate !== undefined ? Number(aStreamRaw.sample_rate) : null,
		channels: typeof aStreamRaw?.channels === 'number' ? aStreamRaw.channels : null,
		startPts: aStreamRaw?.start_pts !== undefined ? Number(aStreamRaw.start_pts) : null
	};

	const bt709Compliant = videoStream.present && videoStream.colorPrimaries === 'bt709' &&
			videoStream.colorTransfer === 'bt709' &&
			videoStream.colorSpace === 'bt709';
	if (requireBt709 && videoStream.present && !bt709Compliant) {
		issues.push(
			`bt709_metadata_mismatch:${videoStream.colorSpace}/${videoStream.colorTransfer}/${videoStream.colorPrimaries}`
		);
	}

	const vPtsOk = !videoStream.present || (videoStream.startPts !== null && Number.isFinite(videoStream.startPts) && videoStream.startPts >= 0);
	const aPtsOk = !audioStream.present || (audioStream.startPts !== null && Number.isFinite(audioStream.startPts) && audioStream.startPts >= -4096);
	const ptsHealthy = vPtsOk && aPtsOk && durationSeconds > 0;
	if (!ptsHealthy) {
		issues.push('pts_or_duration_unhealthy');
	}

	let avSyncDriftSeconds: number | null = null;
	if (vStreamRaw?.duration !== undefined && aStreamRaw?.duration !== undefined) {
		const vDur = Number(vStreamRaw.duration);
		const aDur = Number(aStreamRaw.duration);
		if (Number.isFinite(vDur) && Number.isFinite(aDur)) {
			avSyncDriftSeconds = Number(Math.abs(vDur - aDur).toFixed(3));
			if (avSyncDriftSeconds > 0.5) {
				issues.push(`av_sync_drift_exceeded:${avSyncDriftSeconds}s`);
			}
		}
	}

	// 3. EBU R128 loudness compliance pass
	let measured: LoudnormMeasurements | null = null;
	let loudnessCompliant = false;
	if (audioStream.present) {
		const lnRes = await runGuardedFfmpegCapture(
			[
				'-v',
				'info',
				'-i',
				filePath,
				'-vn',
				'-af',
				`loudnorm=I=${targetLufs}:TP=${targetTruePeak}:LRA=${targetLra}:print_format=json`,
				'-f',
				'null',
				'-'
			],
			timeoutMs
		);
		measured = lnRes.status === 0 ? parseLoudnormJson(lnRes.stderr) : null;
		if (!measured) {
			loudnessCompliant = false;
			issues.push('loudness_measurement_unavailable');
		} else {
			const iDiff = Math.abs(measured.inputI - targetLufs);
			const tpOk = measured.inputTp <= targetTruePeak + truePeakTolerance;
			loudnessCompliant = iDiff <= lufsTolerance && tpOk;
			if (!loudnessCompliant) {
				issues.push(
					`loudness_out_of_spec:I=${measured.inputI.toFixed(2)}(target ${targetLufs}),TP=${measured.inputTp.toFixed(2)}(max ${targetTruePeak})`
				);
			}
		}
	}

	return {
		ok: decodeClean && ptsHealthy && (!requireBt709 || bt709Compliant) && loudnessCompliant && issues.length === 0,
		filePath,
		decodeClean,
		decodeErrors,
		durationSeconds: Number(durationSeconds.toFixed(3)),
		videoStream,
		audioStream,
		bt709Compliant,
		ptsHealthy,
		avSyncDriftSeconds,
		loudness: {
			measured,
			targetLufs,
			targetTruePeak,
			compliant: loudnessCompliant
		},
		issues,
		checkedAt: new Date().toISOString()
	};
}

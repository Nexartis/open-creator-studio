// SPDX-License-Identifier: MIT
// Cross-platform Audio Mastering Probe Service:
// - Uses native C++ `squircle probe` when available on Linux/Omarchy (libebur128 + FFTW3)
// - Automatically falls back to guarded FFmpeg two-pass EBU R128 + ffprobe on macOS/Linux/Windows.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	BROADCAST_TV_PROFILE,
	WEB_RELEASE_PROFILE,
	evaluateLoudnessCompliance,
	type LoudnessComplianceResult,
	type LoudnessProfile
} from '@open-creator-studio/media-engine';
import { parseLoudnormJson } from '$lib/server/master-qc';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap
} from '$lib/server/process-guard';

export interface AudioProbeMetrics {
	sampleRate: number;
	channels: number;
	durationSec: number;
	integratedLufs: number;
	shortTermMaxLufs: number | null;
	momentaryMaxLufs: number | null;
	lraLu: number;
	truePeakDbtp: number;
	crestFactorDb: number | null;
	phaseCorrelation: number | null;
	dcOffset: number | null;
	spectral: { sub: number; lowMid: number; presence: number; air: number } | null;
}

export interface AudioMasteringProbeResult {
	engine: 'squircle-native' | 'ffmpeg-ebur128';
	elapsedMs: number;
	probe: AudioProbeMetrics;
	compliance: {
		webRelease: LoudnessComplianceResult;
		broadcastTv: LoudnessComplianceResult;
	};
}

function resolveNativeSquircleBinary(): string | null {
	const candidates = [
		process.env.OPEN_CREATOR_SQUIRCLE_BIN?.trim() || '',
		join(homedir(), '.local', 'bin', 'squircle'),
		'/usr/local/bin/squircle',
		'/usr/bin/squircle'
	].filter(Boolean);
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

function runGuarded(
	cmd: string,
	args: string[],
	timeoutMs = 120_000
): Promise<{ status: number; stdout: string; stderr: string; elapsedMs: number }> {
	const t0 = performance.now();
	const guarded = buildMemoryCappedSpawn(cmd, args, defaultFfmpegMemoryCap());
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(guarded.cmd, guarded.args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill('SIGTERM');
				rejectPromise(new Error('audio_probe_timeout'));
			}
		}, timeoutMs);
		child.stdout.on('data', (chunk) => {
			stdout = appendBoundedTail(stdout, chunk, 131_072);
		});
		child.stderr.on('data', (chunk) => {
			stderr = appendBoundedTail(stderr, chunk, 65_536);
		});
		child.on('error', (err) => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				rejectPromise(err);
			}
		});
		child.on('close', (code) => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				resolvePromise({
					status: code ?? 1,
					stdout,
					stderr,
					elapsedMs: Math.round(performance.now() - t0)
				});
			}
		});
	});
}

function buildCompliance(
	integratedLufs: number,
	truePeakDbtp: number,
	lraLu: number,
	profiles: { web: LoudnessProfile; broadcast: LoudnessProfile } = {
		web: WEB_RELEASE_PROFILE,
		broadcast: BROADCAST_TV_PROFILE
	}
) {
	const measurement = { integratedLufs, truePeakDbtp, lraLu };
	return {
		webRelease: evaluateLoudnessCompliance(measurement, profiles.web),
		broadcastTv: evaluateLoudnessCompliance(measurement, profiles.broadcast)
	};
}

export async function probeAudioMasteringMetrics(
	filePath: string,
	options?: { requireFullDecode?: boolean }
): Promise<AudioMasteringProbeResult> {
	const squircleBin = options?.requireFullDecode ? null : resolveNativeSquircleBinary();
	if (squircleBin) {
		try {
			const res = await runGuarded(squircleBin, ['probe', '--json', filePath], 60_000);
			if (res.status === 0 && res.stdout.trim().startsWith('{')) {
				const raw = JSON.parse(res.stdout) as Record<string, unknown>;
				const p = (raw.probe && typeof raw.probe === 'object'
					? raw.probe
					: raw) as Record<string, unknown>;
				const integratedLufs = Number(p.integratedLufs);
				const truePeakDbtp = Number(p.truePeakDbtp ?? p.truePeakDbfs);
				const lraLu = Number(p.lraLu ?? 0);
				const sampleRate = Number(p.sampleRate);
				const channels = Number(p.channels);
				const durationSec = Number(p.durationSec);
				if (Number.isFinite(integratedLufs) && Number.isFinite(truePeakDbtp) && Number.isFinite(lraLu) &&
					Number.isFinite(durationSec) && durationSec > 0 && Number.isInteger(sampleRate) && sampleRate > 0 &&
					Number.isInteger(channels) && channels > 0) {
					const spectral =
						p.spectral && typeof p.spectral === 'object'
							? (p.spectral as { sub: number; lowMid: number; presence: number; air: number })
							: Number.isFinite(Number(p.bandSub))
								? {
										sub: Number(p.bandSub),
										lowMid: Number(p.bandLowMid),
										presence: Number(p.bandPresence),
										air: Number(p.bandAir)
									}
								: null;
					return {
						engine: 'squircle-native',
						elapsedMs: res.elapsedMs,
						probe: {
							sampleRate,
							channels,
							durationSec,
							integratedLufs,
							shortTermMaxLufs: Number.isFinite(Number(p.shortTermMaxLufs))
								? Number(p.shortTermMaxLufs)
								: null,
							momentaryMaxLufs: Number.isFinite(Number(p.momentaryMaxLufs))
								? Number(p.momentaryMaxLufs)
								: null,
							lraLu,
							truePeakDbtp,
							crestFactorDb: Number.isFinite(Number(p.crestFactorDb))
								? Number(p.crestFactorDb)
								: null,
							phaseCorrelation: Number.isFinite(Number(p.phaseCorrelation))
								? Number(p.phaseCorrelation)
								: null,
							dcOffset: Number.isFinite(Number(p.dcOffset)) ? Number(p.dcOffset) : null,
							spectral
						},
						compliance: buildCompliance(integratedLufs, truePeakDbtp, lraLu)
					};
				}
			}
		} catch {
			// Fall through to FFmpeg EBU R128 probe
		}
	}

	const ffprobeBin = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	const ffmpegBin = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';

	const [streamInfo, loudInfo] = await Promise.all([
		runGuarded(
			ffprobeBin,
			[
				'-v',
				'error',
				'-select_streams',
				'a:0',
				'-show_entries',
				'stream=sample_rate,channels,duration:format=duration,format_name',
				'-of',
				'json',
				filePath
			],
			30_000
		),
		runGuarded(
			ffmpegBin,
			[
				'-nostdin',
				'-hide_banner',
				'-xerror',
				'-abort_on', 'empty_output_stream',
				'-i',
				filePath,
				'-vn',
				'-af',
				'loudnorm=I=-14:TP=-1:LRA=11:print_format=json',
				'-f',
				'null',
				'-'
			],
			120_000
		)
	]);

	if (streamInfo.status !== 0) throw new Error('audio_probe_metadata_failed');
	if (loudInfo.status !== 0) throw new Error('audio_probe_decode_failed');
	const parsedMeta = JSON.parse(streamInfo.stdout || '{}');
	const audioStream = parsedMeta.streams?.[0];
	if (options?.requireFullDecode && parsedMeta.format?.format_name !== 'wav') {
		throw new Error('mastering_output_not_wave');
	}
	const sampleRate = Number(audioStream?.sample_rate);
	const channels = Number(audioStream?.channels);
	const durationSec = Number(audioStream?.duration ?? parsedMeta.format?.duration);
	if (!Number.isInteger(sampleRate) || sampleRate <= 0 || !Number.isInteger(channels) || channels <= 0 ||
		!Number.isFinite(durationSec) || durationSec <= 0) throw new Error('audio_probe_invalid_measurement');
	const loud = parseLoudnormJson(loudInfo.stderr);
	if (!loud) {
		throw new Error('audio_probe_loudnorm_parse_failed');
	}

	return {
		engine: 'ffmpeg-ebur128',
		elapsedMs: streamInfo.elapsedMs + loudInfo.elapsedMs,
		probe: {
			sampleRate,
			channels,
			durationSec,
			integratedLufs: loud.inputI,
			shortTermMaxLufs: null,
			momentaryMaxLufs: null,
			lraLu: loud.inputLra,
			truePeakDbtp: loud.inputTp,
			crestFactorDb: null,
			phaseCorrelation: null,
			dcOffset: null,
			spectral: null
		},
		compliance: buildCompliance(loud.inputI, loud.inputTp, loud.inputLra)
	};
}

// SPDX-License-Identifier: MIT
// Unified Cross-Platform Pro-Audio Mastering & A/B Audition Service.
// Stage 1 (FFmpeg): sample-accurate multitrack bus stem mixing (music/voice/sfx),
// per-bus mute/solo, optional voice<-music sidechain ducking, and optional audition window slicing
// into a clean dry stereo 48 kHz WAV sum.
// Stage 2: Native C++ `squircle master` DSP when available on Linux/Omarchy, or
// two-pass FFmpeg EBU R128 loudnorm + true-peak ceiling on macOS/Linux/Windows.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { computeClipTimelineWindows, timelineAudioClips } from '$lib/studio/timeline-windows';
import { timelineMix } from '$lib/server/timeline-audio';
import { resolveCanonicalMasteringProfile } from '@open-creator-studio/media-engine/loudness';
import {
	type MasteringProfileId,
	type MasteringProfilePreset,
	type StudioTimeline
} from '$lib/studio/types';
import {
	probeAudioMasteringMetrics,
	type AudioProbeMetrics
} from '$lib/server/audio-mastering-probe';
import { sameUploadSource, uploadSourceStamp } from './verified-upload';
import { parseLoudnormJson } from '$lib/server/master-qc';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap,
	streamSha256File
} from '$lib/server/process-guard';

export interface BusControlState {
	musicMuted?: boolean;
	voiceMuted?: boolean;
	sfxMuted?: boolean;
	musicSolo?: boolean;
	voiceSolo?: boolean;
	sfxSolo?: boolean;
}

export interface MixAndMasterInput {
	timeline: StudioTimeline;
	profileId?: MasteringProfileId;
	outputWavPath: string;
	dryWavPath?: string;
	windowStartSec?: number;
	windowDurationSec?: number;
	bitDepth?: 16 | 24;
	busControl?: BusControlState;
}

export interface MasterAudioResult {
	sha256: string;
	outputWavPath: string;
	dryWavPath?: string;
	profile: MasteringProfilePreset;
	engine: 'squircle-native' | 'ffmpeg-ebur128';
	elapsedMs: number;
	probe: AudioProbeMetrics;
	beforeProbe?: AudioProbeMetrics;
	compliancePass: boolean;
	integratedDeltaLu: number;
	truePeakMarginDb: number;
}

export function resolveMasteringProfile(id?: string): MasteringProfilePreset {
	return resolveCanonicalMasteringProfile(id);
}

function resolveNativeSquircleBinary(): string | null {
	const candidates = [
		process.env.OPEN_CREATOR_SQUIRCLE_BIN?.trim() || '',
		join(homedir(), '.local', 'bin', 'squircle'),
		'/usr/local/bin/squircle',
		'/usr/bin/squircle'
	].filter(Boolean);
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	return null;
}

function runGuarded(
	cmd: string,
	args: string[],
	timeoutMs = 300_000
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
				rejectPromise(new Error('mastering_process_timeout'));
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

function isBusActive(bus: 'music' | 'voice' | 'sfx', control?: BusControlState): boolean {
	if (!control) return true;
	const anySolo = Boolean(control.musicSolo || control.voiceSolo || control.sfxSolo);
	if (anySolo) {
		if (bus === 'music') return Boolean(control.musicSolo);
		if (bus === 'voice') return Boolean(control.voiceSolo);
		return Boolean(control.sfxSolo);
	}
	if (bus === 'music') return !control.musicMuted;
	if (bus === 'voice') return !control.voiceMuted;
	return !control.sfxMuted;
}

export function activeMasteringBuses(control?: BusControlState) {
	return (['music', 'voice', 'sfx'] as const).filter((bus) => isBusActive(bus, control));
}

export async function mixAndMasterTimelineAudio(input: MixAndMasterInput): Promise<MasterAudioResult> {
	const t0 = performance.now();
	const profile = resolveCanonicalMasteringProfile(input.profileId, input.timeline.targetLufs);
	const bitDepth: 16 | 24 = input.bitDepth === 16 ? 16 : 24;
	const pcmCodec = bitDepth === 16 ? 'pcm_s16le' : 'pcm_s24le';
	const ffmpegBin = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';

	const buses = activeMasteringBuses(input.busControl);
	const clips = timelineAudioClips(input.timeline).filter((clip) => !clip.muted && buses.includes(clip.bus));
	if (clips.length === 0) {
		throw new Error('no_active_audio_clips_to_master');
	}

	const { windows } = computeClipTimelineWindows(input.timeline.videoClips);
	const targetDur = windows.at(-1)?.endSec ??
		Math.max(...clips.map((clip) => clip.startSeconds + clip.durationSeconds));
	const { inputArgs, graph, checkOutput } = timelineMix(clips, targetDur);
	const windowStart = Math.max(0, Number(input.windowStartSec ?? 0));
	const windowDuration = Math.max(4, Math.min(30, input.windowDurationSec ?? 12)).toFixed(3);
	const slice = input.windowDurationSec
		? `;[aout]atrim=start=${windowStart.toFixed(3)}:duration=${windowDuration},asetpts=PTS-STARTPTS,apad=whole_dur=${windowDuration}[dry_out]`
		: '';

	mkdirSync(dirname(input.outputWavPath), { recursive: true });
	if (input.dryWavPath) mkdirSync(dirname(input.dryWavPath), { recursive: true });

	const workDir = await mkdtemp(join(tmpdir(), 'ocs-master-'));
	const drySumPath = input.dryWavPath || join(workDir, 'dry-sum.wav');

	try {
		// Stage 1: Build clean dry 48kHz stereo multitrack sum
		const ffArgs = [
			'-nostdin', '-hide_banner', '-loglevel', 'warning', '-y', '-xerror', ...inputArgs,
			'-filter_complex', graph + slice, '-map', slice ? '[dry_out]' : '[aout]',
			'-ar', '48000', '-ac', '2', '-c:a', pcmCodec, drySumPath, ...checkOutput
		];
		const dryRes = await runGuarded(ffmpegBin, ffArgs, 180_000);
		if (dryRes.status !== 0 || !existsSync(drySumPath)) {
			throw new Error(`dry_mix_failed:${dryRes.stderr.slice(-300)}`);
		}

		const beforeProbeRes = await probeAudioMasteringMetrics(drySumPath).catch(() => null);

		// Stage 2: Native C++ squircle DSP when available, else FFmpeg 2-pass EBU R128
		let engine: 'squircle-native' | 'ffmpeg-ebur128' = 'ffmpeg-ebur128';
		const squircleBin = resolveNativeSquircleBinary();
		const squircleProfileMap: Partial<Record<MasteringProfileId, string>> = {
			'club-dj': 'club-dj',
			'social-punch': 'social-x-punch',
			'web-release': 'social-x',
			'broadcast-tv': 'broadcast-tv'
		};
		// Native presets have fixed targets. Custom numeric cuts share the web ID only.
		const squircleProfile = resolveCanonicalMasteringProfile(profile.id).targetLufs === profile.targetLufs
			? squircleProfileMap[profile.id]
			: undefined;

		let mastered = false;
		if (squircleBin && squircleProfile) {
			const sqRes = await runGuarded(
				squircleBin,
				[
					'master',
					'--in',
					drySumPath,
					'--out',
					input.outputWavPath,
					'--profile',
					squircleProfile,
					'--json'
				],
				180_000
			).catch(() => null);
			if (sqRes && sqRes.status === 0 && existsSync(input.outputWavPath)) {
				engine = 'squircle-native';
				mastered = true;
			}
		}

		if (!mastered) {
			const pass1 = await runGuarded(
				ffmpegBin,
				[
					'-nostdin',
					'-hide_banner',
					'-i',
					drySumPath,
					'-af',
					`loudnorm=I=${profile.targetLufs}:TP=${profile.maxTruePeakDbtp}:LRA=${profile.targetLraLu}:print_format=json`,
					'-f',
					'null',
					'-'
				],
				120_000
			);
			const measured = pass1.status === 0 ? parseLoudnormJson(pass1.stderr) : null;
			if (!measured) throw new Error('mastering_measurement_unavailable');
			const loudnormFilter = `loudnorm=I=${profile.targetLufs}:TP=${profile.maxTruePeakDbtp}:LRA=${profile.targetLraLu}:measured_I=${measured.inputI.toFixed(2)}:measured_TP=${measured.inputTp.toFixed(2)}:measured_LRA=${measured.inputLra.toFixed(2)}:measured_thresh=${measured.inputThresh.toFixed(2)}:offset=${measured.targetOffset.toFixed(2)}:linear=true`;

			const pass2 = await runGuarded(
				ffmpegBin,
				[
					'-nostdin',
					'-hide_banner',
					'-loglevel',
					'warning',
					'-y',
					'-i',
					drySumPath,
					'-af',
					`${loudnormFilter},alimiter=limit=${(10 ** (profile.maxTruePeakDbtp / 20)).toFixed(4)}:attack=3:release=40:level=disabled`,
					'-ar',
					'48000',
					'-ac',
					'2',
					'-c:a',
					pcmCodec,
					input.outputWavPath
				],
				180_000
			);
			if (pass2.status !== 0 || !existsSync(input.outputWavPath)) {
				throw new Error('mastering_pass_two_failed');
			}
		}

		const stamp = uploadSourceStamp(statSync(input.outputWavPath, { bigint: true }));
		const sha256 = await streamSha256File(input.outputWavPath);
		const afterProbeRes = await probeAudioMasteringMetrics(input.outputWavPath, { requireFullDecode: true });
		const { durationSec, sampleRate, channels } = afterProbeRes.probe;
		const expectedDuration = input.windowDurationSec ? Number(windowDuration) : targetDur;
		if (!Number.isFinite(durationSec) || durationSec <= 0 || Math.abs(durationSec - expectedDuration) > 0.001 ||
			sampleRate !== 48_000 || channels !== 2) throw new Error('mastering_output_incomplete');
		if (await streamSha256File(input.outputWavPath) !== sha256 || !sameUploadSource(input.outputWavPath, stamp)) {
			throw new Error('mastering_output_changed');
		}
		const integratedDeltaLu = Number(
			(afterProbeRes.probe.integratedLufs - profile.targetLufs).toFixed(2)
		);
		const truePeakMarginDb = Number(
			(profile.maxTruePeakDbtp - afterProbeRes.probe.truePeakDbtp).toFixed(2)
		);
		const compliancePass =
			Math.abs(afterProbeRes.probe.integratedLufs - profile.targetLufs) <= profile.toleranceLu &&
			afterProbeRes.probe.truePeakDbtp <= profile.maxTruePeakDbtp;

		return {
			sha256,
			outputWavPath: input.outputWavPath,
			dryWavPath: input.dryWavPath,
			profile,
			engine,
			elapsedMs: Math.round(performance.now() - t0),
			probe: afterProbeRes.probe,
			beforeProbe: beforeProbeRes?.probe,
			compliancePass,
			integratedDeltaLu,
			truePeakMarginDb
		};
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

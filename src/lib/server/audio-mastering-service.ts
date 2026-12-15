// SPDX-License-Identifier: MIT
// Unified Cross-Platform Pro-Audio Mastering & A/B Audition Service.
// Stage 1 (FFmpeg): sample-accurate multitrack bus stem mixing (music/voice/sfx),
// per-bus mute/solo, optional voice<-music sidechain ducking, and optional audition window slicing
// into a clean dry stereo 48 kHz WAV sum.
// Stage 2: Native C++ `squircle master` DSP when available on Linux/Omarchy, or
// two-pass FFmpeg EBU R128 loudnorm + true-peak ceiling on macOS/Linux/Windows.

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	assertPathWithinMediaRoots,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import { resolveCanonicalMasteringProfile } from '@open-creator-studio/media-engine/loudness';
import {
	type MasteringProfileId,
	type MasteringProfilePreset,
	type StudioTimeline,
	type TimelineAudioClip
} from '$lib/studio/types';
import {
	probeAudioMasteringMetrics,
	type AudioProbeMetrics
} from '$lib/server/audio-mastering-probe';
import { parseLoudnormJson } from '$lib/server/master-qc';
import {
	appendBoundedTail,
	buildMemoryCappedSpawn,
	defaultFfmpegMemoryCap
} from '$lib/server/process-guard';
import { resolveMediaRoot } from '$lib/server/studio-store';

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
	fallbackAudioPath?: string | null;
	profileId?: MasteringProfileId;
	outputWavPath: string;
	dryWavPath?: string;
	windowStartSec?: number;
	windowDurationSec?: number;
	bitDepth?: 16 | 24;
	busControl?: BusControlState;
}

export interface MasterAudioResult {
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

function resolveAuditionableClips(
	timeline: StudioTimeline,
	fallbackAudioPath: string | null | undefined,
	busControl?: BusControlState
): TimelineAudioClip[] {
	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const safeClips: TimelineAudioClip[] = [];
	for (const clip of timeline.audioClips ?? []) {
		if (clip.muted || !isBusActive(clip.bus, busControl)) continue;
		if (!clip.sourcePath || !existsSync(clip.sourcePath)) continue;
		try {
			assertPathWithinMediaRoots(clip.sourcePath, roots);
			safeClips.push(clip);
		} catch {
			// Skip clips outside media roots
		}
	}

	if (safeClips.length === 0 && fallbackAudioPath && existsSync(fallbackAudioPath)) {
		try {
			assertPathWithinMediaRoots(fallbackAudioPath, roots);
			if (isBusActive('music', busControl)) {
				safeClips.push({
					id: 'fallback-program-audio',
					bus: 'music',
					label: 'Program Audio',
					sourcePath: fallbackAudioPath,
					startSeconds: 0,
					durationSeconds: 180,
					gainDb: 0,
					muted: false
				});
			}
		} catch {
			// Ignore out-of-root fallback
		}
	}

	return safeClips;
}

export async function mixAndMasterTimelineAudio(input: MixAndMasterInput): Promise<MasterAudioResult> {
	const t0 = performance.now();
	const profile = resolveMasteringProfile(input.profileId);
	const bitDepth: 16 | 24 = input.bitDepth === 16 ? 16 : 24;
	const pcmCodec = bitDepth === 16 ? 'pcm_s16le' : 'pcm_s24le';
	const ffmpegBin = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';

	const clips = resolveAuditionableClips(input.timeline, input.fallbackAudioPath, input.busControl);
	if (clips.length === 0) {
		throw new Error('no_active_audio_clips_to_master');
	}

	const maxClipEnd = clips.reduce(
		(acc, c) => Math.max(acc, (c.startSeconds || 0) + (c.durationSeconds || 12)),
		12
	);
	const windowStart = Math.max(0, Number(input.windowStartSec ?? 0));
	const isWindowed = typeof input.windowDurationSec === 'number' && input.windowDurationSec > 0;
	const targetDur = isWindowed
		? Math.max(4, Math.min(30, input.windowDurationSec!))
		: Math.max(6, maxClipEnd);

	mkdirSync(dirname(input.outputWavPath), { recursive: true });
	if (input.dryWavPath) mkdirSync(dirname(input.dryWavPath), { recursive: true });

	const workDir = await mkdtemp(join(tmpdir(), 'ocs-master-'));
	const drySumPath = input.dryWavPath || join(workDir, 'dry-sum.wav');

	try {
		// Stage 1: Build clean dry 48kHz stereo multitrack sum
		const ffArgs: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-y'];
		const filterParts: string[] = [];
		const musicInputs: string[] = [];
		const voiceInputs: string[] = [];
		const sfxInputs: string[] = [];

		clips.forEach((clip, idx) => {
			ffArgs.push('-i', clip.sourcePath);
			const trimStart = Math.max(0, Number(clip.trimStartSeconds ?? 0));
			const dur = Math.max(0.5, Number(clip.durationSeconds ?? targetDur));
			const delayMs = Math.max(0, Math.round((clip.startSeconds || 0) * 1000));
			const gainDb = Number.isFinite(clip.gainDb) ? Math.max(-48, Math.min(12, clip.gainDb)) : 0;
			const chain = [
				`atrim=start=${trimStart.toFixed(3)}:duration=${dur.toFixed(3)}`,
				'asetpts=PTS-STARTPTS',
				'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo',
				`volume=${gainDb.toFixed(2)}dB`
			];
			if ((clip.fadeInSeconds ?? 0) > 0.01) {
				chain.push(`afade=t=in:st=0:d=${Number(clip.fadeInSeconds).toFixed(3)}`);
			}
			if ((clip.fadeOutSeconds ?? 0) > 0.01 && dur > Number(clip.fadeOutSeconds) + 0.05) {
				const outStart = Math.max(0, dur - Number(clip.fadeOutSeconds));
				chain.push(`afade=t=out:st=${outStart.toFixed(3)}:d=${Number(clip.fadeOutSeconds).toFixed(3)}`);
			}
			if (delayMs > 0) {
				chain.push(`adelay=${delayMs}|${delayMs}`);
			}
			const tag = `[c${idx}]`;
			filterParts.push(`[${idx}:a]${chain.join(',')}${tag}`);
			if (clip.bus === 'voice') voiceInputs.push(tag);
			else if (clip.bus === 'sfx') sfxInputs.push(tag);
			else musicInputs.push(tag);
		});

		const busTags: string[] = [];
		if (musicInputs.length > 0) {
			filterParts.push(
				musicInputs.length === 1
					? `${musicInputs[0]}anull[bus_music_raw]`
					: `${musicInputs.join('')}amix=inputs=${musicInputs.length}:duration=longest:normalize=0[bus_music_raw]`
			);
		}
		if (voiceInputs.length > 0) {
			filterParts.push(
				voiceInputs.length === 1
					? `${voiceInputs[0]}highpass=f=85,anull[bus_voice]`
					: `${voiceInputs.join('')}amix=inputs=${voiceInputs.length}:duration=longest:normalize=0,highpass=f=85[bus_voice]`
			);
		}
		if (sfxInputs.length > 0) {
			filterParts.push(
				sfxInputs.length === 1
					? `${sfxInputs[0]}anull[bus_sfx]`
					: `${sfxInputs.join('')}amix=inputs=${sfxInputs.length}:duration=longest:normalize=0[bus_sfx]`
			);
		}

		// Duck music cleanly under voice if both buses are active
		if (musicInputs.length > 0 && voiceInputs.length > 0) {
			filterParts.push('[bus_voice]asplit=2[v_main][v_sc]');
			filterParts.push(
				'[bus_music_raw][v_sc]sidechaincompress=threshold=0.035:ratio=3.5:attack=18:release=260:makeup=1[bus_music]'
			);
			busTags.push('[bus_music]', '[v_main]');
		} else {
			if (musicInputs.length > 0) busTags.push('[bus_music_raw]');
			if (voiceInputs.length > 0) busTags.push('[bus_voice]');
		}
		if (sfxInputs.length > 0) busTags.push('[bus_sfx]');

		const sumChain =
			busTags.length === 1
				? `${busTags[0]}anull[sum_raw]`
				: `${busTags.join('')}amix=inputs=${busTags.length}:duration=longest:normalize=0[sum_raw]`;
		filterParts.push(sumChain);

		const sliceChain = isWindowed
			? `[sum_raw]atrim=start=${windowStart.toFixed(3)}:duration=${targetDur.toFixed(3)},asetpts=PTS-STARTPTS,apad=whole_dur=${targetDur.toFixed(3)}[dry_out]`
			: `[sum_raw]atrim=start=0:duration=${targetDur.toFixed(3)},asetpts=PTS-STARTPTS[dry_out]`;
		filterParts.push(sliceChain);

		ffArgs.push(
			'-filter_complex',
			filterParts.join(';'),
			'-map',
			'[dry_out]',
			'-ar',
			'48000',
			'-ac',
			'2',
			'-c:a',
			pcmCodec,
			drySumPath
		);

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
		const squircleProfile = squircleProfileMap[profile.id];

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
			const measured = parseLoudnormJson(pass1.stderr);
			const loudnormFilter = measured
				? `loudnorm=I=${profile.targetLufs}:TP=${profile.maxTruePeakDbtp}:LRA=${profile.targetLraLu}:measured_I=${measured.inputI.toFixed(2)}:measured_TP=${measured.inputTp.toFixed(2)}:measured_LRA=${measured.inputLra.toFixed(2)}:measured_thresh=${measured.inputThresh.toFixed(2)}:offset=${measured.targetOffset.toFixed(2)}:linear=true`
				: `loudnorm=I=${profile.targetLufs}:TP=${profile.maxTruePeakDbtp}:LRA=${profile.targetLraLu}`;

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
				copyFileSync(drySumPath, input.outputWavPath);
			}
		}

		const afterProbeRes = await probeAudioMasteringMetrics(input.outputWavPath);
		const integratedDeltaLu = Number(
			(afterProbeRes.probe.integratedLufs - profile.targetLufs).toFixed(2)
		);
		const truePeakMarginDb = Number(
			(profile.maxTruePeakDbtp - afterProbeRes.probe.truePeakDbtp).toFixed(2)
		);
		const compliancePass =
			Math.abs(integratedDeltaLu) <= 1.2 && afterProbeRes.probe.truePeakDbtp <= profile.maxTruePeakDbtp + 0.15;

		return {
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

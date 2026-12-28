// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';

interface UploadTrack {
	codec_type?: string;
	width?: number;
	height?: number;
	duration?: string;
}

function duration(value: unknown) {
	if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) return null;
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** Absence of a measurement cannot be represented by a plausible positive duration. */
export function probeMediaMetadata(filePath: string) {
	const res = spawnSync(
		process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe',
		['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,duration', '-of', 'json', filePath],
		{ encoding: 'utf8', timeout: 15_000 }
	);
	if (res.status !== 0) return null;
	try {
		const parsed = JSON.parse(res.stdout) as { format?: { duration?: unknown }; streams?: UploadTrack[] };
		const durationSeconds = duration(parsed.format?.duration);
		if (!durationSeconds) return null;
		const video = parsed.streams?.find((s) => s.codec_type === 'video');
		const audio = parsed.streams?.find((s) => s.codec_type === 'audio');
		if (!video && !audio) return null;
		return {
			durationSeconds,
			width: video?.width ?? 0,
			height: video?.height ?? 0,
			videoSeconds: duration(video?.duration),
			audioSeconds: duration(audio?.duration),
			hasAudio: !!audio
		};
	} catch {
		return null;
	}
}

export function completeAudioProxy(path: string, source: NonNullable<ReturnType<typeof probeMediaMetadata>>) {
	const proxy = probeMediaMetadata(path);
	if (!source.audioSeconds || !proxy?.audioSeconds || proxy.width || proxy.height) return false;
	if (Math.abs(proxy.audioSeconds - source.audioSeconds) > 0.05 ||
		Math.abs(proxy.durationSeconds - source.durationSeconds) > 0.05) return false;
	const decoded = spawnSync(
		process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg',
		['-nostdin', '-v', 'error', '-xerror', '-i', path, '-map', '0:a:0', '-f', 'null', '-'],
		{ stdio: 'ignore', timeout: 120_000 }
	);
	return decoded.status === 0;
}

// WebM often has a duration for the container only. Decode each requested
// stream separately so a longer soundtrack cannot hide a truncated picture.
function decodedDuration(path: string, kind: 'v' | 'a', target: number) {
	// Older FFmpeg releases report the last frame's start in out_time_us.
	// Decode from the beginning, retaining only the tail's packet timings.
	// trim/atrim preserve timestamps and keep the output small for long clips.
	const start = Math.max(0, target - 10);
	const filters = kind === 'v'
		? ['-vf', `trim=start=${start}`, '-fps_mode', 'passthrough', '-c:v', 'wrapped_avframe']
		: ['-af', `atrim=start=${start}`];
	const decoded = spawnSync(
		process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg',
		['-nostdin', '-v', 'error', '-xerror', '-abort_on', 'empty_output_stream',
			'-nostats', '-stats_period', '120', '-progress', 'pipe:2', '-i', path,
			'-map', `0:${kind}:0`, ...filters, '-f', 'framecrc', 'pipe:1'],
		{ encoding: 'utf8', timeout: 120_000 }
	);
	if (decoded.status !== 0 || !/^progress=end$/m.test(decoded.stderr)) return null;
	const timeBase = decoded.stdout.match(/^#tb 0: (\d+)\/(\d+)$/m);
	// framecrc fields are stream, DTS, PTS, duration, size and checksum.
	const last = [...decoded.stdout.matchAll(/^0,\s*-?\d+,\s*(-?\d+),\s*(\d+),/gm)].at(-1);
	if (!timeBase || !last || !Number(last[2])) return null;
	return duration((Number(last[1]) + Number(last[2])) * Number(timeBase[1]) / Number(timeBase[2]));
}

/** A transcode hitting the output byte cap can exit successfully with a shorter movie. */
export function completeVideoProxy(path: string, source: NonNullable<ReturnType<typeof probeMediaMetadata>>) {
	const proxy = probeMediaMetadata(path);
	if (!proxy?.width || !proxy.height || Math.abs(proxy.durationSeconds - source.durationSeconds) > 0.05) return false;
	if (proxy.hasAudio !== source.hasAudio) return false;
	const matches = (kind: 'v' | 'a', actual: number | null, expected: number | null) => {
		const target = expected ?? source.durationSeconds;
		if (actual !== null && Math.abs(actual - target) > 0.05) return false;
		const decoded = decodedDuration(path, kind, target);
		return decoded !== null && Math.abs(decoded - target) <= 0.05;
	};
	return matches('v', proxy.videoSeconds, source.videoSeconds) &&
		(!source.hasAudio || matches('a', proxy.audioSeconds, source.audioSeconds));
}

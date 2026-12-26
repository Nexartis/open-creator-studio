// SPDX-License-Identifier: MIT
// Local, read-only Studio measurement. Only the report is written to stdout.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readSync,
	rmdirSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

function check(condition) {
	if (!condition) throw new Error('Invalid master');
}

async function snapshot(path) {
	// Refuse URL and network share syntax before touching the filesystem.
	check(!/^[\\/]{2}/.test(path) && !/^[a-z][a-z0-9+.-]+:/i.test(path));
	const { tsImport } = await import('tsx/esm/api');
	const { resolveMediaRoots, assertPathWithinMediaRoots } = await tsImport(
		'@open-creator-studio/desktop-shell',
		{ parentURL: import.meta.url, tsconfig: false }
	);
	const primary =
		process.env.OPEN_CREATOR_MEDIA_ROOT?.trim() || join(homedir(), 'Media', 'open-creator-studio');
	const roots = resolveMediaRoots(process.env, primary);
	const { realPath } = assertPathWithinMediaRoots(path, roots);
	const entry = lstatSync(realPath, { bigint: true });
	check(entry.isFile() && entry.size > 12n && entry.size <= 64n * 1024n * 1024n);
	const fd = openSync(
		realPath,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
	);
	try {
		function unchanged() {
			const file = fstatSync(fd, { bigint: true });
			check(
				file.isFile() &&
					file.dev === entry.dev &&
					file.ino === entry.ino &&
					file.ctimeNs === entry.ctimeNs &&
					file.mtimeNs === entry.mtimeNs &&
					file.size === entry.size &&
					assertPathWithinMediaRoots(realPath, roots).realPath === realPath
			);
		}
		unchanged();
		const bytes = Buffer.alloc(Number(entry.size));
		for (let offset = 0; offset < bytes.length; ) {
			const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
			check(n > 0);
			offset += n;
		}
		unchanged();
		return bytes;
	} finally {
		closeSync(fd);
	}
}

function run(tool, args, cwd) {
	const result = spawnSync(tool, ['-hide_banner', '-max_alloc', '134217728', ...args], {
		cwd,
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			LC_ALL: 'C',
			AV_LOG_FORCE_NOCOLOR: '1'
		},
		encoding: 'utf8',
		timeout: 60_000,
		killSignal: 'SIGKILL',
		maxBuffer: 1024 * 1024,
		windowsHide: true
	});
	check(!result.error && result.status === 0);
	return result;
}

function probe(input, cwd, entries, options = []) {
	const result = run(
		'ffprobe',
		['-v', 'error', ...input, ...options, '-show_entries', entries, '-of', 'json'],
		cwd
	);
	check(!result.stderr.trim());
	return JSON.parse(result.stdout);
}

function checkVideo(packets, video, durationMs) {
	const track = packets.filter((packet) => packet.stream_index === video.index);
	check(track.length && (!video.nb_frames || Number(video.nb_frames) === track.length));
	const start = Math.min(...track.map((p) => Number(p.pts_time)));
	const end = Math.max(...track.map((p) => Number(p.pts_time) + Number(p.duration_time)));
	check(start === 0 && Math.round(end * 1000) === durationMs);
}

function checkAudio(input, cwd, audio, durationMs, mp4) {
	// Packet bounds include priming and padding. Count the presented samples after decoding,
	// including for WebM files that have no declared track duration.
	const rate = Number(audio.sample_rate);
	check(Number.isSafeInteger(rate) && rate > 0);
	const { frames } = probe(input, cwd, 'frame=pts_time,nb_samples,duration_time,pkt_duration_time', [
		'-select_streams',
		'a:0'
	]);
	check(frames.length && Number(frames[0].pts_time) === 0);
	const expected = (rate * durationMs) / 1000;
	let samples = 0;
	for (const frame of frames) {
		// WebM timestamps round to milliseconds. FFprobe prints seconds to six decimals.
		check(Math.abs(Number(frame.pts_time) - samples / rate) <= 0.000501);
		check(Number.isSafeInteger(frame.nb_samples) && frame.nb_samples > 0);
		let size = frame.nb_samples;
		if (mp4 && frame === frames.at(-1) && samples + size > expected) {
			// Older AAC decoders report a whole final block even when the packet trims it.
			const presented = Math.round(Number(frame.duration_time ?? frame.pkt_duration_time) * rate);
			check(audio.codec_name === 'aac' && presented > 0 && presented < size);
			size = presented;
		}
		samples += size;
	}
	check(samples === expected);
}

function inspect(bytes, cwd) {
	const mp4 = bytes.toString('latin1', 4, 8) === 'ftyp';
	const webm =
		bytes.readUInt32BE() === 0x1a45dfa3 &&
		bytes.subarray(0, 128).includes(Buffer.from('4282847765626d', 'hex'));
	check(mp4 || webm);
	const format = mp4 ? 'mov' : 'matroska';
	// Pin the demuxer. No playlists, network protocols or MOV external tracks.
	const input = [
		'-protocol_whitelist',
		'file',
		'-format_whitelist',
		format,
		'-f',
		format,
		...(mp4 ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
		'-err_detect',
		'explode',
		'-max_streams',
		'4',
		'-max_pixels',
		'16777216',
		'-threads',
		'2',
		'-i',
		'snapshot'
	];
	const {
		streams,
		packets,
		format: container
	} = probe(
		input,
		cwd,
		'format=duration:stream=index,codec_type,codec_name,width,height,duration,nb_frames,sample_rate:stream_disposition=attached_pic:packet=stream_index,pts_time,duration_time'
	);
	const video = streams.find((s) => s.codec_type === 'video');
	const audio = streams.find((s) => s.codec_type === 'audio');
	check(video && !video.disposition?.attached_pic && streams.length === (audio ? 2 : 1));
	const { width, height } = video;
	const duration = Number(video.duration ?? container.duration);
	const durationMs = Math.round(duration * 1000);
	check(width > 0 && height > 0 && Number.isSafeInteger(durationMs) && durationMs > 0);
	// Check the presentation lengths separately from priming packets and encoder padding.
	check(durationMs === 6000 || durationMs === 15000);
	check(Math.round(Number(container.duration) * 1000) === durationMs);
	if (audio?.duration !== undefined) check(Math.round(Number(audio.duration) * 1000) === durationMs);
	checkVideo(packets, video, durationMs);
	if (audio) checkAudio(input, cwd, audio, durationMs, mp4);

	const decoded = run(
		'ffmpeg',
		[
			'-nostdin',
			'-nostats',
			'-xerror',
			'-abort_on',
			'empty_output_stream',
			'-filter_threads',
			'1',
			...input,
			'-map',
			'0:v:0',
			...(audio ? ['-map', '0:a:0', '-af', 'loudnorm=print_format=json'] : []),
			'-map_metadata',
			'-1',
			'-map_chapters',
			'-1',
			'-f',
			'null',
			'-'
		],
		cwd
	);
	const master = {
		sha256: createHash('sha256').update(bytes).digest('hex'),
		sizeBytes: bytes.length,
		durationMs,
		width,
		height
	};
	const report = {
		schema: 'studio.sponsor-measurement/v1',
		master,
		integratedLufs: null,
		truePeakDbtp: null
	};
	if (audio) {
		// Input metadata can also contain JSON. Only accept a single filter diagnostic.
		const stats = [
			...decoded.stderr.matchAll(/^\[Parsed_loudnorm_\d+ @ [^\]\r\n]+\]\s*(\{\s*"input_i"\s*:[^{}]*\})/gm)
		];
		check(stats.length === 1);
		const { input_i, input_tp } = JSON.parse(stats[0][1]);
		if (input_i !== '-inf' && input_tp !== '-inf') {
			check(
				[input_i, input_tp].every((value) => /^-?\d+(\.\d+)?$/.test(value) && Number.isFinite(Number(value)))
			);
			report.integratedLufs = Number(input_i);
			report.truePeakDbtp = Number(input_tp);
		}
	}
	return report;
}

async function measure() {
	check(process.argv.length === 3);
	const bytes = await snapshot(process.argv[2]);
	// A seekable private copy also handles MP4 files with a trailing movie index.
	const cwd = mkdtempSync(join(tmpdir(), 'studio-measure-'));
	const file = join(cwd, 'snapshot');
	try {
		writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
		return inspect(bytes, cwd);
	} finally {
		try {
			unlinkSync(file);
		} finally {
			rmdirSync(cwd);
		}
	}
}

try {
	const report = await measure();
	console.log(JSON.stringify(report));
} catch {
	console.error(
		'Cannot measure this master. Choose a 6 or 15 second MP4 or WebM up to 64 MiB in a Studio media folder and check FFmpeg and FFprobe.'
	);
	process.exitCode = 1;
}

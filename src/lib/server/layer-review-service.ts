// SPDX-License-Identifier: MIT
// Packet-exact layered review engine comparing baseline vs. candidate MP4/MOV masters:
// - Confines both paths inside configured media roots (SSRF / path-traversal guard)
// - Verifies literal SHA-256 digests and inode/mtime stability (TOCTOU guard)
// - Isolates changed video GOP windows while checking audio and chapter packet parity.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type BigIntStats, createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import {
	assertPathWithinMediaRoots,
	MediaRootError,
	resolveMediaRoots,
	type MediaRootEntry
} from '@open-creator-studio/desktop-shell';
import { resolveMediaRoot } from '$lib/server/studio-store';

const exec = promisify(execFile);
const WINDOW_CHUNK_SECONDS = 120;
const SHA256_RE = /^[a-f0-9]{64}$/u;
const FFPROBE_ENTRIES = [
	'stream=index,codec_type,codec_name,time_base,r_frame_rate,has_b_frames,width,height,pix_fmt,extradata_hash,start_pts,duration_ts,color_range,color_space,color_transfer,color_primaries,sample_aspect_ratio,channels,sample_rate,channel_layout',
	'stream_side_data',
	'stream_disposition',
	'packet=stream_index,pts,dts,duration,flags,data_hash',
	'packet_side_data',
	'chapter'
].join(':');

export interface LayerMediaRef {
	filePath: string;
	sha256?: string;
}

export interface LayerReviewRequest {
	baseline: LayerMediaRef;
	candidate: LayerMediaRef;
}

export interface ReviewWindow {
	startSeconds: number;
	endSeconds: number;
}

export interface LayerReview {
	baseline: { filePath: string; sha256: string };
	candidate: { filePath: string; sha256: string };
	picture: {
		state: 'identical' | 'changed' | 'full-review';
		windows: ReviewWindow[];
	};
	sound: 'identical' | 'changed' | 'absent';
	chapters: 'identical' | 'changed';
}

export class LayerReviewError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly httpStatus: number
	) {
		super(message);
		this.name = 'LayerReviewError';
	}
}

export function validateLayerReviewRequest(raw: unknown): LayerReviewRequest {
	if (!raw || typeof raw !== 'object') {
		throw new Error('Layer review request body must be an object.');
	}
	const obj = raw as Record<string, unknown>;
	const parseRef = (label: string, val: unknown): LayerMediaRef => {
		if (!val || typeof val !== 'object') {
			throw new Error(`${label} media reference is required.`);
		}
		const rec = val as Record<string, unknown>;
		const filePath = typeof rec.filePath === 'string' ? rec.filePath.trim() : '';
		if (!filePath || filePath.length > 4096 || filePath.includes('\0')) {
			throw new Error(`${label}.filePath must be a valid path.`);
		}
		const sha256 = typeof rec.sha256 === 'string' && rec.sha256.trim() ? rec.sha256.trim() : undefined;
		if (sha256 && !SHA256_RE.test(sha256)) {
			throw new Error(`${label}.sha256 must be a 64-character hex SHA-256 digest.`);
		}
		return { filePath, sha256 };
	};
	return {
		baseline: parseRef('baseline', obj.baseline),
		candidate: parseRef('candidate', obj.candidate)
	};
}

type ProbeStream = {
	index: number;
	codec_type: string;
	codec_name: string;
	time_base: string;
	r_frame_rate: string;
	has_b_frames?: number;
};

type ProbePacket = {
	stream_index: number;
	pts?: number;
	dts?: number;
	duration?: number;
	flags?: string;
	data_hash?: string;
	side_data_list?: unknown[];
};

type ProbeChapter = {
	start: number;
	end: number;
	time_base: string;
	tags?: Record<string, string>;
};

type ProbeResult = {
	streams: ProbeStream[];
	packets: ProbePacket[];
	chapters?: ProbeChapter[];
};

function canonicalObject(object: object): string {
	return JSON.stringify(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));
}

function parseRatio(value: string): number {
	const [a, b] = value.split('/').map(Number);
	return Number(a) / Number(b);
}

async function sha256FileStream(filePath: string): Promise<string> {
	return new Promise((resolveHash, rejectHash) => {
		const hash = createHash('sha256');
		const stream = createReadStream(filePath);
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('end', () => resolveHash(hash.digest('hex')));
		stream.on('error', rejectHash);
	});
}

type BigIntStatFn = (filePath: string) => Promise<BigIntStats | null>;

const defaultBigIntStat: BigIntStatFn = (filePath) =>
	stat(filePath, { bigint: true }).catch(() => null);

async function inspectMediaFile(
	ref: LayerMediaRef,
	roots: ReadonlyArray<MediaRootEntry>,
	ffprobePath: string,
	statFile: BigIntStatFn = defaultBigIntStat
) {
	if (
		!isAbsolute(ref.filePath) ||
		ref.filePath.includes('\0') ||
		!['.mp4', '.mov'].includes(extname(ref.filePath).toLowerCase())
	) {
		throw new LayerReviewError(
			'review_media_refused',
			'Choose an absolute MP4 or MOV path inside a configured media root.',
			400
		);
	}

	let resolvedPath: string;
	try {
		resolvedPath = assertPathWithinMediaRoots(ref.filePath, roots).realPath;
	} catch (err) {
		if (err instanceof MediaRootError) {
			throw new LayerReviewError('review_media_refused', err.message, err.httpStatus);
		}
		throw err;
	}

	const before = await statFile(resolvedPath);
	if (!before?.isFile() || before.size <= 0n) {
		throw new LayerReviewError(
			'review_media_size_invalid',
			'The review file is empty or unavailable.',
			400
		);
	}

	const sha256 = await sha256FileStream(resolvedPath);
	if (ref.sha256 && ref.sha256 !== sha256) {
		throw new LayerReviewError(
			'review_media_changed',
			'The file digest no longer matches the supplied SHA-256.',
			409
		);
	}

	let probe: ProbeResult;
	try {
		const { stdout } = await exec(
			ffprobePath,
			[
				'-v',
				'error',
				'-show_streams',
				'-show_chapters',
				'-show_packets',
				'-show_data_hash',
				'sha256',
				'-show_entries',
				FFPROBE_ENTRIES,
				'-of',
				'json',
				resolvedPath
			],
			{ timeout: 180_000, maxBuffer: 128 * 1024 * 1024 }
		);
		probe = JSON.parse(stdout) as ProbeResult;
	} catch {
		throw new LayerReviewError(
			'review_probe_failed',
			'Studio could not inspect the encoded media with ffprobe.',
			422
		);
	}

	const after = await statFile(resolvedPath);
	if (
		!after ||
		before.ino !== after.ino ||
		before.dev !== after.dev ||
		before.size !== after.size ||
		before.mtimeNs !== after.mtimeNs ||
		before.ctimeNs !== after.ctimeNs
	) {
		throw new LayerReviewError('review_media_changed', 'A file changed during review.', 409);
	}

	return { ref: { filePath: resolvedPath, sha256 }, probe };
}

function extractLane(probe: ProbeResult, type: 'video' | 'audio') {
	const streams = (probe.streams ?? []).filter((s) => s.codec_type === type);
	return streams.map(({ index, ...stream }) => ({
		stream,
		packets: (probe.packets ?? []).filter((p) => p.stream_index === index)
	}));
}

function packetKey(packet: ProbePacket): string {
	return JSON.stringify([
		packet.pts,
		packet.dts,
		packet.duration,
		packet.flags,
		packet.data_hash,
		packet.side_data_list
	]);
}

function samePackets(oldPackets: ProbePacket[], nextPackets: ProbePacket[]): boolean {
	return (
		oldPackets.length === nextPackets.length &&
		oldPackets.every((p, i) => Boolean(p.data_hash) && packetKey(p) === packetKey(nextPackets[i]))
	);
}

function comparePicture(oldProbe: ProbeResult, nextProbe: ProbeResult): LayerReview['picture'] {
	const [a, ...oldExtra] = extractLane(oldProbe, 'video');
	const [b, ...newExtra] = extractLane(nextProbe, 'video');
	const full = { state: 'full-review' as const, windows: [] };
	if (!a || !b || oldExtra.length || newExtra.length || !a.packets.length || !b.packets.length) {
		return full;
	}
	const configChanged = canonicalObject(a.stream) !== canonicalObject(b.stream);
	if (!configChanged && samePackets(a.packets, b.packets)) {
		return { state: 'identical', windows: [] };
	}

	const fps = parseRatio(b.stream.r_frame_rate);
	const tick = 1 / (fps * parseRatio(b.stream.time_base));
	if (
		b.stream.codec_name !== 'h264' ||
		a.stream.codec_name !== b.stream.codec_name ||
		a.stream.r_frame_rate !== b.stream.r_frame_rate ||
		a.stream.time_base !== b.stream.time_base ||
		a.stream.has_b_frames !== 0 ||
		b.stream.has_b_frames !== 0 ||
		![a.packets[0], b.packets[0]].every((p) => p.flags?.startsWith('K')) ||
		!Number.isSafeInteger(tick) ||
		tick <= 0 ||
		fps <= 0 ||
		a.packets.length !== b.packets.length
	) {
		return full;
	}

	const ranges: ReviewWindow[] = [];
	const limit = b.packets.length;
	let start = 0;
	let changed = false;

	for (let i = 0; i <= limit; i++) {
		const prev = a.packets[i];
		const curr = b.packets[i];
		if (
			i < limit &&
			[prev, curr].some(
				(p) => !p.data_hash || p.pts !== i * tick || p.dts !== i * tick || p.duration !== tick
			)
		) {
			return full;
		}
		if (i === limit || (curr.flags?.startsWith('K') && prev.flags?.startsWith('K'))) {
			if (changed) {
				const from = Math.max(0, start / fps - 2);
				const to = Math.min(limit / fps, i / fps + 2);
				const previous = ranges.at(-1);
				if (previous && from <= previous.endSeconds) {
					previous.endSeconds = to;
				} else {
					ranges.push({ startSeconds: from, endSeconds: to });
				}
			}
			start = i;
			changed = false;
		}
		if (i !== limit && packetKey(prev) !== packetKey(curr)) {
			changed = true;
		}
	}

	return {
		state: configChanged ? 'full-review' : 'changed',
		windows: ranges.flatMap((range) => {
			const chunked: ReviewWindow[] = [];
			for (
				let startSeconds = range.startSeconds;
				startSeconds < range.endSeconds;
				startSeconds += WINDOW_CHUNK_SECONDS
			) {
				chunked.push({
					startSeconds,
					endSeconds: Math.min(range.endSeconds, startSeconds + WINDOW_CHUNK_SECONDS)
				});
			}
			return chunked;
		})
	};
}

function compareSound(oldProbe: ProbeResult, nextProbe: ProbeResult): LayerReview['sound'] {
	const a = extractLane(oldProbe, 'audio');
	const b = extractLane(nextProbe, 'audio');
	if (a.length === 0 && b.length === 0) return 'absent';
	return a.length === b.length &&
		a.every(
			(item, i) =>
				canonicalObject(item.stream) === canonicalObject(b[i].stream) &&
				samePackets(item.packets, b[i].packets)
		)
		? 'identical'
		: 'changed';
}

function normalizedChapters(probe: ProbeResult) {
	return (probe.chapters ?? []).map((c) => [
		Math.round(c.start * parseRatio(c.time_base) * 1e6),
		Math.round(c.end * parseRatio(c.time_base) * 1e6),
		canonicalObject(c.tags ?? {})
	]);
}

export function createLayerReviewRunner(options: {
	roots?: ReadonlyArray<MediaRootEntry>;
	ffprobePath?: string;
	statFile?: BigIntStatFn;
} = {}) {
	let active = false;
	return async (rawInput: unknown): Promise<LayerReview & { elapsedSeconds: number }> => {
		let input: LayerReviewRequest;
		try {
			input = validateLayerReviewRequest(rawInput);
		} catch (err) {
			throw new LayerReviewError(
				'review_request_invalid',
				err instanceof Error ? err.message : 'Invalid layer review request.',
				400
			);
		}

		if (active) {
			throw new LayerReviewError(
				'review_busy',
				'A layered review is already running in this runtime.',
				409
			);
		}

		active = true;
		const started = process.hrtime.bigint();
		const roots = options.roots ?? resolveMediaRoots(process.env, resolveMediaRoot());
		const ffprobePath =
			options.ffprobePath ?? process.env.OPEN_CREATOR_FFPROBE_PATH ?? process.env.FFPROBE_PATH ?? 'ffprobe';

		const statFile = options.statFile ?? defaultBigIntStat;

		try {
			const settled = await Promise.allSettled([
				inspectMediaFile(input.baseline, roots, ffprobePath, statFile),
				inspectMediaFile(input.candidate, roots, ffprobePath, statFile)
			]);
			for (const res of settled) {
				if (res.status === 'rejected') throw res.reason;
			}
			const [baselineRes, candidateRes] = settled.map((res) => {
				if (res.status !== 'fulfilled') throw res.reason;
				return res.value;
			});

			return {
				baseline: baselineRes.ref,
				candidate: candidateRes.ref,
				picture: comparePicture(baselineRes.probe, candidateRes.probe),
				sound: compareSound(baselineRes.probe, candidateRes.probe),
				chapters:
					JSON.stringify(normalizedChapters(baselineRes.probe)) ===
					JSON.stringify(normalizedChapters(candidateRes.probe))
						? 'identical'
						: 'changed',
				elapsedSeconds: Number(process.hrtime.bigint() - started) / 1e9
			};
		} finally {
			active = false;
		}
	};
}

let defaultRunner: ReturnType<typeof createLayerReviewRunner> | null = null;
export function runLayerReview(rawInput: unknown) {
	if (!defaultRunner) defaultRunner = createLayerReviewRunner();
	return defaultRunner(rawInput);
}

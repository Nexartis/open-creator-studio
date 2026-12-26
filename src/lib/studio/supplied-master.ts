// SPDX-License-Identifier: MIT
import { z } from 'zod';
import { BRIEF_BYTE_LIMIT, BRIEF_CUTS, briefEnvelope, type BriefCut } from './local-project-brief';

export const fileLimit = 64 * 1024 * 1024;
export const measurements = z.strictObject({
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	sizeBytes: z.int().positive().max(fileLimit),
	durationMs: z.int().positive(),
	width: z.int().positive(),
	height: z.int().positive()
});

export type MasterMeasurements = z.infer<typeof measurements>;
export type SuppliedCut = { cut: BriefCut; version: number; file: MasterMeasurements };

export function sameMaster(a: MasterMeasurements, b: MasterMeasurements): boolean {
	return (
		a.sha256 === b.sha256 &&
		a.sizeBytes === b.sizeBytes &&
		a.durationMs === b.durationMs &&
		a.width === b.width &&
		a.height === b.height
	);
}

// "Save local check" adds these two fields to the production brief. It contains no version or authority.
const savedCheck = briefEnvelope.extend({ master: measurements, sidecarMatched: z.boolean() });

export async function compareSponsorCheck(
	file: Blob,
	cut: BriefCut,
	actual: MasterMeasurements
): Promise<'match' | 'invalid' | 'different-cut' | 'different-file'> {
	if (!file.size || file.size > BRIEF_BYTE_LIMIT) return 'invalid';
	try {
		const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
		const result = savedCheck.safeParse(JSON.parse(text));
		if (!result.success) return 'invalid';
		const saved = result.data;
		const expected = BRIEF_CUTS[cut];
		if (saved.cut !== cut || saved.product !== expected.product || saved.seconds !== expected.seconds) {
			return 'different-cut';
		}
		const master = saved.master;
		return sameMaster(master, actual) && master.durationMs === expected.seconds * 1000
			? 'match'
			: 'different-file';
	} catch {
		return 'invalid';
	}
}

function videoInfo(url: string, signal: AbortSignal) {
	return new Promise<Pick<MasterMeasurements, 'width' | 'height' | 'durationMs'>>((resolve, reject) => {
		signal.throwIfAborted();
		const video = document.createElement('video');
		const timer = setTimeout(fail, 10000);
		function finish() {
			clearTimeout(timer);
			signal.removeEventListener('abort', fail);
			video.onloadedmetadata = video.onerror = null;
			video.removeAttribute('src');
			video.load();
		}
		function fail() {
			finish();
			reject(new Error('video_unavailable'));
		}
		video.onloadedmetadata = () => {
			const info = {
				width: video.videoWidth,
				height: video.videoHeight,
				durationMs: Math.round(video.duration * 1000)
			};
			finish();
			resolve(info);
		};
		video.onerror = fail;
		signal.addEventListener('abort', fail, { once: true });
		video.preload = 'metadata';
		video.src = url;
	});
}

// Use a bounded snapshot for both decoding and hashing. Never put the user's file name into the DOM.
export async function inspectSuppliedMaster(file: Blob, cut: BriefCut, signal: AbortSignal) {
	if (!['video/mp4', 'video/webm'].includes(file.type) || !file.size || file.size > fileLimit) {
		throw new Error('video_size_or_type');
	}
	signal.throwIfAborted();
	const bytes = await file.arrayBuffer();
	signal.throwIfAborted();
	const header = new DataView(bytes);
	const mp4 = file.type === 'video/mp4';
	// Only hand local containers to the decoder. Playlists and URLs are never inputs.
	if (
		header.byteLength < 12 ||
		(mp4 ? header.getUint32(4) !== 0x66747970 : header.getUint32(0) !== 0x1a45dfa3)
	) {
		throw new Error('video_unavailable');
	}
	const url = URL.createObjectURL(new Blob([bytes], { type: file.type }));
	let retained = false;
	try {
		const info = await videoInfo(url, signal);
		if (!info.width || !info.height || !Number.isSafeInteger(info.durationMs) || info.durationMs <= 0) {
			throw new Error('video_unavailable');
		}
		if (info.durationMs !== BRIEF_CUTS[cut].seconds * 1000) throw new Error('wrong_duration');
		signal.throwIfAborted();
		const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
		signal.throwIfAborted();
		const sha256 = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
		const file = measurements.parse({ ...info, sizeBytes: bytes.byteLength, sha256 });
		retained = true;
		return { file, url };
	} finally {
		if (!retained) URL.revokeObjectURL(url);
	}
}

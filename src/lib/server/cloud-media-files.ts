// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { extname, join } from 'node:path';
import { streamResponseToPartFile, safeUnlink, commitPartFileAtomic } from './stream-media-fs';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import { assertSafeOutboundUrl } from './net-guard';
import { sampleUrl } from './cloud-sandbox';
import { resolveMediaRoot } from './studio-store';

const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export async function fetchWithSafeRedirects(
	initialUrl: string,
	options?: {
		fetchImpl?: typeof fetch;
		maxRedirects?: number;
		timeoutMs?: number;
	}
): Promise<{ response: Response; finalUrl: string }> {
	const fetchImpl = options?.fetchImpl ?? fetch;
	const maxRedirects = options?.maxRedirects ?? MAX_DOWNLOAD_REDIRECTS;
	const timeoutMs = options?.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
	const signal = AbortSignal.timeout(timeoutMs);
	let currentUrl = (await assertSafeOutboundUrl(initialUrl, { resolveDns: true })).toString();

	for (let hop = 0; hop <= maxRedirects; hop += 1) {
		if (new URL(currentUrl).protocol !== 'https:') throw Error('unsafe_download');
		const response = await fetchImpl(currentUrl, {
			redirect: 'manual',
			signal
		});
		if (
			response.status === 301 ||
			response.status === 302 ||
			response.status === 303 ||
			response.status === 307 ||
			response.status === 308
		) {
			await response.body?.cancel().catch(() => {});
			if (hop >= maxRedirects) {
				throw new Error('Too many redirects while downloading generated video.');
			}
			const location = response.headers.get('location')?.trim();
			if (!location) {
				throw new Error('Redirect response missing Location header.');
			}
			const resolvedNext = new URL(location, currentUrl).toString();
			currentUrl = (await assertSafeOutboundUrl(resolvedNext, { resolveDns: true })).toString();
			continue;
		}
		return { response, finalUrl: currentUrl };
	}

	throw new Error('Too many redirects while downloading generated video.');
}

const MAX_FRAME_BYTES = 10 * 1024 * 1024;

function readFrameBytes(path: string) {
	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const resolved = assertPathWithinMediaRoots(path, roots).realPath;
	const entry = lstatSync(resolved, { bigint: true });
	if (!entry.isFile() || entry.size > BigInt(MAX_FRAME_BYTES)) throw Error('invalid_frame');
	const fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const file = fstatSync(fd, { bigint: true });
		if (
			!file.isFile() || file.dev !== entry.dev || file.ino !== entry.ino ||
			file.size !== entry.size || file.ctimeNs !== entry.ctimeNs ||
			assertPathWithinMediaRoots(resolved, roots).realPath !== resolved
		) throw Error('invalid_frame');
		const bytes = Buffer.alloc(Number(file.size));
		let offset = 0;
		while (offset < bytes.length) {
			const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!n) throw Error('invalid_frame');
			offset += n;
		}
		const after = fstatSync(fd, { bigint: true });
		if (after.size !== file.size || after.ctimeNs !== file.ctimeNs || after.mtimeNs !== file.mtimeNs) {
			throw Error('invalid_frame');
		}
		return bytes;
	} finally {
		closeSync(fd);
	}
}

export function readFrame(path: string) {
	const bytes = readFrameBytes(path);
	const mime = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
		? 'image/png'
		: bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
			? 'image/jpeg'
			: bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
				? 'image/webp'
				: null;
	if (!mime) throw Error('invalid_frame');
	return {
		sha256: createHash('sha256').update(bytes).digest('hex'),
		uri: 'data:' + mime + ';base64,' + bytes.toString('base64')
	};
}

export async function importClip(source: string | Response, slug: string, jobId: string) {
	const { response, finalUrl } =
		typeof source === 'string'
			? await fetchWithSafeRedirects(source)
			: { response: source, finalUrl: sampleUrl };
	const max = 500 * 1024 * 1024;
	const body = response.body;
	if (!response.ok || !body) throw Error('invalid_response');
	const root = resolveMediaRoot();
	assertSafePathSegment(slug);
	assertSafePathSegment(jobId);
	mkdirSync(root, { recursive: true });
	const roots = resolveMediaRoots({}, root);
	let dir = root;
	for (const segment of ['projects', slug, 'assets', 'cloud-clips']) {
		dir = join(dir, segment);
		mkdirSync(dir, { recursive: true });
		dir = assertPathWithinMediaRoots(dir, roots).realPath;
	}
	const ext = extname(new URL(finalUrl).pathname).toLowerCase() === '.webm' ? '.webm' : '.mp4';
	const outputPath = join(dir, jobId + ext);
	const { partPath: tmp, sha256 } = await streamResponseToPartFile(response, {
		destDir: dir,
		partPrefix: jobId,
		maxBytes: max
	});
	try {
		const result = spawnSync(
			process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe',
			[
				'-v',
				'error',
				'-protocol_whitelist',
				'file',
				'-format_whitelist',
				'mov,matroska',
				'-select_streams',
				'v:0',
				'-show_entries',
				'format=duration,format_name:stream=codec_name,width',
				'-of',
				'json',
				tmp
			],
			{ encoding: 'utf8', timeout: 10000 }
		);
		const info = JSON.parse(result.stdout);
		const durationSeconds = Number(info.format?.duration);
		if (
			result.status !== 0 ||
			!(info.streams?.[0]?.width > 0) ||
			!Number.isFinite(durationSeconds) ||
			durationSeconds <= 0 ||
			!info.format.format_name.split(',').includes(ext.slice(1))
		)
			throw Error('invalid_video');
		return {
			publish: () => commitPartFileAtomic(tmp, outputPath),
			discard: () => safeUnlink(tmp),
			outputPath,
			durationSeconds,
			sha256
		};
	} catch (error) {
		safeUnlink(tmp);
		throw error;
	}
}

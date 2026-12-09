// SPDX-License-Identifier: MIT
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { extname } from 'node:path';
import type { RequestHandler } from './$types';
import {
	assertPathWithinMediaRoots,
	MediaRootError,
	resolveMediaRoots
} from '@open-creator-studio/desktop-shell';
import { resolveMediaRoot } from '$lib/server/studio-store';

const MIME: Record<string, string> = {
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.m4a': 'audio/mp4',
	'.opus': 'audio/opus',
	'.wav': 'audio/wav',
	'.mp3': 'audio/mpeg',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.ass': 'text/plain; charset=utf-8',
	'.json': 'application/json; charset=utf-8'
};

export const GET: RequestHandler = async ({ url, request }) => {
	const rawPath = url.searchParams.get('path')?.trim();
	if (!rawPath) return new Response('path required', { status: 400 });

	let realTarget: string;
	try {
		const roots = resolveMediaRoots(process.env, resolveMediaRoot());
		realTarget = assertPathWithinMediaRoots(rawPath, roots).realPath;
	} catch (err) {
		if (err instanceof MediaRootError) {
			return new Response(err.code, { status: err.httpStatus });
		}
		return new Response('forbidden', { status: 403 });
	}

	const info = statSync(realTarget);
	if (!info.isFile()) return new Response('not found', { status: 404 });
	const type = MIME[extname(realTarget).toLowerCase()] || 'application/octet-stream';

	const headers: Record<string, string> = {
		'Content-Type': type,
		'Accept-Ranges': 'bytes',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff'
	};

	const range = request.headers.get('range');
	if (info.size === 0) {
		if (range) {
			headers['Content-Range'] = 'bytes */0';
			return new Response(null, { status: 416, headers });
		}
		headers['Content-Length'] = '0';
		return new Response(null, { status: 200, headers });
	}

	let start = 0;
	let end = info.size - 1;
	let status = 200;
	if (range) {
		const m = /^bytes=(\d*)-(\d*)$/u.exec(range.trim());
		if (!m || (!m[1] && !m[2])) {
			headers['Content-Range'] = `bytes */${info.size}`;
			return new Response(null, { status: 416, headers });
		}
		if (m[1]) {
			start = Number(m[1]);
			end = m[2] ? Math.min(Number(m[2]), info.size - 1) : info.size - 1;
		} else {
			const suffix = Number(m[2]);
			start = Math.max(0, info.size - suffix);
			end = info.size - 1;
		}
		if (!Number.isFinite(start) || !Number.isFinite(end) || start >= info.size || start > end) {
			headers['Content-Range'] = `bytes */${info.size}`;
			return new Response(null, { status: 416, headers });
		}
		status = 206;
		headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
	}
	headers['Content-Length'] = String(end - start + 1);
	const stream = Readable.toWeb(createReadStream(realTarget, { start, end })) as ReadableStream;
	return new Response(stream, { status, headers });
};

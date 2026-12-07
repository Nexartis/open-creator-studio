// SPDX-License-Identifier: MIT
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { extname, resolve } from 'node:path';
import type { RequestHandler } from './$types';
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

	const root = resolveMediaRoot();
	if (!existsSync(root)) return new Response('not found', { status: 404 });
	const allowedRoot = realpathSync(root);
	const candidate = resolve(rawPath);
	if (!existsSync(candidate)) return new Response('not found', { status: 404 });
	const realTarget = realpathSync(candidate);
	if (realTarget !== allowedRoot && !realTarget.startsWith(`${allowedRoot}/`)) {
		return new Response('forbidden', { status: 403 });
	}

	const info = statSync(realTarget);
	if (!info.isFile()) return new Response('not found', { status: 404 });
	const type = MIME[extname(realTarget).toLowerCase()] || 'application/octet-stream';

	let start = 0;
	let end = info.size - 1;
	let status = 200;
	const headers: Record<string, string> = {
		'Content-Type': type,
		'Accept-Ranges': 'bytes',
		'Cache-Control': 'no-store'
	};
	const range = request.headers.get('range');
	if (range) {
		const m = /^bytes=(\d*)-(\d*)$/u.exec(range.trim());
		if (m && (m[1] || m[2])) {
			start = m[1] ? Number(m[1]) : Math.max(0, info.size - Number(m[2]));
			end = m[2] && m[1] ? Math.min(Number(m[2]), end) : end;
			status = 206;
			headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
		}
	}
	headers['Content-Length'] = String(Math.max(0, end - start + 1));
	const stream = Readable.toWeb(createReadStream(realTarget, { start, end })) as ReadableStream;
	return new Response(stream, { status, headers });
};

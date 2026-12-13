// SPDX-License-Identifier: MIT
// Authenticated loopback Range-streaming proxy for Creator Cubi v2 cloud video previews
// (supports Public stream.mp4 renditions, Private master streams, and OCME Gateway media URLs).

import type { RequestHandler } from './$types';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import {
	normalizeCubiOrigin,
	resolveCubiBearerToken,
	resolveOcmeGatewayUrl
} from '$lib/server/creator-cubi-client';

const ALLOWED_MEDIA_RE = /^(video|audio|application\/octet-stream)/i;

function extractMediaUrl(payload: unknown): string | null {
	if (!payload || typeof payload !== 'object') return null;
	const obj = payload as Record<string, unknown>;
	const candidates = [
		obj.streamUrl,
		obj.videoUrl,
		obj.mediaUrl,
		obj.playbackUrl,
		obj.downloadUrl,
		obj.presignedUrl,
		obj.signedUrl,
		obj.fileUrl,
		obj.url
	];
	for (const c of candidates) {
		if (typeof c === 'string' && /^https:\/\//i.test(c.trim())) {
			return c.trim();
		}
	}
	for (const nestedKey of ['data', 'content', 'media', 'access']) {
		if (obj[nestedKey] && typeof obj[nestedKey] === 'object') {
			const found = extractMediaUrl(obj[nestedKey]);
			if (found) return found;
		}
	}
	return null;
}

async function handleStream(request: Request, url: URL, method: 'GET' | 'HEAD'): Promise<Response> {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/publish/cubi/stream' });
	if (blocked) return blocked;

	const rawSiteUrl = url.searchParams.get('siteUrl')?.trim() ?? '';
	const did = url.searchParams.get('did')?.trim() ?? '';
	if (!rawSiteUrl || !did || !did.startsWith('did:') || did.includes('/') || did.includes('\\')) {
		return new Response('missing_or_invalid_params', { status: 400 });
	}

	let origin: string;
	try {
		origin = normalizeCubiOrigin(rawSiteUrl);
	} catch {
		return new Response('invalid_site_url', { status: 400 });
	}

	const { token } = resolveCubiBearerToken(origin);
	const encodedDid = encodeURIComponent(did);
	const rangeHeader = request.headers.get('range');
	const rangeHeaders: Record<string, string> = rangeHeader ? { range: rangeHeader } : {};

	const candidates: Array<{ target: string; headers: Record<string, string>; followRedirect?: boolean }> = [
		{
			target: `${origin}/media/public/${encodedDid}/stream.mp4`,
			headers: { ...rangeHeaders }
		}
	];
	if (token) {
		candidates.push({
			target: `${origin}/media/master/${encodedDid}`,
			headers: {
				authorization: `Bearer ${token}`,
				...rangeHeaders
			}
		});
	}

	const tryCandidate = async (candidate: {
		target: string;
		headers: Record<string, string>;
		followRedirect?: boolean;
	}): Promise<Response | null> => {
		try {
			const upstream = await fetch(candidate.target, {
				method,
				headers: candidate.headers,
				redirect: candidate.followRedirect ? 'follow' : 'error',
				signal: request.signal
			});
			if (upstream.status !== 200 && upstream.status !== 206) {
				await upstream.body?.cancel().catch(() => {});
				return null;
			}
			const contentType = upstream.headers.get('content-type') ?? 'video/mp4';
			if (!ALLOWED_MEDIA_RE.test(contentType)) {
				await upstream.body?.cancel().catch(() => {});
				return null;
			}

			const outHeaders = new Headers();
			outHeaders.set(
				'content-type',
				contentType === 'application/octet-stream' ? 'video/mp4' : contentType
			);
			outHeaders.set('accept-ranges', upstream.headers.get('accept-ranges') ?? 'bytes');
			const contentLength = upstream.headers.get('content-length');
			if (contentLength) outHeaders.set('content-length', contentLength);
			const contentRange = upstream.headers.get('content-range');
			if (contentRange) outHeaders.set('content-range', contentRange);
			outHeaders.set('cache-control', 'private, max-age=120');
			outHeaders.set('x-content-type-options', 'nosniff');

			return new Response(method === 'HEAD' ? null : upstream.body, {
				status: upstream.status,
				headers: outHeaders
			});
		} catch {
			return null;
		}
	};

	for (const candidate of candidates) {
		const res = await tryCandidate(candidate);
		if (res) return res;
	}

	// Fallback: resolve signed playback URL via OCME RIC Gateway with owner's Sentinel Bearer JWT
	if (token) {
		const gateway = resolveOcmeGatewayUrl(origin);
		for (const gwPath of [
			`${gateway}/api/content/${encodedDid}/trusted-media-access`,
			`${gateway}/api/content/${encodedDid}`
		]) {
			try {
				const gwRes = await fetch(gwPath, {
					method: 'GET',
					headers: {
						authorization: `Bearer ${token}`,
						accept: 'application/json'
					},
					signal: AbortSignal.timeout(6000)
				});
				if (!gwRes.ok) continue;
				const payload = await gwRes.json().catch(() => null);
				const mediaUrl = extractMediaUrl(payload);
				if (mediaUrl) {
					const streamed = await tryCandidate({
						target: mediaUrl,
						headers: { ...rangeHeaders },
						followRedirect: true
					});
					if (streamed) return streamed;
				}
			} catch {
				// continue
			}
		}
	}

	return new Response('stream_not_found', { status: 404 });
}

export const GET: RequestHandler = async ({ request, url }) => handleStream(request, url, 'GET');
export const HEAD: RequestHandler = async ({ request, url }) => handleStream(request, url, 'HEAD');

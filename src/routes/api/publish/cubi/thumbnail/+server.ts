// SPDX-License-Identifier: MIT
// Authenticated loopback proxy for Creator Cubi v2 thumbnails (supports both Private and Public releases).

import type { RequestHandler } from './$types';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { normalizeCubiOrigin, resolveCubiBearerToken } from '$lib/server/creator-cubi-client';

const ALLOWED_IMAGE_RE = /^image\/(webp|jpeg|jpg|png|gif|avif)\b/i;

export const GET: RequestHandler = async ({ request, url }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/publish/cubi/thumbnail' });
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

	// Prefer owner-authenticated /api/workspace/thumbnails/[did] (covers Private + Public + all 4 R2 zones),
	// then fall back to /media/public/[did]/poster.webp if unauthenticated or 401/403.
	const candidates: Array<{ target: string; headers: Record<string, string> }> = [];
	if (token) {
		candidates.push({
			target: `${origin}/api/workspace/thumbnails/${encodedDid}`,
			headers: {
				authorization: `Bearer ${token}`,
				accept: 'image/webp,image/jpeg,image/png,image/*,*/*;q=0.8'
			}
		});
	}
	candidates.push({
		target: `${origin}/media/public/${encodedDid}/poster.webp`,
		headers: {
			accept: 'image/webp,image/jpeg,image/png,image/*,*/*;q=0.8'
		}
	});

	for (const candidate of candidates) {
		try {
			const upstream = await fetch(candidate.target, {
				method: 'GET',
				headers: candidate.headers,
				redirect: 'error',
				signal: AbortSignal.timeout(8000)
			});
			if (!upstream.ok) continue;
			const contentType = upstream.headers.get('content-type') ?? '';
			if (!ALLOWED_IMAGE_RE.test(contentType)) continue;
			const body = await upstream.arrayBuffer();
			return new Response(body, {
				status: 200,
				headers: {
					'content-type': contentType,
					'cache-control': 'private, max-age=300',
					'x-content-type-options': 'nosniff'
				}
			});
		} catch {
			// try next candidate
		}
	}

	return new Response('thumbnail_not_found', {
		status: 404,
		headers: { 'cache-control': 'private, max-age=60' }
	});
};

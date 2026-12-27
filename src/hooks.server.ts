// SPDX-License-Identifier: MIT
// Composed SvelteKit server middleware pipeline:
// 1) Request correlation ID & scoped dependency injection (`event.locals`)
// 2) Strict loopback Host / Origin / DNS-rebinding / CSRF guard
// 3) Hardened security response headers & Server-Timing
// 4) Structured JSONL access logging + global `handleError` boundary

import { listenForDesktopReviews } from '$lib/server/agent-os/desktop-review';
import { startCloudWorker } from '$lib/server/cloud-clip-service';
import { randomUUID } from 'node:crypto';
import { sequence, type Handle, type HandleServerError } from '@sveltejs/kit/hooks';
import { attachOperatorNonceCookie, guardLoopbackRequest } from '$lib/server/loopback-guard';
import { createLogger, redactLogText, studioLog } from '$lib/server/logger';
import { ensurePluginsBootstrapped } from '$lib/server/plugins/manager';
import { getStudioStore } from '$lib/server/studio-store';

listenForDesktopReviews();

const requestContextHandle: Handle = async ({ event, resolve }) => {
	await ensurePluginsBootstrapped();
	const incomingId = event.request.headers.get('x-request-id')?.trim();
	const requestId =
		incomingId && /^[a-zA-Z0-9._-]{4,64}$/.test(incomingId) ? incomingId : `req_${randomUUID().slice(0, 12)}`;
	event.locals.requestId = requestId;
	event.locals.startedAt = performance.now();
	event.locals.store = getStudioStore();
	event.locals.log = createLogger({
		service: 'open-creator-studio',
		requestId,
		method: event.request.method,
		path: event.url.pathname
	});
	return resolve(event);
};

const loopbackGuardHandle: Handle = async ({ event, resolve }) => {
	const pathname = event.url.pathname;
	const blocked = guardLoopbackRequest(event.request, {
		pathname,
		isMcp: pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')
	});
	if (blocked) {
		event.locals.log.warn('loopback_request_blocked', { status: blocked.status });
		return blocked;
	}

	startCloudWorker();
	const accept = event.request.headers.get('accept');
	const isTopLevelHtmlGet =
		event.request.method === 'GET' &&
		!pathname.startsWith('/api/') &&
		!pathname.startsWith('/.well-known/') &&
		!pathname.startsWith('/_app/') &&
		!/\.[a-z0-9]{1,8}$/i.test(pathname) &&
		(accept === null || accept.includes('text/html') || accept.includes('*/*'));
	if (isTopLevelHtmlGet) {
		attachOperatorNonceCookie(event);
	}

	return resolve(event);
};

const securityHeadersHandle: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	const elapsedMs = Math.max(0, performance.now() - event.locals.startedAt).toFixed(1);
	const headers = new Headers(response.headers);
	headers.set('x-request-id', event.locals.requestId);
	headers.set('x-content-type-options', 'nosniff');
	headers.set('x-frame-options', 'DENY');
	headers.set('referrer-policy', 'no-referrer');
	headers.set('cross-origin-resource-policy', 'same-origin');
	headers.set('server-timing', `app;dur=${elapsedMs}`);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
};

const accessLogHandle: Handle = async ({ event, resolve }) => {
	const response = await resolve(event);
	if (event.url.pathname.startsWith('/api/')) {
		const durationMs = Number((performance.now() - event.locals.startedAt).toFixed(1));
		if (response.status >= 500) {
			event.locals.log.error('http_api_response', { status: response.status, durationMs });
		} else if (response.status >= 400) {
			event.locals.log.warn('http_api_response', { status: response.status, durationMs });
		} else {
			event.locals.log.debug('http_api_response', { status: response.status, durationMs });
		}
	}
	return response;
};

const MAX_NON_MEDIA_BODY_BYTES = 32 * 1024 * 1024;

const bodyBudgetHandle: Handle = async ({ event, resolve }) => {
	const method = event.request.method.toUpperCase();
	if (method !== 'GET' && method !== 'HEAD') {
		const isStreamingMediaUpload =
			method === 'POST' &&
			event.url.pathname === '/api/assets' &&
			(event.request.headers.get('content-type') ?? '').toLowerCase().includes('multipart/form-data');
		if (!isStreamingMediaUpload) {
			const contentLength = Number(event.request.headers.get('content-length') ?? '0');
			if (Number.isFinite(contentLength) && contentLength > MAX_NON_MEDIA_BODY_BYTES) {
				return new Response(JSON.stringify({ ok: false, error: 'payload_too_large' }), {
					status: 413,
					headers: { 'content-type': 'application/json' }
				});
			}
		}
	}
	return resolve(event);
};

export const handle: Handle = sequence(
	requestContextHandle,
	loopbackGuardHandle,
	bodyBudgetHandle,
	securityHeadersHandle,
	accessLogHandle
);

export const handleError: HandleServerError = ({ error, event }) => {
	const requestId = event.locals?.requestId ?? `err_${randomUUID().slice(0, 8)}`;
	const safeMessage = redactLogText(error instanceof Error ? error.message : String(error));
	studioLog.error('unhandled_server_error', {
		requestId,
		path: event.url.pathname,
		error: safeMessage
	});
	return {
		message: 'Internal studio server error.',
		code: 'internal_server_error',
		requestId
	};
};

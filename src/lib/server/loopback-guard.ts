// SPDX-License-Identifier: MIT
// Strict loopback Host, Origin, DNS-rebinding, CSRF, and per-process Operator Nonce guard
// for local API, operator control routes, and Streamable HTTP MCP routes.

import { randomBytes, timingSafeEqual } from 'node:crypto';

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MCP_PROTOCOL_VERSION = '2025-06-18';

export const OPERATOR_NONCE_COOKIE = 'ocs_operator_nonce';
export const OPERATOR_NONCE_HEADER = 'x-studio-operator-nonce';

const OPERATOR_NONCE_GLOBAL_KEY = '__ocs_process_operator_nonce__';
const globalForNonce = globalThis as typeof globalThis & {
	[OPERATOR_NONCE_GLOBAL_KEY]?: string;
};
const OPERATOR_NONCE =
	globalForNonce[OPERATOR_NONCE_GLOBAL_KEY] ??
	(globalForNonce[OPERATOR_NONCE_GLOBAL_KEY] = randomBytes(24).toString('hex'));

export function getOperatorNonce(): string {
	return OPERATOR_NONCE;
}

function timingSafeTokenEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, 'utf8');
	const bufB = Buffer.from(b, 'utf8');
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function parseCookieHeaderValue(cookieHeader: string | null, name: string): string | null {
	if (!cookieHeader) return null;
	for (const part of cookieHeader.split(';')) {
		const eq = part.indexOf('=');
		if (eq <= 0) continue;
		const key = part.slice(0, eq).trim();
		if (key === name) {
			const val = part.slice(eq + 1).trim();
			try {
				return decodeURIComponent(val);
			} catch {
				return val;
			}
		}
	}
	return null;
}

function isValidOptionalPort(rawPort: string | undefined): boolean {
	if (rawPort === undefined) return true;
	const n = Number(rawPort);
	return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function isLoopbackHostHeader(host: string | null | undefined): boolean {
	if (!host) return false;
	const trimmed = host.trim();
	const match = LOOPBACK_HOST_RE.exec(trimmed);
	if (!match) return false;
	return isValidOptionalPort(match[2]);
}

export function isLoopbackOriginHeader(origin: string | null | undefined): boolean {
	if (!origin) return false;
	const trimmed = origin.trim();
	const match = LOOPBACK_ORIGIN_RE.exec(trimmed);
	if (!match) return false;
	return isValidOptionalPort(match[2]);
}

export interface LoopbackValidationOptions {
	pathname?: string;
	isMcp?: boolean;
}

export type LoopbackValidationResult =
	| { ok: true; host: string }
	| { ok: false; status: 403; error: string };

function resolveEffectiveHost(request: Request): string {
	// If an explicit Host header is present, ALWAYS validate it (never let request.url mask DNS rebinding).
	if (request.headers.has('host')) {
		return (request.headers.get('host') ?? '').trim();
	}
	try {
		return new URL(request.url).host.trim();
	} catch {
		return '';
	}
}

function normalizeHostForCompare(host: string): string {
	return host.trim().toLowerCase();
}

function resolveIsMcp(request: Request, options?: LoopbackValidationOptions): boolean {
	if (options?.isMcp !== undefined) return options.isMcp;
	let pathname = options?.pathname;
	if (!pathname) {
		try {
			pathname = new URL(request.url).pathname;
		} catch {
			pathname = '';
		}
	}
	return pathname === '/api/mcp' || pathname.startsWith('/api/mcp/');
}

/**
 * Validates loopback Host, Origin, and Sec-Fetch-Site headers against DNS-rebinding & CSRF attacks:
 * - Always requires loopback `Host` (`127.0.0.1`, `localhost`, or `[::1]`, with optional port).
 * - Rejects non-loopback `X-Forwarded-Host` if present.
 * - On `/api/mcp`: allows absent `Origin` (desktop/CLI MCP clients per MCP 2025-06-18),
 *   rejects non-loopback `Origin` and `Sec-Fetch-Site: cross-site`.
 * - On `/api/local/agent-os/*`, `/api/publish/*`, and other mutating routes:
 *   if `Origin` is present, requires exact loopback `http://(127.0.0.1|localhost|[::1])(:\d+)?`
 *   matching `Host`; rejects `Sec-Fetch-Site: cross-site` on mutating requests.
 */
export function validateLoopbackRequest(
	request: Request,
	options?: LoopbackValidationOptions
): LoopbackValidationResult {
	const host = resolveEffectiveHost(request);
	if (!isLoopbackHostHeader(host)) {
		return { ok: false, status: 403, error: 'non_loopback_host_refused' };
	}

	const forwardedHost = request.headers.get('x-forwarded-host');
	if (forwardedHost !== null && !isLoopbackHostHeader(forwardedHost)) {
		return { ok: false, status: 403, error: 'non_loopback_forwarded_host_refused' };
	}
	// When proxied by the desktop loopback gateway (Host: 127.0.0.1:5195, X-Forwarded-Host: 127.0.0.1:5185),
	// both Host and X-Forwarded-Host are already verified loopback hosts; browser Origin matches X-Forwarded-Host.
	const expectedOriginHost = forwardedHost?.trim() || host;

	const isMcp = resolveIsMcp(request, options);
	const method = (request.method || 'GET').toUpperCase();
	const isMutating = MUTATING_METHODS.has(method);
	const originHeader = request.headers.get('origin');
	const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? '';

	if (isMcp) {
		if (secFetchSite === 'cross-site') {
			return { ok: false, status: 403, error: 'cross_site_mcp_refused' };
		}
		if (originHeader !== null) {
			if (!isLoopbackOriginHeader(originHeader)) {
				return { ok: false, status: 403, error: 'non_loopback_origin_refused' };
			}
			let originHost = '';
			try {
				originHost = new URL(originHeader.trim()).host;
			} catch {
				return { ok: false, status: 403, error: 'invalid_origin_refused' };
			}
			if (normalizeHostForCompare(originHost) !== normalizeHostForCompare(expectedOriginHost)) {
				return { ok: false, status: 403, error: 'cross_origin_host_mismatch' };
			}
		}
		return { ok: true, host };
	}

	if (originHeader !== null) {
		if (!isLoopbackOriginHeader(originHeader)) {
			return { ok: false, status: 403, error: 'non_loopback_origin_refused' };
		}
		let originHost = '';
		try {
			originHost = new URL(originHeader.trim()).host;
		} catch {
			return { ok: false, status: 403, error: 'invalid_origin_refused' };
		}
		if (normalizeHostForCompare(originHost) !== normalizeHostForCompare(expectedOriginHost)) {
			return { ok: false, status: 403, error: 'cross_origin_host_mismatch' };
		}
	}

	if (secFetchSite === 'cross-site') {
		const requestPathname = (() => {
			try {
				return new URL(request.url).pathname;
			} catch {
				return '';
			}
		})();
		const secFetchMode = request.headers.get('sec-fetch-mode')?.trim().toLowerCase() ?? '';
		const secFetchDest = request.headers.get('sec-fetch-dest')?.trim().toLowerCase() ?? '';
		const isTopLevelDocNav =
			method === 'GET' &&
			secFetchMode === 'navigate' &&
			secFetchDest === 'document' &&
			!requestPathname.startsWith('/api/');
		if (!isTopLevelDocNav) {
			return {
				ok: false,
				status: 403,
				error: isMutating ? 'cross_site_mutation_refused' : 'cross_site_request_refused'
			};
		}
	}

	return { ok: true, host };
}

export function guardLoopbackRequest(
	request: Request,
	options?: LoopbackValidationOptions
): Response | null {
	const check = validateLoopbackRequest(request, options);
	if (check.ok) return null;
	const isMcp = resolveIsMcp(request, options);
	const headers: Record<string, string> = {
		'content-type': 'application/json'
	};
	if (isMcp) {
		headers['mcp-protocol-version'] = MCP_PROTOCOL_VERSION;
	}
	return new Response(
		JSON.stringify({
			ok: false,
			error: check.error
		}),
		{
			status: check.status,
			headers
		}
	);
}

export interface OperatorNonceCookieEvent {
	request?: Request;
	cookies?: {
		get: (name: string) => string | undefined;
		set: (
			name: string,
			value: string,
			opts: {
				path: string;
				httpOnly: boolean;
				sameSite: 'strict' | 'lax' | 'none';
				secure: boolean;
			}
		) => void;
	};
	url?: URL;
}

/**
 * Attaches the per-process cryptographic Operator Nonce as an `HttpOnly; SameSite=Strict; Path=/`
 * cookie on top-level HTML GET responses so browser UI operator controls automatically prove
 * human-session origin without exposing the nonce to JavaScript or local agent curl/fetch calls.
 */
export function attachOperatorNonceCookie(event: OperatorNonceCookieEvent): void {
	if (!event.cookies) return;
	const existing = event.cookies.get(OPERATOR_NONCE_COOKIE);
	if (existing && timingSafeTokenEquals(existing, OPERATOR_NONCE)) {
		return;
	}
	const hostname = event.url?.hostname?.toLowerCase() ?? '';
	const isLoopbackHostname =
		hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
	const forwardedProto = event.request?.headers.get('x-forwarded-proto')?.trim().toLowerCase();
	// In packaged desktop binaries, adapter-node with PROTOCOL_HEADER=x-forwarded-proto defaults
	// event.url.protocol to 'https:' when a direct plain-HTTP loopback request omits x-forwarded-proto.
	// On loopback hosts, only mark Secure when x-forwarded-proto is explicitly 'https'.
	const secure = isLoopbackHostname
		? forwardedProto === 'https'
		: event.url?.protocol === 'https:';
	event.cookies.set(OPERATOR_NONCE_COOKIE, OPERATOR_NONCE, {
		path: '/',
		httpOnly: true,
		sameSite: 'strict',
		secure
	});
}

export interface OperatorControlGuardEvent {
	request: Request;
	cookies?: {
		get: (name: string) => string | undefined;
	};
	url?: URL;
}

export interface OperatorControlGuardOptions extends LoopbackValidationOptions {
	enforceInTest?: boolean;
}

/**
 * Anti-self-approval guard for operator control mutations (autonomy mode, approvals, consent,
 * connectors, BYOK backend config, plugin lifecycle):
 * 1) Runs strict loopback Host/Origin/CSRF checks (`guardLoopbackRequest`).
 * 2) Requires a timing-safe match of the per-process `OPERATOR_NONCE` via either:
 *    - `HttpOnly; SameSite=Strict` cookie (`ocs_operator_nonce`), OR
 *    - `X-Studio-Operator-Nonce` request header.
 *    In Vitest unit tests (`VITEST=true`), synthetic requests that omit both cookie and header
 *    are allowed unless `enforceInTest: true` is set; explicitly spoofed nonces are always rejected.
 */
export function guardOperatorControlRequest(
	event: OperatorControlGuardEvent,
	options?: OperatorControlGuardOptions
): Response | null {
	const loopbackBlocked = guardLoopbackRequest(event.request, {
		pathname: options?.pathname ?? event.url?.pathname,
		isMcp: options?.isMcp
	});
	if (loopbackBlocked) return loopbackBlocked;

	const cookieNonce =
		event.cookies?.get(OPERATOR_NONCE_COOKIE)?.trim() ??
		parseCookieHeaderValue(event.request.headers.get('cookie'), OPERATOR_NONCE_COOKIE)?.trim() ??
		null;
	const headerNonce = event.request.headers.get(OPERATOR_NONCE_HEADER)?.trim() ?? null;

	const hasExplicitNonce = Boolean(cookieNonce || headerNonce);
	if (process.env.VITEST === 'true' && !options?.enforceInTest && !hasExplicitNonce) {
		return null;
	}

	const cookieOk = Boolean(cookieNonce && timingSafeTokenEquals(cookieNonce, OPERATOR_NONCE));
	const headerOk = Boolean(headerNonce && timingSafeTokenEquals(headerNonce, OPERATOR_NONCE));
	if (cookieOk || headerOk) {
		return null;
	}

	return new Response(
		JSON.stringify({
			ok: false,
			error: 'operator_nonce_required'
		}),
		{
			status: 403,
			headers: {
				'content-type': 'application/json',
				'cache-control': 'no-store'
			}
		}
	);
}

// SPDX-License-Identifier: MIT
// Strict loopback Host, Origin, DNS-rebinding, and CSRF guard for local API & Streamable HTTP MCP routes.

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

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

/**
 * Validates loopback Host, Origin, and Sec-Fetch-Site headers against DNS-rebinding & CSRF attacks:
 * - Always requires loopback `Host` (`127.0.0.1`, `localhost`, or `[::1]`, with optional port).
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

	let pathname = options?.pathname;
	if (!pathname) {
		try {
			pathname = new URL(request.url).pathname;
		} catch {
			pathname = '';
		}
	}

	const isMcp = options?.isMcp ?? (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/'));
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
			if (normalizeHostForCompare(originHost) !== normalizeHostForCompare(host)) {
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
		if (normalizeHostForCompare(originHost) !== normalizeHostForCompare(host)) {
			return { ok: false, status: 403, error: 'cross_origin_host_mismatch' };
		}
	}

	if (isMutating && secFetchSite === 'cross-site') {
		return { ok: false, status: 403, error: 'cross_site_mutation_refused' };
	}

	return { ok: true, host };
}

export function guardLoopbackRequest(
	request: Request,
	options?: LoopbackValidationOptions
): Response | null {
	const check = validateLoopbackRequest(request, options);
	if (check.ok) return null;
	return new Response(
		JSON.stringify({
			ok: false,
			error: check.error
		}),
		{
			status: check.status,
			headers: {
				'content-type': 'application/json'
			}
		}
	);
}

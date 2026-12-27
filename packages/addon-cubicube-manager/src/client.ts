// SPDX-License-Identifier: MIT
// SSRF-hardened CubiCube Control Plane + Individual CubiCube Full-Stack MCP Hydration Client.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { devState, verifiedDevAccessUrl, type DevMutation } from './dev-contract.ts';
import { deploymentFailureMessage } from './types.ts';
import {
	assertAllowedPluginDomain,
	assertSafeOutboundUrl,
	type DnsLookupFn,
	isLoopbackHostname,
	isPrivateOrMetadataHostname,
	type PluginCubiAuthContext
} from '@open-creator-studio/plugin-sdk';
import type {
	CreatorArchetypeId,
	CreatorModuleFlagKey,
	CubiCubeDeploymentSummary,
	CubiCubeDnsRecord,
	CubiCubeProposalSummary,
	CubiCubeStackReadiness,
	CubiCubeStackRole,
	CubiCubeTemplateSummary,
	HydratedCubiCubeRecord
} from './types.ts';

export const DEFAULT_CONTROL_PLANE_URL = 'https://cubicube.com';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const CREATOR_V2_MARKER_TOOLS = new Set([
	'cubi_get_site_config',
	'cubi_list_releases',
	'cubi_list_collections'
]);
const EDGE_OMNICOMMERCE_MARKER_TOOLS = new Set([
	'omni_get_workspace_status',
	'inventory_search_catalog',
	'inventory_list_intake_queue'
]);

export interface CubiClientRequestOptions {
	fetchImpl?: typeof fetch;
	resolveDns?: boolean;
	lookupImpl?: DnsLookupFn;
	allowedDomains?: readonly string[];
	approvedSiteOrigin?: string;
	signal?: AbortSignal;
}

function isPreviewOrigin(origin: string): boolean {
	try {
		return new URL(origin).hostname.toLowerCase().includes('--preview.');
	} catch {
		return true;
	}
}

export function normalizeSafeCubiOrigin(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
	const parsed = new URL(withScheme);
	if (parsed.username || parsed.password) {
		throw new Error('Credentials in CubiCube URL are not allowed.');
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw new Error('Only https:// or loopback http:// CubiCube URLs are allowed.');
	}
	if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
		throw new Error('Plaintext http:// CubiCube URLs are only allowed for loopback hosts.');
	}
	if (!isLoopbackHostname(parsed.hostname) && isPrivateOrMetadataHostname(parsed.hostname)) {
		throw new Error(`Private or metadata host refused: ${parsed.hostname}`);
	}
	return parsed.origin;
}

/**
 * Validates an outbound CubiCube URL against SSRF, DNS-rebinding private/metadata IPs,
 * and optional plugin `allowedDomains` rules before any fetch occurs.
 */
export async function assertSafeClientOutboundUrl(
	targetUrl: string,
	options?: CubiClientRequestOptions
): Promise<URL> {
	const resolveDns = options?.resolveDns ?? (!options?.fetchImpl && process.env.VITEST !== 'true');
	const parsed = await assertSafeOutboundUrl(targetUrl, {
		allowLoopbackHttp: true,
		resolveDns,
		lookupImpl: options?.lookupImpl
	});
	if (options?.allowedDomains && parsed.origin !== options.approvedSiteOrigin) {
		assertAllowedPluginDomain(parsed, options.allowedDomains, {
			allowLoopback: true,
			pluginId: 'cubicube-manager'
		});
	}
	return parsed;
}

export function detectStackRole(
	mcpDiscovery: Record<string, unknown> | null,
	versionInfo: Record<string, unknown> | null,
	healthInfo: Record<string, unknown> | null,
	toolNames: string[]
): { role: CubiCubeStackRole; templateName: string | null } {
	const serverName = String(mcpDiscovery?.serverName ?? mcpDiscovery?.name ?? '').toLowerCase();
	const template = String(versionInfo?.template ?? '').toLowerCase();
	const service = String(healthInfo?.service ?? '').toLowerCase();
	const coreCubiId = String(
		versionInfo?.coreCubiId ?? healthInfo?.coreCubiId ?? mcpDiscovery?.coreCubiId ?? ''
	).toLowerCase();
	const isLocalStudio =
		serverName === 'open-creator-studio' ||
		service === 'open-creator-studio' ||
		toolNames.some((t) => t === 'studio_codrive_get_state' || t === 'studio_render_timeline');

	if (
		!isLocalStudio &&
		(serverName.includes('edge-omnicommerce') ||
			serverName.includes('omnicommerce') ||
			template.includes('edge-omnicommerce') ||
			template.includes('core-cubi-edge-omnicommerce-v1') ||
			coreCubiId === 'cc-edge-omnicommerce-v1' ||
			coreCubiId.includes('edge-omnicommerce') ||
			service.includes('edge-omnicommerce') ||
			service.includes('omnicommerce') ||
			toolNames.some(
				(t) => EDGE_OMNICOMMERCE_MARKER_TOOLS.has(t) || t.startsWith('omni_') || t.startsWith('inventory_')
			))
	) {
		return {
			role: 'edge-omnicommerce',
			templateName: versionInfo?.template ? String(versionInfo.template) : 'core-cubi-edge-omnicommerce-v1'
		};
	}
	if (
		!isLocalStudio &&
		(serverName.includes('creator') ||
			template.includes('creator') ||
			toolNames.some((t) => CREATOR_V2_MARKER_TOOLS.has(t)))
	) {
		return {
			role: 'creator-v2',
			templateName: versionInfo?.template ? String(versionInfo.template) : 'core-cubi-creator-v2'
		};
	}
	if (
		serverName.includes('showrunner') ||
		template.includes('showrunner') ||
		service.includes('showrunner') ||
		toolNames.some((t) => t.startsWith('showrunner_'))
	) {
		return {
			role: 'showrunner-v2',
			templateName: versionInfo?.template ? String(versionInfo.template) : 'core-cubi-showrunner-v2'
		};
	}
	if (
		serverName.includes('broadcaster') ||
		template.includes('broadcaster') ||
		service.includes('broadcaster') ||
		toolNames.some((t) => t.startsWith('broadcaster_'))
	) {
		return {
			role: 'broadcaster-v2',
			templateName: versionInfo?.template ? String(versionInfo.template) : 'core-cubi-broadcaster-v2'
		};
	}
	if (mcpDiscovery || healthInfo || versionInfo) {
		return {
			role: 'fullstack-sveltekit',
			templateName: versionInfo?.template ? String(versionInfo.template) : 'core-cubi-sveltekit-v1'
		};
	}
	return { role: 'unknown', templateName: null };
}

function unwrapOaeiEnvelope(raw: Record<string, unknown>): Record<string, unknown> {
	if (
		raw.data &&
		typeof raw.data === 'object' &&
		!Array.isArray(raw.data) &&
		(raw.ok === true || typeof raw.mode === 'string')
	) {
		return raw.data as Record<string, unknown>;
	}
	return raw;
}

function parseMcpBody(body: Record<string, unknown>): Record<string, unknown> | null {
	const result = body.result as
		| {
				content?: Array<{ text?: string }>;
				contents?: Array<{ text?: string }>;
				structuredContent?: unknown;
				isError?: boolean;
		  }
		| undefined;
	if (!result || result.isError) return null;
	if (
		result.structuredContent &&
		typeof result.structuredContent === 'object' &&
		!Array.isArray(result.structuredContent)
	) {
		return unwrapOaeiEnvelope(result.structuredContent as Record<string, unknown>);
	}
	const text =
		result.content?.find((c) => typeof c.text === 'string')?.text ??
		result.contents?.find((c) => typeof c.text === 'string')?.text;
	if (!text) return typeof result === 'object' ? unwrapOaeiEnvelope(result as Record<string, unknown>) : null;
	try {
		const parsed = JSON.parse(text);
		if (Array.isArray(parsed)) {
			return { items: parsed };
		}
		return parsed && typeof parsed === 'object'
			? unwrapOaeiEnvelope(parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function extractCookieToken(headers: Headers, names: readonly string[]): string | null {
	const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
	const cookies =
		typeof getSetCookie === 'function'
			? getSetCookie.call(headers)
			: headers.get('set-cookie')
				? [headers.get('set-cookie') as string]
				: [];
	for (const raw of cookies) {
		for (const name of names) {
			const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`, 'i').exec(raw);
			if (match?.[1]) {
				try {
					return decodeURIComponent(match[1].trim());
				} catch {
					return match[1].trim();
				}
			}
		}
	}
	return null;
}

async function tryRefreshCubiToken(
	origin: string,
	refreshToken: string,
	fetchImpl: typeof fetch,
	timeoutMs = 8000,
	guardOptions?: CubiClientRequestOptions
): Promise<{ accessToken: string; refreshToken: string | null } | null> {
	if (isPreviewOrigin(origin)) return null;
	await assertSafeClientOutboundUrl(`${origin}/api/auth/refresh`, guardOptions);
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetchImpl(`${origin}/api/auth/refresh`, {
			method: 'POST',
			redirect: 'error',
			headers: {
				'content-type': 'application/json',
				cookie: `sentinel_refresh_token=${encodeURIComponent(refreshToken)}; refresh_token=${encodeURIComponent(refreshToken)}`
			},
			body: JSON.stringify({ refreshToken, refresh_token: refreshToken }),
			signal: ctrl.signal
		});
		if (!res.ok) return null;
		const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		const dataObj =
			body.data && typeof body.data === 'object' && !Array.isArray(body.data)
				? (body.data as Record<string, unknown>)
				: {};
		const rotated =
			(typeof body.access_token === 'string' && body.access_token.trim()) ||
			(typeof body.accessToken === 'string' && body.accessToken.trim()) ||
			(typeof dataObj.access_token === 'string' && dataObj.access_token.trim()) ||
			(typeof dataObj.accessToken === 'string' && dataObj.accessToken.trim()) ||
			extractCookieToken(res.headers, ['sentinel_access_token', 'access_token']) ||
			'';
		if (!rotated) return null;
		const rotatedRefresh =
			(typeof body.refresh_token === 'string' && body.refresh_token.trim()) ||
			(typeof body.refreshToken === 'string' && body.refreshToken.trim()) ||
			(typeof dataObj.refresh_token === 'string' && dataObj.refresh_token.trim()) ||
			(typeof dataObj.refreshToken === 'string' && dataObj.refreshToken.trim()) ||
			extractCookieToken(res.headers, ['sentinel_refresh_token', 'refresh_token']) ||
			null;
		return { accessToken: rotated, refreshToken: rotatedRefresh };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function applyRotatedCubiToken(
	auth: PluginCubiAuthContext,
	rotated: { accessToken: string; refreshToken: string | null }
): void {
	auth.token = rotated.accessToken;
	if (rotated.refreshToken) {
		auth.refreshToken = rotated.refreshToken;
	}
	try {
		auth.onTokenRotated?.({
			token: rotated.accessToken,
			refreshToken: rotated.refreshToken
		});
	} catch {
		// Non-fatal persistence
	}
}

async function ensureLiveCubiAuth(
	origin: string,
	auth: PluginCubiAuthContext,
	fetchImpl: typeof fetch,
	timeoutMs = 8000,
	guardOptions?: CubiClientRequestOptions
): Promise<boolean> {
	if (auth.token?.trim()) return true;
	if (!auth.refreshToken || isPreviewOrigin(origin)) return false;
	const rotated = await tryRefreshCubiToken(origin, auth.refreshToken, fetchImpl, timeoutMs, guardOptions);
	if (!rotated) return false;
	applyRotatedCubiToken(auth, rotated);
	return true;
}

async function callCubiMcp(
	origin: string,
	authOrToken: string | PluginCubiAuthContext,
	method: string,
	params: Record<string, unknown>,
	fetchImpl: typeof fetch,
	timeoutMs = 8000,
	guardOptions?: CubiClientRequestOptions
): Promise<Record<string, unknown> | null> {
	if (isPreviewOrigin(origin)) return null;
	await assertSafeClientOutboundUrl(`${origin}/api/mcp`, guardOptions);
	let refreshAttempted = false;
	if (typeof authOrToken !== 'string' && !authOrToken.token?.trim() && authOrToken.refreshToken) {
		refreshAttempted = true;
		await ensureLiveCubiAuth(origin, authOrToken, fetchImpl, timeoutMs, guardOptions);
	}
	const token = typeof authOrToken === 'string' ? authOrToken : authOrToken.token;
	const refreshToken = typeof authOrToken === 'string' ? null : (authOrToken.refreshToken ?? null);
	if (!token?.trim()) return null;

	const sendOnce = async (bearer: string) => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		try {
			const res = await fetchImpl(`${origin}/api/mcp`, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION,
					authorization: `Bearer ${bearer}`
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: `cm_${Date.now()}`,
					method,
					params
				}),
				signal: ctrl.signal
			});
			return res;
		} finally {
			clearTimeout(timer);
		}
	};

	try {
		let res = await sendOnce(token);
		if ((res.status === 401 || res.status === 403) && refreshToken && !refreshAttempted) {
			refreshAttempted = true;
			const rotated = await tryRefreshCubiToken(origin, refreshToken, fetchImpl, timeoutMs, guardOptions);
			if (rotated) {
				if (typeof authOrToken !== 'string') {
					applyRotatedCubiToken(authOrToken, rotated);
				}
				res = await sendOnce(rotated.accessToken);
			}
		}
		if (!res.ok) return null;
		const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
		if (!body || body.error) return null;
		if (method === 'tools/list') {
			return (body.result as Record<string, unknown> | undefined) ?? null;
		}
		return parseMcpBody(body);
	} catch {
		return null;
	}
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
	if (!header) return undefined;
	const trimmed = header.trim();
	if (!trimmed) return undefined;
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const seconds = Math.ceil(Number(trimmed));
		return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
	}
	const parsedMs = Date.parse(trimmed);
	if (Number.isNaN(parsedMs)) return undefined;
	const deltaMs = parsedMs - Date.now();
	if (deltaMs < 0) return undefined;
	return Math.ceil(deltaMs / 1000);
}

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_ERROR_PREFIX_CHARS = 4096;
const MAX_ERROR_SNIPPET_CHARS = 500;

function isLikelyMarkupBody(contentType: string, text: string): boolean {
	if (
		contentType.includes('text/html') ||
		contentType.includes('application/xhtml') ||
		contentType.includes('image/svg+xml') ||
		contentType.includes('text/xml') ||
		contentType.includes('application/xml') ||
		contentType.includes('+xml')
	) {
		return true;
	}
	return /^<!doctype\s+/i.test(text) || /^<\?xml\b/i.test(text) || /<\/?[a-z][\w:-]*[\s/>]/i.test(text);
}

async function readBoundedResponseText(
	res: Response,
	maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
	if (res.body && typeof res.body.getReader === 'function') {
		const reader = res.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		let truncated = false;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				if (total + value.byteLength > maxBytes) {
					const remaining = maxBytes - total;
					if (remaining > 0) {
						chunks.push(value.subarray(0, remaining));
						total += remaining;
					}
					truncated = true;
					try {
						await reader.cancel();
					} catch {
						// Ignore stream cancel errors
					}
					break;
				}
				chunks.push(value);
				total += value.byteLength;
			}
		} finally {
			reader.releaseLock();
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return { text: new TextDecoder('utf-8').decode(merged), truncated };
	}
	const full = await res.text().catch(() => '');
	if (full.length > maxBytes) {
		return { text: full.slice(0, maxBytes), truncated: true };
	}
	return { text: full, truncated: false };
}

async function fetchJsonSafe(
	url: string,
	init: RequestInit,
	fetchImpl: typeof fetch,
	timeoutMs = 7000,
	guardOptions?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	status: number;
	data: Record<string, unknown> | null;
	retryAfterSeconds?: number;
}> {
	await assertSafeClientOutboundUrl(url, guardOptions);
	const externalSignal = guardOptions?.signal;
	if (externalSignal?.aborted) {
		return { ok: false, status: 0, data: null };
	}
	const ctrl = new AbortController();
	const onExternalAbort = () => ctrl.abort(externalSignal?.reason);
	externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetchImpl(url, { ...init, redirect: 'error', signal: ctrl.signal });
		const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get('retry-after'));
		let data: Record<string, unknown> | null = null;
		if (res.ok) {
			const parsed: unknown = await res.json().catch(() => null);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				data = parsed as Record<string, unknown>;
			}
		} else {
			const { text: rawText, truncated } = await readBoundedResponseText(res, MAX_ERROR_BODY_BYTES);
			if (rawText && !truncated) {
				try {
					const parsed: unknown = JSON.parse(rawText);
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
						data = parsed as Record<string, unknown>;
					}
				} catch {
					// Non-JSON body; preserve bounded non-markup plain text below
				}
			}
			if (data === null && rawText) {
				const prefix = rawText.slice(0, MAX_ERROR_PREFIX_CHARS).trim();
				const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
				if (prefix && !isLikelyMarkupBody(contentType, prefix)) {
					const snippet = prefix.replace(/\s+/g, ' ').slice(0, MAX_ERROR_SNIPPET_CHARS).trim();
					if (snippet) {
						data = { error: snippet };
					}
				}
			}
		}
		return {
			ok: res.ok,
			status: res.status,
			data,
			...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {})
		};
	} catch {
		return { ok: false, status: 0, data: null };
	} finally {
		clearTimeout(timer);
		externalSignal?.removeEventListener('abort', onExternalAbort);
	}
}

function buildControlPlaneBearerHeaders(auth: PluginCubiAuthContext): Record<string, string> {
	const headers: Record<string, string> = {
		accept: 'application/json'
	};
	if (auth.token) {
		headers.authorization = `Bearer ${auth.token}`;
	}
	return headers;
}

function buildControlPlaneCookieFallbackHeaders(auth: PluginCubiAuthContext): Record<string, string> | null {
	if (!auth.token) return null;
	// Never forward refresh_token inside fallback Cookie headers.
	return {
		accept: 'application/json',
		cookie: `access_token=${encodeURIComponent(auth.token)}`
	};
}

export async function fetchControlPlaneJson(
	url: string,
	init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> },
	auth: PluginCubiAuthContext,
	fetchImpl: typeof fetch,
	timeoutMs = 7000,
	guardOptions?: CubiClientRequestOptions & { allowCookieFallback?: boolean }
): Promise<{
	ok: boolean;
	status: number;
	data: Record<string, unknown> | null;
	retryAfterSeconds?: number;
}> {
	let parsedOrigin = '';
	try {
		parsedOrigin = new URL(url).origin;
	} catch {
		return { ok: false, status: 0, data: null };
	}
	if (isPreviewOrigin(parsedOrigin)) {
		return { ok: false, status: 403, data: { error: 'preview_origin_credential_blocked' } };
	}

	await assertSafeClientOutboundUrl(url, guardOptions);

	let refreshAttempted = false;
	if (!auth.token?.trim() && auth.refreshToken) {
		refreshAttempted = true;
		const refreshed = await ensureLiveCubiAuth(parsedOrigin, auth, fetchImpl, timeoutMs, guardOptions);
		if (!refreshed) {
			return { ok: false, status: 401, data: { error: 'missing_sentinel_bearer_token' } };
		}
	}

	const sendWithBearer = () =>
		fetchJsonSafe(
			url,
			{
				...init,
				headers: {
					...buildControlPlaneBearerHeaders(auth),
					...(init.headers ?? {})
				}
			},
			fetchImpl,
			timeoutMs,
			guardOptions
		);

	let res = await sendWithBearer();
	if (res.status === 401 && auth.refreshToken && !refreshAttempted) {
		refreshAttempted = true;
		const rotated = await tryRefreshCubiToken(
			parsedOrigin,
			auth.refreshToken,
			fetchImpl,
			timeoutMs,
			guardOptions
		);
		if (rotated) {
			applyRotatedCubiToken(auth, rotated);
			res = await sendWithBearer();
		}
	}
	if (res.status !== 401 || guardOptions?.allowCookieFallback === false) return res;
	// Fallback for pre-Bearer deployments of cubicube.com (access_token only)
	const cookieHeaders = buildControlPlaneCookieFallbackHeaders(auth);
	if (!cookieHeaders) return res;
	return fetchJsonSafe(
		url,
		{
			...init,
			headers: {
				...cookieHeaders,
				...(init.headers ?? {})
			}
		},
		fetchImpl,
		timeoutMs,
		guardOptions
	);
}

export async function requestPrivateDev(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	domainId: string,
	mutation?: DevMutation,
	options?: CubiClientRequestOptions
) {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl);
	const id = parseSafeDomainId(domainId);
	if (!id) return { status: 400, body: { ok: false, error: 'invalid_domain_id' } };
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { status: 401, body: { ok: false, error: 'dev_sign_in_required' } };
	}
	const result = await fetchControlPlaneJson(
		`${origin}/api/v1/workspace/${encodeURIComponent(id)}/dev`,
		mutation
			? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) }
			: { method: 'GET' },
		auth,
		fetchImpl,
		12_000,
		{ ...options, allowCookieFallback: false }
	);
	if (!result.ok) {
		return {
			status: result.status || 502,
			body: {
				ok: false,
				error: typeof result.data?.error === 'string' ? result.data.error : 'dev_unavailable'
			}
		};
	}
	const state = devState.safeParse(result.data?.dev);
	if (result.data?.ok !== true || !state.success) {
		return { status: 502, body: { ok: false, error: 'dev_invalid_response' } };
	}
	if (mutation?.action === 'access') {
		const accessUrl = verifiedDevAccessUrl(result.data.accessUrl, state.data.host);
		if (!accessUrl) return { status: 502, body: { ok: false, error: 'HOST_UNVERIFIED' } };
		return { status: result.status, body: { ok: true, dev: state.data, accessUrl } };
	}
	return { status: result.status, body: { ok: true, dev: state.data } };
}

export function parseReadiness(
	health: Record<string, unknown> | null,
	versionInfo: Record<string, unknown> | null
): CubiCubeStackReadiness {
	if (!health) {
		return {
			status: versionInfo ? 'healthy' : 'offline',
			version: typeof versionInfo?.tag === 'string' ? versionInfo.tag : null,
			gitSha: typeof versionInfo?.sha === 'string' ? versionInfo.sha : null,
			environment: typeof versionInfo?.environment === 'string' ? versionInfo.environment : null
		};
	}
	const rawStatus = String(health.status ?? '').toLowerCase();
	const status: CubiCubeStackReadiness['status'] =
		rawStatus === 'healthy' || rawStatus === 'ok'
			? 'healthy'
			: rawStatus === 'degraded'
				? 'degraded'
				: 'unknown';
	const readiness =
		health.readiness && typeof health.readiness === 'object' && !Array.isArray(health.readiness)
			? (health.readiness as Record<string, unknown>)
			: {};
	const bindings =
		health.bindings && typeof health.bindings === 'object' && !Array.isArray(health.bindings)
			? (health.bindings as Record<string, unknown>)
			: {};
	const dbObj =
		readiness.db && typeof readiness.db === 'object' && !Array.isArray(readiness.db)
			? (readiness.db as Record<string, unknown>)
			: {};
	const stockLockObj =
		readiness.stockLockDo &&
		typeof readiness.stockLockDo === 'object' &&
		!Array.isArray(readiness.stockLockDo)
			? (readiness.stockLockDo as Record<string, unknown>)
			: null;
	const aiObj =
		readiness.ai && typeof readiness.ai === 'object' && !Array.isArray(readiness.ai)
			? (readiness.ai as Record<string, unknown>)
			: null;
	const stripeObj =
		readiness.stripe && typeof readiness.stripe === 'object' && !Array.isArray(readiness.stripe)
			? (readiness.stripe as Record<string, unknown>)
			: null;
	return {
		status,
		version:
			typeof health.version === 'string'
				? health.version
				: typeof versionInfo?.tag === 'string'
					? versionInfo.tag
					: null,
		gitSha:
			typeof health.gitSha === 'string'
				? health.gitSha
				: typeof versionInfo?.sha === 'string'
					? versionInfo.sha
					: null,
		environment:
			typeof health.environment === 'string'
				? health.environment
				: typeof versionInfo?.environment === 'string'
					? versionInfo.environment
					: null,
		d1LatencyMs:
			typeof health.d1LatencyMs === 'number'
				? health.d1LatencyMs
				: typeof dbObj.latencyMs === 'number'
					? dbObj.latencyMs
					: null,
		dbOk: typeof dbObj.ok === 'boolean' ? dbObj.ok : typeof bindings.db === 'boolean' ? bindings.db : null,
		r2Bound:
			typeof readiness.r2Bound === 'boolean'
				? readiness.r2Bound
				: typeof bindings.r2 === 'boolean'
					? bindings.r2
					: null,
		commerceMode: typeof readiness.commerceMode === 'string' ? readiness.commerceMode : null,
		sentinelConfigured:
			typeof readiness.sentinelConfigured === 'boolean' ? readiness.sentinelConfigured : null,
		siteOwnerConfigured:
			typeof readiness.siteOwnerConfigured === 'boolean' ? readiness.siteOwnerConfigured : null,
		stockLockDoOk:
			typeof readiness.stockLockDoOk === 'boolean'
				? readiness.stockLockDoOk
				: typeof stockLockObj?.ok === 'boolean'
					? stockLockObj.ok
					: typeof health.stockLockDoOk === 'boolean'
						? health.stockLockDoOk
						: typeof bindings.stockLockDo === 'boolean'
							? bindings.stockLockDo
							: null,
		aiBound:
			typeof readiness.aiBound === 'boolean'
				? readiness.aiBound
				: typeof aiObj?.bound === 'boolean'
					? aiObj.bound
					: typeof aiObj?.ok === 'boolean'
						? aiObj.ok
						: typeof health.aiBound === 'boolean'
							? health.aiBound
							: typeof bindings.ai === 'boolean'
								? bindings.ai
								: null,
		deploymentMode:
			typeof readiness.deploymentMode === 'string'
				? readiness.deploymentMode
				: typeof health.deploymentMode === 'string'
					? health.deploymentMode
					: null,
		stripeReady:
			typeof readiness.stripeReady === 'boolean'
				? readiness.stripeReady
				: typeof stripeObj?.ready === 'boolean'
					? stripeObj.ready
					: typeof stripeObj?.configured === 'boolean'
						? stripeObj.configured
						: typeof readiness.stripeConfigured === 'boolean'
							? readiness.stripeConfigured
							: typeof health.stripeReady === 'boolean'
								? health.stripeReady
								: null
	};
}

function pickNonEmptyString(...values: unknown[]): string {
	for (const value of values) {
		if (typeof value === 'string') {
			const trimmed = value.trim();
			if (trimmed) return trimmed;
		}
	}
	return '';
}

function isDotSegment(segment: string): boolean {
	return segment === '.' || segment === '..';
}

function sanitizeSameOriginProposalUrl(raw: string, safeOrigin: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed || ASCII_CONTROL_CHARS_RE.test(trimmed)) return undefined;
	const beforeQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? '';
	if (beforeQueryOrHash.includes('\\')) return undefined;
	const candidate = /^\/(?![/\\])/.test(trimmed) ? `${safeOrigin}${trimmed}` : trimmed;
	try {
		const parsed = new URL(candidate);
		if (parsed.username || parsed.password) return undefined;
		if (parsed.origin !== safeOrigin) return undefined;
		return parsed.toString();
	} catch {
		return undefined;
	}
}

export function extractProposals(
	raw: Record<string, unknown> | null,
	origin: string,
	template?: string | null
): CubiCubeProposalSummary[] {
	if (!raw) return [];
	let safeOrigin: string;
	try {
		safeOrigin = normalizeSafeCubiOrigin(origin);
	} catch {
		return [];
	}
	const list = Array.isArray(raw.proposals)
		? raw.proposals
		: Array.isArray(raw.items)
			? raw.items
			: Array.isArray(raw.queue)
				? raw.queue
				: Array.isArray(raw.pending)
					? raw.pending
					: [];
	const out: CubiCubeProposalSummary[] = [];
	for (const item of list) {
		if (!item || typeof item !== 'object') continue;
		const rec = item as Record<string, unknown>;
		const proposalId = pickNonEmptyString(rec.proposalId, rec.intakeId, rec.id);
		if (!proposalId || isDotSegment(proposalId)) continue;
		const rawBatchId = pickNonEmptyString(rec.batchId, rec.batch_id);
		const batchId = rawBatchId && !isDotSegment(rawBatchId) ? rawBatchId : '';
		const rawApprovalUrl = typeof rec.approvalUrl === 'string' ? rec.approvalUrl.trim() : '';
		const validatedApprovalUrl = rawApprovalUrl
			? sanitizeSameOriginProposalUrl(rawApprovalUrl, safeOrigin)
			: undefined;
		const trimmedTemplate = typeof template === 'string' ? template.trim() : '';
		const expandedTemplate = trimmedTemplate
			? trimmedTemplate
					.replaceAll('{proposalId}', encodeURIComponent(proposalId))
					.replaceAll('{batchId}', encodeURIComponent(batchId || proposalId))
			: '';
		const fallbackTemplateUrl = expandedTemplate
			? sanitizeSameOriginProposalUrl(expandedTemplate, safeOrigin)
			: undefined;
		const approvalUrl =
			validatedApprovalUrl ??
			fallbackTemplateUrl ??
			`${safeOrigin}/workspace/proposals/${encodeURIComponent(proposalId)}`;
		out.push({
			proposalId,
			actionName: pickNonEmptyString(rec.actionName, rec.actionType, rec.action, rec.kind) || 'proposal',
			status: pickNonEmptyString(rec.status) || 'pending',
			summary:
				typeof rec.previewSummary === 'string' && rec.previewSummary.trim()
					? rec.previewSummary.trim()
					: typeof rec.summary === 'string' && rec.summary.trim()
						? rec.summary.trim()
						: typeof rec.title === 'string' && rec.title.trim()
							? rec.title.trim()
							: typeof rec.sku === 'string' && rec.sku.trim()
								? `SKU ${rec.sku.trim()}`
								: undefined,
			approvalUrl,
			createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : undefined
		});
	}
	return out;
}

export async function hydrateSingleCubiCube(
	rawSiteUrl: string,
	auth: PluginCubiAuthContext,
	options?: CubiClientRequestOptions & {
		existing?: Partial<HydratedCubiCubeRecord>;
		source?: HydratedCubiCubeRecord['source'];
	}
): Promise<HydratedCubiCubeRecord> {
	const origin = normalizeSafeCubiOrigin(rawSiteUrl);
	await assertSafeClientOutboundUrl(origin, options);
	const domainName = new URL(origin).host;
	const fetchImpl = options?.fetchImpl ?? fetch;
	const nowIso = new Date().toISOString();

	const [mcpDiscRes, agentCardRes, healthRes, versionRes] = await Promise.all([
		fetchJsonSafe(`${origin}/.well-known/mcp.json`, { method: 'GET' }, fetchImpl, 7000, options),
		fetchJsonSafe(`${origin}/.well-known/agent-card.json`, { method: 'GET' }, fetchImpl, 7000, options),
		fetchJsonSafe(`${origin}/api/health`, { method: 'GET' }, fetchImpl, 7000, options),
		fetchJsonSafe(`${origin}/api/version`, { method: 'GET' }, fetchImpl, 7000, options)
	]);

	const mcpDisc = mcpDiscRes.ok ? mcpDiscRes.data : null;
	const agentCard = agentCardRes.ok ? agentCardRes.data : null;
	const health = healthRes.data;
	const versionInfo = versionRes.ok ? versionRes.data : null;

	const mcpTools: Array<{ name: string; description?: string }> = [];
	const liveAuth: PluginCubiAuthContext = { ...auth };
	if (liveAuth.token?.trim() || liveAuth.refreshToken) {
		const toolsResult = await callCubiMcp(origin, liveAuth, 'tools/list', {}, fetchImpl, 8000, options);
		const rawTools = Array.isArray(toolsResult?.tools) ? toolsResult.tools : [];
		for (const t of rawTools) {
			if (t && typeof t === 'object' && typeof (t as { name?: unknown }).name === 'string') {
				mcpTools.push({
					name: String((t as { name: string }).name),
					description:
						typeof (t as { description?: unknown }).description === 'string'
							? String((t as { description: string }).description)
							: undefined
				});
			}
		}
	}

	const toolNames = mcpTools.map((t) => t.name);
	const detected = detectStackRole(mcpDisc, versionInfo, health, toolNames);
	const hitl =
		mcpDisc?.humanInTheLoop && typeof mcpDisc.humanInTheLoop === 'object'
			? (mcpDisc.humanInTheLoop as Record<string, unknown>)
			: {};
	const proposalTemplate =
		typeof hitl.proposalApprovalPathTemplate === 'string' ? hitl.proposalApprovalPathTemplate : null;

	let title =
		(typeof agentCard?.name === 'string' && agentCard.name.trim()) || options?.existing?.title || domainName;
	let description =
		(typeof agentCard?.description === 'string' && agentCard.description.trim()) ||
		options?.existing?.description;
	let siteDid =
		(typeof mcpDisc?.siteDid === 'string' && mcpDisc.siteDid.trim()) ||
		(typeof mcpDisc?.broadcasterDid === 'string' && mcpDisc.broadcasterDid.trim()) ||
		options?.existing?.siteDid ||
		null;
	let archetypeId = options?.existing?.archetypeId ?? null;
	let moduleFlags = options?.existing?.moduleFlags;
	let collectionsCount = options?.existing?.collectionsCount;
	let releasesCount = options?.existing?.releasesCount;
	let channelsCount = options?.existing?.channelsCount;
	let playlistsCount = options?.existing?.playlistsCount;
	let catalogCount = options?.existing?.catalogCount;
	let ordersCount = options?.existing?.ordersCount;
	let pendingIntakeCount = options?.existing?.pendingIntakeCount;
	let deploymentMode = options?.existing?.deploymentMode ?? null;
	let pendingProposals: CubiCubeProposalSummary[] = [];
	const readiness = parseReadiness(health, versionInfo);
	if (readiness.deploymentMode && !deploymentMode) {
		deploymentMode = readiness.deploymentMode;
	}

	if (liveAuth.token && mcpTools.length > 0) {
		if (detected.role === 'creator-v2') {
			const [cfg, arch, cols, rels, props] = await Promise.all([
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'cubi_get_site_config', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'cubi_get_archetype', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'cubi_list_collections', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'cubi_list_releases', arguments: { limit: 50 } },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'cubi_list_pending_proposals', arguments: {} },
					fetchImpl,
					8000,
					options
				)
			]);
			const siteObj = (cfg?.site && typeof cfg.site === 'object' ? cfg.site : cfg) as Record<
				string,
				unknown
			> | null;
			const resolvedTitle =
				(typeof siteObj?.siteTitle === 'string' && siteObj.siteTitle.trim()) ||
				(typeof siteObj?.title === 'string' && siteObj.title.trim()) ||
				'';
			if (resolvedTitle) title = resolvedTitle;
			const resolvedDescription =
				(typeof siteObj?.tagline === 'string' && siteObj.tagline.trim()) ||
				(typeof siteObj?.description === 'string' && siteObj.description.trim()) ||
				'';
			if (resolvedDescription) description = resolvedDescription;
			const archObj = (
				arch?.archetype && typeof arch.archetype === 'object' ? arch.archetype : arch
			) as Record<string, unknown> | null;
			if (typeof arch?.archetype === 'string' && arch.archetype.trim()) {
				archetypeId = arch.archetype.trim();
			} else if (typeof archObj?.archetypeId === 'string' && archObj.archetypeId.trim()) {
				archetypeId = archObj.archetypeId.trim();
			} else if (typeof archObj?.id === 'string' && archObj.id.trim()) {
				archetypeId = archObj.id.trim();
			}
			if (arch?.modules && typeof arch.modules === 'object') {
				moduleFlags = arch.modules as Partial<Record<CreatorModuleFlagKey, boolean>>;
			} else if (archObj?.modules && typeof archObj.modules === 'object') {
				moduleFlags = archObj.modules as Partial<Record<CreatorModuleFlagKey, boolean>>;
			} else if (arch?.moduleFlags && typeof arch.moduleFlags === 'object') {
				moduleFlags = arch.moduleFlags as Partial<Record<CreatorModuleFlagKey, boolean>>;
			}
			const colList = Array.isArray(cols?.collections)
				? cols.collections
				: Array.isArray(cols?.items)
					? cols.items
					: [];
			const relList = Array.isArray(rels?.releases)
				? rels.releases
				: Array.isArray(rels?.items)
					? rels.items
					: [];
			collectionsCount = colList.length;
			releasesCount = relList.length;
			pendingProposals = extractProposals(props, origin, proposalTemplate);
		} else if (detected.role === 'showrunner-v2') {
			const [info, channels, playlists, props] = await Promise.all([
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'showrunner_get_site_info', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'showrunner_list_channels', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'showrunner_list_playlists', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'showrunner_list_pending_proposals', arguments: {} },
					fetchImpl,
					8000,
					options
				)
			]);
			if (typeof info?.name === 'string' && info.name.trim()) title = info.name.trim();
			if (typeof info?.siteDid === 'string' && info.siteDid.trim()) siteDid = info.siteDid.trim();
			channelsCount = Array.isArray(channels?.channels) ? channels.channels.length : 0;
			playlistsCount = Array.isArray(playlists?.playlists) ? playlists.playlists.length : 0;
			pendingProposals = extractProposals(props, origin, proposalTemplate);
		} else if (detected.role === 'broadcaster-v2') {
			const [info, catalog, props] = await Promise.all([
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'broadcaster_get_channel_info', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'broadcaster_list_catalog', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'broadcaster_list_pending_proposals', arguments: {} },
					fetchImpl,
					8000,
					options
				)
			]);
			if (typeof info?.name === 'string' && info.name.trim()) title = info.name.trim();
			if (typeof info?.broadcasterDid === 'string' && info.broadcasterDid.trim())
				siteDid = info.broadcasterDid.trim();
			releasesCount = Array.isArray(catalog?.items) ? catalog.items.length : 0;
			pendingProposals = extractProposals(props, origin, proposalTemplate);
		} else if (detected.role === 'edge-omnicommerce') {
			const [wsStatus, intakeToolRes] = await Promise.all([
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'omni_get_workspace_status', arguments: {} },
					fetchImpl,
					8000,
					options
				),
				callCubiMcp(
					origin,
					liveAuth,
					'tools/call',
					{ name: 'inventory_list_intake_queue', arguments: { status: 'pending' } },
					fetchImpl,
					8000,
					options
				)
			]);
			const intakeData =
				intakeToolRes ??
				(await callCubiMcp(
					origin,
					liveAuth,
					'resources/read',
					{ uri: 'inv://intake/pending' },
					fetchImpl,
					8000,
					options
				));
			const pickFiniteCount = (...values: unknown[]): number | undefined => {
				for (const value of values) {
					if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
						return Math.trunc(value);
					}
				}
				return undefined;
			};
			if (wsStatus) {
				const storeName =
					(typeof wsStatus.storeName === 'string' && wsStatus.storeName.trim()) ||
					(typeof wsStatus.siteTitle === 'string' && wsStatus.siteTitle.trim()) ||
					(typeof wsStatus.name === 'string' && wsStatus.name.trim()) ||
					'';
				if (storeName) title = storeName;
				const storeDesc =
					(typeof wsStatus.tagline === 'string' && wsStatus.tagline.trim()) ||
					(typeof wsStatus.description === 'string' && wsStatus.description.trim()) ||
					'';
				if (storeDesc) description = storeDesc;
				if (typeof wsStatus.deploymentMode === 'string' && wsStatus.deploymentMode.trim()) {
					deploymentMode = wsStatus.deploymentMode.trim();
					if (!readiness.deploymentMode) readiness.deploymentMode = deploymentMode;
				}
				if (typeof wsStatus.stripeReady === 'boolean' && readiness.stripeReady === null) {
					readiness.stripeReady = wsStatus.stripeReady;
				}
				if (typeof wsStatus.stockLockDoOk === 'boolean' && readiness.stockLockDoOk === null) {
					readiness.stockLockDoOk = wsStatus.stockLockDoOk;
				}
				if (typeof wsStatus.aiBound === 'boolean' && readiness.aiBound === null) {
					readiness.aiBound = wsStatus.aiBound;
				}
				const countsObj =
					wsStatus.counts && typeof wsStatus.counts === 'object'
						? (wsStatus.counts as Record<string, unknown>)
						: {};
				const statsObj =
					wsStatus.stats && typeof wsStatus.stats === 'object'
						? (wsStatus.stats as Record<string, unknown>)
						: {};
				catalogCount = pickFiniteCount(
					wsStatus.publicCatalogCount,
					wsStatus.catalogCount,
					countsObj.publicCatalog,
					countsObj.catalog,
					statsObj.publicCatalogCount,
					statsObj.catalogCount,
					catalogCount
				);
				ordersCount = pickFiniteCount(
					wsStatus.ordersCount,
					countsObj.orders,
					statsObj.ordersCount,
					ordersCount
				);
				pendingIntakeCount = pickFiniteCount(
					wsStatus.pendingProposalsCount,
					wsStatus.pendingIntakeCount,
					countsObj.pendingProposals,
					countsObj.pendingIntake,
					statsObj.pendingProposalsCount,
					statsObj.pendingIntakeCount
				);
			}
			pendingProposals = extractProposals(intakeData, origin, proposalTemplate);
			if (pendingIntakeCount === undefined) {
				pendingIntakeCount = pendingProposals.length;
			}
		}
	}

	const hydrationError =
		!mcpDisc && !health && !versionInfo
			? `Unable to reach ${origin} (/.well-known/mcp.json and /api/health unreachable)`
			: null;

	return {
		id: options?.existing?.id || `cc_${domainName.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`,
		origin,
		domainName,
		title,
		description,
		stackRole: detected.role,
		templateName: detected.templateName,
		mcpServerName: typeof mcpDisc?.serverName === 'string' ? mcpDisc.serverName : null,
		mcpEndpoint: typeof mcpDisc?.endpoint === 'string' ? mcpDisc.endpoint : null,
		mcpProtocolVersion: typeof mcpDisc?.protocolVersion === 'string' ? mcpDisc.protocolVersion : null,
		proposalApprovalTemplate: proposalTemplate,
		siteDid,
		source: options?.source ?? options?.existing?.source ?? 'manual',
		domainId: options?.existing?.domainId ?? null,
		coreCubiId:
			(typeof versionInfo?.coreCubiId === 'string' && versionInfo.coreCubiId) ||
			(typeof health?.coreCubiId === 'string' && health.coreCubiId) ||
			options?.existing?.coreCubiId ||
			null,
		repoUrl: options?.existing?.repoUrl ?? null,
		branchName: options?.existing?.branchName ?? null,
		deploymentCount: options?.existing?.deploymentCount,
		readiness,
		archetypeId,
		moduleFlags,
		collectionsCount,
		releasesCount,
		channelsCount,
		playlistsCount,
		catalogCount,
		ordersCount,
		pendingIntakeCount,
		deploymentMode,
		mcpTools,
		pendingProposals,
		lastDeployment: options?.existing?.lastDeployment ?? null,
		hydratedAt: nowIso,
		hydrationError
	};
}

export async function fetchControlPlaneTemplates(
	controlPlaneUrl: string,
	options?: CubiClientRequestOptions & {
		auth?: PluginCubiAuthContext;
		buildFlowSessionId?: string;
	}
): Promise<{ ok: boolean; templates: CubiCubeTemplateSummary[]; error?: string }> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	const target = new URL(`${origin}/api/templates/curated-bases`);
	if (options?.buildFlowSessionId?.trim()) {
		target.searchParams.set('build_flow_session_id', options.buildFlowSessionId.trim());
	}
	if (options?.auth && !options.auth.token?.trim() && options.auth.refreshToken) {
		await ensureLiveCubiAuth(origin, options.auth, fetchImpl, 7000, options);
	}
	const res = options?.auth?.token?.trim()
		? await fetchControlPlaneJson(
				target.toString(),
				{ method: 'GET' },
				options.auth,
				fetchImpl,
				7000,
				options
			)
		: await fetchJsonSafe(target.toString(), { method: 'GET' }, fetchImpl, 7000, options);
	if (!res.ok || !res.data) {
		return { ok: false, templates: [], error: `templates_http_${res.status || 'network'}` };
	}
	const rawBases = Array.isArray(res.data.bases) ? res.data.bases : [];
	const templates: CubiCubeTemplateSummary[] = [];
	for (const entry of rawBases) {
		if (!entry || typeof entry !== 'object') continue;
		const rec = entry as Record<string, unknown>;
		const id = String(rec.id ?? rec.slug ?? '').trim();
		const slug = String(rec.slug ?? id).trim();
		if (!id) continue;
		templates.push({
			id,
			slug,
			displayName: String(rec.displayName ?? rec.name ?? slug),
			description: String(rec.description ?? ''),
			category: String(rec.category ?? 'fullstack'),
			tags: Array.isArray(rec.tags) ? rec.tags.map((t) => String(t)) : [],
			repoUrl: typeof rec.repoUrl === 'string' ? rec.repoUrl : undefined,
			branchName: typeof rec.branchName === 'string' ? rec.branchName : undefined,
			version: typeof rec.version === 'string' ? rec.version : undefined,
			isFeatured: Boolean(rec.isFeatured),
			isBeta: Boolean(rec.isBeta)
		});
	}
	return { ok: true, templates };
}

export async function fetchControlPlaneFleet(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	connected: boolean;
	cubicubes: Array<Partial<HydratedCubiCubeRecord> & { origin: string; domainName: string }>;
	activeDeployments: CubiCubeDeploymentSummary[];
	templates: CubiCubeTemplateSummary[];
	error?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	const hasLiveAuth = await ensureLiveCubiAuth(origin, auth, fetchImpl, 7000, options);
	const templatesRes = await fetchControlPlaneTemplates(origin, {
		...options,
		...(hasLiveAuth && auth.token ? { auth } : {})
	});

	if (!hasLiveAuth || !auth.token) {
		return {
			ok: true,
			connected: false,
			cubicubes: [],
			activeDeployments: [],
			templates: templatesRes.templates,
			error:
				'Connect a Sentinel account (1-Click Pair or CubiCube Sign-In) to hydrate your cubicube.com fleet.'
		};
	}

	const [voiceRes, profileRes, activeDepRes] = await Promise.all([
		fetchControlPlaneJson(
			`${origin}/api/voice/cubicubes?limit=100`,
			{ method: 'GET' },
			auth,
			fetchImpl,
			7000,
			options
		),
		fetchControlPlaneJson(
			`${origin}/api/creators/profile`,
			{ method: 'GET' },
			auth,
			fetchImpl,
			7000,
			options
		),
		fetchControlPlaneJson(
			`${origin}/api/domains/active-deployments?phases=true`,
			{ method: 'GET' },
			auth,
			fetchImpl,
			7000,
			options
		)
	]);

	const byOrigin = new Map<
		string,
		Partial<HydratedCubiCubeRecord> & { origin: string; domainName: string }
	>();

	const isDevControlPlane = new URL(origin).hostname.toLowerCase() === 'dev.cubicube.com';
	const resolveFleetSiteOrigin = (rawDomain: string, rec?: Record<string, unknown>): string => {
		const explicitUrl =
			(typeof rec?.liveUrl === 'string' && rec.liveUrl.trim()) ||
			(typeof rec?.workerUrl === 'string' && rec.workerUrl.trim()) ||
			'';
		if (explicitUrl) {
			try {
				return normalizeSafeCubiOrigin(explicitUrl);
			} catch {
				// fall back to domain mapping
			}
		}
		const clean = rawDomain
			.trim()
			.replace(/^https?:\/\//i, '')
			.replace(/\/+$/, '');
		if (
			isDevControlPlane &&
			clean &&
			!clean.toLowerCase().endsWith('.cubicubes.ai') &&
			!clean.toLowerCase().includes('localhost') &&
			!clean.startsWith('127.0.0.1')
		) {
			const devSlug = clean.toLowerCase().replace(/\./g, '-');
			return normalizeSafeCubiOrigin(`https://${devSlug}.cubicubes.ai`);
		}
		return normalizeSafeCubiOrigin(clean);
	};

	const voiceList = Array.isArray(voiceRes.data?.cubicubes) ? voiceRes.data.cubicubes : [];
	for (const raw of voiceList) {
		if (!raw || typeof raw !== 'object') continue;
		const rec = raw as Record<string, unknown>;
		const domainName = String(rec.domainName ?? '').trim();
		if (!domainName) continue;
		try {
			const siteOrigin = resolveFleetSiteOrigin(domainName, rec);
			const liveHost = new URL(siteOrigin).hostname;
			const lastDep =
				rec.lastDeployment && typeof rec.lastDeployment === 'object'
					? (rec.lastDeployment as Record<string, unknown>)
					: null;
			byOrigin.set(siteOrigin, {
				id: String(rec.id ?? `cc_${domainName}`),
				origin: siteOrigin,
				domainName: isDevControlPlane ? liveHost : domainName,
				domainId: typeof rec.domainId === 'string' ? rec.domainId : null,
				coreCubiId:
					typeof rec.coreCubiId === 'string'
						? rec.coreCubiId
						: typeof rec.core_cubi_id === 'string'
							? rec.core_cubi_id
							: null,
				templateName:
					typeof rec.templateName === 'string'
						? rec.templateName
						: typeof rec.deployedTemplate === 'string'
							? rec.deployedTemplate
							: typeof rec.templateSlug === 'string'
								? rec.templateSlug
								: null,
				title: String(rec.cubiTitle ?? domainName),
				description: typeof rec.cubiDescription === 'string' ? rec.cubiDescription : undefined,
				deploymentCount: typeof rec.deploymentCount === 'number' ? rec.deploymentCount : undefined,
				source: 'control-plane',
				lastDeployment: lastDep
					? {
							deploymentId: String(lastDep.id ?? ''),
							status: String(lastDep.status ?? 'unknown'),
							completedAt: typeof lastDep.completedAt === 'string' ? lastDep.completedAt : null,
							aiMode: typeof lastDep.aiMode === 'string' ? lastDep.aiMode : null
						}
					: null
			});
		} catch {
			// Skip unsafe domain
		}
	}

	const profileData =
		profileRes.data?.data && typeof profileRes.data.data === 'object'
			? (profileRes.data.data as Record<string, unknown>)
			: {};
	const profileList = Array.isArray(profileData.cubicubes) ? profileData.cubicubes : [];
	for (const raw of profileList) {
		if (!raw || typeof raw !== 'object') continue;
		const rec = raw as Record<string, unknown>;
		const domainName = String(rec.domainName ?? '').trim();
		if (!domainName) continue;
		try {
			const siteOrigin = resolveFleetSiteOrigin(domainName, rec);
			const liveHost = new URL(siteOrigin).hostname;
			const prev = byOrigin.get(siteOrigin);
			byOrigin.set(siteOrigin, {
				...prev,
				id: prev?.id || String(rec.id ?? `cc_${domainName}`),
				origin: siteOrigin,
				domainName: isDevControlPlane ? liveHost : domainName,
				domainId: prev?.domainId ?? (typeof rec.domainId === 'string' ? rec.domainId : null),
				coreCubiId:
					prev?.coreCubiId ??
					(typeof rec.coreCubiId === 'string'
						? rec.coreCubiId
						: typeof rec.core_cubi_id === 'string'
							? rec.core_cubi_id
							: null),
				templateName:
					prev?.templateName ??
					(typeof rec.templateName === 'string'
						? rec.templateName
						: typeof rec.deployedTemplate === 'string'
							? rec.deployedTemplate
							: typeof rec.templateSlug === 'string'
								? rec.templateSlug
								: null),
				repoUrl: typeof rec.repoUrl === 'string' ? rec.repoUrl : (prev?.repoUrl ?? null),
				branchName: typeof rec.branchName === 'string' ? rec.branchName : (prev?.branchName ?? null),
				deploymentCount:
					typeof rec.deploymentCount === 'number' ? rec.deploymentCount : prev?.deploymentCount,
				source: 'control-plane'
			});
		} catch {
			// Skip unsafe domain
		}
	}

	const activeDeployments: CubiCubeDeploymentSummary[] = [];
	const rawActive = Array.isArray(activeDepRes.data?.activeDeployments)
		? activeDepRes.data.activeDeployments
		: [];
	for (const raw of rawActive) {
		if (!raw || typeof raw !== 'object') continue;
		const rec = raw as Record<string, unknown>;
		activeDeployments.push({
			deploymentId: String(rec.deploymentId ?? ''),
			domainId: typeof rec.domainId === 'string' ? rec.domainId : undefined,
			domainName: typeof rec.domainName === 'string' ? rec.domainName : undefined,
			status: String(rec.status ?? 'in_progress'),
			startedAt: typeof rec.startedAt === 'string' ? rec.startedAt : null,
			createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : null,
			phases: Array.isArray(rec.phases) ? (rec.phases as CubiCubeDeploymentSummary['phases']) : undefined
		});
	}

	const connected = voiceRes.ok || profileRes.ok;
	return {
		ok: true,
		connected,
		cubicubes: Array.from(byOrigin.values()),
		activeDeployments,
		templates: templatesRes.templates,
		...(connected
			? {}
			: {
					error:
						voiceRes.status === 401 || profileRes.status === 401
							? 'Control plane session unauthorized (401). Sign in or re-pair your Sentinel account.'
							: `Control plane unreachable (HTTP ${voiceRes.status || profileRes.status || 'network'}). Individual CubiCubes can still be connected directly.`
				})
	};
}

export async function setCreatorCubiArchetype(
	siteUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		archetypeId: CreatorArchetypeId;
		modules?: Partial<Record<CreatorModuleFlagKey, boolean>>;
	},
	options?: CubiClientRequestOptions
): Promise<{ ok: boolean; data?: unknown; error?: string }> {
	const origin = normalizeSafeCubiOrigin(siteUrl);
	await assertSafeClientOutboundUrl(origin, options);
	const liveAuth: PluginCubiAuthContext = { ...auth };
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, liveAuth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const result = await callCubiMcp(
		origin,
		liveAuth,
		'tools/call',
		{
			name: 'cubi_set_archetype',
			arguments: {
				archetype: payload.archetypeId,
				...(payload.modules ? { modules: payload.modules } : {})
			}
		},
		fetchImpl,
		8000,
		options
	);
	if (!result) {
		return { ok: false, error: 'cubi_set_archetype_failed' };
	}
	return { ok: true, data: result };
}

export const REQUIRED_DOMAIN_CONTACT_FIELDS = [
	'firstName',
	'lastName',
	'email',
	'phone',
	'address1',
	'city',
	'state',
	'zip',
	'country'
] as const;

export const domainContactSchema = z.strictObject({
	firstName: z.string().trim().min(1).max(100),
	lastName: z.string().trim().min(1).max(100),
	email: z.string().trim().email().toLowerCase(),
	phone: z
		.string()
		.trim()
		.min(5)
		.max(30)
		.regex(/^\+?[\d\s\-().]+$/, 'Invalid phone number format'),
	address1: z.string().trim().min(1).max(200),
	address2: z.string().trim().max(200).optional(),
	city: z.string().trim().min(1).max(100),
	state: z.string().trim().min(1).max(100),
	zip: z.string().trim().min(1).max(20),
	country: z
		.string()
		.trim()
		.regex(/^[A-Za-z]{2}$/, 'Country must be a 2-letter ISO code')
		.toUpperCase()
});

export type DomainContactInput = z.input<typeof domainContactSchema>;

export interface ControlPlaneErrorFields {
	error: string;
	code?: string;
	httpStatus?: number;
	errorId?: string;
	details?: Record<string, unknown>;
	checkoutUrl?: string;
	checkoutIntentEndpoint?: string;
	manageHostingUrl?: string;
	plans?: unknown[];
	requiresContact?: boolean;
	retryAfterSeconds?: number;
}

const ASCII_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function sanitizeSafeExternalUrl(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim();
	if (!trimmed || ASCII_CONTROL_CHARS_RE.test(trimmed)) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) return undefined;
		if (parsed.protocol === 'https:') return trimmed;
		if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
			return trimmed;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

function sanitizeSafeEndpointUrl(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim();
	if (!trimmed || ASCII_CONTROL_CHARS_RE.test(trimmed)) return undefined;
	if (/^\/(?![/\\])/.test(trimmed)) {
		return trimmed;
	}
	return sanitizeSafeExternalUrl(trimmed);
}

const CANONICAL_CONTROL_PLANE_ORIGINS = new Set(['https://cubicube.com', 'https://dev.cubicube.com']);

export function sanitizeSafeDomainCheckoutUrl(raw: unknown, controlPlaneOrigin?: string): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim();
	if (!trimmed || ASCII_CONTROL_CHARS_RE.test(trimmed)) return undefined;
	const beforeQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? '';
	if (beforeQueryOrHash.includes('\\')) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) return undefined;
		if (parsed.origin === 'https://checkout.stripe.com') {
			return parsed.toString();
		}
		if (controlPlaneOrigin) {
			try {
				const allowedOrigin = normalizeSafeCubiOrigin(controlPlaneOrigin);
				const isCanonicalOrLoopback =
					CANONICAL_CONTROL_PLANE_ORIGINS.has(allowedOrigin) ||
					isLoopbackHostname(new URL(allowedOrigin).hostname);
				if (
					isCanonicalOrLoopback &&
					parsed.origin === allowedOrigin &&
					(parsed.protocol === 'https:' ||
						(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)))
				) {
					return parsed.toString();
				}
			} catch {
				return undefined;
			}
		} else if (parsed.protocol === 'https:' && CANONICAL_CONTROL_PLANE_ORIGINS.has(parsed.origin)) {
			return parsed.toString();
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export function sanitizeSafeBillingPortalUrl(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	if (ASCII_CONTROL_CHARS_RE.test(raw)) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const beforeQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? '';
	if (beforeQueryOrHash.includes('\\')) return undefined;
	if (!beforeQueryOrHash.toLowerCase().startsWith('https://')) return undefined;
	const afterScheme = beforeQueryOrHash.slice('https://'.length);
	const firstSlashIdx = afterScheme.indexOf('/');
	const rawAuthority = firstSlashIdx === -1 ? afterScheme : afterScheme.slice(0, firstSlashIdx);
	if (!rawAuthority || rawAuthority.includes('@')) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.username || parsed.password) return undefined;
		if (
			parsed.protocol === 'https:' &&
			parsed.hostname === 'billing.stripe.com' &&
			parsed.port === '' &&
			parsed.origin === 'https://billing.stripe.com'
		) {
			return parsed.toString();
		}
		return undefined;
	} catch {
		return undefined;
	}
}

const MAX_PATH_SEGMENT_DECODE_PASSES = 4;

function isUnsafePathSegment(segment: string): boolean {
	if (ASCII_CONTROL_CHARS_RE.test(segment)) return true;
	if (
		segment === '.' ||
		segment === '..' ||
		/^\.+$/.test(segment) ||
		segment.endsWith('.') ||
		segment.startsWith('..;') ||
		segment.startsWith('.;')
	) {
		return true;
	}
	return segment.includes('/') || segment.includes('\\');
}

function sanitizeSameOriginUrl(raw: unknown, origin: string): string | undefined {
	if (typeof raw !== 'string') return undefined;
	if (ASCII_CONTROL_CHARS_RE.test(raw)) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const beforeQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? '';
	if (beforeQueryOrHash.includes('\\')) return undefined;
	const lowerBefore = beforeQueryOrHash.toLowerCase();
	const schemePrefix = lowerBefore.startsWith('https://')
		? 'https://'
		: lowerBefore.startsWith('http://')
			? 'http://'
			: null;
	if (!schemePrefix) return undefined;
	const afterScheme = beforeQueryOrHash.slice(schemePrefix.length);
	const firstSlashIdx = afterScheme.indexOf('/');
	const rawAuthority = firstSlashIdx === -1 ? afterScheme : afterScheme.slice(0, firstSlashIdx);
	if (!rawAuthority || rawAuthority.includes('@')) return undefined;
	const rawPath = firstSlashIdx === -1 ? '' : afterScheme.slice(firstSlashIdx);
	for (const segment of rawPath.split('/')) {
		if (!segment) continue;
		let current = segment;
		if (isUnsafePathSegment(current)) return undefined;
		let stabilized = false;
		for (let pass = 0; pass < MAX_PATH_SEGMENT_DECODE_PASSES; pass += 1) {
			let next: string;
			try {
				next = decodeURIComponent(current);
			} catch {
				return undefined;
			}
			if (isUnsafePathSegment(next)) return undefined;
			if (next === current) {
				stabilized = true;
				break;
			}
			current = next;
		}
		if (!stabilized) return undefined;
	}
	try {
		const expected = new URL(origin);
		if (
			(expected.protocol !== 'https:' && expected.protocol !== 'http:') ||
			expected.username ||
			expected.password
		) {
			return undefined;
		}
		const parsed = new URL(trimmed);
		if (
			(parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
			parsed.username ||
			parsed.password
		) {
			return undefined;
		}
		if (parsed.origin !== expected.origin) return undefined;
		return parsed.toString();
	} catch {
		return undefined;
	}
}

function isValidHttpStatus(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

function extractControlPlaneError(
	data: Record<string, unknown> | null,
	fallback: string,
	status?: number,
	retryAfterSeconds?: number
): ControlPlaneErrorFields {
	const details =
		data?.details && typeof data.details === 'object' && !Array.isArray(data.details)
			? (data.details as Record<string, unknown>)
			: undefined;

	const pickString = (key: string): string | undefined => {
		const top = data?.[key];
		if (typeof top === 'string' && top.trim()) return top.trim();
		const nested = details?.[key];
		if (typeof nested === 'string' && nested.trim()) return nested.trim();
		return undefined;
	};

	const pickNonNegNumber = (key: string): number | undefined => {
		const top = data?.[key];
		if (typeof top === 'number' && Number.isFinite(top) && top >= 0) return top;
		const nested = details?.[key];
		if (typeof nested === 'number' && Number.isFinite(nested) && nested >= 0) return nested;
		return undefined;
	};

	const code = pickString('code');
	const messageStr =
		(typeof data?.message === 'string' && data.message.trim()) ||
		(typeof data?.error === 'string' && data.error.trim()) ||
		(typeof details?.message === 'string' && details.message.trim()) ||
		(typeof details?.error === 'string' && details.error.trim()) ||
		fallback;
	const httpStatus = isValidHttpStatus(status)
		? status
		: isValidHttpStatus(data?.httpStatus)
			? data.httpStatus
			: isValidHttpStatus(details?.httpStatus)
				? details.httpStatus
				: undefined;
	const errorId = pickString('errorId');
	const checkoutUrl = sanitizeSafeExternalUrl(pickString('checkoutUrl'));
	const checkoutIntentEndpoint = sanitizeSafeEndpointUrl(pickString('checkoutIntentEndpoint'));
	const plans = Array.isArray(data?.plans)
		? data.plans
		: Array.isArray(details?.plans)
			? details.plans
			: undefined;
	const requiresContact =
		typeof data?.requiresContact === 'boolean'
			? data.requiresContact
			: typeof details?.requiresContact === 'boolean'
				? details.requiresContact
				: undefined;
	const resolvedRetryAfter =
		typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
			? retryAfterSeconds
			: pickNonNegNumber('retryAfterSeconds');

	return {
		error: messageStr,
		...(code ? { code } : {}),
		...(httpStatus !== undefined ? { httpStatus } : {}),
		...(errorId ? { errorId } : {}),
		...(details ? { details } : {}),
		...(checkoutUrl ? { checkoutUrl } : {}),
		...(checkoutIntentEndpoint ? { checkoutIntentEndpoint } : {}),
		...(plans ? { plans } : {}),
		...(requiresContact !== undefined ? { requiresContact } : {}),
		...(resolvedRetryAfter !== undefined ? { retryAfterSeconds: resolvedRetryAfter } : {})
	};
}

function enrichHostingCapacityError(
	extracted: ControlPlaneErrorFields,
	status: number,
	origin: string,
	rawData?: Record<string, unknown> | null
): ControlPlaneErrorFields & { hostingRequired?: boolean; manageHostingUrl?: string } {
	const isHostingCapacity =
		status === 409 &&
		(extracted.code === 'HOSTING_REQUIRED' || /hosting places are available/i.test(extracted.error));
	if (!isHostingCapacity) {
		return extracted;
	}
	const sanitizedManageHostingUrl =
		sanitizeSameOriginUrl(extracted.details?.manageHostingUrl, origin) ??
		sanitizeSameOriginUrl(rawData?.manageHostingUrl, origin) ??
		sanitizeSameOriginUrl(extracted.manageHostingUrl, origin) ??
		`${origin}/pricing`;
	let sanitizedDetails = extracted.details;
	if (extracted.details && 'manageHostingUrl' in extracted.details) {
		const validDetailUrl = sanitizeSameOriginUrl(extracted.details.manageHostingUrl, origin);
		if (validDetailUrl) {
			sanitizedDetails = { ...extracted.details, manageHostingUrl: validDetailUrl };
		} else {
			const { manageHostingUrl: _dropped, ...restDetails } = extracted.details;
			sanitizedDetails = restDetails;
		}
	}
	return {
		...extracted,
		...(sanitizedDetails ? { details: sanitizedDetails } : {}),
		hostingRequired: true,
		manageHostingUrl: sanitizedManageHostingUrl
	};
}

const SINGLE_LABEL_DNS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function normalizeSubdomainLabel(raw: string): string | null {
	let clean = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-');
	while (clean.startsWith('-')) clean = clean.slice(1);
	while (clean.endsWith('-')) clean = clean.slice(0, -1);
	if (!clean || clean.length > 63) return null;
	if (!SINGLE_LABEL_DNS_RE.test(clean)) return null;
	return clean;
}

export function normalizeUrlForwardHost(raw: string): string | null {
	const cleaned = raw.trim().toLowerCase();
	if (cleaned === '@' || cleaned === 'www' || cleaned === '*') return cleaned;
	if (!cleaned || cleaned.length > 63) return null;
	if (!SINGLE_LABEL_DNS_RE.test(cleaned)) return null;
	return cleaned;
}

function normalizeDomainInput(raw: string): string | null {
	const trimmed = raw.trim().toLowerCase();
	let start = 0;
	let end = trimmed.length;
	while (start < end && trimmed.charCodeAt(start) === 46) start += 1;
	while (end > start && trimmed.charCodeAt(end - 1) === 46) end -= 1;
	const cleaned = trimmed.slice(start, end);
	if (!cleaned || cleaned.length > 253) return null;
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleaned)) {
		return null;
	}
	return cleaned;
}

export async function listControlPlaneFlowSessions(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	sessions?: Array<Record<string, unknown>>;
	invitedFlows?: Array<Record<string, unknown>>;
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const res = await fetchControlPlaneJson(
		`${origin}/api/flow/sessions`,
		{ method: 'GET' },
		auth,
		fetchImpl,
		7000,
		options
	);
	if (!res.ok || !res.data?.success) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `flow_sessions_http_${res.status || 'network'}`)
		};
	}
	return {
		ok: true,
		sessions: Array.isArray(res.data.sessions) ? (res.data.sessions as Array<Record<string, unknown>>) : [],
		invitedFlows: Array.isArray(res.data.invitedFlows)
			? (res.data.invitedFlows as Array<Record<string, unknown>>)
			: []
	};
}

export async function startControlPlaneFlowSession(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		slug?: string;
		buildFlowId?: string;
		domainId?: string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	session?: {
		id: string;
		buildFlowId: string;
		slug: string;
		status: string;
		currentStageId: string | null;
		currentStageType: string | null;
		programId: string | null;
		programParticipantId: string | null;
	};
	flow?: Record<string, unknown>;
	stages?: Array<{ id: string; stageType: string; stageOrder: number }>;
	agreementRequired?: boolean;
	agreement?: Record<string, unknown>;
	commerceRequired?: boolean;
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const slug = payload.slug?.trim();
	const buildFlowId = payload.buildFlowId?.trim();
	if (!slug && !buildFlowId) {
		return { ok: false, error: 'slug_or_build_flow_id_required' };
	}
	const res = await fetchControlPlaneJson(
		`${origin}/api/flow/sessions`,
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				...(slug ? { slug } : {}),
				...(buildFlowId ? { buildFlowId } : {}),
				...(payload.domainId?.trim() ? { domainId: payload.domainId.trim() } : {})
			})
		},
		auth,
		fetchImpl,
		12_000,
		options
	);
	if (!res.ok || !res.data?.success || !res.data.session || typeof res.data.session !== 'object') {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `flow_session_start_http_${res.status || 'network'}`)
		};
	}
	return {
		ok: true,
		session: res.data.session as {
			id: string;
			buildFlowId: string;
			slug: string;
			status: string;
			currentStageId: string | null;
			currentStageType: string | null;
			programId: string | null;
			programParticipantId: string | null;
		},
		...(res.data.flow && typeof res.data.flow === 'object'
			? { flow: res.data.flow as Record<string, unknown> }
			: {}),
		stages: Array.isArray(res.data.stages)
			? (res.data.stages as Array<{ id: string; stageType: string; stageOrder: number }>)
			: [],
		agreementRequired: Boolean(res.data.agreementRequired),
		...(res.data.agreement && typeof res.data.agreement === 'object'
			? { agreement: res.data.agreement as Record<string, unknown> }
			: {}),
		commerceRequired: Boolean(res.data.commerceRequired)
	};
}

export async function advanceControlPlaneFlowSession(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		sessionId: string;
		nextStageId: string;
		completingStageId?: string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	session?: { id: string; currentStageId: string | null; status: string };
	skippedStageIds?: string[];
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const sessionId = payload.sessionId.trim();
	const nextStageId = payload.nextStageId.trim();
	if (!sessionId || !nextStageId) {
		return { ok: false, error: 'session_id_and_next_stage_id_required' };
	}
	const res = await fetchControlPlaneJson(
		`${origin}/api/flow/advance`,
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				sessionId,
				nextStageId,
				...(payload.completingStageId?.trim() ? { completingStageId: payload.completingStageId.trim() } : {})
			})
		},
		auth,
		fetchImpl,
		12_000,
		options
	);
	if (!res.ok || !res.data?.success) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `flow_advance_http_${res.status || 'network'}`)
		};
	}
	return {
		ok: true,
		...(res.data.session && typeof res.data.session === 'object'
			? {
					session: res.data.session as {
						id: string;
						currentStageId: string | null;
						status: string;
					}
				}
			: {}),
		...(Array.isArray(res.data.skippedStageIds)
			? { skippedStageIds: res.data.skippedStageIds.map((id) => String(id)) }
			: {})
	};
}

export async function prepareCustomDomainSubdomain(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		parentDomainId: string;
		subdomainName: string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	subdomainId?: string;
	domainName?: string;
	parentDomainId?: string;
	parentDomainName?: string;
	alreadyExists?: boolean;
	status?: string;
	dnsEnsured?: boolean;
	message?: string;
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	if (isPreviewOrigin(origin)) {
		return { ok: false, error: 'preview_origin_credential_blocked' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const parentDomainId = payload.parentDomainId.trim();
	if (!parentDomainId) {
		return { ok: false, error: 'parent_domain_id_required' };
	}
	const cleanSub = normalizeSubdomainLabel(payload.subdomainName);
	if (!cleanSub) {
		return { ok: false, error: 'invalid_subdomain_name' };
	}
	const res = await fetchControlPlaneJson(
		`${origin}/api/subdomains/prepare`,
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				parentDomainId,
				subdomainName: cleanSub
			})
		},
		auth,
		fetchImpl,
		12_000,
		options
	);
	if (
		!res.ok ||
		!res.data ||
		res.data.success === false ||
		(!res.data.success && typeof res.data.subdomainId !== 'string')
	) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `prepare_subdomain_http_${res.status || 'network'}`)
		};
	}
	const subdomainId =
		typeof res.data.subdomainId === 'string' && res.data.subdomainId.trim()
			? res.data.subdomainId.trim()
			: typeof res.data.domainId === 'string' && res.data.domainId.trim()
				? res.data.domainId.trim()
				: undefined;
	return {
		ok: true,
		...(subdomainId ? { subdomainId } : {}),
		...(typeof res.data.domainName === 'string' ? { domainName: res.data.domainName } : {}),
		...(typeof res.data.parentDomainId === 'string' ? { parentDomainId: res.data.parentDomainId } : {}),
		...(typeof res.data.parentDomainName === 'string' ? { parentDomainName: res.data.parentDomainName } : {}),
		...(typeof res.data.alreadyExists === 'boolean' ? { alreadyExists: res.data.alreadyExists } : {}),
		...(typeof res.data.status === 'string' ? { status: res.data.status } : {}),
		...(typeof res.data.dnsEnsured === 'boolean' ? { dnsEnsured: res.data.dnsEnsured } : {}),
		...(typeof res.data.message === 'string' ? { message: res.data.message } : {})
	};
}

export async function listDomainSubdomains(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domainId: string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	domainId?: string;
	domainName?: string;
	subdomains?: Array<Record<string, unknown>>;
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	if (isPreviewOrigin(origin)) {
		return { ok: false, error: 'preview_origin_credential_blocked' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const domainId = payload.domainId.trim();
	if (!domainId) {
		return { ok: false, error: 'domain_id_required' };
	}
	const res = await fetchControlPlaneJson(
		`${origin}/api/domains/${encodeURIComponent(domainId)}/subdomains`,
		{ method: 'GET' },
		auth,
		fetchImpl,
		7000,
		options
	);
	if (!res.ok || !res.data || res.data.success === false) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `domain_subdomains_http_${res.status || 'network'}`)
		};
	}
	const rawList = Array.isArray(res.data.subdomains)
		? res.data.subdomains
		: Array.isArray(res.data.items)
			? res.data.items
			: [];
	return {
		ok: true,
		domainId: typeof res.data.domainId === 'string' ? res.data.domainId : domainId,
		...(typeof res.data.domainName === 'string' ? { domainName: res.data.domainName } : {}),
		subdomains: rawList.filter((item): item is Record<string, unknown> =>
			Boolean(item && typeof item === 'object')
		)
	};
}

export async function enableDomainWww(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domainId: string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	domainId?: string;
	domainName?: string;
	wwwDomain?: string;
	dnsEnsured?: boolean;
	hostnameEnsured?: boolean;
	alreadyEnabled?: boolean;
	forward?: Record<string, unknown>;
	message?: string;
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	if (isPreviewOrigin(origin)) {
		return { ok: false, error: 'preview_origin_credential_blocked' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const domainId = payload.domainId.trim();
	if (!domainId) {
		return { ok: false, error: 'domain_id_required' };
	}
	const res = await fetchControlPlaneJson(
		`${origin}/api/domains/${encodeURIComponent(domainId)}/enable-www`,
		{ method: 'POST' },
		auth,
		fetchImpl,
		12_000,
		options
	);
	if (!res.ok || !res.data || res.data.success === false) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `enable_www_http_${res.status || 'network'}`)
		};
	}
	return {
		ok: true,
		domainId: typeof res.data.domainId === 'string' ? res.data.domainId : domainId,
		...(typeof res.data.domainName === 'string' ? { domainName: res.data.domainName } : {}),
		...(typeof res.data.wwwDomain === 'string' ? { wwwDomain: res.data.wwwDomain } : {}),
		...(typeof res.data.dnsEnsured === 'boolean' ? { dnsEnsured: res.data.dnsEnsured } : {}),
		...(typeof res.data.hostnameEnsured === 'boolean' ? { hostnameEnsured: res.data.hostnameEnsured } : {}),
		...(typeof res.data.alreadyEnabled === 'boolean' ? { alreadyEnabled: res.data.alreadyEnabled } : {}),
		...(res.data.forward && typeof res.data.forward === 'object'
			? { forward: res.data.forward as Record<string, unknown> }
			: {}),
		...(typeof res.data.message === 'string' ? { message: res.data.message } : {})
	};
}

async function resolveOwnedParentDomainId(
	origin: string,
	auth: PluginCubiAuthContext,
	parentDomainName: string,
	fetchImpl: typeof fetch,
	guardOptions?: CubiClientRequestOptions
): Promise<{ ok: true; domainId: string } | { ok: false; error: string; code?: string }> {
	const targetName = parentDomainName.toLowerCase();
	const ownedRes = await fetchControlPlaneJson(
		`${origin}/api/flow/owned-domains`,
		{ method: 'GET' },
		auth,
		fetchImpl,
		7000,
		guardOptions
	);
	if (ownedRes.ok && ownedRes.data && ownedRes.data.success !== false) {
		const dataObj =
			ownedRes.data.data && typeof ownedRes.data.data === 'object' && !Array.isArray(ownedRes.data.data)
				? (ownedRes.data.data as Record<string, unknown>)
				: null;
		const list = Array.isArray(ownedRes.data.domains)
			? ownedRes.data.domains
			: Array.isArray(dataObj?.domains)
				? dataObj.domains
				: Array.isArray(ownedRes.data.items)
					? ownedRes.data.items
					: [];
		const matchedIds = new Set<string>();
		for (const item of list) {
			if (!item || typeof item !== 'object') continue;
			const rec = item as Record<string, unknown>;
			const name = String(rec.domainName ?? rec.domain ?? rec.name ?? '')
				.trim()
				.toLowerCase();
			const id = String(rec.domainId ?? rec.id ?? '').trim();
			if (name === targetName && id) {
				matchedIds.add(id);
			}
		}
		if (matchedIds.size > 1) {
			return {
				ok: false,
				code: 'AMBIGUOUS_PARENT_DOMAIN',
				error: `Multiple owned domain records matched parentDomainName "${parentDomainName}". Supply parentDomainId explicitly.`
			};
		}
		if (matchedIds.size === 1) {
			return { ok: true, domainId: Array.from(matchedIds)[0] };
		}
	}

	const fleet = await fetchControlPlaneFleet(origin, auth, guardOptions ?? { fetchImpl });
	const fleetIds = new Set<string>();
	for (const cubi of fleet.cubicubes) {
		const id = typeof cubi.domainId === 'string' ? cubi.domainId.trim() : '';
		if (!id) continue;
		const cubiDomain = cubi.domainName.trim().toLowerCase();
		let originHost = '';
		try {
			originHost = new URL(cubi.origin).hostname.toLowerCase();
		} catch {
			// ignore
		}
		if (cubiDomain === targetName || originHost === targetName) {
			fleetIds.add(id);
		}
	}
	if (fleetIds.size > 1) {
		return {
			ok: false,
			code: 'AMBIGUOUS_PARENT_DOMAIN',
			error: `Multiple fleet records matched parentDomainName "${parentDomainName}". Supply parentDomainId explicitly.`
		};
	}
	if (fleetIds.size === 1) {
		return { ok: true, domainId: Array.from(fleetIds)[0] };
	}
	return {
		ok: false,
		code: 'PARENT_DOMAIN_NOT_FOUND',
		error: `Owned parent domain "${parentDomainName}" was not found or has no domainId.`
	};
}

export const incrementalDeployment = z.strictObject({
	incremental: z.literal(true),
	controlPlaneUrl: z.enum([DEFAULT_CONTROL_PLANE_URL, 'https://dev.cubicube.com']),
	domainId: z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/),
	clientOperationId: z.uuidv4(),
	aiPrompt: z.string().max(4000).optional()
});

const managedSite = z.object({
	ok: z.literal(true),
	domainId: z.string(),
	domainName: z.string(),
	domainStatus: z.literal('active'),
	mode: z.literal('managed_core_cubi'),
	lineage: z.object({
		ready: z.literal(true),
		coreCubiId: z.string().trim().min(1),
		cubicubeId: z.string().trim().min(1),
		workerName: z.string().min(1),
		branchName: z.string().min(1)
	})
});
const operatorPage = z.object({
	ok: z.literal(true),
	email: z.email(),
	domains: z
		.array(
			z.object({
				domainId: z.string(),
				domainName: z.string(),
				status: z.string().nullable(),
				cubicubeId: z.string(),
				coreCubiId: z.string().nullable()
			})
		)
		.max(100),
	nextOffset: z.number().int().nonnegative().nullable()
});
const deploymentStatus = z.enum([
	'queued',
	'in_progress',
	'completed',
	'failed',
	'queue_failed',
	'partial_success'
]);
const deploymentHistory = z.object({
	items: z.array(
		z.object({
			deploymentId: z.string().min(1),
			status: deploymentStatus,
			workerName: z.string().nullable()
		})
	)
});
const deploymentAcknowledgment = z.object({
	success: z.literal(true),
	deployment_id: z
		.string()
		.regex(/^deploy-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
	cubicube_id: z.string(),
	operation_replayed: z.boolean().optional(),
	deploymentQueued: z.boolean(),
	maintenanceDeferred: z.boolean().optional()
});

// Only send a continuation for an existing, operator-owned site. The control plane
// interprets even the same core_cubi_id as a request to replace the application.
export async function deployIncrementalCubiCube(
	input: z.infer<typeof incrementalDeployment>,
	getAuth: () => PluginCubiAuthContext,
	options: CubiClientRequestOptions,
	deadline: number
) {
	const {
		controlPlaneUrl: origin,
		domainId,
		clientOperationId,
		aiPrompt
	} = incrementalDeployment.parse(input);
	const auth = { ...getAuth(), refreshToken: null, hasRefreshToken: false };
	if (!auth.token?.trim()) return { ok: false, error: 'cubicube_sign_in_required' };
	const guard = { ...options, allowCookieFallback: false };
	const fetchImpl = options.fetchImpl ?? fetch;
	// Bound pagination and leave time for a single POST within Studio's 30s action timeout.
	if (performance.now() >= deadline) return { ok: false, error: 'cubicube_preflight_timeout' };
	async function read(path: string) {
		const remaining = deadline - performance.now();
		if (remaining <= 0) return null;
		const result = await fetchControlPlaneJson(
			origin + path,
			{ method: 'GET', credentials: 'omit', cache: 'no-store' },
			auth,
			fetchImpl,
			remaining,
			guard
		);
		return result.ok ? result.data : null;
	}

	// Only the operator inventory attests ownership of both the domain and its
	// CubiCube. Workspace status alone also accepts scoped diagnostics credentials.
	let owned: z.infer<typeof operatorPage>['domains'][number] | undefined;
	let offset = 0;
	let email = auth.email?.toLowerCase();
	for (;;) {
		const page = operatorPage.safeParse(await read(`/api/v1/workspace/inventory?limit=100&offset=${offset}`));
		if (!page.success) return { ok: false, error: 'cubicube_inventory_unverified' };
		email ??= page.data.email.toLowerCase();
		if (email !== page.data.email.toLowerCase()) return { ok: false, error: 'cubicube_account_changed' };
		for (const row of page.data.domains) {
			if (row.domainId !== domainId) continue;
			if (owned) return { ok: false, error: 'cubicube_ambiguous_domain' };
			owned = row;
		}
		if (page.data.nextOffset === null) break;
		if (!page.data.domains.length || page.data.nextOffset !== offset + page.data.domains.length)
			return { ok: false, error: 'cubicube_inventory_unverified' };
		offset = page.data.nextOffset;
	}
	if (owned?.status !== 'active' || !owned.coreCubiId || !owned.cubicubeId)
		return { ok: false, error: 'cubicube_active_site_required' };
	const { domainName, cubicubeId, coreCubiId } = owned;
	// Production can rebind a misplaced dev hostname to the owner's retail domain.
	if (
		normalizeDomainInput(domainName) !== domainName ||
		(origin === DEFAULT_CONTROL_PLANE_URL && domainName.endsWith('.cubicubes.ai'))
	)
		return { ok: false, error: 'cubicube_invalid_deployment_host' };

	const [workspace, history] = await Promise.all([
		read(`/api/v1/workspace/${domainId}/status`).then((data) => managedSite.safeParse(data)),
		read(`/api/domains/${domainId}/deployments?limit=10`).then((data) => deploymentHistory.safeParse(data))
	]);
	if (
		!workspace.success ||
		workspace.data.domainId !== domainId ||
		workspace.data.domainName !== domainName ||
		workspace.data.lineage.cubicubeId !== cubicubeId ||
		workspace.data.lineage.coreCubiId !== coreCubiId
	)
		return { ok: false, error: 'cubicube_lineage_unverified' };
	if (!history.success) return { ok: false, error: 'cubicube_history_unverified' };
	const active = history.data.items.find((job) => job.status === 'queued' || job.status === 'in_progress');
	if (active)
		return { ok: false, error: 'cubicube_deployment_active', existingDeploymentId: active.deploymentId };
	const { workerName } = workspace.data.lineage;
	// History is newest first. A later failed replacement can change the selected
	// Core before completion, so an older successful deployment is insufficient.
	const latest = history.data.items.find((job) => !job.workerName?.endsWith('--preview'));
	if (workerName.endsWith('--preview') || latest?.status !== 'completed' || latest.workerName !== workerName)
		return { ok: false, error: 'cubicube_completed_deployment_required' };
	if (performance.now() >= deadline) return { ok: false, error: 'cubicube_preflight_timeout' };
	if (getAuth().token !== auth.token) return { ok: false, error: 'cubicube_account_changed' };

	const prompt = aiPrompt?.trim();
	let blocked: string | undefined;
	// Recheck after the last asynchronous origin check, just before dispatch.
	const submit: typeof fetch = (url, init) => {
		if (getAuth().token !== auth.token) blocked = 'cubicube_account_changed';
		else if (performance.now() >= deadline) blocked = 'cubicube_preflight_timeout';
		if (blocked) return Promise.reject(new Error(blocked));
		return fetchImpl(url, init);
	};
	const response = await fetchControlPlaneJson(
		`${origin}/api/cubicubes/deploy`,
		{
			method: 'POST',
			credentials: 'omit',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				client_operation_id: `ocs_incremental_${clientOperationId}`,
				domain_id: domainId,
				...(prompt ? { ai_prompt: prompt } : {})
			})
		},
		auth,
		submit,
		15_000,
		guard
	);
	if (blocked) return { ok: false, error: blocked };
	const receipt = { domainId, domainName, cubicubeId, coreCubiId, clientOperationId };
	if (!response.ok && response.status) {
		const err = enrichHostingCapacityError(
			extractControlPlaneError(
				response.data,
				`deploy_http_${response.status}`,
				response.status,
				response.retryAfterSeconds
			),
			response.status,
			origin,
			response.data
		);
		return { ...receipt, ok: false, ...err };
	}
	const ack = deploymentAcknowledgment.safeParse(response.data);
	if (!response.ok || !ack.success || ack.data.cubicube_id !== cubicubeId)
		return { ...receipt, ok: false, error: 'cubicube_deployment_unconfirmed' };
	const { deployment_id: deploymentId, deploymentQueued, maintenanceDeferred } = ack.data;
	if (ack.data.operation_replayed) {
		return {
			...receipt,
			deploymentId,
			ok: false,
			status: 'operation_replayed',
			error: 'cubicube_check_existing_deployment'
		};
	}
	if (maintenanceDeferred && !deploymentQueued)
		return {
			...receipt,
			deploymentId,
			ok: false,
			status: 'held_for_maintenance',
			error: 'cubicube_deployment_deferred'
		};
	if (!deploymentQueued || maintenanceDeferred)
		return { ...receipt, ok: false, error: 'cubicube_deployment_unconfirmed' };
	return { ...receipt, deploymentId, ok: true, status: 'queued' };
}

export async function deployFullStackCubiCube(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		subdomainName?: string;
		platformDomain?: 'cubicube.com' | 'cubicubes.ai';
		parentDomainId?: string;
		parentDomainName?: string;
		domainId?: string;
		domainName?: string;
		coreCubiId?: string;
		templateSlug?: string;
		buildFlowSessionId?: string;
		flowSlug?: string;
		replaceConfirmed?: boolean;
		aiPrompt?: string;
		addonCubeIds?: string[];
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	deploymentId?: string;
	domainName?: string;
	buildFlowSessionId?: string;
	resumeUrl?: string;
	status?: string;
	message?: string;
	error?: string;
	code?: string;
	httpStatus?: number;
	errorId?: string;
	details?: Record<string, unknown>;
	hostingRequired?: boolean;
	manageHostingUrl?: string;
	checkoutUrl?: string;
	checkoutIntentEndpoint?: string;
	plans?: unknown[];
	retryAfterSeconds?: number;
	agreement?: Record<string, unknown>;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const jsonHeaders = { 'content-type': 'application/json' };
	const buildFlowResumeUrl = (sessionId?: string): string | undefined => {
		const slug = payload.flowSlug?.trim();
		if (!slug || !sessionId) return undefined;
		return `${origin}/start/${encodeURIComponent(slug)}?session=${encodeURIComponent(sessionId)}`;
	};

	let resolvedCoreCubiId = payload.coreCubiId?.trim() || '';
	let domainId = payload.domainId?.trim() || undefined;
	let domainName = payload.domainName?.trim() || undefined;
	let buildFlowSessionId = payload.buildFlowSessionId?.trim() || undefined;

	let parentDomainId = payload.parentDomainId?.trim() || undefined;
	const rawParentDomainName = payload.parentDomainName?.trim() || undefined;
	let parentDomainName: string | undefined;
	if (rawParentDomainName) {
		const norm = normalizeDomainInput(rawParentDomainName);
		if (!norm) {
			return { ok: false, error: 'invalid_parent_domain_name' };
		}
		parentDomainName = norm;
	}

	let preparedPlatformSubdomain = false;
	let preflightFlowRes: Awaited<ReturnType<typeof startControlPlaneFlowSession>> | null = null;
	if (!buildFlowSessionId && payload.flowSlug?.trim() && payload.subdomainName?.trim() && !domainId) {
		preflightFlowRes = await startControlPlaneFlowSession(
			origin,
			auth,
			{ slug: payload.flowSlug.trim() },
			options
		);
		if (!preflightFlowRes.ok || !preflightFlowRes.session) {
			return {
				ok: false,
				error: preflightFlowRes.error || 'flow_session_start_failed',
				...(preflightFlowRes.code ? { code: preflightFlowRes.code } : {})
			};
		}
		if (preflightFlowRes.agreementRequired) {
			return {
				ok: false,
				code: 'AGREEMENT_REQUIRED',
				error: 'Build Flow user agreement acceptance is required before deployment.',
				buildFlowSessionId: preflightFlowRes.session.id,
				...(preflightFlowRes.agreement ? { agreement: preflightFlowRes.agreement } : {})
			};
		}
		if (preflightFlowRes.commerceRequired) {
			const resumeUrl = buildFlowResumeUrl(preflightFlowRes.session.id);
			return {
				ok: false,
				code: 'COMMERCE_REQUIRED',
				error: 'Build Flow checkout or plan selection is required before deployment.',
				buildFlowSessionId: preflightFlowRes.session.id,
				...(resumeUrl ? { resumeUrl } : {})
			};
		}
	}

	if (payload.subdomainName?.trim() && !domainId) {
		const cleanSub = normalizeSubdomainLabel(payload.subdomainName);
		if (!cleanSub) {
			return { ok: false, error: 'invalid_subdomain_name' };
		}
		if (parentDomainId || parentDomainName) {
			if (!parentDomainId && parentDomainName) {
				const resolvedParent = await resolveOwnedParentDomainId(
					origin,
					auth,
					parentDomainName,
					fetchImpl,
					options
				);
				if (!resolvedParent.ok) {
					return {
						ok: false,
						error: resolvedParent.error,
						...(resolvedParent.code ? { code: resolvedParent.code } : {})
					};
				}
				parentDomainId = resolvedParent.domainId;
			}
			const prepResult = await prepareCustomDomainSubdomain(
				origin,
				auth,
				{
					parentDomainId: parentDomainId!,
					subdomainName: cleanSub
				},
				options
			);
			if (!prepResult.ok) {
				return {
					ok: false,
					error: prepResult.error || 'prepare_subdomain_failed',
					...(prepResult.code ? { code: prepResult.code } : {})
				};
			}
			domainId = prepResult.subdomainId;
			const fallbackParent = parentDomainName || prepResult.parentDomainName;
			domainName = prepResult.domainName || (fallbackParent ? `${cleanSub}.${fallbackParent}` : domainName);
			preparedPlatformSubdomain = true;
		} else {
			const prepRes = await fetchControlPlaneJson(
				`${origin}/api/subdomains/prepare-platform`,
				{
					method: 'POST',
					headers: jsonHeaders,
					body: JSON.stringify({
						subdomainName: cleanSub,
						platformDomain: payload.platformDomain ?? 'cubicube.com'
					})
				},
				auth,
				fetchImpl,
				12_000,
				options
			);
			if (!prepRes.ok || !prepRes.data?.success) {
				return {
					ok: false,
					...extractControlPlaneError(prepRes.data, `prepare_subdomain_http_${prepRes.status || 'network'}`)
				};
			}
			domainId = typeof prepRes.data.subdomainId === 'string' ? prepRes.data.subdomainId : undefined;
			domainName =
				typeof prepRes.data.domainName === 'string'
					? prepRes.data.domainName
					: `${cleanSub}.${payload.platformDomain ?? 'cubicube.com'}`;
			preparedPlatformSubdomain = true;
		}
	}

	if (!domainId && domainName && !payload.subdomainName?.trim() && payload.flowSlug?.trim()) {
		const resolvedOwned = await resolveOwnedParentDomainId(origin, auth, domainName, fetchImpl, options);
		if (resolvedOwned.ok) {
			domainId = resolvedOwned.domainId;
		}
	}

	if (!buildFlowSessionId && payload.flowSlug?.trim()) {
		const startRes =
			!domainId && preflightFlowRes
				? preflightFlowRes
				: await startControlPlaneFlowSession(
						origin,
						auth,
						{
							slug: payload.flowSlug.trim(),
							...(domainId ? { domainId } : {})
						},
						options
					);
		if (!startRes.ok || !startRes.session) {
			return {
				ok: false,
				error: startRes.error || 'flow_session_start_failed',
				...(startRes.code ? { code: startRes.code } : {})
			};
		}
		buildFlowSessionId = startRes.session.id;
		if (startRes.agreementRequired) {
			return {
				ok: false,
				code: 'AGREEMENT_REQUIRED',
				error: 'Build Flow user agreement acceptance is required before deployment.',
				buildFlowSessionId,
				...(startRes.agreement ? { agreement: startRes.agreement } : {})
			};
		}
		if (startRes.commerceRequired) {
			const resumeUrl = buildFlowResumeUrl(buildFlowSessionId);
			return {
				ok: false,
				code: 'COMMERCE_REQUIRED',
				error: 'Build Flow checkout or plan selection is required before deployment.',
				buildFlowSessionId,
				...(resumeUrl ? { resumeUrl } : {})
			};
		}

		const orderedStages = [...(startRes.stages ?? [])].sort((a, b) => a.stageOrder - b.stageOrder);
		let currentStageId = startRes.session.currentStageId;
		let currentStageType = startRes.session.currentStageType;
		const blockedStageTypes = new Set(['agreement', 'plan_selection', 'checkout']);
		const trimmedPrompt = payload.aiPrompt?.trim() || '';
		let promptSavedToSession = false;

		for (let step = 0; step < orderedStages.length; step++) {
			if (currentStageType === 'building') break;
			if (currentStageType && blockedStageTypes.has(currentStageType)) {
				const isAgreement = currentStageType === 'agreement';
				const resumeUrl = !isAgreement ? buildFlowResumeUrl(buildFlowSessionId) : undefined;
				return {
					ok: false,
					code: isAgreement ? 'AGREEMENT_REQUIRED' : 'COMMERCE_REQUIRED',
					error: `Build Flow requires interactive completion of stage "${currentStageType}" before deployment.`,
					buildFlowSessionId,
					...(resumeUrl ? { resumeUrl } : {})
				};
			}
			if (!currentStageId) {
				return {
					ok: false,
					code: 'FLOW_STAGE_BLOCKED',
					error: 'Build Flow session has no active stage.',
					buildFlowSessionId
				};
			}
			if (
				trimmedPrompt &&
				!promptSavedToSession &&
				(currentStageType === 'ai_prompt' || currentStageType === 'ai_prompt_partner')
			) {
				const saveRes = await fetchControlPlaneJson(
					`${origin}/api/flow/session-data`,
					{
						method: 'POST',
						headers: jsonHeaders,
						body: JSON.stringify({
							sessionId: buildFlowSessionId,
							stageId: currentStageId,
							data: { aiPrompt: trimmedPrompt }
						})
					},
					auth,
					fetchImpl,
					12_000,
					options
				);
				if (!saveRes.ok || !saveRes.data?.success) {
					return {
						ok: false,
						...extractControlPlaneError(
							saveRes.data,
							`flow_save_prompt_http_${saveRes.status || 'network'}`,
							saveRes.status,
							saveRes.retryAfterSeconds
						),
						buildFlowSessionId
					};
				}
				promptSavedToSession = true;
			}
			const currentIdx = orderedStages.findIndex((s) => s.id === currentStageId);
			if (currentIdx < 0 || currentIdx + 1 >= orderedStages.length) {
				return {
					ok: false,
					code: 'FLOW_STAGE_BLOCKED',
					error: 'Build Flow session could not reach deployment stage.',
					buildFlowSessionId
				};
			}
			const nextStage = orderedStages[currentIdx + 1];
			if (blockedStageTypes.has(nextStage.stageType)) {
				const isAgreement = nextStage.stageType === 'agreement';
				const resumeUrl = !isAgreement ? buildFlowResumeUrl(buildFlowSessionId) : undefined;
				return {
					ok: false,
					code: isAgreement ? 'AGREEMENT_REQUIRED' : 'COMMERCE_REQUIRED',
					error: `Build Flow requires interactive completion of stage "${nextStage.stageType}" before deployment.`,
					buildFlowSessionId,
					...(resumeUrl ? { resumeUrl } : {})
				};
			}
			const advRes = await advanceControlPlaneFlowSession(
				origin,
				auth,
				{
					sessionId: buildFlowSessionId,
					nextStageId: nextStage.id,
					completingStageId: currentStageId
				},
				options
			);
			if (!advRes.ok || !advRes.session?.currentStageId) {
				return {
					ok: false,
					error: advRes.error || 'flow_advance_failed',
					...(advRes.code ? { code: advRes.code } : {}),
					buildFlowSessionId
				};
			}
			if (advRes.session.currentStageId === currentStageId) {
				return {
					ok: false,
					code: 'FLOW_ADVANCE_STALLED',
					error: `Build Flow session stalled on stage "${currentStageType ?? currentStageId}".`,
					buildFlowSessionId
				};
			}
			currentStageId = advRes.session.currentStageId;
			currentStageType = orderedStages.find((s) => s.id === currentStageId)?.stageType ?? null;
			if (currentStageType && blockedStageTypes.has(currentStageType)) {
				const isAgreement = currentStageType === 'agreement';
				const resumeUrl = !isAgreement ? buildFlowResumeUrl(buildFlowSessionId) : undefined;
				return {
					ok: false,
					code: isAgreement ? 'AGREEMENT_REQUIRED' : 'COMMERCE_REQUIRED',
					error: `Build Flow paused on interactive stage "${currentStageType}".`,
					buildFlowSessionId,
					...(resumeUrl ? { resumeUrl } : {})
				};
			}
		}

		if (trimmedPrompt && !promptSavedToSession) {
			return {
				ok: false,
				code: 'AI_PROMPT_NOT_SUPPORTED_IN_FLOW',
				error:
					'aiPrompt cannot be applied automatically because this Build Flow did not traverse an AI prompt stage.',
				buildFlowSessionId
			};
		}

		if (currentStageType !== 'building') {
			return {
				ok: false,
				code: 'FLOW_NOT_READY',
				error: `Build Flow session stopped on stage "${currentStageType ?? 'unknown'}" before building.`,
				buildFlowSessionId
			};
		}
	}

	const requestedSlug = payload.templateSlug?.trim().toLowerCase() || '';
	if (!resolvedCoreCubiId && requestedSlug) {
		const templatesRes = await fetchControlPlaneTemplates(origin, {
			...options,
			auth,
			...(buildFlowSessionId ? { buildFlowSessionId } : {})
		});
		if (!templatesRes.ok) {
			return {
				ok: false,
				error: templatesRes.error || 'template_catalog_unavailable'
			};
		}
		const match = templatesRes.templates.find((tpl) => tpl.slug.trim().toLowerCase() === requestedSlug);
		if (!match) {
			return { ok: false, error: `unknown_template_slug:${requestedSlug}` };
		}
		resolvedCoreCubiId = match.id;
	}
	if (!resolvedCoreCubiId) {
		return { ok: false, error: 'core_cubi_id_or_template_slug_required' };
	}

	const deployRes = await fetchControlPlaneJson(
		`${origin}/api/cubicubes/deploy`,
		{
			method: 'POST',
			headers: jsonHeaders,
			body: JSON.stringify({
				client_operation_id: `ocs_deploy_${randomUUID()}`,
				...(domainId ? { domain_id: domainId } : {}),
				...(domainName ? { domain_name: domainName } : {}),
				...(!preparedPlatformSubdomain && payload.subdomainName?.trim()
					? { subdomain_name: payload.subdomainName.trim() }
					: {}),
				base_type: 'curated',
				core_cubi_id: resolvedCoreCubiId,
				...(buildFlowSessionId ? { build_flow_session_id: buildFlowSessionId } : {}),
				...(payload.replaceConfirmed === true ? { replace_confirmed: true } : {}),
				...(payload.aiPrompt?.trim() ? { ai_prompt: payload.aiPrompt.trim() } : {}),
				...(payload.addonCubeIds?.length ? { addon_cube_ids: payload.addonCubeIds } : {})
			})
		},
		auth,
		fetchImpl,
		15_000,
		options
	);

	if (!deployRes.ok || !deployRes.data?.success) {
		const err = enrichHostingCapacityError(
			extractControlPlaneError(
				deployRes.data,
				`deploy_http_${deployRes.status || 'network'}`,
				deployRes.status,
				deployRes.retryAfterSeconds
			),
			deployRes.status,
			origin,
			deployRes.data
		);
		return {
			ok: false,
			...err,
			...(buildFlowSessionId ? { buildFlowSessionId } : {})
		};
	}

	const rawDomainStatus = deployRes.data.domainStatus;
	const normalizedStatus =
		typeof rawDomainStatus === 'string' && rawDomainStatus.trim()
			? rawDomainStatus.trim()
			: rawDomainStatus &&
					typeof rawDomainStatus === 'object' &&
					typeof (rawDomainStatus as Record<string, unknown>).status === 'string' &&
					String((rawDomainStatus as Record<string, unknown>).status).trim()
				? String((rawDomainStatus as Record<string, unknown>).status).trim()
				: typeof deployRes.data.status === 'string' && deployRes.data.status.trim()
					? deployRes.data.status.trim()
					: 'queued';

	return {
		ok: true,
		deploymentId: String(deployRes.data.deployment_id ?? ''),
		domainName,
		...(buildFlowSessionId ? { buildFlowSessionId } : {}),
		status: normalizedStatus,
		message:
			typeof deployRes.data.message === 'string'
				? deployRes.data.message
				: 'Full-stack CubiCube deployment queued.'
	};
}

function flattenDomainCheckItem(
	raw: Record<string, unknown>,
	requestedDomain: string
): Record<string, unknown> {
	const domainName =
		(typeof raw.domainName === 'string' && raw.domainName.trim()) ||
		(typeof raw.domain === 'string' && raw.domain.trim()) ||
		requestedDomain;
	const domain =
		(typeof raw.domain === 'string' && raw.domain.trim()) ||
		(typeof raw.domainName === 'string' && raw.domainName.trim()) ||
		requestedDomain;
	const available = Boolean(raw.purchasable ?? raw.available);
	const purchasable = typeof raw.purchasable === 'boolean' ? raw.purchasable : available;
	return {
		...raw,
		domain,
		domainName,
		available,
		purchasable,
		...(raw.purchasePrice !== undefined ? { purchasePrice: raw.purchasePrice } : {}),
		...(raw.isPremium !== undefined ? { isPremium: Boolean(raw.isPremium) } : {}),
		...(raw.promoEligible !== undefined ? { promoEligible: Boolean(raw.promoEligible) } : {}),
		...(raw.purchaseType !== undefined ? { purchaseType: raw.purchaseType } : {}),
		...(raw.reason !== undefined ? { reason: raw.reason } : {}),
		...(raw.message !== undefined ? { message: raw.message } : {}),
		...(raw.minRegistrationYears !== undefined ? { minRegistrationYears: raw.minRegistrationYears } : {})
	};
}

const DOMAIN_SEARCH_MAX_CONCURRENCY = 4;
const DOMAIN_SEARCH_FATAL_STATUSES = new Set([401, 403, 429, 503]);

export async function searchControlPlaneDomains(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domains?: string[];
		query?: string;
		includeSuggestions?: boolean;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	results: Array<Record<string, unknown>>;
	suggestions?: Array<Record<string, unknown>>;
	partialErrors?: Array<{ domain: string } & ControlPlaneErrorFields>;
	error?: string;
	code?: string;
	httpStatus?: number;
	errorId?: string;
	details?: Record<string, unknown>;
	retryAfterSeconds?: number;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	const jsonHeaders = { 'content-type': 'application/json' };

	const rawDomains = Array.isArray(payload.domains) ? payload.domains : [];
	const normalizedDomains: string[] = [];
	for (const d of rawDomains) {
		const norm = normalizeDomainInput(d);
		if (!norm) {
			return { ok: false, results: [], error: `invalid_domain_format:${d}` };
		}
		if (!normalizedDomains.includes(norm)) {
			normalizedDomains.push(norm);
		}
	}

	const query = payload.query?.trim().toLowerCase() || '';
	if (normalizedDomains.length === 0 && !query) {
		return { ok: false, results: [], error: 'domains_or_query_required' };
	}

	if (!auth.token?.trim() && auth.refreshToken) {
		await ensureLiveCubiAuth(origin, auth, fetchImpl, 12_000, options);
	}

	const callJson = (url: string, body: Record<string, unknown>) => {
		const init = {
			method: 'POST',
			headers: jsonHeaders,
			body: JSON.stringify(body)
		};
		return auth.token?.trim()
			? fetchControlPlaneJson(url, init, auth, fetchImpl, 12_000, options)
			: fetchJsonSafe(url, init, fetchImpl, 12_000, options);
	};

	const slotResults: Array<Array<Record<string, unknown>> | null> = new Array(normalizedDomains.length).fill(
		null
	);
	const slotFailed: boolean[] = new Array(normalizedDomains.length).fill(false);
	const slotPartialErrors: Array<({ domain: string } & ControlPlaneErrorFields) | null> = new Array(
		normalizedDomains.length
	).fill(null);
	const searchErrors: {
		fatal: ControlPlaneErrorFields | null;
		suggest: ControlPlaneErrorFields | null;
	} = { fatal: null, suggest: null };
	let nextIndex = 0;

	const workerCount = Math.min(DOMAIN_SEARCH_MAX_CONCURRENCY, normalizedDomains.length);
	const runWorker = async (): Promise<void> => {
		while (true) {
			if (searchErrors.fatal) return;
			const idx = nextIndex++;
			if (idx >= normalizedDomains.length) return;
			const domain = normalizedDomains[idx];
			const res = await callJson(`${origin}/api/domains/check`, { domain });
			if (!res.ok || !res.data) {
				const extracted = extractControlPlaneError(
					res.data,
					`domain_check_http_${res.status || 'network'}`,
					res.status,
					res.retryAfterSeconds
				);
				if (DOMAIN_SEARCH_FATAL_STATUSES.has(res.status)) {
					if (!searchErrors.fatal) searchErrors.fatal = extracted;
					return;
				}
				slotFailed[idx] = true;
				slotPartialErrors[idx] = { domain, ...extracted };
				slotResults[idx] = [
					{
						domain,
						domainName: domain,
						available: false,
						purchasable: false,
						error: extracted.error,
						...(extracted.code ? { code: extracted.code } : {}),
						...(extracted.httpStatus !== undefined ? { httpStatus: extracted.httpStatus } : {})
					}
				];
				continue;
			}
			if (Array.isArray(res.data.results)) {
				const items: Array<Record<string, unknown>> = [];
				for (const entry of res.data.results) {
					if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
						items.push(flattenDomainCheckItem(entry as Record<string, unknown>, domain));
					}
				}
				slotResults[idx] = items;
			} else {
				slotResults[idx] = [flattenDomainCheckItem(res.data, domain)];
			}
		}
	};

	const shouldSuggest = Boolean(payload.includeSuggestions || (query && normalizedDomains.length === 0));
	let suggestions: Array<Record<string, unknown>> | undefined;
	const suggestTask = shouldSuggest
		? (async () => {
				const suggestInput = query || normalizedDomains[0];
				const suggestRes = await callJson(`${origin}/api/domains/suggest`, { domain: suggestInput });
				if (!suggestRes.ok || !suggestRes.data) {
					const extracted = extractControlPlaneError(
						suggestRes.data,
						`domain_suggest_http_${suggestRes.status || 'network'}`,
						suggestRes.status,
						suggestRes.retryAfterSeconds
					);
					if (DOMAIN_SEARCH_FATAL_STATUSES.has(suggestRes.status)) {
						if (!searchErrors.fatal) searchErrors.fatal = extracted;
					} else {
						searchErrors.suggest = extracted;
					}
					return;
				}
				suggestions = Array.isArray(suggestRes.data.suggestions)
					? (suggestRes.data.suggestions as Array<Record<string, unknown>>)
					: [];
			})()
		: Promise.resolve();

	await Promise.all([...Array.from({ length: workerCount }, () => runWorker()), suggestTask]);

	const results: Array<Record<string, unknown>> = [];
	const partialErrors: Array<{ domain: string } & ControlPlaneErrorFields> = [];
	let failedCount = 0;
	for (let i = 0; i < normalizedDomains.length; i++) {
		const items = slotResults[i];
		if (items) results.push(...items);
		if (slotFailed[i]) {
			failedCount += 1;
			if (slotPartialErrors[i]) {
				partialErrors.push(slotPartialErrors[i]!);
			}
		}
	}

	if (searchErrors.fatal) {
		return {
			ok: false,
			results,
			...(partialErrors.length > 0 ? { partialErrors } : {}),
			...searchErrors.fatal
		};
	}

	if (normalizedDomains.length > 0 && failedCount === normalizedDomains.length) {
		const firstErr = partialErrors[0];
		return {
			ok: false,
			results: normalizedDomains.length === 1 ? [] : results,
			...(partialErrors.length > 0 ? { partialErrors } : {}),
			error: firstErr?.error ?? 'domain_check_failed',
			...(firstErr?.code ? { code: firstErr.code } : {}),
			...(firstErr?.httpStatus !== undefined ? { httpStatus: firstErr.httpStatus } : {}),
			...(firstErr?.errorId ? { errorId: firstErr.errorId } : {}),
			...(firstErr?.details ? { details: firstErr.details } : {}),
			...(firstErr?.retryAfterSeconds !== undefined ? { retryAfterSeconds: firstErr.retryAfterSeconds } : {})
		};
	}

	if (searchErrors.suggest) {
		return {
			ok: false,
			results,
			...(partialErrors.length > 0 ? { partialErrors } : {}),
			...searchErrors.suggest
		};
	}

	return {
		ok: true,
		results,
		...(suggestions ? { suggestions } : {}),
		...(partialErrors.length > 0 ? { partialErrors } : {})
	};
}

export type BillingPortalFlow = 'payment_method_update' | 'subscription_cancel';

export interface OpenBillingPortalArgs {
	flow?: BillingPortalFlow;
	returnUrl?: string;
	clientOperationId?: string;
}

export interface OpenBillingPortalResult {
	ok: boolean;
	url?: string;
	flow?: BillingPortalFlow;
	returnUrl?: string;
	expiresAt?: string;
	message?: string;
	error?: string;
	code?: string;
	httpStatus?: number;
	errorId?: string;
	details?: Record<string, unknown>;
	checkoutUrl?: string;
	checkoutIntentEndpoint?: string;
	plans?: unknown[];
	retryAfterSeconds?: number;
}

const ALLOWED_BILLING_PORTAL_FLOWS = new Set<BillingPortalFlow>([
	'payment_method_update',
	'subscription_cancel'
]);

export async function openControlPlaneBillingPortal(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	args: OpenBillingPortalArgs = {},
	options?: CubiClientRequestOptions
): Promise<OpenBillingPortalResult> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);

	let validatedFlow: BillingPortalFlow | undefined;
	if (args.flow !== undefined) {
		if (!ALLOWED_BILLING_PORTAL_FLOWS.has(args.flow)) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'Invalid billing portal flow.'
			};
		}
		validatedFlow = args.flow;
	}

	let validatedReturnUrl: string | undefined;
	if (args.returnUrl !== undefined) {
		if (typeof args.returnUrl !== 'string' || ASCII_CONTROL_CHARS_RE.test(args.returnUrl)) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'Invalid returnUrl format.'
			};
		}
		const trimmedReturn = args.returnUrl.trim();
		if (!trimmedReturn) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'Invalid returnUrl format.'
			};
		}
		const sanitizedReturn = sanitizeSameOriginUrl(trimmedReturn, origin);
		if (!sanitizedReturn) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: `returnUrl must be a valid same-origin URL matching controlPlaneUrl origin (${origin}).`
			};
		}
		validatedReturnUrl = sanitizedReturn;
	}

	let validatedClientOperationId: string | undefined;
	if (args.clientOperationId !== undefined) {
		if (typeof args.clientOperationId !== 'string' || ASCII_CONTROL_CHARS_RE.test(args.clientOperationId)) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'clientOperationId must be 8 to 120 characters without control characters.'
			};
		}
		const trimmedOpId = args.clientOperationId.trim();
		if (trimmedOpId.length < 8 || trimmedOpId.length > 120) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'clientOperationId must be 8 to 120 characters without control characters.'
			};
		}
		validatedClientOperationId = trimmedOpId;
	}

	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}

	const res = await fetchControlPlaneJson(
		`${origin}/api/billing/portal-session`,
		{
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'X-CubiCube-Client': 'open-creator-studio-mcp'
			},
			body: JSON.stringify({
				...(validatedFlow ? { flow: validatedFlow } : {}),
				...(validatedReturnUrl ? { returnUrl: validatedReturnUrl } : {}),
				...(validatedClientOperationId ? { clientOperationId: validatedClientOperationId } : {})
			})
		},
		auth,
		fetchImpl,
		15_000,
		options
	);

	if (!res.ok || !res.data || res.data.success === false || res.data.ok === false) {
		return {
			ok: false,
			...extractControlPlaneError(
				res.data,
				`billing_portal_http_${res.status || 'network'}`,
				res.status,
				res.retryAfterSeconds
			)
		};
	}

	const rawUrl = 'url' in res.data ? res.data.url : res.data.portalUrl;
	const portalUrl = sanitizeSafeBillingPortalUrl(rawUrl);
	if (!portalUrl) {
		return {
			ok: false,
			error: 'Invalid Stripe Billing Portal URL returned by control plane',
			code: 'UNSAFE_PORTAL_URL'
		};
	}

	const resolvedFlow =
		res.data.flow === 'payment_method_update' || res.data.flow === 'subscription_cancel'
			? res.data.flow
			: validatedFlow;
	const resolvedReturnUrl = sanitizeSameOriginUrl(res.data.returnUrl, origin) ?? validatedReturnUrl;

	return {
		ok: true,
		url: portalUrl,
		...(resolvedFlow ? { flow: resolvedFlow } : {}),
		...(resolvedReturnUrl ? { returnUrl: resolvedReturnUrl } : {}),
		...(typeof res.data.expiresAt === 'string' && res.data.expiresAt.trim()
			? { expiresAt: res.data.expiresAt.trim() }
			: {}),
		message:
			typeof res.data.message === 'string' && res.data.message.trim()
				? res.data.message.trim()
				: 'Stripe Billing Portal session created. Present url directly to the operator to manage saved cards, invoices, tax IDs, or subscription cancellation.'
	};
}

export async function purchaseControlPlaneDomain(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domain: string;
		mode?: 'preview' | 'checkout';
		promoCode?: string;
		useCredits?: boolean;
		returnUrl?: string;
		flowSessionId?: string;
		autoRegisterIfCoveredByCredits?: boolean;
		contact?: DomainContactInput;
		// Supplied only by the individual Co-Drive decision, excluded from tool input.
		renewalConsent?: { accepted: true; version: string; domain: string; years: number; locale: 'en' };
		useSavedCard?: boolean;
		expectedAmountCents?: number;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	status?:
		| 'preview'
		| 'checkout_required'
		| 'registered'
		| 'ready_to_register'
		| 'saved_card_charged'
		| (string & {});
	domain?: string;
	orderId?: string;
	sessionId?: string;
	paymentIntentId?: string;
	domainId?: string | null;
	registrarOrderId?: string | null;
	checkoutUrl?: string;
	savedCardCharged?: boolean;
	savedCardFallback?: boolean;
	savedCardFallbackReason?: string;
	amount?: number;
	creditApplied?: number;
	creditsCoverFull?: boolean;
	allowanceApplied?: boolean | number;
	domainAllowanceBalance?: number;
	promoApplied?: unknown;
	preview?: Record<string, unknown>;
	pricing?: unknown;
	setupStatus?: string;
	message?: string;
	requiresContact?: boolean;
	requiredContactFields?: readonly string[];
	error?: string;
	code?: string;
	httpStatus?: number;
	errorId?: string;
	details?: Record<string, unknown>;
	checkoutIntentEndpoint?: string;
	plans?: unknown[];
	retryAfterSeconds?: number;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const domain = normalizeDomainInput(payload.domain);
	if (!domain) {
		return { ok: false, error: 'invalid_domain_format' };
	}
	const jsonHeaders = { 'content-type': 'application/json' };
	const promoCode = payload.promoCode?.trim() || undefined;

	let validatedContact: z.infer<typeof domainContactSchema> | undefined;
	if (payload.contact !== undefined) {
		const parsedContact = domainContactSchema.safeParse(payload.contact);
		if (!parsedContact.success) {
			const issueSummary = parsedContact.error.issues
				.map((issue) => `${issue.path.join('.') || 'contact'}: ${issue.message}`)
				.join('; ');
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: `Invalid domain contact: ${issueSummary}`,
				details: { issues: parsedContact.error.issues }
			};
		}
		validatedContact = parsedContact.data;
	}

	let validatedReturnUrl: string | undefined;
	if (payload.returnUrl?.trim()) {
		const trimmedReturnUrl = payload.returnUrl.trim();
		if (ASCII_CONTROL_CHARS_RE.test(trimmedReturnUrl)) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'Invalid returnUrl format.'
			};
		}
		try {
			const parsedReturn = new URL(trimmedReturnUrl);
			if (
				(parsedReturn.protocol !== 'https:' && parsedReturn.protocol !== 'http:') ||
				parsedReturn.username ||
				parsedReturn.password
			) {
				return {
					ok: false,
					code: 'VALIDATION_ERROR',
					httpStatus: 400,
					error: 'returnUrl must use http(s) without embedded credentials.'
				};
			}
			if (parsedReturn.origin !== origin) {
				return {
					ok: false,
					code: 'VALIDATION_ERROR',
					httpStatus: 400,
					error: `returnUrl origin (${parsedReturn.origin}) must match controlPlaneUrl origin (${origin}).`
				};
			}
			validatedReturnUrl = parsedReturn.toString();
		} catch {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'Invalid returnUrl format.'
			};
		}
	}

	let validatedExpectedAmountCents: number | undefined;
	if (payload.expectedAmountCents !== undefined) {
		if (
			typeof payload.expectedAmountCents !== 'number' ||
			!Number.isFinite(payload.expectedAmountCents) ||
			!Number.isInteger(payload.expectedAmountCents) ||
			payload.expectedAmountCents <= 0
		) {
			return {
				ok: false,
				code: 'VALIDATION_ERROR',
				httpStatus: 400,
				error: 'expectedAmountCents must be a finite positive integer.'
			};
		}
		validatedExpectedAmountCents = payload.expectedAmountCents;
	}

	if (payload.mode === 'preview') {
		const res = await fetchControlPlaneJson(
			`${origin}/api/domains/checkout/preview`,
			{
				method: 'POST',
				headers: jsonHeaders,
				body: JSON.stringify({
					domain,
					...(promoCode ? { promoCode } : {}),
					...(payload.useCredits !== undefined ? { useCredits: payload.useCredits } : {})
				})
			},
			auth,
			fetchImpl,
			12_000,
			options
		);
		if (!res.ok || !res.data) {
			return {
				ok: false,
				...extractControlPlaneError(
					res.data,
					`domain_preview_http_${res.status || 'network'}`,
					res.status,
					res.retryAfterSeconds
				)
			};
		}
		const requiresContact =
			typeof res.data.requiresContact === 'boolean' ? res.data.requiresContact : undefined;
		const requiredContactFields = Array.isArray(res.data.requiredContactFields)
			? res.data.requiredContactFields.filter(
					(field): field is string => typeof field === 'string' && field.trim().length > 0
				)
			: requiresContact === true
				? [...REQUIRED_DOMAIN_CONTACT_FIELDS]
				: undefined;
		return {
			ok: true,
			status: 'preview',
			domain,
			preview: res.data,
			...(requiresContact !== undefined ? { requiresContact } : {}),
			...(requiredContactFields !== undefined ? { requiredContactFields } : {})
		};
	}

	const isSavedCardCheckout = (payload.mode ?? 'checkout') === 'checkout' && payload.useSavedCard === true;

	const checkoutRes = await fetchControlPlaneJson(
		`${origin}/api/domains/checkout`,
		{
			method: 'POST',
			headers: {
				...jsonHeaders,
				'X-CubiCube-Client': 'open-creator-studio-mcp'
			},
			body: JSON.stringify({
				domain,
				...(promoCode ? { promoCode } : {}),
				...(payload.useCredits !== undefined ? { useCredits: payload.useCredits } : {}),
				...(validatedReturnUrl ? { returnUrl: validatedReturnUrl } : {}),
				...(payload.flowSessionId?.trim() ? { flowSessionId: payload.flowSessionId.trim() } : {}),
				...(validatedContact ? { contact: validatedContact } : {}),
				...(payload.renewalConsent ? { renewalConsent: payload.renewalConsent } : {}),
				...(isSavedCardCheckout
					? {
							useSavedCard: true,
							savedCardApproved: true,
							...(validatedExpectedAmountCents !== undefined
								? { expectedAmountCents: validatedExpectedAmountCents }
								: {})
						}
					: {})
			})
		},
		auth,
		fetchImpl,
		15_000,
		options
	);
	if (!checkoutRes.ok || !checkoutRes.data) {
		const extracted = extractControlPlaneError(
			checkoutRes.data,
			`domain_checkout_http_${checkoutRes.status || 'network'}`,
			checkoutRes.status,
			checkoutRes.retryAfterSeconds
		);
		const topMissingFields = Array.isArray(checkoutRes.data?.missingFields)
			? checkoutRes.data.missingFields.filter(
					(field): field is string => typeof field === 'string' && field.trim().length > 0
				)
			: undefined;
		const hasExistingMissingFields =
			Array.isArray(extracted.details?.missingFields) && extracted.details.missingFields.length > 0;
		const mergedDetails =
			topMissingFields && topMissingFields.length > 0 && !hasExistingMissingFields
				? { ...(extracted.details ?? {}), missingFields: topMissingFields }
				: extracted.details;
		const needsContact =
			checkoutRes.status === 400 &&
			(extracted.requiresContact === true ||
				extracted.code === 'CONTACT_REQUIRED' ||
				/contact information is required/i.test(extracted.error));
		return {
			ok: false,
			...extracted,
			...(mergedDetails ? { details: mergedDetails } : {}),
			...(needsContact
				? {
						code: extracted.code ?? 'CONTACT_REQUIRED',
						requiresContact: true,
						requiredContactFields: [...REQUIRED_DOMAIN_CONTACT_FIELDS]
					}
				: {})
		};
	}

	const orderId =
		typeof checkoutRes.data.orderId === 'string' && checkoutRes.data.orderId.trim()
			? checkoutRes.data.orderId.trim()
			: undefined;
	if (checkoutRes.data.savedCardCharged === true) {
		const paymentIntentId =
			typeof checkoutRes.data.paymentIntentId === 'string' && checkoutRes.data.paymentIntentId.trim()
				? checkoutRes.data.paymentIntentId.trim()
				: undefined;
		if (!orderId) {
			return {
				ok: false,
				...(paymentIntentId ? { paymentIntentId } : {}),
				error: 'domain_checkout_missing_order_id'
			};
		}
		const savedCardStatus =
			typeof checkoutRes.data.status === 'string' && checkoutRes.data.status.trim()
				? checkoutRes.data.status.trim()
				: 'saved_card_charged';
		return {
			ok: true,
			status: savedCardStatus,
			domain,
			orderId,
			savedCardCharged: true,
			...(paymentIntentId ? { paymentIntentId } : {}),
			...(typeof checkoutRes.data.amount === 'number' ? { amount: checkoutRes.data.amount } : {}),
			...(typeof checkoutRes.data.creditApplied === 'number'
				? { creditApplied: checkoutRes.data.creditApplied }
				: {}),
			...(typeof checkoutRes.data.domainId === 'string' ? { domainId: checkoutRes.data.domainId } : {}),
			...(typeof checkoutRes.data.registrarOrderId === 'string'
				? { registrarOrderId: checkoutRes.data.registrarOrderId }
				: {}),
			...(typeof checkoutRes.data.setupStatus === 'string'
				? { setupStatus: checkoutRes.data.setupStatus }
				: {}),
			...(checkoutRes.data.pricing !== undefined ? { pricing: checkoutRes.data.pricing } : {}),
			message:
				typeof checkoutRes.data.message === 'string' && checkoutRes.data.message.trim()
					? checkoutRes.data.message.trim()
					: 'Saved card charged. Track registration completion with cubicube_get_domain_order_status.'
		};
	}
	if (checkoutRes.data.requiresPayment === false) {
		if (!orderId) {
			return { ok: false, error: 'domain_checkout_missing_order_id' };
		}
		if (payload.autoRegisterIfCoveredByCredits === false) {
			return {
				ok: true,
				status: 'ready_to_register',
				domain,
				orderId,
				creditsCoverFull: Boolean(checkoutRes.data.creditsCoverFull),
				...(typeof checkoutRes.data.creditApplied === 'number'
					? { creditApplied: checkoutRes.data.creditApplied }
					: {}),
				...(checkoutRes.data.allowanceApplied !== undefined
					? { allowanceApplied: checkoutRes.data.allowanceApplied as boolean | number }
					: {}),
				...(typeof checkoutRes.data.domainAllowanceBalance === 'number'
					? { domainAllowanceBalance: checkoutRes.data.domainAllowanceBalance }
					: {}),
				...(checkoutRes.data.promoApplied !== undefined
					? { promoApplied: checkoutRes.data.promoApplied }
					: {}),
				...(typeof checkoutRes.data.message === 'string' ? { message: checkoutRes.data.message } : {})
			};
		}
		const regRes = await fetchControlPlaneJson(
			`${origin}/api/domains/register`,
			{
				method: 'POST',
				headers: jsonHeaders,
				body: JSON.stringify({ orderId, domain })
			},
			auth,
			fetchImpl,
			25_000,
			options
		);
		if (!regRes.ok || !regRes.data?.success) {
			return {
				ok: false,
				orderId,
				domain,
				...extractControlPlaneError(
					regRes.data,
					`domain_register_http_${regRes.status || 'network'}`,
					regRes.status,
					regRes.retryAfterSeconds
				)
			};
		}
		const regObj =
			regRes.data.registration && typeof regRes.data.registration === 'object'
				? (regRes.data.registration as Record<string, unknown>)
				: null;
		return {
			ok: true,
			status: 'registered',
			domain,
			orderId,
			domainId: typeof regObj?.domainId === 'string' ? regObj.domainId : null,
			registrarOrderId:
				typeof regRes.data.registrarOrderId === 'string' ? regRes.data.registrarOrderId : null,
			setupStatus: typeof regRes.data.setupStatus === 'string' ? regRes.data.setupStatus : undefined,
			message:
				typeof regRes.data.message === 'string' ? regRes.data.message : 'Domain registered successfully.'
		};
	}

	const rawCheckoutUrl =
		(typeof checkoutRes.data.url === 'string' && checkoutRes.data.url.trim()) ||
		(typeof checkoutRes.data.checkoutUrl === 'string' && checkoutRes.data.checkoutUrl.trim()) ||
		'';
	if (!rawCheckoutUrl) {
		return { ok: false, orderId, error: 'domain_checkout_missing_url' };
	}
	try {
		new URL(rawCheckoutUrl);
	} catch {
		return { ok: false, orderId, error: 'domain_checkout_invalid_url' };
	}
	const checkoutUrl = sanitizeSafeDomainCheckoutUrl(rawCheckoutUrl, origin);
	if (!checkoutUrl) {
		return { ok: false, orderId, error: 'domain_checkout_unsafe_url' };
	}

	const sessionId =
		typeof checkoutRes.data.sessionId === 'string' && checkoutRes.data.sessionId.trim()
			? checkoutRes.data.sessionId.trim()
			: undefined;
	const savedCardFallback = checkoutRes.data.savedCardFallback === true;
	const savedCardFallbackReason =
		savedCardFallback &&
		typeof checkoutRes.data.savedCardFallbackReason === 'string' &&
		checkoutRes.data.savedCardFallbackReason.trim()
			? checkoutRes.data.savedCardFallbackReason.trim()
			: undefined;

	return {
		ok: true,
		status: 'checkout_required',
		domain,
		...(orderId ? { orderId } : {}),
		...(sessionId ? { sessionId } : {}),
		checkoutUrl,
		...(savedCardFallback ? { savedCardFallback: true } : {}),
		...(savedCardFallbackReason ? { savedCardFallbackReason } : {}),
		...(typeof checkoutRes.data.amount === 'number' ? { amount: checkoutRes.data.amount } : {}),
		...(typeof checkoutRes.data.creditApplied === 'number'
			? { creditApplied: checkoutRes.data.creditApplied }
			: {}),
		...(checkoutRes.data.pricing !== undefined ? { pricing: checkoutRes.data.pricing } : {}),
		message:
			typeof checkoutRes.data.message === 'string' && checkoutRes.data.message.trim()
				? checkoutRes.data.message.trim()
				: savedCardFallback
					? 'Saved card requires interactive verification (SCA). Complete payment at checkoutUrl to register this domain.'
					: 'Stripe Checkout session created. Complete payment at checkoutUrl to register this domain.'
	};
}

export const MIN_DOMAIN_ORDER_WAIT_TIMEOUT_MS = 1_000;
export const MAX_DOMAIN_ORDER_WAIT_TIMEOUT_MS = 55_000;
export const DEFAULT_DOMAIN_ORDER_WAIT_TIMEOUT_MS = 45_000;
const DEFAULT_DOMAIN_ORDER_POLL_INTERVAL_MS = 2_500;
const MIN_DOMAIN_ORDER_POLL_INTERVAL_MS = 10;
const MAX_DOMAIN_ORDER_POLL_INTERVAL_MS = 10_000;

const TERMINAL_DOMAIN_ORDER_STATUSES = new Set([
	'completed',
	'complete',
	'registered',
	'active',
	'failed',
	'registration_failed',
	'registration_failed_refunded',
	'canceled',
	'cancelled',
	'expired',
	'refunded'
]);

function isTerminalDomainOrderStatus(
	status: string | undefined,
	domainId: string | null | undefined
): boolean {
	if (typeof domainId === 'string' && domainId.trim().length > 0) return true;
	const normalized = (status ?? '').trim().toLowerCase();
	if (!normalized) return false;
	if (TERMINAL_DOMAIN_ORDER_STATUSES.has(normalized)) return true;
	return (
		normalized.endsWith('_failed') ||
		normalized.endsWith('_refunded') ||
		normalized.endsWith('_canceled') ||
		normalized.endsWith('_cancelled') ||
		normalized.endsWith('_expired')
	);
}

export interface DomainOrderStatusWaitOptions extends CubiClientRequestOptions {
	waitForCompletion?: boolean;
	timeoutMs?: number;
	pollIntervalMs?: number;
	sleepImpl?: (ms: number) => Promise<void>;
	nowImpl?: () => number;
}

export interface DomainOrderStatusResult {
	ok: boolean;
	orderId?: string;
	status?: string;
	domainName?: string;
	domainId?: string | null;
	amountCents?: number | null;
	orderError?: string;
	refundedCard?: boolean;
	creditsRestored?: boolean;
	invoice?: {
		number: string | null;
		hostedInvoiceUrl: string | null;
		invoicePdf: string | null;
	} | null;
	timedOut?: boolean;
	pollAttempts?: number;
	error?: string;
	code?: string;
	httpStatus?: number;
	errorId?: string;
	details?: Record<string, unknown>;
	retryAfterSeconds?: number;
}

function parseDomainOrderStatusPayload(id: string, data: Record<string, unknown>): DomainOrderStatusResult {
	const orderError = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : undefined;
	const rawInvoice =
		data.invoice && typeof data.invoice === 'object' && !Array.isArray(data.invoice)
			? (data.invoice as Record<string, unknown>)
			: null;
	const invoice = rawInvoice
		? {
				number: typeof rawInvoice.number === 'string' ? rawInvoice.number : null,
				hostedInvoiceUrl: sanitizeSafeExternalUrl(rawInvoice.hostedInvoiceUrl) ?? null,
				invoicePdf: sanitizeSafeExternalUrl(rawInvoice.invoicePdf) ?? null
			}
		: null;
	return {
		ok: true,
		orderId: id,
		status: typeof data.status === 'string' ? data.status : 'unknown',
		domainName: typeof data.domainName === 'string' ? data.domainName : undefined,
		domainId: typeof data.domainId === 'string' ? data.domainId : null,
		amountCents: typeof data.amountCents === 'number' ? data.amountCents : null,
		...(orderError ? { orderError } : {}),
		refundedCard: Boolean(data.refundedCard),
		creditsRestored: Boolean(data.creditsRestored),
		invoice
	};
}

const FINAL_ORDER_CHECK_RESERVE_MS = 250;

export async function getControlPlaneDomainOrderStatus(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	orderId: string,
	options?: DomainOrderStatusWaitOptions
): Promise<DomainOrderStatusResult> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	const id = orderId.trim();
	if (!id) {
		return { ok: false, error: 'order_id_required' };
	}
	const statusUrl = `${origin}/api/domains/orders/${encodeURIComponent(id)}/status`;

	if (options?.waitForCompletion !== true) {
		if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
			return { ok: false, error: 'missing_sentinel_bearer_token' };
		}
		const res = await fetchControlPlaneJson(statusUrl, { method: 'GET' }, auth, fetchImpl, 7000, options);
		if (!res.ok || !res.data) {
			return {
				ok: false,
				...extractControlPlaneError(
					res.data,
					`domain_order_status_http_${res.status || 'network'}`,
					res.status,
					res.retryAfterSeconds
				)
			};
		}
		return parseDomainOrderStatusPayload(id, res.data);
	}

	const rawTimeout =
		typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
			? Math.round(options.timeoutMs)
			: DEFAULT_DOMAIN_ORDER_WAIT_TIMEOUT_MS;
	const clampedTimeoutMs = Math.max(
		MIN_DOMAIN_ORDER_WAIT_TIMEOUT_MS,
		Math.min(MAX_DOMAIN_ORDER_WAIT_TIMEOUT_MS, rawTimeout)
	);
	const pollIntervalMs =
		typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs)
			? Math.max(
					MIN_DOMAIN_ORDER_POLL_INTERVAL_MS,
					Math.min(MAX_DOMAIN_ORDER_POLL_INTERVAL_MS, Math.round(options.pollIntervalMs))
				)
			: DEFAULT_DOMAIN_ORDER_POLL_INTERVAL_MS;
	const nowImpl = options.nowImpl ?? Date.now;
	const signal = options.signal;
	const deadlineMs = nowImpl() + clampedTimeoutMs;

	const sleepWithAbort = (ms: number): Promise<void> => {
		if (signal?.aborted) return Promise.resolve();
		if (options.sleepImpl) {
			if (!signal) return options.sleepImpl(ms);
			return new Promise<void>((resolve, reject) => {
				const onAbort = () => resolve();
				signal.addEventListener('abort', onAbort, { once: true });
				options.sleepImpl!(ms).then(
					() => {
						signal.removeEventListener('abort', onAbort);
						resolve();
					},
					(err) => {
						signal.removeEventListener('abort', onAbort);
						reject(err);
					}
				);
			});
		}
		return new Promise<void>((resolve) => {
			const onAbort = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener('abort', onAbort);
				resolve();
			}, ms);
			signal?.addEventListener('abort', onAbort, { once: true });
		});
	};

	const authTimeoutMs = Math.max(250, Math.min(8000, clampedTimeoutMs));
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, authTimeoutMs, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}

	let simulatedElapsedMs = 0;
	let pollAttempts = 0;
	let lastSuccess: DomainOrderStatusResult | null = null;
	let lastResult: DomainOrderStatusResult | null = null;
	const maxIterations = Math.ceil(clampedTimeoutMs / pollIntervalMs) + 3;

	while (pollAttempts < maxIterations) {
		if (signal?.aborted) {
			return {
				...(lastResult ?? { ok: false, orderId: id, error: 'domain_order_status_aborted' }),
				timedOut: true,
				pollAttempts
			};
		}
		const remainingBefore = Math.min(deadlineMs - nowImpl(), clampedTimeoutMs - simulatedElapsedMs);
		if (pollAttempts > 0 && remainingBefore <= 0) {
			break;
		}
		const reqTimeoutMs = Math.max(250, Math.min(7_000, remainingBefore));
		pollAttempts += 1;

		const res = await fetchControlPlaneJson(
			statusUrl,
			{ method: 'GET' },
			auth,
			fetchImpl,
			reqTimeoutMs,
			options
		);
		if (signal?.aborted) {
			return {
				...(lastResult ?? { ok: false, orderId: id, error: 'domain_order_status_aborted' }),
				timedOut: true,
				pollAttempts
			};
		}
		if (!res.ok || !res.data) {
			const errResult: DomainOrderStatusResult = {
				ok: false,
				...extractControlPlaneError(
					res.data,
					`domain_order_status_http_${res.status || 'network'}`,
					res.status,
					res.retryAfterSeconds
				)
			};
			const isTransient = res.status === 0 || res.status === 429 || (res.status >= 500 && res.status <= 599);
			if (!isTransient) {
				return { ...errResult, timedOut: false, pollAttempts };
			}
			lastResult = lastSuccess ?? errResult;
			const remainingAfterErr = Math.min(deadlineMs - nowImpl(), clampedTimeoutMs - simulatedElapsedMs);
			const sleepBudget = remainingAfterErr - FINAL_ORDER_CHECK_RESERVE_MS;
			if (sleepBudget <= 0) {
				return { ...lastResult, timedOut: true, pollAttempts };
			}
			const hasRetryAfter = typeof res.retryAfterSeconds === 'number' && res.retryAfterSeconds > 0;
			const retryDelayMs = hasRetryAfter
				? Math.max(pollIntervalMs, res.retryAfterSeconds! * 1000)
				: pollIntervalMs;
			if (res.status === 429 && hasRetryAfter && retryDelayMs > sleepBudget) {
				return { ...lastResult, timedOut: true, pollAttempts };
			}
			const waitMs = Math.min(retryDelayMs, sleepBudget);
			await sleepWithAbort(waitMs);
			simulatedElapsedMs += waitMs;
			continue;
		}

		const snapshot = parseDomainOrderStatusPayload(id, res.data);
		lastSuccess = snapshot;
		lastResult = snapshot;
		if (isTerminalDomainOrderStatus(snapshot.status, snapshot.domainId)) {
			return { ...snapshot, timedOut: false, pollAttempts };
		}

		const remainingAfter = Math.min(deadlineMs - nowImpl(), clampedTimeoutMs - simulatedElapsedMs);
		const sleepBudget = remainingAfter - FINAL_ORDER_CHECK_RESERVE_MS;
		if (sleepBudget <= 0) {
			return { ...snapshot, timedOut: true, pollAttempts };
		}
		const waitMs = Math.min(pollIntervalMs, sleepBudget);
		await sleepWithAbort(waitMs);
		simulatedElapsedMs += waitMs;
	}

	return {
		...(lastResult ?? { ok: false, orderId: id, error: 'domain_order_status_timeout' }),
		timedOut: true,
		pollAttempts
	};
}

// Match CubiCube's deployment phases. Strip diagnostic fields even on successful jobs.
const deploymentPhase = z.object({
	phase_name: z.enum(['clone', 'install', 'ai_customize', 'build', 'deploy', 'verify', 'archive']),
	status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped'])
});
const terminalSslFailures = new Set(['not_configured', 'validation_timed_out', 'failed', 'expired', 'deleted']);
const deploymentStatusResponse = z.object({
	deployment_id: z.string().min(1),
	status: deploymentStatus,
	deployment_status: deploymentStatus.optional(),
	domain_ready: z.boolean().optional(),
	domain_terminal: z.boolean().optional(),
	domain_status: z.string().nullish(),
	domain_readiness_kind: z.string().nullish(),
	domain_ssl_status: z.string().nullish(),
	ok: z.literal(true).optional(),
	success: z.literal(true).optional(),
	error: z.null().optional()
});

export async function pollCubiCubeDeployment(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	deploymentId: string,
	options?: CubiClientRequestOptions
): Promise<{ ok: boolean; deployment?: CubiCubeDeploymentSummary & { domainReady?: boolean }; error?: string }> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const id = deploymentId.trim();
	if (!id) return { ok: false, error: 'deployment_id_required' };
	const res = await fetchControlPlaneJson(
		`${origin}/api/deployments/${encodeURIComponent(id)}/status?phases=true&logs=false&artifacts=false`,
		{ method: 'GET' },
		auth,
		fetchImpl,
		7000,
		options
	);
	if (!res.ok) {
		return { ok: false, error: `deployment_status_http_${res.status || 'network'}` };
	}
	const parsed = deploymentStatusResponse.safeParse(res.data);
	if (res.status !== 200 || !res.data || !parsed.success || parsed.data.deployment_id !== id) {
		return { ok: false, error: 'deployment_status_unconfirmed' };
	}
	const {
		status, deployment_status: build, domain_ready, domain_terminal, domain_status,
		domain_readiness_kind: kind, domain_ssl_status: ssl
	} = parsed.data;
	// CubiCube reports in_progress while a completed build waits for domain setup.
	const finalizing = status === 'in_progress' && build === 'completed' && domain_ready === false;
	// An absent domain record can report ready with null status. Only a confirmed
	// active domain can be called ready, and SSL failures override a positive flag.
	const conflictingReadiness = domain_ready && (
		domain_terminal || (kind != null && kind !== 'ready') ||
		(domain_status != null && domain_status !== 'active') || (ssl != null && terminalSslFailures.has(ssl))
	);
	if (
		(build && build !== status && !finalizing) || conflictingReadiness ||
		(domain_terminal && status !== 'completed') || (domain_ready === false && kind === 'ready')
	) {
		return { ok: false, error: 'deployment_status_unconfirmed' };
	}
	const domainReady = status === 'completed' && domain_ready && domain_status === 'active';
	const failure = deploymentFailureMessage(status, domain_terminal === true || domain_ready === false);
	const phases = Array.isArray(res.data.phases)
		? res.data.phases.flatMap((phase) => {
				const result = deploymentPhase.safeParse(phase);
				return result.success ? [result.data] : [];
			})
		: undefined;
	const retry = res.data.retry_count;
	const job = {
		deploymentId: id,
		status,
		phases,
		retryCount: typeof retry === 'number' && Number.isSafeInteger(retry) && retry >= 0 ? retry : undefined
	};
	// Preserve the failed job's identity and safe phase identifiers for recovery.
	if (failure) return { ok: false, error: failure, deployment: job };
	return {
		ok: true,
		deployment: {
			...job,
			...(domainReady ? { domainReady: true } : {}),
			domainName: typeof res.data.domain === 'string' ? res.data.domain : undefined,
			workerUrl: typeof res.data.worker_url === 'string' ? res.data.worker_url : null,
			githubRunUrl: typeof res.data.github_run_url === 'string' ? res.data.github_run_url : null,
			aiMode: typeof res.data.ai_mode === 'string' ? res.data.ai_mode : null
		}
	};
}

export async function manageDomainUrlForward(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domainId: string;
		operation: 'list' | 'upsert' | 'delete';
		host?: string;
		forwardsTo?: string;
		redirectType?: '301' | '302';
		preservePath?: boolean;
		forwardId?: string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	forwards?: Array<Record<string, unknown>>;
	forward?: Record<string, unknown>;
	deleted?: boolean;
	wwwProvisioning?: { attempted: boolean; dnsEnsured: boolean; hostnameEnsured: boolean };
	error?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const domainId = payload.domainId.trim();
	if (!domainId) {
		return { ok: false, error: 'domain_id_required' };
	}
	let normalizedHost: string | undefined;
	if (payload.host !== undefined) {
		const candidate = normalizeUrlForwardHost(payload.host);
		if (!candidate) {
			return { ok: false, error: 'invalid_url_forward_host' };
		}
		normalizedHost = candidate;
	}
	const endpoint = `${origin}/api/domains/${encodeURIComponent(domainId)}/url-forwards`;

	if (payload.operation === 'list') {
		const res = await fetchControlPlaneJson(endpoint, { method: 'GET' }, auth, fetchImpl, 7000, options);
		if (!res.ok || !res.data?.success) {
			return {
				ok: false,
				error: String(res.data?.error || res.data?.message || `url_forwards_http_${res.status || 'network'}`)
			};
		}
		return {
			ok: true,
			forwards: Array.isArray(res.data.forwards) ? (res.data.forwards as Array<Record<string, unknown>>) : []
		};
	}

	if (payload.operation === 'delete') {
		const forwardId = payload.forwardId?.trim();
		if (!forwardId && !normalizedHost) {
			return { ok: false, error: 'forward_id_or_host_required' };
		}
		const target = new URL(endpoint);
		if (forwardId) target.searchParams.set('id', forwardId);
		if (normalizedHost) target.searchParams.set('host', normalizedHost);
		const res = await fetchControlPlaneJson(
			target.toString(),
			{ method: 'DELETE' },
			auth,
			fetchImpl,
			7000,
			options
		);
		if (!res.ok || !res.data?.success) {
			return {
				ok: false,
				error: String(res.data?.error || res.data?.message || `url_forwards_http_${res.status || 'network'}`)
			};
		}
		return {
			ok: true,
			deleted: Boolean(res.data.deleted)
		};
	}

	const forwardsTo = payload.forwardsTo?.trim();
	if (!forwardsTo) {
		return { ok: false, error: 'forwards_to_required' };
	}
	const res = await fetchControlPlaneJson(
		endpoint,
		{
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				host: normalizedHost ?? '*',
				forwardsTo,
				redirectType: payload.redirectType ?? '301',
				preservePath: payload.preservePath ?? true
			})
		},
		auth,
		fetchImpl,
		7000,
		options
	);
	if (!res.ok || !res.data?.success) {
		return {
			ok: false,
			error: String(res.data?.error || res.data?.message || `url_forwards_http_${res.status || 'network'}`)
		};
	}
	return {
		ok: true,
		...(res.data.forward && typeof res.data.forward === 'object'
			? { forward: res.data.forward as Record<string, unknown> }
			: {}),
		...(res.data.wwwProvisioning && typeof res.data.wwwProvisioning === 'object'
			? {
					wwwProvisioning: res.data.wwwProvisioning as {
						attempted: boolean;
						dnsEnsured: boolean;
						hostnameEnsured: boolean;
					}
				}
			: {})
	};
}

export const ALLOWED_DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV'] as const;
export type CubiDnsRecordType = (typeof ALLOWED_DNS_RECORD_TYPES)[number];

const SAFE_PATH_SEGMENT_ID_RE = /^[a-zA-Z0-9._-]+$/;
const RESERVED_DNS_HOST_LABELS = new Set(['_acme-challenge', '_cf-custom-hostname']);
const PROTECTED_ROUTING_DNS_TYPES = new Set<CubiDnsRecordType>(['A', 'AAAA', 'CNAME']);
const DNS_STANDARD_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_SERVICE_LABEL_RE = /^_[a-z0-9](?:[a-z0-9_-]{0,60}[a-z0-9])?$/;

export function parseSafeDomainId(raw: string): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (
		!trimmed ||
		trimmed === '.' ||
		trimmed === '..' ||
		trimmed.includes('..') ||
		!SAFE_PATH_SEGMENT_ID_RE.test(trimmed)
	) {
		return null;
	}
	return trimmed;
}

export function isProtectedDnsHostForType(host: string, type: CubiDnsRecordType): string | null {
	const cleaned = host.trim().toLowerCase();
	if ((cleaned === '@' || cleaned === 'www') && PROTECTED_ROUTING_DNS_TYPES.has(type)) {
		return `protected_dns_host:${cleaned}:${type}`;
	}
	return null;
}

export function hasDnsAnswerControlChars(answer: string): boolean {
	for (let i = 0; i < answer.length; i += 1) {
		const code = answer.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export function validateDnsRecordHost(
	raw: string
): { ok: true; host: string } | { ok: false; error: string } {
	if (typeof raw !== 'string') {
		return { ok: false, error: 'invalid_dns_host' };
	}
	const cleaned = raw.trim().toLowerCase();
	if (!cleaned || cleaned.length > 253) {
		return { ok: false, error: 'invalid_dns_host' };
	}
	if (cleaned === '@' || cleaned === '*') {
		return { ok: true, host: cleaned };
	}
	const probeNoTrailingDot = cleaned.replace(/\.+$/, '');
	if (
		probeNoTrailingDot === '_acme-challenge' ||
		probeNoTrailingDot.startsWith('_acme-challenge.') ||
		probeNoTrailingDot === '_cf-custom-hostname' ||
		probeNoTrailingDot.startsWith('_cf-custom-hostname.')
	) {
		return { ok: false, error: `reserved_dns_host:${probeNoTrailingDot}` };
	}
	if (cleaned.startsWith('.') || cleaned.endsWith('.') || cleaned.includes('..')) {
		return { ok: false, error: 'invalid_dns_host' };
	}
	const labels = cleaned.split('.');
	for (let i = 0; i < labels.length; i += 1) {
		const label = labels[i];
		if (!label || label.length > 63) {
			return { ok: false, error: 'invalid_dns_host' };
		}
		if (RESERVED_DNS_HOST_LABELS.has(label)) {
			return { ok: false, error: `reserved_dns_host:${cleaned}` };
		}
		if (label === '*') {
			if (i !== 0) {
				return { ok: false, error: 'invalid_dns_host' };
			}
			continue;
		}
		if (!DNS_STANDARD_LABEL_RE.test(label) && !DNS_SERVICE_LABEL_RE.test(label)) {
			return { ok: false, error: 'invalid_dns_host' };
		}
	}
	return { ok: true, host: cleaned };
}

export function parsePositiveDnsRecordId(raw: number | string): number | null {
	if (typeof raw === 'number') {
		return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!/^[1-9]\d*$/.test(trimmed)) return null;
		const parsed = Number(trimmed);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
	}
	return null;
}

function normalizeDnsRecordObject(raw: unknown): CubiCubeDnsRecord | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const id = parsePositiveDnsRecordId(typeof rec.id === 'number' || typeof rec.id === 'string' ? rec.id : -1);
	if (id === null) return null;
	return {
		id,
		host: typeof rec.host === 'string' && rec.host.trim() ? rec.host.trim() : '@',
		...(typeof rec.fqdn === 'string' ? { fqdn: rec.fqdn } : {}),
		type: String(rec.type ?? ''),
		answer: String(rec.answer ?? ''),
		ttl: typeof rec.ttl === 'number' && Number.isFinite(rec.ttl) ? rec.ttl : 300,
		priority: typeof rec.priority === 'number' && Number.isFinite(rec.priority) ? rec.priority : null,
		managed: Boolean(rec.managed)
	};
}

export async function listDomainDnsRecords(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domainId: string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	domainId?: string;
	domainName?: string;
	hasLegacyApexCname?: boolean;
	autoUpgradedApexAname?: boolean;
	records?: CubiCubeDnsRecord[];
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	if (isPreviewOrigin(origin)) {
		return { ok: false, error: 'preview_origin_credential_blocked' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const domainId = parseSafeDomainId(payload.domainId);
	if (!domainId) {
		return { ok: false, error: 'invalid_domain_id' };
	}
	const res = await fetchControlPlaneJson(
		`${origin}/api/domains/${encodeURIComponent(domainId)}/dns-records`,
		{ method: 'GET' },
		auth,
		fetchImpl,
		7000,
		{ ...options, allowCookieFallback: false }
	);
	if (!res.ok || !res.data || res.data.success === false) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `dns_records_list_http_${res.status || 'network'}`)
		};
	}
	const rawList = Array.isArray(res.data.records) ? res.data.records : [];
	const records = rawList
		.map((item) => normalizeDnsRecordObject(item))
		.filter((item): item is CubiCubeDnsRecord => item !== null);
	return {
		ok: true,
		domainId: typeof res.data.domainId === 'string' ? res.data.domainId : domainId,
		...(typeof res.data.domainName === 'string' ? { domainName: res.data.domainName } : {}),
		...(typeof res.data.hasLegacyApexCname === 'boolean'
			? { hasLegacyApexCname: res.data.hasLegacyApexCname }
			: {}),
		...(typeof res.data.autoUpgradedApexAname === 'boolean'
			? { autoUpgradedApexAname: res.data.autoUpgradedApexAname }
			: {}),
		records
	};
}

export async function createDomainDnsRecord(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domainId: string;
		type: CubiDnsRecordType;
		host: string;
		answer: string;
		ttl?: number;
		priority?: number;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	domainId?: string;
	record?: CubiCubeDnsRecord;
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	if (isPreviewOrigin(origin)) {
		return { ok: false, error: 'preview_origin_credential_blocked' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const domainId = parseSafeDomainId(payload.domainId);
	if (!domainId) {
		return { ok: false, error: 'invalid_domain_id' };
	}
	if (!ALLOWED_DNS_RECORD_TYPES.includes(payload.type)) {
		return { ok: false, error: 'invalid_dns_record_type' };
	}
	const hostCheck = validateDnsRecordHost(payload.host);
	if (!hostCheck.ok) {
		return { ok: false, error: hostCheck.error };
	}
	const protectedHostErr = isProtectedDnsHostForType(hostCheck.host, payload.type);
	if (protectedHostErr) {
		return { ok: false, error: protectedHostErr };
	}
	const answer = typeof payload.answer === 'string' ? payload.answer.trim() : '';
	if (!answer || answer.length > 1024 || hasDnsAnswerControlChars(answer)) {
		return { ok: false, error: 'invalid_dns_answer' };
	}
	if (payload.ttl !== undefined) {
		if (!Number.isInteger(payload.ttl) || payload.ttl < 300 || payload.ttl > 86400) {
			return { ok: false, error: 'invalid_dns_ttl' };
		}
	}
	if (payload.priority !== undefined) {
		if (!Number.isInteger(payload.priority) || payload.priority < 0 || payload.priority > 65535) {
			return { ok: false, error: 'invalid_dns_priority' };
		}
	}
	if ((payload.type === 'MX' || payload.type === 'SRV') && payload.priority === undefined) {
		return { ok: false, error: 'dns_priority_required_for_mx_srv' };
	}

	const res = await fetchControlPlaneJson(
		`${origin}/api/domains/${encodeURIComponent(domainId)}/dns-records`,
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				host: hostCheck.host,
				type: payload.type,
				answer,
				...(payload.ttl !== undefined ? { ttl: payload.ttl } : {}),
				...(payload.priority !== undefined ? { priority: payload.priority } : {})
			})
		},
		auth,
		fetchImpl,
		12_000,
		{ ...options, allowCookieFallback: false }
	);
	if (!res.ok || !res.data || res.data.success === false) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `dns_records_create_http_${res.status || 'network'}`)
		};
	}
	const record = normalizeDnsRecordObject(res.data.record);
	return {
		ok: true,
		domainId,
		...(record ? { record } : {})
	};
}

export async function deleteDomainDnsRecord(
	controlPlaneUrl: string,
	auth: PluginCubiAuthContext,
	payload: {
		domainId: string;
		recordId: number | string;
	},
	options?: CubiClientRequestOptions
): Promise<{
	ok: boolean;
	domainId?: string;
	deletedRecordId?: number;
	error?: string;
	code?: string;
}> {
	const origin = normalizeSafeCubiOrigin(controlPlaneUrl || DEFAULT_CONTROL_PLANE_URL);
	await assertSafeClientOutboundUrl(origin, options);
	if (isPreviewOrigin(origin)) {
		return { ok: false, error: 'preview_origin_credential_blocked' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	if (!(await ensureLiveCubiAuth(origin, auth, fetchImpl, 8000, options))) {
		return { ok: false, error: 'missing_sentinel_bearer_token' };
	}
	const domainId = parseSafeDomainId(payload.domainId);
	if (!domainId) {
		return { ok: false, error: 'invalid_domain_id' };
	}
	const recordId = parsePositiveDnsRecordId(payload.recordId);
	if (recordId === null) {
		return { ok: false, error: 'invalid_dns_record_id' };
	}

	const res = await fetchControlPlaneJson(
		`${origin}/api/domains/${encodeURIComponent(domainId)}/dns-records`,
		{
			method: 'DELETE',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ recordId })
		},
		auth,
		fetchImpl,
		12_000,
		{ ...options, allowCookieFallback: false }
	);
	if (!res.ok || !res.data || res.data.success === false) {
		return {
			ok: false,
			...extractControlPlaneError(res.data, `dns_records_delete_http_${res.status || 'network'}`)
		};
	}
	const deletedRecordId =
		typeof res.data.deletedRecordId === 'number' && Number.isSafeInteger(res.data.deletedRecordId)
			? res.data.deletedRecordId
			: recordId;
	return {
		ok: true,
		domainId,
		deletedRecordId
	};
}

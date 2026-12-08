// SPDX-License-Identifier: MIT
// Direct Creator Cubi v2 + Native OCME (RIC Gateway) Client for Open Creator Studio.
// - Discovers /.well-known/mcp.json & /api/health
// - Resolves Sentinel Bearer JWT from OS keyring (`secret-tool` / macOS Keychain)
//   or an existing local `cubi-bridge` session (`$XDG_CONFIG_HOME/nexartis-cubi-bridge/session*.json`)
// - Calls POST /api/mcp (`tools/list`, `tools/call`) to manage CubiCube Cloud Collections & Releases
// - Executes native direct-to-R2 multipart OCME uploads (RIC Gateway v4.2 contract) + rendition attach

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, openSync, readFileSync, readSync, closeSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { resolveMediaRoot } from '$lib/server/studio-store';
import { streamSha256File } from '$lib/server/process-guard';

const KEYRING_SERVICE = 'open-creator-studio-cubi';
const KEYRING_ACCOUNT = 'sentinel-bearer';

export interface CubiAuthStatus {
	configured: boolean;
	source: 'env' | 'keyring' | 'cubi-bridge-session' | 'none';
	sessionHint?: string;
	email?: string;
}

export interface OcmeShowrunnerSite {
	siteDid: string;
	showrunnerDid: string;
	showrunnerSlug: string;
	name: string;
	domain: string;
}

function readCubiBridgeToken(siteUrl?: string): { token: string; hint: string; email?: string } | null {
	const xdgConfig = process.env.XDG_CONFIG_HOME?.trim();
	const configBase = xdgConfig && xdgConfig.length > 0 ? xdgConfig : join(homedir(), '.config');
	const dir = join(configBase, 'nexartis-cubi-bridge');
	const isDev = Boolean(siteUrl && /dev\./i.test(siteUrl));
	const candidates = isDev
		? ['session-dev.json', 'session.json', 'session-prod.json']
		: ['session-prod.json', 'session.json', 'session-dev.json'];

	for (const file of candidates) {
		const full = join(dir, file);
		if (!existsSync(full)) continue;
		try {
			const parsed = JSON.parse(readFileSync(full, 'utf8')) as {
				accessToken?: string;
				token?: string;
				email?: string;
				user?: { email?: string };
			};
			const tok = (parsed.accessToken || parsed.token || '').trim();
			if (tok) {
				return {
					token: tok,
					hint: `~/.config/nexartis-cubi-bridge/${file}`,
					email: parsed.email || parsed.user?.email
				};
			}
		} catch {
			// ignore malformed session
		}
	}
	return null;
}

function readKeyringToken(): string | null {
	try {
		if (process.platform === 'darwin') {
			const res = spawnSync(
				'/usr/bin/security',
				['find-generic-password', '-s', KEYRING_SERVICE, '-a', KEYRING_ACCOUNT, '-w'],
				{ encoding: 'utf8', timeout: 1500 }
			);
			const tok = (res.stdout || '').trim();
			return res.status === 0 && tok ? tok : null;
		}
		if (process.platform === 'linux') {
			const res = spawnSync(
				'secret-tool',
				['lookup', 'service', KEYRING_SERVICE, 'account', KEYRING_ACCOUNT],
				{ encoding: 'utf8', timeout: 1500 }
			);
			const tok = (res.stdout || '').trim();
			return res.status === 0 && tok ? tok : null;
		}
	} catch {
		// ignore unavailable keyring
	}
	return null;
}

export function resolveCubiBearerToken(siteUrl?: string): { token: string | null; status: CubiAuthStatus } {
	const envTok = process.env.CUBI_BEARER_TOKEN?.trim();
	if (envTok) {
		return { token: envTok, status: { configured: true, source: 'env' } };
	}
	const keyringTok = readKeyringToken();
	if (keyringTok) {
		return { token: keyringTok, status: { configured: true, source: 'keyring' } };
	}
	const bridge = readCubiBridgeToken(siteUrl);
	if (bridge) {
		return {
			token: bridge.token,
			status: {
				configured: true,
				source: 'cubi-bridge-session',
				sessionHint: bridge.hint,
				...(bridge.email ? { email: bridge.email } : {})
			}
		};
	}
	return { token: null, status: { configured: false, source: 'none' } };
}

export function saveCubiBearerToken(rawToken: string): { ok: boolean; backend: string; error?: string } {
	const cleaned = rawToken.replace(/^Bearer\s+/i, '').trim();
	if (cleaned.length < 16) {
		return { ok: false, backend: 'none', error: 'Token looks too short (expected Sentinel JWT).' };
	}
	try {
		if (process.platform === 'darwin') {
			if (/[\r\n"'\\]/.test(cleaned)) {
				return { ok: false, backend: 'macos-keychain', error: 'invalid_token_characters' };
			}
			// Pass add-generic-password via stdin (`security -i`) so the bearer token never appears in argv (`ps`).
			const cmd = `add-generic-password -U -s "${KEYRING_SERVICE}" -a "${KEYRING_ACCOUNT}" -w "${cleaned}"\n`;
			const res = spawnSync('/usr/bin/security', ['-i'], {
				input: cmd,
				encoding: 'utf8',
				timeout: 2000
			});
			const stderr = res.stderr || '';
			return res.status === 0 && !stderr.includes('security:')
				? { ok: true, backend: 'macos-keychain' }
				: { ok: false, backend: 'macos-keychain', error: stderr || 'keychain_write_failed' };
		}
		if (process.platform === 'linux') {
			const res = spawnSync(
				'secret-tool',
				[
					'store',
					'--label=Open Creator Studio (Creator Cubi v2)',
					'service',
					KEYRING_SERVICE,
					'account',
					KEYRING_ACCOUNT
				],
				{ input: `${cleaned}\n`, encoding: 'utf8', timeout: 2000 }
			);
			return res.status === 0
				? { ok: true, backend: 'secret-tool' }
				: { ok: false, backend: 'secret-tool', error: res.stderr || 'secret_tool_failed' };
		}
		return { ok: false, backend: 'unsupported', error: `Unsupported platform ${process.platform}` };
	} catch (err) {
		return { ok: false, backend: 'error', error: err instanceof Error ? err.message : String(err) };
	}
}

function isLoopbackHostname(hostname: string): boolean {
	const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
	return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

export function normalizeCubiOrigin(rawUrl: string): string {
	const parsed = new URL(rawUrl.trim());
	if (!['https:', 'http:'].includes(parsed.protocol)) {
		throw new Error('Only http:// or https:// Creator Cubi origins are allowed.');
	}
	if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
		throw new Error(
			'Plaintext http:// Creator Cubi origins are only allowed for loopback hosts (localhost, 127.0.0.1, ::1).'
		);
	}
	return parsed.origin;
}

export function resolveOcmeGatewayUrl(siteUrl: string, explicitGateway?: string): string {
	if (explicitGateway?.trim()) return normalizeCubiOrigin(explicitGateway);
	const isDev = /dev\.|localhost|127\.0\.0\.1/i.test(siteUrl);
	return isDev ? 'https://gateway-dev.theric.link' : 'https://gateway.theric.link';
}

function parseMcpToolResult(body: Record<string, unknown>): unknown {
	const result = body.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
	const text = result?.content?.find((c) => typeof c.text === 'string')?.text;
	if (!text) return result ?? body;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

export async function callCubiMcpTool(
	siteUrl: string,
	toolName: string,
	args: Record<string, unknown> = {},
	options?: { token?: string; fetchImpl?: typeof fetch }
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
	const origin = normalizeCubiOrigin(siteUrl);
	const token = options?.token?.trim() || resolveCubiBearerToken(origin).token;
	if (!token) {
		return { ok: false, status: 401, error: 'missing_cubi_bearer_token' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 12_000);
	try {
		const res = await fetchImpl(`${origin}/api/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: Date.now(),
				method: 'tools/call',
				params: { name: toolName, arguments: args }
			}),
			signal: ctrl.signal
		});
		const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		if (!res.ok || body.error) {
			return {
				ok: false,
				status: res.status,
				error: JSON.stringify(body.error ?? body)
			};
		}
		const rpcResult = body.result as
			| { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
			| undefined;
		const parsed = parseMcpToolResult(body);
		if (rpcResult?.isError) {
			const msg =
				typeof parsed === 'string'
					? parsed
					: JSON.stringify(parsed ?? rpcResult);
			return {
				ok: false,
				status: res.status === 200 ? 400 : res.status,
				data: parsed,
				error: msg || 'mcp_tool_error'
			};
		}
		return { ok: true, status: res.status, data: parsed };
	} catch (err) {
		return { ok: false, status: 502, error: err instanceof Error ? err.message : String(err) };
	} finally {
		clearTimeout(timer);
	}
}

export async function probeCreatorCubiSite(rawUrl: string): Promise<{
	ok: boolean;
	origin: string;
	gatewayUrl: string;
	auth: CubiAuthStatus;
	health: Record<string, unknown> | null;
	mcpDiscovery: Record<string, unknown> | null;
	mcpTools: Array<{ name: string; description?: string }>;
	error?: string;
}> {
	const origin = normalizeCubiOrigin(rawUrl);
	const gatewayUrl = resolveOcmeGatewayUrl(origin);
	const { token, status: auth } = resolveCubiBearerToken(origin);

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 6000);
	try {
		const [healthRes, mcpDiscRes] = await Promise.allSettled([
			fetch(`${origin}/api/health`, { signal: ctrl.signal }),
			fetch(`${origin}/.well-known/mcp.json`, { signal: ctrl.signal })
		]);

		const health =
			healthRes.status === 'fulfilled' && healthRes.value.ok
				? ((await healthRes.value.json()) as Record<string, unknown>)
				: null;
		const mcpDiscovery =
			mcpDiscRes.status === 'fulfilled' && mcpDiscRes.value.ok
				? ((await mcpDiscRes.value.json()) as Record<string, unknown>)
				: null;

		let mcpTools: Array<{ name: string; description?: string }> = [];
		if (token) {
			const toolsRes = await fetch(`${origin}/api/mcp`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${token}`
				},
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
				signal: ctrl.signal
			});
			if (toolsRes.ok) {
				const body = (await toolsRes.json()) as {
					result?: { tools?: Array<{ name: string; description?: string }> };
				};
				mcpTools = body.result?.tools ?? [];
			}
		}

		return {
			ok: Boolean(health || mcpDiscovery),
			origin,
			gatewayUrl,
			auth,
			health,
			mcpDiscovery,
			mcpTools
		};
	} catch (err) {
		return {
			ok: false,
			origin,
			gatewayUrl,
			auth,
			health: null,
			mcpDiscovery: null,
			mcpTools: [],
			error: err instanceof Error ? err.message : String(err)
		};
	} finally {
		clearTimeout(timer);
	}
}

export interface OcmeCreatorSearchHit {
	name: string;
	email: string;
	did: string;
}

export async function searchOcmeCreators(
	siteUrl: string,
	query: string,
	limit = 8,
	explicitGateway?: string
): Promise<{ ok: boolean; gatewayUrl: string; creators: OcmeCreatorSearchHit[]; error?: string }> {
	const gatewayUrl = resolveOcmeGatewayUrl(siteUrl, explicitGateway);
	const { token } = resolveCubiBearerToken(siteUrl);
	if (!token) return { ok: false, gatewayUrl, creators: [], error: 'missing_cubi_bearer_token' };
	const q = query.trim();
	if (!q) return { ok: true, gatewayUrl, creators: [] };

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 8000);
	try {
		const url = `${gatewayUrl}/api/creators/search?q=${encodeURIComponent(q)}&limit=${Math.min(20, Math.max(1, limit))}`;
		const res = await fetch(url, {
			headers: { authorization: `Bearer ${token}` },
			signal: ctrl.signal
		});
		const body = (await res.json().catch(() => ({}))) as {
			success?: boolean;
			data?: OcmeCreatorSearchHit[];
			error?: string;
		};
		if (!res.ok || !body.success) {
			return { ok: false, gatewayUrl, creators: [], error: body.error || `gateway_http_${res.status}` };
		}
		return { ok: true, gatewayUrl, creators: Array.isArray(body.data) ? body.data : [] };
	} catch (err) {
		return {
			ok: false,
			gatewayUrl,
			creators: [],
			error: err instanceof Error ? err.message : String(err)
		};
	} finally {
		clearTimeout(timer);
	}
}

export async function resendOcmeCollabInvites(options: {
	siteUrl: string;
	contentDid: string;
	emails?: string[];
	gatewayUrl?: string;
}): Promise<{
	ok: boolean;
	invitationsSent?: number;
	pendingInvites?: number;
	pendingCollaboratorEmails?: string[];
	invitationWarning?: string;
	error?: string;
}> {
	const gatewayUrl = resolveOcmeGatewayUrl(options.siteUrl, options.gatewayUrl);
	const { token } = resolveCubiBearerToken(options.siteUrl);
	if (!token) return { ok: false, error: 'missing_cubi_bearer_token' };

	const res = await fetch(
		`${gatewayUrl}/api/content/${encodeURIComponent(options.contentDid.trim())}/resend-collab-invites`,
		{
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify(options.emails?.length ? { emails: options.emails } : {})
		}
	);
	const body = (await res.json().catch(() => ({}))) as {
		success?: boolean;
		data?: {
			invitationsSent?: number;
			pendingInvites?: number;
			pendingCollaboratorEmails?: string[];
			invitationWarning?: string;
		};
		error?: string;
	};
	if (!res.ok || !body.success) {
		return {
			ok: false,
			invitationsSent: body.data?.invitationsSent,
			pendingInvites: body.data?.pendingInvites,
			pendingCollaboratorEmails: body.data?.pendingCollaboratorEmails,
			invitationWarning: body.data?.invitationWarning,
			error: body.error || `resend_http_${res.status}`
		};
	}
	return {
		ok: true,
		invitationsSent: body.data?.invitationsSent ?? 0,
		pendingInvites: body.data?.pendingInvites ?? 0,
		pendingCollaboratorEmails: body.data?.pendingCollaboratorEmails ?? [],
		invitationWarning: body.data?.invitationWarning
	};
}

export async function fetchOcmeShowrunners(
	siteUrl: string,
	explicitGateway?: string
): Promise<{ ok: boolean; gatewayUrl: string; sites: OcmeShowrunnerSite[]; error?: string }> {
	const gatewayUrl = resolveOcmeGatewayUrl(siteUrl, explicitGateway);
	const { token } = resolveCubiBearerToken(siteUrl);
	if (!token) return { ok: false, gatewayUrl, sites: [], error: 'missing_cubi_bearer_token' };

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 8000);
	try {
		const res = await fetch(`${gatewayUrl}/api/sites`, {
			headers: { authorization: `Bearer ${token}` },
			signal: ctrl.signal
		});
		if (!res.ok) return { ok: false, gatewayUrl, sites: [], error: `gateway_http_${res.status}` };
		const body = (await res.json()) as { data?: { sites?: Array<Record<string, unknown>> } };
		const rawSites = body.data?.sites ?? [];
		const sites: OcmeShowrunnerSite[] = rawSites
			.filter((s) => String(s.status ?? 'active').toLowerCase() === 'active')
			.map((s) => ({
				siteDid: String(s.site_did ?? s.siteDid ?? ''),
				showrunnerDid: String(s.showrunner_did ?? s.showrunnerDid ?? ''),
				showrunnerSlug: String(s.showrunner_slug ?? s.showrunnerSlug ?? ''),
				domain: String(s.domain ?? ''),
				name: String(s.name ?? s.domain ?? s.showrunner_slug ?? 'Showrunner')
			}))
			.filter((s) => Boolean(s.siteDid));
		return { ok: true, gatewayUrl, sites };
	} catch (err) {
		return {
			ok: false,
			gatewayUrl,
			sites: [],
			error: err instanceof Error ? err.message : String(err)
		};
	} finally {
		clearTimeout(timer);
	}
}

export async function fetchCubiCloudSnapshot(siteUrl: string, explicitGateway?: string): Promise<{
	ok: boolean;
	origin: string;
	gatewayUrl: string;
	auth: CubiAuthStatus;
	siteConfig: unknown;
	collections: Array<Record<string, unknown>>;
	releases: Array<Record<string, unknown>>;
	showrunners: OcmeShowrunnerSite[];
	mcpToolsCount: number;
	error?: string;
}> {
	const probe = await probeCreatorCubiSite(siteUrl);
	const gatewayUrl = resolveOcmeGatewayUrl(probe.origin, explicitGateway);
	if (!probe.ok || !probe.auth.configured) {
		return {
			ok: probe.ok,
			origin: probe.origin,
			gatewayUrl,
			auth: probe.auth,
			siteConfig: null,
			collections: [],
			releases: [],
			showrunners: [],
			mcpToolsCount: probe.mcpTools.length,
			error: probe.error ?? (!probe.auth.configured ? 'auth_required' : undefined)
		};
	}

	const [cfgRes, colRes, relRes, srRes] = await Promise.all([
		callCubiMcpTool(probe.origin, 'cubi_get_site_config', {}),
		callCubiMcpTool(probe.origin, 'cubi_list_collections', {}),
		callCubiMcpTool(probe.origin, 'cubi_list_releases', {}),
		fetchOcmeShowrunners(probe.origin, gatewayUrl)
	]);

	const extractList = (val: unknown, keys: string[]): Array<Record<string, unknown>> => {
		if (Array.isArray(val)) return val as Array<Record<string, unknown>>;
		if (val && typeof val === 'object') {
			const obj = val as Record<string, unknown>;
			for (const k of keys) {
				if (Array.isArray(obj[k])) return obj[k] as Array<Record<string, unknown>>;
			}
			if (obj.data && typeof obj.data === 'object') {
				return extractList(obj.data, keys);
			}
		}
		return [];
	};

	return {
		ok: true,
		origin: probe.origin,
		gatewayUrl,
		auth: probe.auth,
		siteConfig: cfgRes.ok ? cfgRes.data : null,
		collections: colRes.ok ? extractList(colRes.data, ['collections', 'items']) : [],
		releases: relRes.ok ? extractList(relRes.data, ['releases', 'items', 'content']) : [],
		showrunners: srRes.sites,
		mcpToolsCount: probe.mcpTools.length
	};
}

export async function uploadRenditionToCreatorCubi(options: {
	siteUrl: string;
	localFilePath: string;
	hint: 'audio_proxy' | 'video_proxy' | 'peaks_json' | 'image';
	contentDid: string;
	fileHash?: string;
}): Promise<{ ok: boolean; status: number; response: Record<string, unknown> }> {
	const origin = normalizeCubiOrigin(options.siteUrl);
	const { token } = resolveCubiBearerToken(origin);
	if (!token) {
		return {
			ok: false,
			status: 401,
			response: { error: 'missing_cubi_bearer_token', hint: 'Sign in with cubi-bridge or store a Sentinel token.' }
		};
	}

	const allowedRoot = realpathSync(resolveMediaRoot());
	const resolvedPath = realpathSync(resolve(options.localFilePath));
	if (resolvedPath !== allowedRoot && !resolvedPath.startsWith(`${allowedRoot}/`)) {
		return { ok: false, status: 403, response: { error: 'media_root_escape_refused' } };
	}

	const bytes = readFileSync(resolvedPath);
	const computedHash = options.fileHash?.trim().toLowerCase() || createHash('sha256').update(bytes).digest('hex');

	const params = new URLSearchParams({
		zone: 'shared_rendition',
		hint: options.hint,
		contentDid: options.contentDid.trim(),
		fileHash: computedHash,
		fileName: basename(resolvedPath)
	});

	const res = await fetch(`${origin}/api/workspace/renditions?${params.toString()}`, {
		method: 'PUT',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/octet-stream'
		},
		body: bytes
	});

	let parsed: Record<string, unknown>;
	try {
		parsed = (await res.json()) as Record<string, unknown>;
	} catch {
		parsed = { rawStatus: res.status };
	}
	return { ok: res.ok, status: res.status, response: parsed };
}

export function detectOcmeMimeType(filePath: string): string {
	const ext = extname(filePath).toLowerCase();
	if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
	if (ext === '.mov') return 'video/quicktime';
	if (ext === '.webm') return 'video/webm';
	if (ext === '.wav') return 'audio/wav';
	if (ext === '.flac') return 'audio/flac';
	if (ext === '.aif' || ext === '.aiff') return 'audio/aiff';
	if (ext === '.mp3') return 'audio/mpeg';
	if (ext === '.ogg') return 'audio/ogg';
	if (ext === '.opus') return 'audio/opus';
	if (ext === '.m4a') return 'audio/mp4';
	return 'application/octet-stream';
}

export function detectOcmeMediaType(mimeType: string): 'audio' | 'video' {
	return mimeType.toLowerCase().startsWith('audio/') ? 'audio' : 'video';
}

function isCanonicalWebVhDid(did: string | null | undefined): did is string {
	return typeof did === 'string' && did.startsWith('did:webvh:');
}

function unwrapGatewayData(payload: unknown): Record<string, unknown> {
	if (payload && typeof payload === 'object') {
		const rec = payload as Record<string, unknown>;
		if (rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)) {
			return rec.data as Record<string, unknown>;
		}
		return rec;
	}
	return {};
}

export function normalizePresignedUploadParts(
	presignedUrls: unknown,
	totalChunks: number
): Array<{ partNumber: number; url: string | null }> {
	if (!Array.isArray(presignedUrls) || presignedUrls.length === 0) {
		return Array.from({ length: Math.max(0, totalChunks) }, (_, idx) => ({
			partNumber: idx + 1,
			url: null
		}));
	}
	return presignedUrls.map((entry, idx) => {
		if (typeof entry === 'string') {
			return { partNumber: idx + 1, url: entry.trim() || null };
		}
		if (entry && typeof entry === 'object') {
			const rec = entry as { partNumber?: unknown; url?: unknown };
			return {
				partNumber: Number.isInteger(rec.partNumber) ? Number(rec.partNumber) : idx + 1,
				url: typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : null
			};
		}
		return { partNumber: idx + 1, url: null };
	});
}

function extractShowrunnerFromSiteDid(siteDid: string): {
	showrunnerDid: string | null;
	showrunnerSlug: string | null;
} {
	const m = /:showrunner:([^:]+):site:/.exec(siteDid);
	if (!m || !m[1]) return { showrunnerDid: null, showrunnerSlug: null };
	const marker = ':site:';
	const idx = siteDid.indexOf(marker);
	return {
		showrunnerSlug: m[1],
		showrunnerDid: idx > 0 ? siteDid.slice(0, idx) : null
	};
}

/**
 * Publish or unpublish an OCME Content DID to/from a concrete Showrunner site DID
 * via RIC Gateway v4.2 `POST /api/content/{encodedDid}/publish-target`.
 */
export async function publishContentToOcmeShowrunnerTarget(options: {
	siteUrl: string;
	gatewayUrl?: string;
	contentDid: string;
	siteDid: string;
	action: 'publish' | 'unpublish';
	showrunnerDid?: string;
	showrunnerSlug?: string;
	publishedSites?: string[];
	reason?: string;
	requesterEmail?: string;
	token?: string;
	fetchImpl?: typeof fetch;
}): Promise<{
	ok: boolean;
	status: number;
	publishedSites: string[];
	reviewPending?: boolean;
	data?: Record<string, unknown>;
	error?: string;
}> {
	const siteDid = options.siteDid.trim();
	if (!siteDid.startsWith('did:')) {
		return {
			ok: false,
			status: 400,
			publishedSites: [],
			error: 'Concrete Showrunner siteDid (starting with "did:") is required.'
		};
	}

	const origin = normalizeCubiOrigin(options.siteUrl);
	const gateway = resolveOcmeGatewayUrl(origin, options.gatewayUrl);
	const resolvedAuth = resolveCubiBearerToken(origin);
	const token = options.token?.trim() || resolvedAuth.token;
	if (!token) {
		return { ok: false, status: 401, publishedSites: [], error: 'missing_cubi_bearer_token' };
	}

	const derived = extractShowrunnerFromSiteDid(siteDid);
	const showrunnerDid =
		options.showrunnerDid?.trim() ||
		derived.showrunnerDid ||
		siteDid.replace(/:site:[^:]+$/, '');
	const showrunnerSlug =
		options.showrunnerSlug?.trim() ||
		derived.showrunnerSlug ||
		siteDid.split(':').filter(Boolean).pop() ||
		siteDid;

	const currentSites = Array.isArray(options.publishedSites)
		? options.publishedSites.filter((s) => typeof s === 'string' && s.trim().length > 0)
		: [];
	const nextSites =
		options.action === 'publish'
			? currentSites.includes(siteDid)
				? [...currentSites]
				: [...currentSites, siteDid]
			: currentSites.filter((s) => s !== siteDid);

	const payload: Record<string, unknown> = {
		siteDid,
		showrunnerDid,
		showrunnerSlug,
		action: options.action,
		publishedSites: nextSites
	};
	if (options.reason?.trim()) payload.reason = options.reason.trim();
	const requesterEmail = options.requesterEmail?.trim() || resolvedAuth.status.email;
	if (requesterEmail) payload.requesterEmail = requesterEmail;

	const fetchImpl = options.fetchImpl ?? fetch;
	const res = await fetchImpl(
		`${gateway}/api/content/${encodeURIComponent(options.contentDid.trim())}/publish-target`,
		{
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify(payload)
		}
	);
	const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok || body.success === false) {
		return {
			ok: false,
			status: !res.ok ? res.status : 502,
			publishedSites: currentSites,
			error:
				(typeof body.error === 'string' && body.error.trim()) ||
				`publish_target_http_${res.status}`
		};
	}

	const data = unwrapGatewayData(body);
	if (res.status === 202) {
		return {
			ok: true,
			status: 202,
			publishedSites: currentSites,
			reviewPending: true,
			data
		};
	}

	return {
		ok: true,
		status: res.status,
		publishedSites: nextSites,
		data
	};
}

function probeMediaMetadata(filePath: string): { durationSeconds: number; width: number; height: number } {
	const ffprobePath = process.env.OPEN_CREATOR_FFPROBE_PATH?.trim() || 'ffprobe';
	const res = spawnSync(
		ffprobePath,
		['-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', filePath],
		{ encoding: 'utf8', timeout: 5000 }
	);
	if (res.status !== 0) return { durationSeconds: 5, width: 0, height: 0 };
	try {
		const parsed = JSON.parse(res.stdout) as {
			format?: { duration?: string };
			streams?: Array<{ width?: number; height?: number }>;
		};
		const dur = Number.parseFloat(parsed.format?.duration ?? '0') || 5;
		const vStream = parsed.streams?.find((s) => Number(s.width) > 0 && Number(s.height) > 0);
		return {
			durationSeconds: Number(dur.toFixed(2)),
			width: Number(vStream?.width ?? 0),
			height: Number(vStream?.height ?? 0)
		};
	} catch {
		return { durationSeconds: 5, width: 0, height: 0 };
	}
}

/**
 * Native Direct-to-R2 OCME Upload & Publish (RIC Gateway v4.2 contract):
 * 1. POST /api/upload/check-duplicate -> canonical duplicate short-circuit or reusable storageKey
 * 2. POST /api/upload/init -> presigned R2 URLs + server-authoritative `completedParts` for resume
 * 3. PUT chunks directly to R2 presigned URLs (NO Authorization header!), or fallback POST /api/upload/chunk
 * 4. POST /api/upload/finalize (+ async poll via `pollPath` / `finalizeJobId` if HTTP 202 / `processing`)
 * 5. POST /api/content/{draftDid}/publish -> mints OCME Content DID + 10,000-bps Split Sheet DID
 * 6. Optional: attaches companion audioProxy (.m4a) & peaks.json to your Creator Cubi v2 site!
 */
export async function uploadAndPublishToOcme(options: {
	siteUrl: string;
	gatewayUrl?: string;
	localFilePath: string;
	audioProxyPath?: string | null;
	peaksPath?: string | null;
	title: string;
	description?: string;
	genre?: string;
	keywords?: string[];
	allocations: Array<{
		creatorEmail: string;
		creatorName?: string;
		creatorDid?: string;
		percentage: number;
		shares?: number;
		basisPoints?: number;
		role: 'primary' | 'collaborator' | 'featured';
	}>;
	attachRenditions?: boolean;
	token?: string;
	fetchImpl?: typeof fetch;
	pollDelayMs?: number;
	maxPollAttempts?: number;
}): Promise<{
	ok: boolean;
	contentDid?: string;
	mediaDid?: string;
	splitSheetDid?: string;
	fileHash?: string;
	isDuplicate?: boolean;
	pendingInvites?: number;
	invitationsSent?: number;
	pendingCollaboratorEmails?: string[];
	invitationWarning?: string;
	renditionsAttached?: string[];
	error?: string;
}> {
	const origin = normalizeCubiOrigin(options.siteUrl);
	const gateway = resolveOcmeGatewayUrl(origin, options.gatewayUrl);
	const token = options.token?.trim() || resolveCubiBearerToken(origin).token;
	if (!token) return { ok: false, error: 'missing_cubi_bearer_token' };

	const fetchImpl = options.fetchImpl ?? fetch;
	const pollDelayMs = options.pollDelayMs ?? 1500;
	const maxPollAttempts = options.maxPollAttempts ?? 60;

	const allowedRoot = realpathSync(resolveMediaRoot());
	const filePath = realpathSync(resolve(options.localFilePath));
	if (filePath !== allowedRoot && !filePath.startsWith(`${allowedRoot}/`)) {
		return { ok: false, error: 'media_root_escape_refused' };
	}

	const fileSize = statSync(filePath).size;
	const filename = basename(filePath);
	const mimeType = detectOcmeMimeType(filePath);
	const mediaType = detectOcmeMediaType(mimeType);
	const fileHash = await streamSha256File(filePath);
	const meta = probeMediaMetadata(filePath);

	// 1. Check duplicate on RIC Gateway v4.2
	let reuseStorageKey = '';
	let draftDid = '';
	let isDuplicate = false;
	try {
		const dupRes = await fetchImpl(`${gateway}/api/upload/check-duplicate`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify({ fileHash, fileName: filename, fileSize })
		});
		const dupBody = (await dupRes.json().catch(() => ({}))) as Record<string, unknown>;
		if (dupRes.ok && dupBody.success !== false) {
			const dupData = unwrapGatewayData(dupBody);
			const existingDid = String(dupData.existingContentDid ?? dupData.contentDid ?? '').trim();
			const isPartial = Boolean(dupData.isPartialUpload);
			const existingFiles = Array.isArray(dupData.existingFiles) ? dupData.existingFiles : [];
			const existingStorageKey = String(
				dupData.existingStorageKey ?? existingFiles[0] ?? ''
			).trim();

			if (isCanonicalWebVhDid(existingDid) && !isPartial) {
				draftDid = existingDid;
				isDuplicate = true;
			} else if (dupData.isDuplicate && existingStorageKey) {
				reuseStorageKey = existingStorageKey;
			} else if (existingDid && !isPartial) {
				draftDid = existingDid;
			}
		}
	} catch {
		// Non-fatal: proceed to /api/upload/init if duplicate preflight is unavailable
	}

	let mediaDidFromFinalize: string | undefined;

	// 2. Upload bytes & finalize (unless duplicate canonical DID or existing draft can be reused directly)
	if (!draftDid) {
		let uploadId = 'existing';
		let storageKey = reuseStorageKey;
		const uploadedParts: Array<{ partNumber: number; etag: string }> = [];

		if (!reuseStorageKey) {
			const initRes = await fetchImpl(`${gateway}/api/upload/init`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${token}`
				},
				body: JSON.stringify({
					filename,
					mimeType,
					fileSize,
					fileHash,
					clientProfile: 'desktop'
				})
			});
			const initBody = (await initRes.json().catch(() => ({}))) as Record<string, unknown>;
			const initData = unwrapGatewayData(initBody);
			if (!initRes.ok || initBody.success === false || !initData.uploadId) {
				return {
					ok: false,
					error:
						(typeof initBody.error === 'string' && initBody.error) ||
						`upload_init_http_${initRes.status}`
				};
			}

			uploadId = String(initData.uploadId);
			storageKey = String(initData.storageKey ?? initData.key ?? '');

			if (uploadId !== 'existing') {
				const chunkSize = Number(initData.chunkSize ?? initData.partSize ?? 8 * 1024 * 1024);
				const totalChunks = Number(
					initData.totalChunks ?? Math.max(1, Math.ceil(fileSize / chunkSize))
				);
				const normalizedParts = normalizePresignedUploadParts(initData.presignedUrls, totalChunks);
				const completedMap = new Map<number, { partNumber: number; etag: string }>();
				if (Array.isArray(initData.completedParts)) {
					for (const cp of initData.completedParts as Array<{ partNumber?: unknown; etag?: unknown }>) {
						if (cp && Number.isInteger(cp.partNumber) && typeof cp.etag === 'string') {
							completedMap.set(Number(cp.partNumber), {
								partNumber: Number(cp.partNumber),
								etag: cp.etag.replace(/"/g, '').trim()
							});
						}
					}
				}

				// 3. Direct-to-R2 presigned PUT chunks (NO Authorization header!) or /api/upload/chunk fallback
				const fd = openSync(filePath, 'r');
				try {
					for (const part of normalizedParts) {
						const existingPart = completedMap.get(part.partNumber);
						if (existingPart) {
							uploadedParts.push(existingPart);
							continue;
						}
						const offset = (part.partNumber - 1) * chunkSize;
						const len = Math.min(chunkSize, fileSize - offset);
						if (len <= 0) continue;
						const buf = Buffer.alloc(len);
						readSync(fd, buf, 0, len, offset);

						if (part.url) {
							let parsedPartUrl: URL;
							try {
								parsedPartUrl = new URL(part.url);
							} catch {
								return { ok: false, error: `r2_chunk_${part.partNumber}_invalid_url` };
							}
							const gatewayOrigin = new URL(gateway).origin;
							const isSafePartUrl =
								parsedPartUrl.protocol === 'https:' ||
								(parsedPartUrl.protocol === 'http:' &&
									parsedPartUrl.origin === gatewayOrigin &&
									isLoopbackHostname(parsedPartUrl.hostname));
							if (!isSafePartUrl) {
								return { ok: false, error: `r2_chunk_${part.partNumber}_unsafe_url` };
							}
							const putRes = await fetchImpl(parsedPartUrl.toString(), {
								method: 'PUT',
								body: buf
							});
							if (!putRes.ok) {
								return { ok: false, error: `r2_chunk_${part.partNumber}_http_${putRes.status}` };
							}
							const etag = (putRes.headers.get('etag') || '').replace(/"/g, '').trim();
							if (!etag) return { ok: false, error: `r2_chunk_${part.partNumber}_missing_etag` };
							uploadedParts.push({ partNumber: part.partNumber, etag });
						} else {
							const query = new URLSearchParams({
								uploadId,
								storageKey,
								partNumber: String(part.partNumber)
							});
							const chunkRes = await fetchImpl(`${gateway}/api/upload/chunk?${query.toString()}`, {
								method: 'POST',
								headers: {
									'content-type': 'application/octet-stream',
									authorization: `Bearer ${token}`
								},
								body: buf
							});
							const chunkBody = (await chunkRes.json().catch(() => ({}))) as Record<string, unknown>;
							const chunkData = unwrapGatewayData(chunkBody);
							if (!chunkRes.ok || chunkBody.success === false) {
								return {
									ok: false,
									error:
										(typeof chunkBody.error === 'string' && chunkBody.error) ||
										`proxied_chunk_${part.partNumber}_http_${chunkRes.status}`
								};
							}
							const etag = String(chunkData.etag ?? '').replace(/"/g, '').trim();
							if (!etag) return { ok: false, error: `proxied_chunk_${part.partNumber}_missing_etag` };
							uploadedParts.push({ partNumber: part.partNumber, etag });
						}
					}
				} finally {
					closeSync(fd);
				}
				uploadedParts.sort((a, b) => a.partNumber - b.partNumber);
			}
		}

		// 4. Finalize multipart upload (RIC Gateway v4.2 sync 200 or async 202 `finalizeJobId` + `pollPath`)
		const finRes = await fetchImpl(`${gateway}/api/upload/finalize`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify({
				uploadId,
				storageKey,
				parts: uploadId === 'existing' ? [] : uploadedParts,
				metadata: {
					title: options.title.trim(),
					...(options.description?.trim() ? { description: options.description.trim() } : {}),
					filename,
					mimeType,
					fileSize,
					fileHash,
					mediaType,
					genre: options.genre?.trim() || 'music_video',
					...(options.keywords?.length ? { keywords: options.keywords } : {}),
					durationSeconds: meta.durationSeconds,
					...(meta.width > 0 ? { width: meta.width } : {}),
					...(meta.height > 0 ? { height: meta.height } : {})
				}
			})
		});
		const finBody = (await finRes.json().catch(() => ({}))) as Record<string, unknown>;
		if ((finRes.status !== 200 && finRes.status !== 202) || finBody.success === false) {
			return {
				ok: false,
				error:
					(typeof finBody.error === 'string' && finBody.error) ||
					`upload_finalize_http_${finRes.status}`
			};
		}

		let finData = unwrapGatewayData(finBody);
		draftDid = String(finData.draftId ?? finData.contentDid ?? finData.did ?? '').trim();
		mediaDidFromFinalize =
			typeof finData.mediaDid === 'string' && finData.mediaDid.trim()
				? finData.mediaDid.trim()
				: undefined;

		const jobId = String(finData.finalizeJobId ?? finData.jobId ?? '').trim();
		const pollPathRaw =
			typeof finData.pollPath === 'string' && finData.pollPath.trim()
				? finData.pollPath.trim()
				: jobId
					? `/api/upload/finalize/status?jobId=${encodeURIComponent(jobId)}`
					: '';

		if (!draftDid && pollPathRaw) {
			let parsedPollUrl: URL;
			try {
				parsedPollUrl = new URL(pollPathRaw, gateway);
			} catch {
				return { ok: false, error: 'unsafe_finalize_poll_url' };
			}
			const gatewayOrigin = new URL(gateway).origin;
			if (
				parsedPollUrl.origin !== gatewayOrigin ||
				!parsedPollUrl.pathname.startsWith('/api/upload/finalize') ||
				parsedPollUrl.username !== '' ||
				parsedPollUrl.password !== ''
			) {
				return { ok: false, error: 'unsafe_finalize_poll_url' };
			}
			const pollUrl = parsedPollUrl.toString();
			for (let i = 0; i < maxPollAttempts; i++) {
				if (pollDelayMs > 0) {
					await new Promise((r) => setTimeout(r, pollDelayMs));
				}
				const pollRes = await fetchImpl(pollUrl, {
					headers: { authorization: `Bearer ${token}` }
				});
				const pollBody = (await pollRes.json().catch(() => ({}))) as Record<string, unknown>;
				if (!pollRes.ok || pollBody.success === false) {
					return {
						ok: false,
						error:
							(typeof pollBody.error === 'string' && pollBody.error) ||
							`async_finalize_poll_http_${pollRes.status}`
					};
				}
				const pollData = unwrapGatewayData(pollBody);
				const pollStatus = String(pollData.status ?? '').toLowerCase();
				if (pollStatus === 'succeeded' || pollStatus === 'completed') {
					const resultObj =
						pollData.result && typeof pollData.result === 'object'
							? (pollData.result as Record<string, unknown>)
							: pollData;
					draftDid = String(
						resultObj.draftId ?? resultObj.contentDid ?? resultObj.did ?? ''
					).trim();
					if (typeof resultObj.mediaDid === 'string' && resultObj.mediaDid.trim()) {
						mediaDidFromFinalize = resultObj.mediaDid.trim();
					}
					break;
				}
				if (pollStatus === 'failed') {
					return {
						ok: false,
						error: String(pollData.error ?? 'async_finalize_failed')
					};
				}
			}
		}
		if (!draftDid) return { ok: false, error: 'finalize_did_not_return_content_did' };
	}

	// 5. Publish draft content + mint OCME Split Sheet DID (skip if already canonical did:webvh:)
	let contentDid = draftDid;
	let mediaDid = mediaDidFromFinalize;
	let splitSheetDid: string | undefined;
	let pendingInvites = 0;
	let invitationsSent = 0;
	let pendingCollaboratorEmails: string[] = [];
	let invitationWarning: string | undefined;

	if (!isCanonicalWebVhDid(draftDid)) {
		const hasExplicitBps = options.allocations.every(
			(a) =>
				(typeof a.shares === 'number' && Number.isInteger(a.shares) && a.shares > 0) ||
				(typeof a.basisPoints === 'number' && Number.isInteger(a.basisPoints) && a.basisPoints > 0)
		);
		const normalizedAllocations = options.allocations.map((a) => {
			const shares = a.shares ?? a.basisPoints;
			return {
				creatorEmail: a.creatorEmail,
				...(a.creatorName ? { creatorName: a.creatorName } : {}),
				...(a.creatorDid ? { creatorDid: a.creatorDid } : {}),
				percentage: a.percentage,
				...(hasExplicitBps && typeof shares === 'number' ? { shares } : {}),
				role: a.role
			};
		});

		const pubRes = await fetchImpl(`${gateway}/api/content/${encodeURIComponent(draftDid)}/publish`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify({
				title: options.title.trim(),
				...(options.description?.trim() ? { description: options.description.trim() } : {}),
				genre: options.genre?.trim() || 'music_video',
				...(options.keywords?.length ? { keywords: options.keywords } : {}),
				mediaType,
				surfaceClass: 'personal_upload',
				splitSheet: {
					...(hasExplicitBps ? { shareScale: 10000 } : {}),
					allocations: normalizedAllocations
				}
			})
		});
		const pubBody = (await pubRes.json().catch(() => ({}))) as {
			success?: boolean;
			data?: {
				contentDid?: string;
				mediaDid?: string;
				splitSheetDid?: string;
				pendingInvites?: number;
				invitationsSent?: number;
				pendingCollaboratorEmails?: string[];
				invitationWarning?: string;
			};
			error?: string;
		};
		if (!pubRes.ok || pubBody.success === false || !pubBody.data?.contentDid) {
			return { ok: false, error: pubBody.error || `ocme_publish_http_${pubRes.status}` };
		}

		contentDid = pubBody.data.contentDid;
		mediaDid = pubBody.data.mediaDid ?? mediaDid;
		splitSheetDid = pubBody.data.splitSheetDid;
		pendingInvites = pubBody.data.pendingInvites ?? 0;
		invitationsSent = pubBody.data.invitationsSent ?? 0;
		pendingCollaboratorEmails = pubBody.data.pendingCollaboratorEmails ?? [];
		invitationWarning = pubBody.data.invitationWarning;
	}

	const renditionsAttached: string[] = [];

	// 6. Optional: Auto-attach companion audio proxy (.m4a) & peaks.json to your CubiCube
	if (options.attachRenditions !== false) {
		if (options.audioProxyPath && existsSync(options.audioProxyPath)) {
			const r = await uploadRenditionToCreatorCubi({
				siteUrl: origin,
				localFilePath: options.audioProxyPath,
				hint: 'audio_proxy',
				contentDid,
				fileHash
			});
			if (r.ok) renditionsAttached.push('stream.m4a');
		}
		if (options.peaksPath && existsSync(options.peaksPath)) {
			const r = await uploadRenditionToCreatorCubi({
				siteUrl: origin,
				localFilePath: options.peaksPath,
				hint: 'peaks_json',
				contentDid,
				fileHash
			});
			if (r.ok) renditionsAttached.push('peaks.json');
		}
	}

	return {
		ok: true,
		contentDid,
		mediaDid,
		splitSheetDid,
		fileHash,
		...(isDuplicate ? { isDuplicate: true } : {}),
		pendingInvites,
		invitationsSent,
		pendingCollaboratorEmails,
		invitationWarning,
		renditionsAttached
	};
}

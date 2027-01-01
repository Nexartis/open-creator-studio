// SPDX-License-Identifier: MIT
// Direct Creator Cubi v2 + Native OCME (RIC Gateway) Client for Open Creator Studio.
// - Discovers /.well-known/mcp.json & /api/health
// - Resolves Sentinel Bearer JWT from OS keyring (`secret-tool` / macOS Keychain)
//   or an existing local `cubi-bridge` session (`$XDG_CONFIG_HOME/nexartis-cubi-bridge/session*.json`)
// - Calls POST /api/mcp (`tools/list`, `tools/call`) to manage CubiCube Cloud Collections & Releases
// - Executes native direct-to-R2 multipart OCME uploads (RIC Gateway v4.2 contract) + rendition attach

import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	closeSync,
	constants,
	createReadStream,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { assertPathWithinMediaRoots } from '@open-creator-studio/desktop-shell';
import {
	buildC2paDualBindingClaim,
	type C2paOriginAttribution,
	deduplicateC2paIngredients
} from '@open-creator-studio/platform-ports';
import { deleteKeyringSecret, getKeyringSecret, setKeyringSecret } from '$lib/server/keyring';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import { assertSafeOutboundUrl, isLoopbackHostname, isPrivateOrMetadataHostname } from '$lib/server/net-guard';
import { omarchyMediaSidecarPathFor } from '$lib/server/omarchy-media-sidecar';
import {
	type CanonicalOriginAttribution,
	loadValidatedOriginSidecar,
	type OriginAttribution,
	validateOriginAttribution
} from '$lib/server/origin-attribution';
import { canSendWithoutRenderReceipt, waveBuses } from './wav-receipt';
import { currentPassedRender } from './render-eligibility';
import { completeAudioProxy, completeVideoProxy, probeMediaMetadata } from '$lib/server/upload-measurement';
import { readUploadPart, sameUploadSource, uploadSourceStamp } from '$lib/server/verified-upload';
import { streamSha256File } from '$lib/server/process-guard';
import { getStudioStore, resolveMediaRoot, type StudioStore } from '$lib/server/studio-store';
import {
	changedSourceMessage,
	contributingImports,
	observeMasterInputs,
	reviewSources,
	sourceBinding,
	type SourceObservations
} from '$lib/server/master-sources';
import { conflictsWithSource, planContributions, renderTimingKey } from '$lib/server/timeline-cues';
import { resolveDefaultCubiSiteUrl } from '$lib/studio/config';

const KEYRING_SERVICE = 'open-creator-studio-cubi';
const KEYRING_ACCOUNT = 'sentinel-bearer';
const KEYRING_REFRESH_ACCOUNT = 'sentinel-refresh';
const PAIRED_CUBI_EMAIL_META_KEY = 'paired_cubi_email_v1';
const PAIRED_CUBI_PLANE_META_KEY = 'paired_cubi_plane_v1';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const CUBI_USER_AGENT = 'OpenCreatorStudio/1.0 (Nexartis-CubiBridge/1.0)';
const MAX_CUBI_BRIDGE_BYTES = 64 * 1024;
const TOKEN_EXPIRY_SKEW_MS = 30_000;

export type CubiPlane = 'dev' | 'prod';

export function resolveCubiPlane(siteUrl?: string): CubiPlane {
	if (!siteUrl) return 'prod';
	try {
		const host = new URL(siteUrl).hostname.toLowerCase();
		if (
			isLoopbackHostname(host) ||
			host.startsWith('dev.') ||
			host.includes('.dev.') ||
			host.endsWith('.cubicubes.ai')
		) {
			return 'dev';
		}
	} catch {
		// Unparseable origin conservatively resolves to prod
	}
	return 'prod';
}

function keyringAccountFor(baseAccount: string, plane: CubiPlane): string {
	return `${baseAccount}:${plane}`;
}

function isJwtOrBridgeExpired(token: string, expiresAt?: string): boolean {
	if (expiresAt) {
		const expMs = Date.parse(expiresAt);
		if (Number.isFinite(expMs)) {
			return expMs <= Date.now() + TOKEN_EXPIRY_SKEW_MS;
		}
	}
	const parts = token.split('.');
	if (parts.length === 3 && parts[1]) {
		try {
			const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
			const payload = JSON.parse(payloadJson) as { exp?: unknown };
			if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
				return payload.exp * 1000 <= Date.now() + TOKEN_EXPIRY_SKEW_MS;
			}
		} catch {
			// opaque non-JSON payload; treat as non-expired unless expiresAt set
		}
	}
	return false;
}

function isOwnerPrivateBridgeDir(dirPath: string): boolean {
	try {
		const lst = lstatSync(dirPath);
		if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
		if (process.platform !== 'win32') {
			if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) return false;
			if ((lst.mode & 0o077) !== 0) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function readOwnerPrivateSessionText(fullPath: string): string | null {
	let fd: number | null = null;
	try {
		const pre = lstatSync(fullPath);
		if (pre.isSymbolicLink() || !pre.isFile()) return null;
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
		fd = openSync(fullPath, flags);
		const fst = fstatSync(fd);
		if (!fst.isFile() || fst.size <= 0 || fst.size > MAX_CUBI_BRIDGE_BYTES) return null;
		if (process.platform !== 'win32') {
			if (typeof process.getuid === 'function' && fst.uid !== process.getuid()) return null;
			if ((fst.mode & 0o077) !== 0) return null;
		}
		return readFileSync(fd, 'utf8');
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error
			}
		}
	}
}

export interface CubiAuthStatus {
	configured: boolean;
	source: 'env' | 'keyring' | 'cubi-bridge-session' | 'none';
	sessionHint?: string;
	email?: string;
	hasRefreshToken?: boolean;
	expiresAt?: string;
}

export interface OcmeShowrunnerSite {
	siteDid: string;
	showrunnerDid: string;
	showrunnerSlug: string;
	name: string;
	domain: string;
}

interface PendingSentinelLoginSession {
	id: string;
	origin: string;
	email: string;
	cookies: string[];
	transactionId?: string;
	clientToken?: string;
	createdAt: number;
}

const pendingSentinelLogins = new Map<string, PendingSentinelLoginSession>();
const LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;

function prunePendingLogins(): void {
	const cutoff = Date.now() - LOGIN_SESSION_TTL_MS;
	for (const [id, session] of pendingSentinelLogins.entries()) {
		if (session.createdAt < cutoff) pendingSentinelLogins.delete(id);
	}
}

function extractSetCookies(headers: Headers): string[] {
	const rawList: string[] = [];
	const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
	if (typeof anyHeaders.getSetCookie === 'function') {
		rawList.push(...anyHeaders.getSetCookie());
	} else {
		const single = headers.get('set-cookie');
		if (single) rawList.push(single);
	}
	return rawList.map((c) => c.split(';')[0]?.trim() || '').filter((pair) => pair.includes('='));
}

function extractCookieValue(cookiePairs: string[], names: string[]): string | null {
	for (const pair of cookiePairs) {
		const idx = pair.indexOf('=');
		if (idx <= 0) continue;
		const key = pair.slice(0, idx).trim();
		const val = pair.slice(idx + 1).trim();
		if (names.includes(key) && val) {
			try {
				return decodeURIComponent(val);
			} catch {
				return val;
			}
		}
	}
	return null;
}

function readCubiBridgeToken(
	siteUrl?: string,
	options?: { allowExpiredForRefresh?: boolean }
): { token: string; refreshToken?: string; hint: string; email?: string; expiresAt?: string } | null {
	const xdgConfig = process.env.XDG_CONFIG_HOME?.trim();
	const configBase = xdgConfig && xdgConfig.length > 0 ? xdgConfig : join(homedir(), '.config');
	const dir = join(configBase, 'nexartis-cubi-bridge');
	if (!isOwnerPrivateBridgeDir(dir)) return null;
	const targetPlane = resolveCubiPlane(siteUrl);
	const candidates =
		targetPlane === 'dev' ? ['session-dev.json'] : ['session-prod.json', 'session.json'];

	for (const file of candidates) {
		const full = join(dir, file);
		const rawText = readOwnerPrivateSessionText(full);
		if (!rawText) continue;
		try {
			const parsed = JSON.parse(rawText) as {
				accessToken?: string;
				access_token?: string;
				token?: string;
				refreshToken?: string;
				refresh_token?: string;
				expiresAt?: string;
				plane?: string;
				email?: string;
				user?: { email?: string };
			};
			if (typeof parsed.plane === 'string' && parsed.plane.trim()) {
				if (parsed.plane.trim().toLowerCase() !== targetPlane) continue;
			}
			const tok = (parsed.accessToken || parsed.access_token || parsed.token || '').trim();
			const refTok = (parsed.refreshToken || parsed.refresh_token || '').trim();
			if (!tok) continue;
			if (!options?.allowExpiredForRefresh && isJwtOrBridgeExpired(tok, parsed.expiresAt)) {
				continue;
			}
			return {
				token: tok,
				...(refTok ? { refreshToken: refTok } : {}),
				hint: `~/.config/nexartis-cubi-bridge/${file}`,
				email: parsed.email || parsed.user?.email,
				...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {})
			};
		} catch {
			// ignore malformed session
		}
	}
	return null;
}

function readKeyringSecret(account: string): string | null {
	try {
		return getKeyringSecret(KEYRING_SERVICE, account).secret;
	} catch {
		return null;
	}
}

function writeKeyringSecret(
	account: string,
	label: string,
	cleaned: string
): { ok: boolean; backend: string; error?: string } {
	try {
		const res = setKeyringSecret(KEYRING_SERVICE, account, cleaned, { label });
		return {
			ok: res.ok,
			backend: res.store,
			...(res.error ? { error: res.error } : {})
		};
	} catch (err) {
		return { ok: false, backend: 'error', error: err instanceof Error ? err.message : String(err) };
	}
}

export function registerPairedCubiEmail(email: string | null | undefined): void {
	const cleaned = (email ?? '').trim().toLowerCase();
	if (!cleaned?.includes('@')) return;
	try {
		getStudioStore().setMeta(PAIRED_CUBI_EMAIL_META_KEY, cleaned);
	} catch {
		// Best-effort metadata hint
	}
}

function readPairedCubiEmail(): string | undefined {
	try {
		const val = getStudioStore().getMeta(PAIRED_CUBI_EMAIL_META_KEY)?.trim();
		return val?.includes('@') ? val : undefined;
	} catch {
		return undefined;
	}
}

function readPairedCubiPlane(): CubiPlane | undefined {
	try {
		const val = getStudioStore().getMeta(PAIRED_CUBI_PLANE_META_KEY)?.trim().toLowerCase();
		return val === 'dev' || val === 'prod' ? val : undefined;
	} catch {
		return undefined;
	}
}

function readKeyringToken(siteUrl?: string): string | null {
	const targetPlane = resolveCubiPlane(siteUrl);
	const scoped = readKeyringSecret(keyringAccountFor(KEYRING_ACCOUNT, targetPlane));
	if (scoped) return scoped;
	if (readPairedCubiPlane() === targetPlane) {
		return readKeyringSecret(KEYRING_ACCOUNT);
	}
	return null;
}

function readKeyringRefreshToken(siteUrl?: string): string | null {
	const targetPlane = resolveCubiPlane(siteUrl);
	const scoped = readKeyringSecret(keyringAccountFor(KEYRING_REFRESH_ACCOUNT, targetPlane));
	if (scoped) return scoped;
	if (readPairedCubiPlane() === targetPlane) {
		return readKeyringSecret(KEYRING_REFRESH_ACCOUNT);
	}
	return null;
}

export function resolveCubiRefreshToken(siteUrl?: string): string | null {
	if (siteUrl && !isTrustedCubiTokenOrigin(siteUrl)) {
		return null;
	}
	const envRef = process.env.CUBI_REFRESH_TOKEN?.trim();
	if (envRef) return envRef;
	const keyringRef = readKeyringRefreshToken(siteUrl);
	if (keyringRef) return keyringRef;
	const bridge = readCubiBridgeToken(siteUrl, { allowExpiredForRefresh: true });
	return bridge?.refreshToken ?? null;
}

export function resolveCubiBearerToken(siteUrl?: string): { token: string | null; status: CubiAuthStatus } {
	if (siteUrl && !isTrustedCubiTokenOrigin(siteUrl)) {
		return { token: null, status: { configured: false, source: 'none', hasRefreshToken: false } };
	}
	const hasRefreshToken = Boolean(resolveCubiRefreshToken(siteUrl));
	const envTok = process.env.CUBI_BEARER_TOKEN?.trim();
	if (envTok) {
		return { token: envTok, status: { configured: true, source: 'env', hasRefreshToken } };
	}
	const keyringTok = readKeyringToken(siteUrl);
	if (keyringTok) {
		const bridge = readCubiBridgeToken(siteUrl);
		const resolvedEmail = readPairedCubiEmail() || bridge?.email;
		return {
			token: keyringTok,
			status: {
				configured: true,
				source: 'keyring',
				hasRefreshToken,
				...(resolvedEmail ? { email: resolvedEmail } : {})
			}
		};
	}
	const bridge = readCubiBridgeToken(siteUrl);
	if (bridge) {
		return {
			token: bridge.token,
			status: {
				configured: true,
				source: 'cubi-bridge-session',
				sessionHint: bridge.hint,
				hasRefreshToken: Boolean(bridge.refreshToken || hasRefreshToken),
				...(bridge.email ? { email: bridge.email } : {}),
				...(bridge.expiresAt ? { expiresAt: bridge.expiresAt } : {})
			}
		};
	}
	return { token: null, status: { configured: false, source: 'none', hasRefreshToken } };
}

function clearAllKeyringCubiAccounts(): { accessClearedOk: boolean; refreshClearedOk: boolean } {
	let accessClearedOk = true;
	let refreshClearedOk = true;
	for (const acct of [
		KEYRING_ACCOUNT,
		keyringAccountFor(KEYRING_ACCOUNT, 'dev'),
		keyringAccountFor(KEYRING_ACCOUNT, 'prod')
	]) {
		try {
			const res = deleteKeyringSecret(KEYRING_SERVICE, acct);
			if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
				accessClearedOk = false;
			}
		} catch {
			// ignore missing secret
		}
	}
	for (const acct of [
		KEYRING_REFRESH_ACCOUNT,
		keyringAccountFor(KEYRING_REFRESH_ACCOUNT, 'dev'),
		keyringAccountFor(KEYRING_REFRESH_ACCOUNT, 'prod')
	]) {
		try {
			const res = deleteKeyringSecret(KEYRING_SERVICE, acct);
			if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
				refreshClearedOk = false;
			}
		} catch {
			// ignore missing secret
		}
	}
	return { accessClearedOk, refreshClearedOk };
}

export function clearCubiSession(): { ok: boolean } {
	clearAllKeyringCubiAccounts();
	try {
		getStudioStore().setMeta(PAIRED_CUBI_EMAIL_META_KEY, '');
		getStudioStore().setMeta(PAIRED_CUBI_PLANE_META_KEY, '');
	} catch {
		// ignore store unavailable
	}
	return { ok: true };
}

export function saveCubiBearerToken(
	rawToken: string,
	siteUrl?: string
): { ok: boolean; backend: string; error?: string } {
	const cleaned = rawToken.replace(/^Bearer\s+/i, '').trim();
	if (cleaned.length < 16) {
		return { ok: false, backend: 'none', error: 'Token looks too short (expected Sentinel JWT).' };
	}
	const plane = resolveCubiPlane(siteUrl);
	const saved = writeKeyringSecret(
		keyringAccountFor(KEYRING_ACCOUNT, plane),
		`Human Creativity Studio (Creator Cubi v2 ${plane})`,
		cleaned
	);
	if (saved.ok) {
		try {
			getStudioStore().setMeta(PAIRED_CUBI_PLANE_META_KEY, plane);
		} catch {
			// Best-effort metadata hint
		}
	}
	return saved;
}

export function saveCubiRefreshToken(
	rawToken: string,
	siteUrl?: string
): { ok: boolean; backend: string; error?: string } {
	const cleaned = rawToken.trim();
	if (cleaned.length < 12) {
		return { ok: false, backend: 'none', error: 'Refresh token looks too short.' };
	}
	const plane = resolveCubiPlane(siteUrl);
	return writeKeyringSecret(
		keyringAccountFor(KEYRING_REFRESH_ACCOUNT, plane),
		`Human Creativity Studio (Creator Cubi v2 Refresh ${plane})`,
		cleaned
	);
}

export function clearCubiAuthTokens(siteUrl?: string): {
	ok: boolean;
	clearedKeyring: boolean;
	fallbackRemaining: boolean;
	remainingSource: CubiAuthStatus['source'];
	sessionHint?: string;
} {
	const { accessClearedOk, refreshClearedOk } = clearAllKeyringCubiAccounts();
	try {
		getStudioStore().setMeta(PAIRED_CUBI_EMAIL_META_KEY, '');
		getStudioStore().setMeta(PAIRED_CUBI_PLANE_META_KEY, '');
	} catch {
		// Best-effort metadata cleanup
	}
	const after = resolveCubiBearerToken(siteUrl);
	return {
		ok: accessClearedOk && refreshClearedOk,
		clearedKeyring: accessClearedOk && refreshClearedOk,
		fallbackRemaining: after.status.configured,
		remainingSource: after.status.source,
		...(after.status.sessionHint ? { sessionHint: after.status.sessionHint } : {})
	};
}

export function normalizeCubiOrigin(rawUrl: string): string {
	const parsed = new URL(rawUrl.trim());
	if (parsed.username || parsed.password) {
		throw new Error('Credentials in Creator Cubi origin URL are not allowed.');
	}
	if (!['https:', 'http:'].includes(parsed.protocol)) {
		throw new Error('Only http:// or https:// Creator Cubi origins are allowed.');
	}
	if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
		throw new Error(
			'Plaintext http:// Creator Cubi origins are only allowed for loopback hosts (localhost, 127.0.0.1, ::1).'
		);
	}
	if (!isLoopbackHostname(parsed.hostname) && isPrivateOrMetadataHostname(parsed.hostname)) {
		throw new Error(`Private or metadata Creator Cubi host refused: ${parsed.hostname}`);
	}
	return parsed.origin;
}

/**
 * Validates that a browser-facing Showrunner HITL approval URL uses ONLY `https:` (public)
 * or loopback `http:`, rejecting `javascript:`, `data:`, embedded credentials, and private/metadata IPs.
 */
export function validateSafeApprovalUrl(rawUrl: string | undefined | null): string | null {
	if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		return null;
	}
	if (parsed.username || parsed.password) return null;
	if (parsed.protocol === 'https:') {
		if (isPrivateOrMetadataHostname(parsed.hostname)) return null;
		return parsed.toString();
	}
	if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
		return parsed.toString();
	}
	return null;
}

const PAIRED_ORIGINS_META_KEY = 'paired_cubi_origins_v1';

export function listTrustedPairedCubiOrigins(): string[] {
	try {
		const raw = getStudioStore().getMeta(PAIRED_ORIGINS_META_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
			: [];
	} catch {
		return [];
	}
}

export function registerTrustedCubiOrigin(origin: string): void {
	const normalized = normalizeCubiOrigin(origin);
	if (!normalized) return;
	try {
		const store = getStudioStore();
		const existing = new Set(listTrustedPairedCubiOrigins());
		existing.add(normalized);
		store.setMeta(PAIRED_ORIGINS_META_KEY, JSON.stringify(Array.from(existing).slice(-32)));
	} catch {
		// Best-effort persistence
	}
}

const TRUSTED_CANONICAL_CUBI_HOSTS = new Set([
	'cubicube.com',
	'www.cubicube.com',
	'dev.cubicube.com',
	'cubicubes.ai',
	'www.cubicubes.ai',
	'creatorcubi.link',
	'www.creatorcubi.link',
	'cubisync.link',
	'www.cubisync.link',
	'creatorcubi.test',
	'www.creatorcubi.test'
]);

export function listConfiguredTrustedCubiOrigins(): string[] {
	const origins = new Set<string>();
	for (const candidate of (process.env.OPEN_CREATOR_TRUSTED_CUBI_ORIGINS ?? '').split(',')) {
		try {
			origins.add(new URL(candidate.trim()).origin);
		} catch {
			// Ignore invalid configured entries.
		}
	}
	return [...origins];
}

/**
 * Returns true if `origin` is trusted to automatically receive the stored Sentinel Bearer JWT
 * during an unauthenticated probe (loopback, configured default Cubi origin, explicit allowlist env,
 * operator-paired custom origins persisted in SQLite, or exact canonical control-plane domains).
 * Explicitly rejects `--preview.` workers and arbitrary tenant subdomains.
 */
export function isTrustedCubiTokenOrigin(origin: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(origin);
	} catch {
		return false;
	}
	const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (host.includes('--preview.')) return false;
	if (isLoopbackHostname(host)) return true;
	try {
		const defOrigin = new URL(resolveDefaultCubiSiteUrl()).origin;
		if (parsed.origin === defOrigin) return true;
	} catch {
		// ignore malformed default
	}
	if (listConfiguredTrustedCubiOrigins().includes(parsed.origin)) return true;
	for (const paired of listTrustedPairedCubiOrigins()) {
		try {
			if (new URL(paired).origin === parsed.origin) return true;
		} catch {
			// ignore invalid stored entry
		}
	}
	return TRUSTED_CANONICAL_CUBI_HOSTS.has(host);
}

const RIC_GATEWAYS = { dev: 'https://gateway-dev.theric.link', prod: 'https://gateway.theric.link' };

export function resolveOcmeGatewayUrl(siteUrl: string, explicitGateway?: string): string {
	if (explicitGateway?.trim()) return normalizeCubiOrigin(explicitGateway);
	const isDev = /dev\.|\.cubicubes\.ai|localhost|127\.0\.0\.1/i.test(siteUrl);
	return isDev ? RIC_GATEWAYS.dev : RIC_GATEWAYS.prod;
}

function parseMcpToolResult(body: Record<string, unknown>): unknown {
	const result = body.result as
		| { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown; isError?: boolean }
		| undefined;
	if (result && result.structuredContent !== undefined) {
		return result.structuredContent;
	}
	const text = result?.content?.find((c) => typeof c.text === 'string')?.text;
	if (!text) return result ?? body;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

export async function startSentinelLogin(
	cubiSiteUrl: string,
	email: string,
	options?: { rememberMe?: boolean; redirectTo?: string; fetchImpl?: typeof fetch }
): Promise<{
	ok: boolean;
	origin: string;
	email: string;
	loginSessionId?: string;
	transactionId?: string;
	message?: string;
	error?: string;
}> {
	const origin = normalizeCubiOrigin(cubiSiteUrl);
	const cleanEmail = email.trim().toLowerCase();
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
		return { ok: false, origin, email: cleanEmail, error: 'invalid_email' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 10_000);
	try {
		const res = await fetchImpl(`${origin}/api/auth/start-login`, {
			method: 'POST',
			redirect: 'error',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				email: cleanEmail,
				rememberMe: options?.rememberMe !== false,
				redirectTo: options?.redirectTo || '/workspace'
			}),
			signal: ctrl.signal
		});
		const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		if (!res.ok || body.success === false) {
			return {
				ok: false,
				origin,
				email: cleanEmail,
				error: String(body.error || body.message || `start_login_http_${res.status}`)
			};
		}
		prunePendingLogins();
		const cookies = extractSetCookies(res.headers);
		const transactionId =
			(typeof body.transactionId === 'string' && body.transactionId.trim()) ||
			extractCookieValue(cookies, ['login_transaction_id']) ||
			undefined;
		const clientToken =
			(typeof body.clientToken === 'string' && body.clientToken.trim()) ||
			extractCookieValue(cookies, ['login_client_token']) ||
			undefined;
		if (cookies.length === 0 && !transactionId) {
			return {
				ok: false,
				origin,
				email: cleanEmail,
				error: 'sentinel_start_login_missing_session_cookies'
			};
		}
		const loginSessionId = `sl_${randomUUID()}`;
		pendingSentinelLogins.set(loginSessionId, {
			id: loginSessionId,
			origin,
			email: cleanEmail,
			cookies,
			transactionId,
			clientToken,
			createdAt: Date.now()
		});
		return {
			ok: true,
			origin,
			email: cleanEmail,
			loginSessionId,
			...(transactionId ? { transactionId } : {}),
			message:
				typeof body.message === 'string' && body.message.trim()
					? body.message.trim()
					: 'Magic link sent. Check your inbox and click Verify / Complete Sign-In.'
		};
	} catch (err) {
		return {
			ok: false,
			origin,
			email: cleanEmail,
			error: err instanceof Error ? err.message : String(err)
		};
	} finally {
		clearTimeout(timer);
	}
}

export async function pollOrVerifySentinelSession(
	cubiSiteUrl: string,
	options?: {
		loginSessionId?: string;
		transactionId?: string;
		clientToken?: string;
		accessToken?: string;
		refreshToken?: string;
		persistToKeyring?: boolean;
		fetchImpl?: typeof fetch;
	}
): Promise<{
	ok: boolean;
	authenticated: boolean;
	status: 'authenticated' | 'pending' | 'failed';
	origin: string;
	email?: string;
	backend?: string;
	hasRefreshToken?: boolean;
	error?: string;
}> {
	const origin = normalizeCubiOrigin(cubiSiteUrl);
	const fetchImpl = options?.fetchImpl ?? fetch;
	const persist = options?.persistToKeyring !== false;

	// Fast path: caller pasted/supplied an access token directly to verify + persist
	if (options?.accessToken?.trim()) {
		const tok = options.accessToken.replace(/^Bearer\s+/i, '').trim();
		const saved = persist ? saveCubiBearerToken(tok, origin) : { ok: true, backend: 'memory' };
		if (!saved.ok) {
			return { ok: false, authenticated: false, status: 'failed', origin, error: saved.error };
		}
		if (options.refreshToken?.trim() && persist) {
			saveCubiRefreshToken(options.refreshToken.trim(), origin);
		}
		return {
			ok: true,
			authenticated: true,
			status: 'authenticated',
			origin,
			backend: saved.backend,
			hasRefreshToken: Boolean(options.refreshToken?.trim())
		};
	}

	prunePendingLogins();
	const pending = options?.loginSessionId ? pendingSentinelLogins.get(options.loginSessionId) : undefined;
	const cookiePairs = [...(pending?.cookies ?? [])];
	const txId = options?.transactionId?.trim() || pending?.transactionId;
	const cliTok = options?.clientToken?.trim() || pending?.clientToken;
	if (txId && !cookiePairs.some((c) => c.startsWith('login_transaction_id='))) {
		cookiePairs.push(`login_transaction_id=${encodeURIComponent(txId)}`);
	}
	if (cliTok && !cookiePairs.some((c) => c.startsWith('login_client_token='))) {
		cookiePairs.push(`login_client_token=${encodeURIComponent(cliTok)}`);
	}
	if (cookiePairs.length === 0) {
		return {
			ok: false,
			authenticated: false,
			status: 'failed',
			origin,
			error: 'missing_login_session'
		};
	}

	const cookieHeader = cookiePairs.join('; ');
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 10_000);
	try {
		// Step A: Poll login transaction status
		const pollRes = await fetchImpl(`${origin}/api/auth/poll`, {
			method: 'POST',
			redirect: 'error',
			headers: {
				'content-type': 'application/json',
				cookie: cookieHeader
			},
			body: JSON.stringify({
				...(txId ? { transactionId: txId } : {}),
				...(cliTok ? { clientToken: cliTok } : {})
			}),
			signal: ctrl.signal
		});
		const pollBody = (await pollRes.json().catch(() => ({}))) as Record<string, unknown>;
		const pollCookies = extractSetCookies(pollRes.headers);
		let accessToken =
			(typeof pollBody.access_token === 'string' && pollBody.access_token.trim()) ||
			(typeof pollBody.accessToken === 'string' && pollBody.accessToken.trim()) ||
			extractCookieValue(pollCookies, ['sentinel_access_token', 'access_token']) ||
			'';
		let refreshToken =
			(typeof pollBody.refresh_token === 'string' && pollBody.refresh_token.trim()) ||
			(typeof pollBody.refreshToken === 'string' && pollBody.refreshToken.trim()) ||
			extractCookieValue(pollCookies, ['sentinel_refresh_token', 'refresh_token']) ||
			'';

		const pollState = String(pollBody.status ?? '').toLowerCase();
		if (
			pollState === 'expired' ||
			pollState === 'failed' ||
			pollState === 'rejected' ||
			pollState === 'cancelled'
		) {
			if (options?.loginSessionId) pendingSentinelLogins.delete(options.loginSessionId);
			return {
				ok: false,
				authenticated: false,
				status: 'failed',
				origin,
				email: pending?.email,
				error:
					typeof pollBody.error === 'string' && pollBody.error.trim()
						? pollBody.error.trim()
						: `sentinel_login_${pollState}`
			};
		}

		const readyToClaim =
			!accessToken &&
			(pollBody.authenticated === true ||
				pollBody.verified === true ||
				pollBody.claimed === true ||
				pollState === 'verified' ||
				pollState === 'approved' ||
				pollState === 'ready' ||
				pollState === 'completed');

		let claimError: string | undefined;
		if (readyToClaim) {
			const mergedCookies = [...cookiePairs, ...pollCookies].join('; ');
			const claimRes = await fetchImpl(`${origin}/api/auth/claim`, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					cookie: mergedCookies
				},
				body: JSON.stringify({
					...(txId ? { transactionId: txId } : {}),
					...(cliTok ? { clientToken: cliTok } : {})
				}),
				signal: ctrl.signal
			});
			const claimBody = (await claimRes.json().catch(() => ({}))) as Record<string, unknown>;
			const claimCookies = extractSetCookies(claimRes.headers);
			accessToken =
				(typeof claimBody.access_token === 'string' && claimBody.access_token.trim()) ||
				(typeof claimBody.accessToken === 'string' && claimBody.accessToken.trim()) ||
				extractCookieValue(claimCookies, ['sentinel_access_token', 'access_token']) ||
				'';
			refreshToken =
				(typeof claimBody.refresh_token === 'string' && claimBody.refresh_token.trim()) ||
				(typeof claimBody.refreshToken === 'string' && claimBody.refreshToken.trim()) ||
				extractCookieValue(claimCookies, ['sentinel_refresh_token', 'refresh_token']) ||
				refreshToken;
			if (!accessToken && (!claimRes.ok || claimBody.success === false)) {
				claimError = String(claimBody.error || claimBody.message || `sentinel_claim_http_${claimRes.status}`);
			}
		}

		if (accessToken) {
			const saved = persist ? saveCubiBearerToken(accessToken, origin) : { ok: true, backend: 'memory' };
			if (refreshToken && persist) {
				saveCubiRefreshToken(refreshToken, origin);
			}
			if (saved.ok && pending?.email) {
				registerPairedCubiEmail(pending.email);
			}
			if (options?.loginSessionId) pendingSentinelLogins.delete(options.loginSessionId);
			return {
				ok: saved.ok,
				authenticated: saved.ok,
				status: saved.ok ? 'authenticated' : 'failed',
				origin,
				email: pending?.email,
				backend: saved.backend,
				hasRefreshToken: Boolean(refreshToken),
				...(saved.ok ? {} : { error: saved.error })
			};
		}

		if (claimError) {
			return {
				ok: false,
				authenticated: false,
				status: 'failed',
				origin,
				email: pending?.email,
				error: claimError
			};
		}

		if (
			pollRes.ok &&
			(pollState === 'pending' || pollBody.pending === true || pollBody.status === 'waiting')
		) {
			return {
				ok: true,
				authenticated: false,
				status: 'pending',
				origin,
				email: pending?.email
			};
		}

		if (pollRes.ok) {
			return {
				ok: true,
				authenticated: false,
				status: 'pending',
				origin,
				email: pending?.email
			};
		}

		return {
			ok: false,
			authenticated: false,
			status: 'failed',
			origin,
			error: String(pollBody.error || pollBody.message || `sentinel_poll_http_${pollRes.status}`)
		};
	} catch (err) {
		return {
			ok: false,
			authenticated: false,
			status: 'failed',
			origin,
			error: err instanceof Error ? err.message : String(err)
		};
	} finally {
		clearTimeout(timer);
	}
}

export async function refreshSentinelToken(
	cubiSiteUrl: string,
	options?: {
		refreshToken?: string;
		currentAccessToken?: string;
		persistToKeyring?: boolean;
		fetchImpl?: typeof fetch;
	}
): Promise<{
	ok: boolean;
	refreshed: boolean;
	origin: string;
	token?: string;
	backend?: string;
	error?: string;
}> {
	const origin = normalizeCubiOrigin(cubiSiteUrl);
	if (!isTrustedCubiTokenOrigin(origin)) {
		return { ok: false, refreshed: false, origin, error: 'untrusted_cubi_token_origin' };
	}
	const refreshToken = options?.refreshToken?.trim() || resolveCubiRefreshToken(origin);
	const currentAccess = options?.currentAccessToken?.trim() || resolveCubiBearerToken(origin).token;
	if (!refreshToken) {
		return { ok: false, refreshed: false, origin, error: 'missing_refresh_token' };
	}

	const fetchImpl = options?.fetchImpl ?? fetch;
	const persist = options?.persistToKeyring ?? process.env.VITEST !== 'true';
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 10_000);
	try {
		const headers: Record<string, string> = {
			'content-type': 'application/json',
			'user-agent': CUBI_USER_AGENT,
			cookie: `sentinel_refresh_token=${encodeURIComponent(refreshToken)}; refresh_token=${encodeURIComponent(refreshToken)}`
		};
		if (currentAccess) {
			headers.authorization = `Bearer ${currentAccess}`;
		}
		const res = await fetchImpl(`${origin}/api/auth/refresh`, {
			method: 'POST',
			redirect: 'error',
			headers,
			body: JSON.stringify({
				refreshToken,
				refresh_token: refreshToken
			}),
			signal: ctrl.signal
		});
		const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		const resCookies = extractSetCookies(res.headers);
		const dataObj = unwrapGatewayData(body);
		const rotatedAccess =
			(typeof body.access_token === 'string' && body.access_token.trim()) ||
			(typeof body.accessToken === 'string' && body.accessToken.trim()) ||
			(typeof dataObj.access_token === 'string' && dataObj.access_token.trim()) ||
			(typeof dataObj.accessToken === 'string' && dataObj.accessToken.trim()) ||
			extractCookieValue(resCookies, ['sentinel_access_token', 'access_token']) ||
			'';
		const rotatedRefresh =
			(typeof body.refresh_token === 'string' && body.refresh_token.trim()) ||
			(typeof body.refreshToken === 'string' && body.refreshToken.trim()) ||
			(typeof dataObj.refresh_token === 'string' && dataObj.refresh_token.trim()) ||
			(typeof dataObj.refreshToken === 'string' && dataObj.refreshToken.trim()) ||
			extractCookieValue(resCookies, ['sentinel_refresh_token', 'refresh_token']) ||
			'';

		if (!res.ok || !rotatedAccess) {
			return {
				ok: false,
				refreshed: false,
				origin,
				error: String(body.error || body.message || `sentinel_refresh_http_${res.status}`)
			};
		}

		const saved = persist ? saveCubiBearerToken(rotatedAccess, origin) : { ok: true, backend: 'memory' };
		if (rotatedRefresh && persist) {
			saveCubiRefreshToken(rotatedRefresh, origin);
		}
		return {
			ok: saved.ok,
			refreshed: saved.ok,
			origin,
			token: rotatedAccess,
			backend: saved.backend,
			...(saved.ok ? {} : { error: saved.error })
		};
	} catch (err) {
		return {
			ok: false,
			refreshed: false,
			origin,
			error: err instanceof Error ? err.message : String(err)
		};
	} finally {
		clearTimeout(timer);
	}
}

export async function callCubiMcpTool(
	siteUrl: string,
	toolName: string,
	args: Record<string, unknown> = {},
	options?: { token?: string; fetchImpl?: typeof fetch; allowRefreshRetry?: boolean }
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string; tokenRefreshed?: boolean }> {
	const origin = normalizeCubiOrigin(siteUrl);
	if (!options?.token && !isTrustedCubiTokenOrigin(origin)) {
		return { ok: false, status: 403, error: 'untrusted_cubi_token_origin' };
	}
	let token = options?.token?.trim() || resolveCubiBearerToken(origin).token;
	if (!token) {
		return { ok: false, status: 401, error: 'missing_cubi_bearer_token' };
	}
	const fetchImpl = options?.fetchImpl ?? fetch;

	const invokeOnce = async (bearer: string) => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 12_000);
		try {
			const res = await fetchImpl(`${origin}/api/mcp`, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					'user-agent': CUBI_USER_AGENT,
					'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION,
					authorization: `Bearer ${bearer}`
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
			return { res, body };
		} finally {
			clearTimeout(timer);
		}
	};

	try {
		let { res, body } = await invokeOnce(token);
		let tokenRefreshed = false;

		if (
			(res.status === 401 || res.status === 403) &&
			options?.allowRefreshRetry !== false &&
			resolveCubiRefreshToken(origin)
		) {
			const refreshed = await refreshSentinelToken(origin, {
				currentAccessToken: token,
				fetchImpl
			});
			if (refreshed.ok && refreshed.token) {
				token = refreshed.token;
				tokenRefreshed = true;
				({ res, body } = await invokeOnce(token));
			}
		}

		if (!res.ok || body.error) {
			return {
				ok: false,
				status: res.status,
				error: JSON.stringify(body.error ?? body),
				...(tokenRefreshed ? { tokenRefreshed: true } : {})
			};
		}
		const rpcResult = body.result as
			| { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
			| undefined;
		const parsed = parseMcpToolResult(body);
		if (rpcResult?.isError) {
			const msg = typeof parsed === 'string' ? parsed : JSON.stringify(parsed ?? rpcResult);
			return {
				ok: false,
				status: res.status === 200 ? 400 : res.status,
				data: parsed,
				error: msg || 'mcp_tool_error',
				...(tokenRefreshed ? { tokenRefreshed: true } : {})
			};
		}
		return {
			ok: true,
			status: res.status,
			data: parsed,
			...(tokenRefreshed ? { tokenRefreshed: true } : {})
		};
	} catch (err) {
		return { ok: false, status: 502, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function probeCreatorCubiSite(
	rawUrl: string,
	options?: { allowTokenProbe?: boolean; fetchImpl?: typeof fetch }
): Promise<{
	ok: boolean;
	ready: boolean;
	readinessIssues: string[];
	siteOwnerConfigured: boolean | null;
	mcpAuthStatus: 'authenticated' | 'unauthorized' | 'unauthenticated';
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
	const fetchImpl = options?.fetchImpl ?? fetch;

	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 6000);
	try {
		const [healthRes, mcpDiscRes] = await Promise.allSettled([
			fetchImpl(`${origin}/api/health`, {
				redirect: 'error',
				headers: { 'user-agent': CUBI_USER_AGENT },
				signal: ctrl.signal
			}),
			fetchImpl(`${origin}/.well-known/mcp.json`, {
				redirect: 'error',
				headers: { 'user-agent': CUBI_USER_AGENT },
				signal: ctrl.signal
			})
		]);

		const health =
			healthRes.status === 'fulfilled' && healthRes.value.ok
				? ((await healthRes.value.json()) as Record<string, unknown>)
				: null;
		const mcpDiscovery =
			mcpDiscRes.status === 'fulfilled' && mcpDiscRes.value.ok
				? ((await mcpDiscRes.value.json()) as Record<string, unknown>)
				: null;

		const readiness =
			health && typeof health.readiness === 'object' && health.readiness !== null
				? (health.readiness as Record<string, unknown>)
				: null;
		const siteOwnerConfigured =
			typeof readiness?.siteOwnerConfigured === 'boolean'
				? readiness.siteOwnerConfigured
				: typeof health?.siteOwnerConfigured === 'boolean'
					? health.siteOwnerConfigured
					: null;
		const readinessIssues: string[] = [];
		if (!health) readinessIssues.push('health_unreachable');
		else if (health.ok === false) readinessIssues.push('health_not_ok');
		if (!health && !mcpDiscovery) readinessIssues.push('site_unreachable');
		if (siteOwnerConfigured === false) readinessIssues.push('site_owner_unconfigured');
		const ready = Boolean(health && health.ok !== false) && siteOwnerConfigured !== false;

		let mcpTools: Array<{ name: string; description?: string }> = [];
		let mcpAuthStatus: 'authenticated' | 'unauthorized' | 'unauthenticated' = 'unauthenticated';
		const canSendStoredToken = Boolean(
			token && (options?.allowTokenProbe === true || isTrustedCubiTokenOrigin(origin))
		);
		const probeMcp = (bearer: string) =>
			fetchImpl(`${origin}/api/mcp`, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					'user-agent': CUBI_USER_AGENT,
					'Mcp-Protocol-Version': MCP_PROTOCOL_VERSION,
					authorization: `Bearer ${bearer}`
				},
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
				signal: ctrl.signal
			});

		if (canSendStoredToken && token) {
			let toolsRes = await probeMcp(token);
			if ((toolsRes.status === 401 || toolsRes.status === 403) && resolveCubiRefreshToken(origin)) {
				const refreshed = await refreshSentinelToken(origin, {
					currentAccessToken: token,
					fetchImpl
				});
				if (refreshed.ok && refreshed.token) {
					toolsRes = await probeMcp(refreshed.token);
				}
			}
			if (toolsRes.ok) {
				const body = (await toolsRes.json()) as {
					result?: { tools?: Array<{ name: string; description?: string }> };
				};
				mcpTools = body.result?.tools ?? [];
				mcpAuthStatus = 'authenticated';
			} else {
				mcpAuthStatus = 'unauthorized';
			}
		}

		return {
			ok: ready,
			ready,
			readinessIssues,
			siteOwnerConfigured,
			mcpAuthStatus,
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
			ready: false,
			readinessIssues: ['probe_failed'],
			siteOwnerConfigured: null,
			mcpAuthStatus: 'unauthenticated',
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

function readOcmeGateway(url: string, token: string, signal: AbortSignal) {
	return fetch(url, {
		redirect: 'error',
		headers: { authorization: `Bearer ${token}` },
		signal
	});
}

// RIC v4.2 getProfile/getContent. Only this client handles the paired credential.
// Never return these raw, owner-only responses to an agent.
export async function readOcmeOwnerMetadata(
	origin: string,
	contentDid: string | null,
	signal: AbortSignal
): Promise<{
	profile: Record<string, unknown> | null;
	work: Record<string, unknown> | null;
}> {
	const target = resolveTrustedCubiSiteOrigin(origin);
	const gateway = resolveOcmeGatewayUrl(origin);
	if (
		!target.ok ||
		origin !== target.origin ||
		!origin.startsWith('https://') ||
		(contentDid !== null && !validateOcmeDid(contentDid).ok) ||
		gateway !== RIC_GATEWAYS[resolveCubiPlane(origin)]
	)
		return { profile: null, work: null };
	await assertSafeOutboundUrl(gateway, { resolveDns: true, allowOfflineDnsFailure: false });
	signal.throwIfAborted();
	const { token } = resolveCubiBearerToken(origin);
	if (!token) return { profile: null, work: null };
	async function read(url: string, bearer: string) {
		try {
			const res = await readOcmeGateway(url, bearer, signal);
			if (!res.ok) return null;
			const body = await res.json();
			return body?.success === true && isPlainJsonObject(body.data) ? body.data : null;
		} catch {
			return null;
		}
	}
	const [profile, work] = await Promise.all([
		read(`${gateway}/api/profile`, token),
		contentDid ? read(`${gateway}/api/content/${encodeURIComponent(contentDid)}`, token) : null
	]);
	return { profile, work };
}

// The Registry returns a paginated results object. Older gateways return the rows directly.
// Keep an unrecognized response distinct from an empty search.
export function parseOcmeCreatorSearchResults(data: unknown): OcmeCreatorSearchHit[] | null {
	const rows = isPlainJsonObject(data) ? data.results : data;
	if (!Array.isArray(rows)) return null;
	const hits: OcmeCreatorSearchHit[] = [];
	for (const row of rows) {
		if (!isPlainJsonObject(row)) return null;
		const { name, email, did } = row;
		if (
			typeof name !== 'string' ||
			typeof email !== 'string' ||
			!email.trim() ||
			typeof did !== 'string' ||
			!did.trim()
		) {
			return null;
		}
		hits.push({ name: name.trim() || email.trim(), email: email.trim(), did: did.trim() });
	}
	return hits;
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
		const res = await readOcmeGateway(url, token, ctrl.signal);
		const body = (await res.json().catch(() => ({}))) as {
			success?: boolean;
			data?: unknown;
			error?: string;
		};
		if (!res.ok || body?.success !== true) {
			return {
				ok: false,
				gatewayUrl,
				creators: [],
				error: typeof body?.error === 'string' && body.error ? body.error : `gateway_http_${res.status}`
			};
		}
		const creators = parseOcmeCreatorSearchResults(body.data);
		if (!creators) return { ok: false, gatewayUrl, creators: [], error: 'invalid_creator_search_response' };
		return { ok: true, gatewayUrl, creators };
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
			redirect: 'error',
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

async function fetchOcmeShowrunners(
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
			redirect: 'error',
			headers: {
				authorization: `Bearer ${token}`,
				'user-agent': CUBI_USER_AGENT
			},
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

export async function fetchCubiCloudSnapshot(
	siteUrl: string,
	explicitGateway?: string
): Promise<{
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
		callCubiMcpTool(probe.origin, 'cubi_list_releases', { limit: 200 }),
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

	const rawReleases = relRes.ok ? extractList(relRes.data, ['releases', 'items', 'content']) : [];
	const parseTimestamp = (rec: Record<string, unknown>): number => {
		const raw = rec.updatedAt ?? rec.updated_at ?? rec.createdAt ?? rec.created_at;
		if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
		if (typeof raw === 'string' && raw.trim()) {
			const parsed = Date.parse(raw);
			if (Number.isFinite(parsed)) return parsed;
		}
		return 0;
	};
	const sortedReleases = [...rawReleases].sort((a, b) => parseTimestamp(b) - parseTimestamp(a));

	return {
		ok: true,
		origin: probe.origin,
		gatewayUrl,
		auth: probe.auth,
		siteConfig: cfgRes.ok ? cfgRes.data : null,
		collections: colRes.ok ? extractList(colRes.data, ['collections', 'items']) : [],
		releases: sortedReleases,
		showrunners: srRes.sites,
		mcpToolsCount: probe.mcpTools.length
	};
}

interface RenditionOptions {
	renderReceiptId?: string;
	store?: StudioStore;
	siteUrl: string;
	localFilePath: string;
	hint: 'audio_proxy' | 'video_proxy' | 'peaks_json' | 'image';
	contentDid: string;
	fileHash?: string;
	token?: string;
	fetchImpl?: typeof fetch;
}

export function uploadRenditionToCreatorCubi(options: RenditionOptions) {
	return putRendition(options);
}

// A caller cannot assert that a file was generated by this invocation. Only the
// in-process transcode and poster paths use the second parameter.
async function putRendition(
	options: RenditionOptions,
	generated?: { sourcePath: string; sourceStamp: string }
): Promise<{ ok: boolean; status: number; response: Record<string, unknown> }> {
	const origin = normalizeCubiOrigin(options.siteUrl);
	const token = options.token?.trim() || resolveCubiBearerToken(origin).token;
	if (!token) {
		return {
			ok: false,
			status: 401,
			response: {
				error: 'missing_cubi_bearer_token',
				hint: 'Use 1-Click AEAD pairing, Sentinel magic-code login, or store a Sentinel Bearer JWT in your OS keyring.'
			}
		};
	}

	const rawTarget = resolve(options.localFilePath);
	if (!existsSync(rawTarget)) {
		return { ok: false, status: 404, response: { error: 'file_not_found' } };
	}

	let resolvedPath: string;
	try {
		const roots = resolveAllAuthorizedMediaRoots();
		resolvedPath = assertPathWithinMediaRoots(rawTarget, roots).realPath;
	} catch {
		return { ok: false, status: 403, response: { error: 'media_root_escape_refused' } };
	}

	const fileStat = statSync(resolvedPath, { bigint: true });
	if (!fileStat.isFile() || fileStat.size <= 0n) {
		return { ok: false, status: 400, response: { error: 'invalid_rendition_file' } };
	}
	const reject = { ok: false, status: 409, response: { error: 'rendition_receipt_mismatch' } };
	const computedHash = options.fileHash?.trim().toLowerCase();
	if (!computedHash || !/^[a-f0-9]{64}$/.test(computedHash)) return reject;
	const stamp = uploadSourceStamp(fileStat);
	const digest = await streamSha256File(resolvedPath);
	const store = options.store ?? getStudioStore();
	const matches = store.matchUploadReceipts(resolvedPath, digest, options.renderReceiptId);
	if (matches.some((r) => r.kind !== 'timeline-master' || r.status !== 'completed')) return reject;
	const receipt = matches.find((r) => r.id === options.renderReceiptId && r.sha256 === computedHash);
	const passed = receipt && currentPassedRender(store, receipt);
	if (generated) {
		if (options.renderReceiptId && (!passed || receipt?.outputPath !== generated.sourcePath)) return reject;
		if (!sameUploadSource(generated.sourcePath, generated.sourceStamp)) return reject;
		if (resolvedPath === generated.sourcePath && computedHash !== digest) return reject;
	} else {
		if (!receipt || !passed) return reject;
		const master = assertPathWithinMediaRoots(receipt.outputPath, resolveAllAuthorizedMediaRoots()).realPath;
		const masterStamp = uploadSourceStamp(statSync(master, { bigint: true }));
		if (options.hint === 'video_proxy') {
			if (master !== resolvedPath || digest !== receipt.sha256) return reject;
		} else if (options.hint === 'audio_proxy') {
			if (resolvedPath !== receipt.audioProxyPath || digest !== passed.audioSha256) return reject;
			const meta = probeMediaMetadata(master);
			if (!meta || !completeAudioProxy(resolvedPath, meta)) return reject;
		} else if (options.hint === 'peaks_json') {
			if (resolvedPath !== receipt.peaksPath || digest !== passed.peaksSha256) return reject;
		} else return reject;
		if (master !== resolvedPath && await streamSha256File(master) !== receipt.sha256) return reject;
		try {
			const sources = await observeMasterInputs(store, receipt.projectId, master);
			if (!sources) return reject;
			resolveProjectAttributionLineage(receipt.projectId, store, { canonicalPath: master, sha256: computedHash, sources });
		} catch {
			return reject;
		}
		if (!sameUploadSource(master, masterStamp) || !currentPassedRender(store, receipt)) return reject;
	}

	if (store.releaseHashConflicts(origin, options.contentDid.trim(), computedHash)) return reject;
	const params = new URLSearchParams({
		zone: 'shared_rendition',
		hint: options.hint,
		contentDid: options.contentDid.trim(),
		fileHash: computedHash,
		fileName: basename(resolvedPath)
	});

	const fetchImpl = options.fetchImpl ?? fetch;
	const fd = openSync(resolvedPath, 'r');
	if (!sameUploadSource(resolvedPath, stamp, fd)) {
		closeSync(fd);
		return reject;
	}
	const stream = createReadStream(resolvedPath, { fd });
	const fileStream = Readable.toWeb(stream) as unknown as BodyInit;
	const res = await fetchImpl(`${origin}/api/workspace/renditions?${params.toString()}`, {
		method: 'PUT',
		redirect: 'error',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/octet-stream',
			'content-length': String(fileStat.size)
		},
		body: fileStream,
		// Required by Node/Undici fetch when streaming a ReadableStream request body
		...({ duplex: 'half' } as Record<string, unknown>)
	}).finally(() => stream.destroy());

	const parsed: unknown = await res.json().catch(() => null);
	if (!sameUploadSource(resolvedPath, stamp)) return reject;
	const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
		? parsed as Record<string, unknown>
		: {};
	const data = unwrapGatewayData(body);
	const confirmed = [body, data].some((r) => r.ok === true || r.success === true);
	const refused = [body, data].some((r) => r.ok === false || r.success === false || Boolean(r.error));
	if (!res.ok || !confirmed || refused) {
		return {
			ok: false, status: res.ok ? 502 : res.status,
			response: { error: 'rendition_upload_not_confirmed' }
		};
	}
	return { ok: true, status: res.status, response: body };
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

const OCME_MIB = 1024 * 1024;
const OCME_GIB = 1024 * OCME_MIB;
const OCME_R2_MAX_PARTS = 10_000;
const OCME_R2_MIN_PART_BYTES = 5 * OCME_MIB;
const OCME_R2_MAX_PART_BYTES = 5 * OCME_GIB;
const OCME_MAX_SSL_RELIABLE_CHUNK_BYTES = 25 * OCME_MIB;
const OCME_MIN_CHUNK_TIMEOUT_MS = 5 * 60_000;
const OCME_MAX_CHUNK_TIMEOUT_MS = 30 * 60_000;
const OCME_SLOW_UPLOAD_FLOOR_BPS = 64 * 1024;
const OCME_PRESIGNED_URL_REFRESH_SAFETY_MS = 6900 * 1000;
const OCME_PRESIGNED_URL_BATCH_SIZE = 100;
const OCME_MAX_CHUNK_RETRIES = 4;
const OCME_DEFAULT_RETRY_BASE_MS = 500;
const OCME_MAX_RETRY_DELAY_MS = 30_000;

/**
 * Dynamic multipart chunk planner aligned with RIC Gateway SSL-aware sizing:
 * scales up to 25 MiB (and grows if needed to stay within R2's 10,000-part limit).
 */
export function planOcmeMultipartChunkSize(fileSize: number): number {
	if (!Number.isFinite(fileSize) || fileSize <= 0) return OCME_R2_MIN_PART_BYTES;
	if (fileSize <= OCME_MAX_SSL_RELIABLE_CHUNK_BYTES) return fileSize;
	if (fileSize <= 200 * OCME_MIB) return 10 * OCME_MIB;
	if (fileSize <= OCME_GIB) return 15 * OCME_MIB;
	const minRequired = Math.ceil(fileSize / OCME_R2_MAX_PARTS);
	if (minRequired <= OCME_MAX_SSL_RELIABLE_CHUNK_BYTES) {
		return OCME_MAX_SSL_RELIABLE_CHUNK_BYTES;
	}
	const alignedMiB = Math.ceil(minRequired / OCME_MIB) * OCME_MIB;
	return Math.min(alignedMiB, OCME_R2_MAX_PART_BYTES);
}

/**
 * Scale per-chunk upload timeout between 5 and 30 minutes based on chunk size.
 */
export function computeOcmeChunkTimeoutMs(chunkSizeBytes: number): number {
	const safeSize = Math.max(1, Number.isFinite(chunkSizeBytes) ? chunkSizeBytes : OCME_R2_MIN_PART_BYTES);
	const transferMs = (safeSize / OCME_SLOW_UPLOAD_FLOOR_BPS) * 1000;
	const withBuffer = Math.ceil(transferMs + 60_000);
	return Math.min(Math.max(withBuffer, OCME_MIN_CHUNK_TIMEOUT_MS), OCME_MAX_CHUNK_TIMEOUT_MS);
}

export function parsePresignedUploadUrlMap(
	presignedUrls: unknown,
	options?: { totalChunks?: number; requestedParts?: number[]; startPart?: number }
): Map<number, string> {
	const out = new Map<number, string>();
	if (!Array.isArray(presignedUrls)) return out;
	const totalChunks = options?.totalChunks ?? 0;
	const requestedParts = options?.requestedParts;
	const startPart = options?.startPart;
	for (let idx = 0; idx < presignedUrls.length; idx++) {
		const entry = presignedUrls[idx];
		if (typeof entry === 'string') {
			const trimmed = entry.trim();
			if (!trimmed) continue;
			let partNumber = idx + 1;
			if (typeof startPart === 'number' && Number.isInteger(startPart) && startPart > 0) {
				partNumber = startPart + idx;
			} else if (
				requestedParts &&
				presignedUrls.length === requestedParts.length &&
				(totalChunks <= 0 || presignedUrls.length !== totalChunks)
			) {
				partNumber = requestedParts[idx];
			}
			if (Number.isInteger(partNumber) && partNumber > 0) {
				out.set(partNumber, trimmed);
			}
		} else if (entry && typeof entry === 'object') {
			const rec = entry as { partNumber?: unknown; url?: unknown };
			const pn = Number(rec.partNumber);
			const url = typeof rec.url === 'string' ? rec.url.trim() : '';
			if (Number.isInteger(pn) && pn > 0 && url) {
				out.set(pn, url);
			}
		}
	}
	return out;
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
	const mapped = parsePresignedUploadUrlMap(presignedUrls, { totalChunks });
	if (totalChunks > 0 && mapped.size > 0) {
		return Array.from({ length: totalChunks }, (_, idx) => ({
			partNumber: idx + 1,
			url: mapped.get(idx + 1) ?? null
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

function isRetryableChunkHttpStatus(status: number): boolean {
	return status === 403 || status === 408 || status === 429 || status >= 500;
}

function computeChunkRetryDelayMs(
	attempt: number,
	baseDelayMs: number,
	retryAfterHeader?: string | null
): number {
	if (retryAfterHeader) {
		const trimmed = retryAfterHeader.trim();
		if (/^\d+$/.test(trimmed)) {
			const sec = Number.parseInt(trimmed, 10);
			if (sec > 0) return Math.min(sec * 1000, OCME_MAX_RETRY_DELAY_MS);
		}
	}
	return Math.min(baseDelayMs * 2 ** Math.min(attempt, 10), OCME_MAX_RETRY_DELAY_MS);
}

async function delayMs(ms: number): Promise<void> {
	if (ms <= 0) return;
	await new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function extractShowrunnerFromSiteDid(siteDid: string): {
	showrunnerDid: string | null;
	showrunnerSlug: string | null;
} {
	const m = /:showrunner:([^:]+):site:/.exec(siteDid);
	if (!m?.[1]) return { showrunnerDid: null, showrunnerSlug: null };
	const marker = ':site:';
	const idx = siteDid.indexOf(marker);
	return {
		showrunnerSlug: m[1],
		showrunnerDid: idx > 0 ? siteDid.slice(0, idx) : null
	};
}

/**
 * Validate an explicit Creator Cubi origin and verify it is trusted to receive Sentinel tokens.
 */
function validateCubiTargetOrigin(
	rawSiteUrl: string | undefined
): { ok: true; origin: string } | { ok: false; status: number; error: string } {
	const cleaned = typeof rawSiteUrl === 'string' ? rawSiteUrl.trim() : '';
	if (!cleaned) {
		return { ok: false, status: 400, error: 'missing_cubi_origin' };
	}
	let origin: string;
	try {
		origin = normalizeCubiOrigin(cleaned);
	} catch (err) {
		return {
			ok: false,
			status: 400,
			error: err instanceof Error ? err.message : 'invalid_cubi_origin'
		};
	}
	if (!isTrustedCubiTokenOrigin(origin)) {
		return { ok: false, status: 403, error: 'untrusted_cubi_token_origin' };
	}
	return { ok: true, origin };
}

/**
 * Validate an OCME Content DID or Showrunner Site DID before interpolating into URL paths or RPC payloads.
 * Rejects missing values, non-`did:` identifiers, dot-segments (`.` / `..`), path/query/fragment delimiters,
 * percent-encoded traversal sequences, and whitespace/control characters.
 */
export function validateOcmeDid(
	value: unknown,
	fieldName = 'did'
): { ok: true; did: string } | { ok: false; status: number; error: string } {
	const did = typeof value === 'string' ? value.trim() : '';
	if (!did) {
		return { ok: false, status: 400, error: `${fieldName} is required.` };
	}
	if (!did.startsWith('did:')) {
		return {
			ok: false,
			status: 400,
			error: `Concrete ${fieldName} (starting with "did:") is required.`
		};
	}
	if (did.length > 512) {
		return {
			ok: false,
			status: 400,
			error: `Invalid ${fieldName}: exceeds maximum DID length.`
		};
	}
	if (/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200d\ufeff]/.test(did)) {
		return {
			ok: false,
			status: 400,
			error: `Invalid ${fieldName}: whitespace and control characters are not allowed.`
		};
	}
	if (/[/?#\\]/.test(did) || /%(?:00|23|25|2e|2f|3f|5c)/i.test(did)) {
		return {
			ok: false,
			status: 400,
			error: `Invalid ${fieldName}: path and URL delimiter characters are not allowed.`
		};
	}
	const segments = did.split(':');
	if (
		did.includes('..') ||
		segments.length < 3 ||
		segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.endsWith('.'))
	) {
		return {
			ok: false,
			status: 400,
			error: `Invalid ${fieldName}: malformed DID or dot-segment is not allowed.`
		};
	}
	return { ok: true, did };
}

/**
 * Resolve and validate a Creator Cubi origin from an explicit request field or configured studio origin.
 */
export function resolveTrustedCubiSiteOrigin(
	rawSiteUrl: unknown,
	store?: StudioStore
): { ok: true; origin: string } | { ok: false; status: number; error: string } {
	if (rawSiteUrl !== undefined) {
		if (typeof rawSiteUrl !== 'string') {
			return { ok: false, status: 400, error: 'missing_cubi_origin' };
		}
		return validateCubiTargetOrigin(rawSiteUrl);
	}
	const configured = (store ? store.getLatestProjectCubiUrl() : resolveDefaultCubiSiteUrl())?.trim();
	return validateCubiTargetOrigin(configured);
}

function parsePublishedSitesField(raw: unknown): string[] | undefined {
	let candidate = raw;
	if (typeof candidate === 'string') {
		const trimmed = candidate.trim();
		if (!trimmed.startsWith('[')) return undefined;
		try {
			candidate = JSON.parse(trimmed);
		} catch {
			return undefined;
		}
	}
	if (!Array.isArray(candidate)) return undefined;
	const sites = new Set<string>();
	for (const value of candidate) {
		const site = validateOcmeDid(value, 'Showrunner siteDid');
		if (!site.ok) return undefined;
		sites.add(site.did);
	}
	return [...sites];
}

function sameShowrunnerSites(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((site) => b.includes(site));
}

function extractAuthoritativePublishedSites(
	body: Record<string, unknown>,
	data: Record<string, unknown>,
	contentDid: string,
	contradictory: (part: Record<string, unknown>) => boolean
): string[] | undefined | null {
	const candidates: unknown[] = [];
	for (const part of body === data ? [body] : [body, data]) {
		if (contradictory(part)) return null;
		candidates.push(part.publishedSites, part.published_sites);
		if (part.content === undefined) continue;
		if (!part.content || typeof part.content !== 'object' || Array.isArray(part.content)) return null;
		const content = part.content as Record<string, unknown>;
		if (contradictory(content) || (content.did !== undefined && content.did !== contentDid)) return null;
		candidates.push(content.publishedSites, content.published_sites);
	}
	// Undefined means an older response omitted the list. A malformed or conflicting
	// list must never be treated as an empty authoritative placement snapshot.
	let sites: string[] | undefined;
	for (const candidate of candidates) {
		if (candidate === undefined) continue;
		const parsed = parsePublishedSitesField(candidate);
		if (!parsed || (sites && !sameShowrunnerSites(sites, parsed))) return null;
		sites = parsed;
	}
	return sites;
}

/**
 * Publish or unpublish an OCME Content DID to/from a concrete Showrunner site DID
 * strictly via the creator's Cubi site (`POST/DELETE ${cubiOrigin}/api/content/{encodedDid}/publish-target`).
 */
export async function publishContentToOcmeShowrunnerTarget(options: {
	siteUrl: string;
	contentDid: string;
	siteDid: string;
	action: 'publish' | 'unpublish';
	showrunnerDid?: string;
	showrunnerSlug?: string;
	publishedSites?: string[];
	reason?: string;
	requesterEmail?: string;
	store?: StudioStore;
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
	const argSites = Array.isArray(options.publishedSites)
		? options.publishedSites.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
		: [];

	const contentDidCheck = validateOcmeDid(options.contentDid, 'contentDid');
	if (!contentDidCheck.ok) {
		return {
			ok: false,
			status: contentDidCheck.status,
			publishedSites: Array.from(new Set(argSites)),
			error: contentDidCheck.error
		};
	}
	const contentDid = contentDidCheck.did;
	const store = options.store;
	const revisionKey = `showrunner_placement_revision_v1:${contentDid}`;
	const snapshot = store?.runTransaction(() => ({
		sites: store.getPublishedShowrunnerSites(contentDid),
		revision: store.getMeta(revisionKey) ?? '0'
	}));
	const currentSites = Array.from(new Set([...(snapshot?.sites ?? []), ...argSites]));
	if (snapshot && !/^(0|[1-9][0-9]*)$/.test(snapshot.revision)) {
		return { ok: false, status: 409, publishedSites: snapshot.sites, error: 'publish_target_unconfirmed' };
	}
	const changedSites = () => {
		if (!store || !snapshot) return undefined;
		const latest = store.getPublishedShowrunnerSites(contentDid);
		const revision = store.getMeta(revisionKey) ?? '0';
		return revision !== snapshot.revision || !sameShowrunnerSites(latest, snapshot.sites) ? latest : undefined;
	};

	const siteDidCheck = validateOcmeDid(options.siteDid, 'Showrunner siteDid');
	if (!siteDidCheck.ok) {
		return {
			ok: false,
			status: siteDidCheck.status,
			publishedSites: currentSites,
			error: siteDidCheck.error
		};
	}
	const siteDid = siteDidCheck.did;

	const originCheck = validateCubiTargetOrigin(options.siteUrl);
	if (!originCheck.ok) {
		return {
			ok: false,
			status: originCheck.status,
			publishedSites: currentSites,
			error: originCheck.error
		};
	}
	const origin = originCheck.origin;

	const resolvedAuth = resolveCubiBearerToken(origin);
	let token = options.token?.trim() || resolvedAuth.token;
	if (!token) {
		return { ok: false, status: 401, publishedSites: currentSites, error: 'missing_cubi_bearer_token' };
	}

	const derived = extractShowrunnerFromSiteDid(siteDid);
	const showrunnerDid =
		options.showrunnerDid?.trim() || derived.showrunnerDid || siteDid.replace(/:site:[^:]+$/, '');
	const showrunnerSlug =
		options.showrunnerSlug?.trim() ||
		derived.showrunnerSlug ||
		siteDid.split(':').filter(Boolean).pop() ||
		siteDid;

	const payload: Record<string, unknown> = {
		siteDid,
		showrunnerDid,
		showrunnerSlug,
		action: options.action
	};
	if (options.reason?.trim()) payload.reason = options.reason.trim();
	const requesterEmail = options.requesterEmail?.trim() || resolvedAuth.status.email;
	if (requesterEmail) payload.requesterEmail = requesterEmail;

	const fetchImpl = options.fetchImpl ?? fetch;
	const method = options.action === 'unpublish' ? 'DELETE' : 'POST';
	const targetUrl = `${origin}/api/content/${encodeURIComponent(contentDid)}/publish-target`;

	const sendOnce = async (bearer: string) => {
		const res = await fetchImpl(targetUrl, {
			method,
			redirect: 'error',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${bearer}`
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(15_000)
		});
		const raw: unknown = await res.json().catch(() => null);
		const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		return { res, body };
	};

	let res: Response;
	let body: Record<string, unknown>;
	try {
		({ res, body } = await sendOnce(token));
		if (
			(res.status === 401 || res.status === 403) &&
			!options.token?.trim() &&
			resolveCubiRefreshToken(origin)
		) {
			const refreshed = await refreshSentinelToken(origin, { currentAccessToken: token, fetchImpl });
			if (refreshed.ok && refreshed.token) {
				token = refreshed.token;
				({ res, body } = await sendOnce(token));
			}
		}
	} catch (err) {
		return {
			ok: false,
			status: 502,
			publishedSites: changedSites() ?? currentSites,
			error: err instanceof Error ? err.message : String(err)
		};
	}

	const data = unwrapGatewayData(body);
	const pending = res.status === 202;
	const expectedStatus = pending ? 'pending_review' : options.action === 'publish' ? 'published' : 'unpublished';
	// A status can acknowledge a queued review. Only a complete, consistent site
	// snapshot can confirm the final placement or removal.
	const confirmed = body.ok === true || body.success === true;
	const serverSites = extractAuthoritativePublishedSites(body, data, contentDid, (part) =>
		(part.ok !== undefined && part.ok !== true) ||
		(part.success !== undefined && part.success !== true) ||
		(part.status !== undefined && part.status !== res.status && part.status !== expectedStatus) ||
		(part.action !== undefined && part.action !== options.action) ||
		[part.reviewPending, part.review_pending].some((flag) => flag !== undefined && flag !== pending) ||
		[part.contentDid, part.content_did].some((id) => id !== undefined && id !== contentDid) ||
		[part.siteDid, part.site_did].some((id) => id !== undefined && id !== siteDid) ||
		Boolean(part.error)
	);
	if (
		(res.status !== 200 && !pending) || !confirmed || serverSites === null ||
		(body.data !== undefined && data === body) ||
		(pending && serverSites === undefined && data.status !== expectedStatus) ||
		(!pending && serverSites?.includes(siteDid) !== (options.action === 'publish'))
	) {
		return {
			ok: false,
			status: !res.ok ? res.status : 502,
			publishedSites: changedSites() ?? currentSites,
			error: (typeof body.error === 'string' && body.error.trim()) ||
				(res.ok ? 'publish_target_unconfirmed' : `publish_target_http_${res.status}`)
		};
	}

	// Compare inside the immediate SQLite transaction. The network request ran
	// outside the transaction and another dispatch may already have reconciled.
	const newerSites = store?.runTransaction(() => {
		const latest = changedSites();
		if (!latest && snapshot && serverSites !== undefined) {
			store.updatePublishedReleaseShowrunners(contentDid, serverSites);
			// Even an unchanged site list can be a newer receipt for the opposite action.
			store.setMeta(revisionKey, String(BigInt(snapshot.revision) + BigInt(1)));
		}
		return latest;
	});
	if (newerSites) {
		return {
			ok: false,
			status: 409,
			error: 'publish_target_unconfirmed',
			publishedSites: newerSites,
			...(pending ? { reviewPending: true, data } : {})
		};
	}

	return {
		ok: true,
		status: res.status,
		publishedSites: serverSites ?? currentSites,
		...(pending ? { reviewPending: true } : {}),
		data
	};
}

export interface OcmeRemixLicenseInput {
	contentDid: string;
	remixEnabled: boolean;
	allowDjSetDerivative?: boolean;
	allowMusicVideoSync?: boolean;
	allowOcmeBroadcast?: boolean;
	allowLosslessDownload?: boolean;
	allowAiTraining?: boolean;
	revShareMode?: 'pro_rata_audible' | 'fixed_pool_bps' | 'equal_split' | 'negotiated';
	minAudioPoolBps?: number;
	minVisualPoolBps?: number;
	territoryScope?: string;
	attributionTemplate?: string;
}

export const OCME_DERIVATION_TYPES = [
	'dj_set_mix',
	'music_video_sync',
	'remix',
	'sample',
	'stem_mix',
	'branded_variant',
	'showreel'
] as const;

export const OCME_ATTRIBUTION_DETECTION_METHODS = [
	'declared',
	'daw_edl',
	'c2pa_ingredient',
	'soft_binding_mert'
] as const;

type OcmeDerivationType = (typeof OCME_DERIVATION_TYPES)[number];
type OcmeAttributionDetectionMethod = (typeof OCME_ATTRIBUTION_DETECTION_METHODS)[number];

export interface OcmeDerivationInput {
	/** Canonical RIC v4 field (`sourceContentDid`). `parentContentDid` accepted for backwards compatibility. */
	sourceContentDid?: string;
	parentContentDid?: string;
	derivationType?: OcmeDerivationType | string | null;
	sourceMediaDid?: string | null;
	licenseRuleId?: string | null;
	trustedAccessAuditId?: string | null;
	attributionWeightBps?: number | null;
	totalAudibleMs?: number | null;
	partnerDid?: string | null;
	metadata?: Record<string, unknown> | null;
	/** Legacy UI/local metadata fields (stripped before wire publish). */
	sourceSiteOrigin?: string;
	policyVersion?: string;
	consentReceiptSha256?: string;
	revShareMode?: string;
	minAudioPoolBps?: number;
	minVisualPoolBps?: number;
	creatorName?: string;
	creatorEmail?: string;
	creatorDid?: string | null;
	attributionText?: string | null;
}

export interface OcmeAttributionSegmentInput {
	/** Canonical RIC v4 fields (`sourceContentDid`, `derivedStartMs`, `derivedEndMs`). Legacy fields kept optional. */
	sourceContentDid?: string;
	contentDid?: string;
	derivationType?: OcmeDerivationType | string | null;
	sourceMediaDid?: string | null;
	derivedStartMs?: number;
	derivedEndMs?: number;
	sourceStartMs?: number;
	sourceEndMs?: number | null;
	sourceDurationMs?: number | null;
	audibleWeightBps?: number | null;
	channelLayer?: string | null;
	detectionMethod?: OcmeAttributionDetectionMethod | string | null;
	confidence?: number | null;
	/** Legacy seconds/mediaType fields (normalized to canonical ms/channelLayer). */
	startSeconds?: number;
	durationSeconds?: number;
	mediaType?: 'audio' | 'video';
	creatorName?: string;
	creatorEmail?: string;
	creatorDid?: string | null;
	licenseRuleId?: string | null;
}

export interface CanonicalOcmeDerivationWire {
	sourceContentDid: string;
	derivationType: OcmeDerivationType;
	sourceMediaDid?: string;
	licenseRuleId?: string;
	trustedAccessAuditId?: string;
	attributionWeightBps?: number;
	totalAudibleMs?: number;
	partnerDid?: string;
	metadata?: Record<string, unknown>;
}

export interface CanonicalOcmeAttributionSegmentWire {
	sourceContentDid: string;
	derivationType?: OcmeDerivationType;
	sourceMediaDid?: string;
	derivedStartMs: number;
	derivedEndMs: number;
	sourceStartMs?: number;
	sourceEndMs?: number;
	audibleWeightBps?: number;
	channelLayer?: string;
	detectionMethod?: OcmeAttributionDetectionMethod;
	confidence?: number;
}

export interface BulkPortScannedFile {
	localPath: string;
	relativePath: string;
	fileName: string;
	title: string;
	mimeType: string;
	mediaType: 'audio' | 'video';
	fileSizeBytes: number;
	durationSeconds: number;
	width: number;
	height: number;
	originSidecar?: {
		found: true;
		ok: boolean;
		sidecarPath: string;
		originSource?: string;
		licenseCode?: string;
		error?: string;
	};
}

export async function setOcmeRemixLicense(
	cubiSiteUrl: string,
	payload: OcmeRemixLicenseInput,
	options?: { token?: string; fetchImpl?: typeof fetch; store?: StudioStore }
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
	const args: Record<string, unknown> = {
		contentDid: payload.contentDid.trim(),
		remixEnabled: Boolean(payload.remixEnabled),
		allowDjSetDerivative: payload.allowDjSetDerivative ?? true,
		allowMusicVideoSync: payload.allowMusicVideoSync ?? true,
		allowOcmeBroadcast: payload.allowOcmeBroadcast ?? true,
		allowLosslessDownload: payload.allowLosslessDownload ?? false,
		allowAiTraining: payload.allowAiTraining ?? false,
		revShareMode: payload.revShareMode ?? 'pro_rata_audible',
		minAudioPoolBps: Math.max(0, Math.min(10_000, Math.round(payload.minAudioPoolBps ?? 5000))),
		minVisualPoolBps: Math.max(0, Math.min(10_000, Math.round(payload.minVisualPoolBps ?? 2500))),
		territoryScope: payload.territoryScope?.trim() || 'global',
		...(payload.attributionTemplate?.trim()
			? { attributionTemplate: payload.attributionTemplate.trim() }
			: {})
	};
	const res = await callCubiMcpTool(cubiSiteUrl, 'cubi_set_remix_license', args, options);
	if (res.ok && options?.store) {
		const existing = options.store
			.listPublishedReleases()
			.find((r) => r.contentDid === payload.contentDid.trim());
		if (existing) {
			const preservedSites = options.store.getPublishedShowrunnerSites(existing.contentDid);
			options.store.updatePublishedReleaseShowrunners(existing.contentDid, preservedSites, {
				remixEnabled: Boolean(payload.remixEnabled)
			});
		}
	}
	return res;
}

export async function syncCubiManifest(
	cubiSiteUrl: string,
	options?: {
		force?: boolean;
		cursor?: string | null;
		maxItemsPerRun?: number;
		token?: string;
		fetchImpl?: typeof fetch;
	}
): Promise<{ ok: boolean; status: number; data?: Record<string, unknown>; error?: string }> {
	const origin = normalizeCubiOrigin(cubiSiteUrl);
	let token = options?.token?.trim() || resolveCubiBearerToken(origin).token;
	if (!token) return { ok: false, status: 401, error: 'missing_cubi_bearer_token' };
	const fetchImpl = options?.fetchImpl ?? fetch;

	const send = async (bearer: string) => {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 15_000);
		try {
			const res = await fetchImpl(`${origin}/api/content/sync`, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${bearer}`
				},
				body: JSON.stringify({
					force: options?.force ?? true,
					...(options?.cursor ? { cursor: options.cursor } : {}),
					...(typeof options?.maxItemsPerRun === 'number' ? { maxItemsPerRun: options.maxItemsPerRun } : {})
				}),
				signal: ctrl.signal
			});
			const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
			return { res, body };
		} finally {
			clearTimeout(timer);
		}
	};

	try {
		let { res, body } = await send(token);
		if ((res.status === 401 || res.status === 403) && resolveCubiRefreshToken(origin)) {
			const refreshed = await refreshSentinelToken(origin, { currentAccessToken: token, fetchImpl });
			if (refreshed.ok && refreshed.token) {
				token = refreshed.token;
				({ res, body } = await send(token));
			}
		}
		if (!res.ok || body.ok === false) {
			return {
				ok: false,
				status: res.status,
				data: body,
				error: String(body.error || `manifest_sync_http_${res.status}`)
			};
		}
		return { ok: true, status: res.status, data: body };
	} catch (err) {
		return { ok: false, status: 502, error: err instanceof Error ? err.message : String(err) };
	}
}

export async function bindReleaseToCubiCollection(
	cubiSiteUrl: string,
	collectionSlug: string,
	contentDid: string,
	options?: {
		collectionId?: string;
		title?: string;
		kind?: 'album' | 'ep' | 'single' | 'mix' | 'podcast_show' | 'video_series' | 'gallery' | 'playlist';
		visibility?: 'draft' | 'scheduled' | 'public' | 'unlisted' | 'fans_only';
		existingContentDids?: string[];
		appendContentDids?: string[];
		customTitle?: string;
		token?: string;
		fetchImpl?: typeof fetch;
	}
): Promise<{
	ok: boolean;
	collectionId?: string;
	collectionSlug: string;
	contentDid: string;
	itemCount?: number;
	data?: unknown;
	error?: string;
}> {
	const slug = collectionSlug
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	const did = contentDid.trim();
	if (!slug || !did) {
		return {
			ok: false,
			collectionSlug: slug,
			contentDid: did,
			error: 'collectionSlug_and_contentDid_required'
		};
	}

	let collectionId = options?.collectionId?.trim() || '';
	let discoveredExistingDids: string[] = [];
	const discoveredItemMeta = new Map<string, { discNumber?: number; customTitle?: string }>();

	const extractCollectionContentDids = (col: Record<string, unknown>): string[] => {
		const foundDids: string[] = [];
		const candidates = [col.items, col.contentDids, col.releases];
		for (const list of candidates) {
			if (!Array.isArray(list)) continue;
			for (const entry of list) {
				if (typeof entry === 'string' && entry.trim()) {
					foundDids.push(entry.trim());
				} else if (entry && typeof entry === 'object') {
					const rec = entry as Record<string, unknown>;
					const itemDid = String(rec.contentDid ?? rec.content_did ?? rec.did ?? '').trim();
					if (itemDid) {
						foundDids.push(itemDid);
						const discNumber =
							typeof rec.discNumber === 'number' && Number.isInteger(rec.discNumber) && rec.discNumber > 0
								? rec.discNumber
								: typeof rec.disc_number === 'number' &&
										Number.isInteger(rec.disc_number) &&
										rec.disc_number > 0
									? rec.disc_number
									: undefined;
						const customTitle =
							typeof rec.customTitle === 'string' && rec.customTitle.trim()
								? rec.customTitle.trim()
								: typeof rec.custom_title === 'string' && rec.custom_title.trim()
									? rec.custom_title.trim()
									: undefined;
						if (discNumber !== undefined || customTitle !== undefined) {
							discoveredItemMeta.set(itemDid, { discNumber, customTitle });
						}
					}
				}
			}
			if (foundDids.length > 0) break;
		}
		return foundDids;
	};

	const shouldListCollections = !collectionId || options?.existingContentDids === undefined;
	if (shouldListCollections) {
		const listRes = await callCubiMcpTool(cubiSiteUrl, 'cubi_list_collections', {}, options);
		if (listRes.ok && listRes.data && typeof listRes.data === 'object') {
			const dataObj = unwrapGatewayData(listRes.data);
			const cols = Array.isArray(dataObj.collections)
				? (dataObj.collections as Array<Record<string, unknown>>)
				: Array.isArray(listRes.data)
					? (listRes.data as Array<Record<string, unknown>>)
					: [];
			const found = cols.find((c) => {
				if (collectionId && String(c.id ?? '').trim() === collectionId) return true;
				return (
					String(c.slug ?? '')
						.trim()
						.toLowerCase() === slug
				);
			});
			if (found) {
				if (!collectionId && typeof found.id === 'string' && found.id.trim()) {
					collectionId = found.id.trim();
				}
				if (options?.existingContentDids === undefined) {
					discoveredExistingDids = extractCollectionContentDids(found);
				}
			}
		}
	}

	if (!collectionId) {
		const upsertRes = await callCubiMcpTool(
			cubiSiteUrl,
			'cubi_upsert_collection',
			{
				slug,
				title: options?.title?.trim() || slug.replace(/-/g, ' '),
				kind: options?.kind ?? 'video_series',
				visibility: options?.visibility ?? 'public'
			},
			options
		);
		if (!upsertRes.ok) {
			return {
				ok: false,
				collectionSlug: slug,
				contentDid: did,
				error: upsertRes.error || 'upsert_collection_failed'
			};
		}
		const upsertData = unwrapGatewayData(upsertRes.data);
		collectionId = String(upsertData.id ?? '').trim();
	}

	if (!collectionId) {
		return { ok: false, collectionSlug: slug, contentDid: did, error: 'collection_id_not_resolved' };
	}

	const priorDids = options?.existingContentDids ?? discoveredExistingDids;
	const extraDids = options?.appendContentDids ?? [];
	const orderedDids = Array.from(
		new Set([
			...priorDids.map((x) => x.trim()).filter(Boolean),
			...extraDids.map((x) => x.trim()).filter(Boolean),
			did
		])
	);
	const items = orderedDids.map((itemDid, idx) => {
		const preserved = discoveredItemMeta.get(itemDid);
		const customTitle =
			itemDid === did && options?.customTitle?.trim() ? options.customTitle.trim() : preserved?.customTitle;
		return {
			contentDid: itemDid,
			position: idx,
			discNumber: preserved?.discNumber ?? 1,
			...(customTitle ? { customTitle } : {})
		};
	});

	const reorderRes = await callCubiMcpTool(
		cubiSiteUrl,
		'cubi_reorder_collection_items',
		{ collectionId, items },
		options
	);
	if (!reorderRes.ok) {
		return {
			ok: false,
			collectionId,
			collectionSlug: slug,
			contentDid: did,
			error: reorderRes.error || 'reorder_collection_items_failed'
		};
	}

	return {
		ok: true,
		collectionId,
		collectionSlug: slug,
		contentDid: did,
		itemCount: items.length,
		data: reorderRes.data
	};
}

export async function proposeShowrunnerPublish(
	cubiSiteUrl: string,
	payload: {
		contentDid: string;
		siteDid: string;
		showrunnerLabel?: string;
	},
	options?: { token?: string; fetchImpl?: typeof fetch }
): Promise<{
	ok: boolean;
	status: number;
	proposalId?: string;
	approvalUrl?: string;
	approvalPath?: string;
	pollTool?: string;
	data?: unknown;
	error?: string;
}> {
	const originCheck = validateCubiTargetOrigin(cubiSiteUrl);
	if (!originCheck.ok) {
		return { ok: false, status: originCheck.status, error: originCheck.error };
	}
	const contentDidCheck = validateOcmeDid(payload.contentDid, 'contentDid');
	if (!contentDidCheck.ok) {
		return { ok: false, status: contentDidCheck.status, error: contentDidCheck.error };
	}
	const siteDidCheck = validateOcmeDid(payload.siteDid, 'Showrunner siteDid');
	if (!siteDidCheck.ok) {
		return { ok: false, status: siteDidCheck.status, error: siteDidCheck.error };
	}
	const contentDid = contentDidCheck.did;
	const siteDid = siteDidCheck.did;
	const res = await callCubiMcpTool(
		originCheck.origin,
		'cubi_propose_publish_to_showrunner',
		{
			contentDid,
			siteDid,
			...(payload.showrunnerLabel?.trim() ? { showrunnerLabel: payload.showrunnerLabel.trim() } : {})
		},
		options
	);
	if (!res.ok) {
		return { ok: false, status: res.status, data: res.data, error: res.error };
	}
	const dataObj = unwrapGatewayData(res.data);
	const proposalObj =
		dataObj.proposal && typeof dataObj.proposal === 'object'
			? (dataObj.proposal as Record<string, unknown>)
			: undefined;
	const origin = originCheck.origin;
	const rawApprovalPath =
		(typeof dataObj.approvalPath === 'string' && dataObj.approvalPath.trim()) ||
		(typeof proposalObj?.approvalPath === 'string' && proposalObj.approvalPath.trim()) ||
		undefined;
	const safeApprovalPath =
		rawApprovalPath?.startsWith('/') && !rawApprovalPath.startsWith('//') ? rawApprovalPath : undefined;
	const rawApprovalUrl =
		(typeof dataObj.approvalUrl === 'string' && dataObj.approvalUrl.trim()) ||
		(typeof proposalObj?.approvalUrl === 'string' && proposalObj.approvalUrl.trim()) ||
		undefined;

	let approvalUrl: string | undefined;
	if (rawApprovalUrl) {
		const validated = validateSafeApprovalUrl(rawApprovalUrl);
		if (!validated) {
			return {
				ok: false,
				status: 502,
				error: 'unsafe_approval_url'
			};
		}
		approvalUrl = validated;
	} else if (safeApprovalPath) {
		const validated = validateSafeApprovalUrl(`${origin}${safeApprovalPath}`);
		if (!validated) {
			return {
				ok: false,
				status: 502,
				error: 'unsafe_approval_url'
			};
		}
		approvalUrl = validated;
	}

	const approvalPath = safeApprovalPath;
	const proposalId =
		(typeof proposalObj?.proposalId === 'string' && proposalObj.proposalId.trim()) ||
		(typeof proposalObj?.id === 'string' && proposalObj.id.trim()) ||
		(typeof dataObj.proposalId === 'string' && dataObj.proposalId.trim()) ||
		(typeof dataObj.id === 'string' && dataObj.id.trim()) ||
		undefined;
	return {
		ok: true,
		status: res.status,
		proposalId,
		approvalUrl,
		approvalPath,
		pollTool:
			typeof dataObj.pollTool === 'string' && dataObj.pollTool.trim()
				? dataObj.pollTool.trim()
				: 'cubi_get_proposal_status',
		data: res.data
	};
}

export async function recordCubiMediaProvenance(
	cubiSiteUrl: string,
	payload: {
		contentDid: string;
		fileHash: string;
		c2paPresent?: boolean;
		c2paValid?: boolean;
		c2paClaimGenerator?: string;
		cameraMake?: string;
		cameraModel?: string;
		containerFormat?: string;
		codecVideo?: string;
		codecAudio?: string;
		width?: number;
		height?: number;
		fps?: number;
		durationSeconds?: number;
		hasGpmfTelemetry?: boolean;
		manifestSha256?: string;
		rawMetadata?: Record<string, unknown>;
		originAttribution?: OriginAttribution | null;
	},
	options?: { token?: string; fetchImpl?: typeof fetch }
): Promise<{ ok: boolean; status: number; data?: unknown; error?: string }> {
	let mergedRawMetadata = payload.rawMetadata;
	if (payload.originAttribution !== undefined && payload.originAttribution !== null) {
		const originCheck = validateOriginAttribution(payload.originAttribution);
		if (!originCheck.ok) {
			return {
				ok: false,
				status: 400,
				error: `invalid_origin_attribution:${originCheck.error}`
			};
		}
		mergedRawMetadata = {
			...(payload.rawMetadata ?? {}),
			originAttribution: originCheck.originAttribution
		};
	}
	return callCubiMcpTool(
		cubiSiteUrl,
		'cubi_record_media_provenance',
		{
			contentDid: payload.contentDid.trim(),
			fileHash: payload.fileHash.trim().toLowerCase(),
			c2paPresent: payload.c2paPresent ?? false,
			c2paValid: payload.c2paValid ?? false,
			hasGpmfTelemetry: payload.hasGpmfTelemetry ?? false,
			...(payload.c2paClaimGenerator ? { c2paClaimGenerator: payload.c2paClaimGenerator } : {}),
			...(payload.cameraMake ? { cameraMake: payload.cameraMake } : {}),
			...(payload.cameraModel ? { cameraModel: payload.cameraModel } : {}),
			...(payload.containerFormat ? { containerFormat: payload.containerFormat } : {}),
			...(payload.codecVideo ? { codecVideo: payload.codecVideo } : {}),
			...(payload.codecAudio ? { codecAudio: payload.codecAudio } : {}),
			...(payload.width && payload.width > 0 ? { width: Math.round(payload.width) } : {}),
			...(payload.height && payload.height > 0 ? { height: Math.round(payload.height) } : {}),
			...(payload.fps && payload.fps > 0 ? { fps: payload.fps } : {}),
			...(typeof payload.durationSeconds === 'number' && payload.durationSeconds >= 0
				? { durationSeconds: payload.durationSeconds }
				: {}),
			...(payload.manifestSha256 ? { manifestSha256: payload.manifestSha256.toLowerCase() } : {}),
			...(mergedRawMetadata ? { rawMetadata: mergedRawMetadata } : {})
		},
		options
	);
}

export async function planAndCommitBulkIngest(
	cubiSiteUrl: string,
	payload: {
		collectionTitle?: string;
		collectionSlug?: string;
		collectionId?: string;
		makePublic?: boolean;
		items: Array<{
			localRef: string;
			title: string;
			fileName: string;
			fileSizeBytes: number;
			fileHash?: string;
			mediaType?: 'audio' | 'video';
			contentDid?: string;
			renditionUploadIds?: string[];
		}>;
	},
	options?: { token?: string; fetchImpl?: typeof fetch }
): Promise<{
	ok: boolean;
	jobId?: string;
	plan?: unknown;
	committed: Array<{ contentDid: string; title: string; ok: boolean; error?: string }>;
	error?: string;
}> {
	if (!payload.items || payload.items.length === 0) {
		return { ok: false, committed: [], error: 'bulk_ingest_items_required' };
	}
	const planRes = await callCubiMcpTool(
		cubiSiteUrl,
		'cubi_plan_bulk_ingest',
		{
			...(payload.collectionTitle?.trim() ? { collectionTitle: payload.collectionTitle.trim() } : {}),
			...(payload.collectionSlug?.trim() ? { collectionSlug: payload.collectionSlug.trim() } : {}),
			tracks: payload.items.map((item) => ({
				localRef: item.localRef,
				title: item.title,
				fileName: item.fileName,
				fileSizeBytes: Math.max(1, Math.floor(item.fileSizeBytes)),
				...(item.fileHash && /^[a-f0-9]{64}$/i.test(item.fileHash)
					? { fileHash: item.fileHash.toLowerCase() }
					: {}),
				mediaType: item.mediaType ?? 'audio'
			}))
		},
		options
	);
	if (!planRes.ok) {
		return { ok: false, committed: [], error: planRes.error || 'plan_bulk_ingest_failed' };
	}
	const planData = unwrapGatewayData(planRes.data);
	const jobId = String(planData.jobId ?? '').trim() || undefined;
	const committed: Array<{ contentDid: string; title: string; ok: boolean; error?: string }> = [];

	if (jobId) {
		for (let idx = 0; idx < payload.items.length; idx++) {
			const item = payload.items[idx];
			if (!item.contentDid || !item.fileHash || !/^[a-f0-9]{64}$/i.test(item.fileHash)) continue;
			const commitRes = await callCubiMcpTool(
				cubiSiteUrl,
				'cubi_commit_bulk_ingest_item',
				{
					jobId,
					contentDid: item.contentDid.trim(),
					fileHash: item.fileHash.toLowerCase(),
					title: item.title,
					mediaType: item.mediaType ?? 'audio',
					renditionUploadIds: item.renditionUploadIds ?? [],
					...(payload.collectionId ? { collectionId: payload.collectionId } : {}),
					position: idx,
					makePublic: payload.makePublic ?? false
				},
				options
			);
			committed.push({
				contentDid: item.contentDid.trim(),
				title: item.title,
				ok: commitRes.ok,
				...(commitRes.ok ? {} : { error: commitRes.error })
			});
		}
	}

	return {
		ok: true,
		jobId,
		plan: planRes.data,
		committed
	};
}

const BULK_PORT_MEDIA_EXTS = new Set([
	'.mp4',
	'.m4v',
	'.mov',
	'.webm',
	'.wav',
	'.flac',
	'.aif',
	'.aiff',
	'.mp3',
	'.ogg',
	'.opus',
	'.m4a'
]);

const FORBIDDEN_SYSTEM_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/var/run'];

function resolveAllowedBulkPortRoots(extraAllowedRoots?: string[]): string[] {
	const roots: string[] = [];
	const pushIfExists = (candidate: string) => {
		try {
			if (existsSync(candidate)) roots.push(realpathSync(resolve(candidate)));
		} catch {
			// ignore inaccessible root
		}
	};

	pushIfExists(resolveMediaRoot());
	const home = homedir();
	for (const sub of ['Media', 'Music', 'Videos', 'Movies', 'Downloads', 'Documents', 'Desktop']) {
		pushIfExists(join(home, sub));
	}
	const envRoots = process.env.OPEN_CREATOR_BULK_PORT_ROOTS?.split(':')
		.map((s) => s.trim())
		.filter(Boolean);
	for (const r of envRoots ?? []) pushIfExists(r);
	for (const r of extraAllowedRoots ?? []) pushIfExists(r);
	return Array.from(new Set(roots));
}

function isPathConfinedToAllowedBulkRoots(
	resolvedPath: string,
	extraAllowedRoots?: string[]
): boolean {
	for (const bad of FORBIDDEN_SYSTEM_PREFIXES) {
		const badCandidates = new Set<string>([bad]);
		try {
			if (existsSync(bad)) badCandidates.add(realpathSync(bad));
		} catch {
			// ignore inaccessible prefix
		}
		for (const b of badCandidates) {
			if (resolvedPath === b || resolvedPath.startsWith(`${b}${sep}`)) return false;
		}
	}
	const home = homedir();
	const homeCandidates = new Set<string>([resolve(home)]);
	try {
		if (existsSync(home)) homeCandidates.add(realpathSync(home));
	} catch {
		// ignore
	}
	for (const sensitive of ['.ssh', '.gnupg', '.aws', '.config']) {
		for (const baseHome of homeCandidates) {
			const sensPath = join(baseHome, sensitive);
			if (resolvedPath === sensPath || resolvedPath.startsWith(`${sensPath}${sep}`)) return false;
			try {
				if (existsSync(sensPath)) {
					const sensReal = realpathSync(sensPath);
					if (resolvedPath === sensReal || resolvedPath.startsWith(`${sensReal}${sep}`)) return false;
				}
			} catch {
				// ignore inaccessible sensitive dir
			}
		}
	}
	const allowedRoots = resolveAllowedBulkPortRoots(extraAllowedRoots);
	return allowedRoots.some((root) => resolvedPath === root || resolvedPath.startsWith(`${root}${sep}`));
}

function prettifyTrackTitle(fileName: string): string {
	const stem = fileName.replace(/\.[^.]+$/, '');
	return (
		stem
			.replace(/^\d+[\s._-]+/, '')
			.replace(/[_-]+/g, ' ')
			.replace(/\s+/g, ' ')
			.trim() || stem
	);
}

export function scanLocalFolderForBulkPort(
	folderPath: string,
	options?: { maxFiles?: number; maxDepth?: number; allowedRoots?: string[] }
): {
	ok: boolean;
	folderPath: string;
	files: BulkPortScannedFile[];
	skippedCount: number;
	quarantinedCount: number;
	sidecarAttributedCount: number;
	totalSizeBytes: number;
	error?: string;
} {
	const raw = folderPath.trim();
	if (!raw) {
		return {
			ok: false,
			folderPath: raw,
			files: [],
			skippedCount: 0,
			quarantinedCount: 0,
			sidecarAttributedCount: 0,
			totalSizeBytes: 0,
			error: 'folder_path_required'
		};
	}
	if (!existsSync(raw)) {
		return {
			ok: false,
			folderPath: raw,
			files: [],
			skippedCount: 0,
			quarantinedCount: 0,
			sidecarAttributedCount: 0,
			totalSizeBytes: 0,
			error: 'folder_not_found'
		};
	}
	const resolvedDir = realpathSync(resolve(raw));
	if (!isPathConfinedToAllowedBulkRoots(resolvedDir, options?.allowedRoots)) {
		return {
			ok: false,
			folderPath: resolvedDir,
			files: [],
			skippedCount: 0,
			quarantinedCount: 0,
			sidecarAttributedCount: 0,
			totalSizeBytes: 0,
			error: 'bulk_port_path_outside_allowed_roots'
		};
	}
	const st = statSync(resolvedDir);
	if (!st.isDirectory()) {
		return {
			ok: false,
			folderPath: resolvedDir,
			files: [],
			skippedCount: 0,
			quarantinedCount: 0,
			sidecarAttributedCount: 0,
			totalSizeBytes: 0,
			error: 'not_a_directory'
		};
	}

	const maxFiles = Math.max(1, Math.min(200, options?.maxFiles ?? 100));
	const maxDepth = Math.max(0, Math.min(6, options?.maxDepth ?? 3));
	const files: BulkPortScannedFile[] = [];
	let skippedCount = 0;
	let quarantinedCount = 0;
	let sidecarAttributedCount = 0;

	const walk = (dir: string, depth: number) => {
		if (files.length >= maxFiles) return;
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (files.length >= maxFiles) break;
			if (entry.name.startsWith('.')) continue;
			if (entry.isFile() && entry.name.endsWith('.origin.json')) continue;
			const full = join(dir, entry.name);
			let realFull: string;
			try {
				realFull = realpathSync(full);
			} catch {
				skippedCount += 1;
				continue;
			}
			// Guard against symlink escapes out of the selected folder
			if (realFull !== resolvedDir && !realFull.startsWith(`${resolvedDir}${sep}`)) {
				skippedCount += 1;
				continue;
			}
			if (entry.isDirectory()) {
				if (depth < maxDepth) walk(realFull, depth + 1);
				continue;
			}
			if (!entry.isFile()) continue;
			const ext = extname(entry.name).toLowerCase();
			if (!BULK_PORT_MEDIA_EXTS.has(ext)) {
				skippedCount += 1;
				continue;
			}
			const fileStat = statSync(realFull);
			if (fileStat.size <= 0) {
				skippedCount += 1;
				continue;
			}
			const mimeType = detectOcmeMimeType(realFull);
			const mediaType = detectOcmeMediaType(mimeType);
			const meta = probeMediaMetadata(realFull);
			if (!meta) {
				skippedCount += 1;
				continue;
			}
			const sidecar = loadValidatedOriginSidecar(realFull, resolvedDir);
			let originSidecar: BulkPortScannedFile['originSidecar'];
			if (sidecar.found) {
				if (sidecar.ok) {
					sidecarAttributedCount += 1;
					originSidecar = {
						found: true,
						ok: true,
						sidecarPath: sidecar.sidecarPath,
						originSource: sidecar.originAttribution.originSource,
						licenseCode: sidecar.originAttribution.licenseCode
					};
				} else {
					quarantinedCount += 1;
					originSidecar = {
						found: true,
						ok: false,
						sidecarPath: sidecar.sidecarPath,
						error: sidecar.error
					};
				}
			}
			files.push({
				localPath: realFull,
				relativePath: relative(resolvedDir, realFull),
				fileName: entry.name,
				title: prettifyTrackTitle(entry.name),
				mimeType,
				mediaType,
				fileSizeBytes: fileStat.size,
				durationSeconds: meta.durationSeconds,
				width: meta.width,
				height: meta.height,
				...(originSidecar ? { originSidecar } : {})
			});
		}
	};

	walk(resolvedDir, 0);
	const totalSizeBytes = files.reduce((sum, f) => sum + f.fileSizeBytes, 0);
	return {
		ok: true,
		folderPath: resolvedDir,
		files,
		skippedCount,
		quarantinedCount,
		sidecarAttributedCount,
		totalSizeBytes
	};
}

export async function bulkPortLocalFilesToOcme(options: {
	siteUrl: string;
	gatewayUrl?: string;
	folderPath?: string;
	files?: Array<{ localPath: string; title?: string; genre?: string }>;
	allocations: Array<{
		creatorEmail: string;
		creatorName?: string;
		creatorDid?: string;
		percentage: number;
		shares?: number;
		basisPoints?: number;
		role: 'primary' | 'collaborator' | 'featured';
	}>;
	collectionSlug?: string;
	collectionTitle?: string;
	collectionKind?: 'album' | 'ep' | 'single' | 'mix' | 'video_series' | 'playlist';
	remixLicense?: OcmeRemixLicenseInput extends infer R
		? Omit<R, 'contentDid'> & { enabled?: boolean }
		: never;
	originAttribution?: OriginAttribution | null;
	genre?: string;
	keywords?: string[];
	projectId?: string;
	allowedRoots?: string[];
	token?: string;
	fetchImpl?: typeof fetch;
	store?: StudioStore;
	pollDelayMs?: number;
}): Promise<{
	ok: boolean;
	totalFiles: number;
	succeededCount: number;
	failedCount: number;
	quarantinedCount: number;
	sidecarAttributedCount: number;
	quarantinedFiles?: Array<{ localPath: string; sidecarPath?: string; error: string }>;
	collectionSlug?: string;
	manifestSynced?: boolean;
	results: Array<{
		localPath: string;
		title: string;
		ok: boolean;
		quarantined?: boolean;
		sidecarPath?: string;
		originSource?: string;
		licenseCode?: string;
		contentDid?: string;
		splitSheetDid?: string;
		isDuplicate?: boolean;
		error?: string;
	}>;
	error?: string;
}> {
	let validatedBatchOriginAttribution: CanonicalOriginAttribution | undefined;
	if (options.originAttribution !== undefined && options.originAttribution !== null) {
		const originCheck = validateOriginAttribution(options.originAttribution);
		if (!originCheck.ok) {
			return {
				ok: false,
				totalFiles: 0,
				succeededCount: 0,
				failedCount: 0,
				quarantinedCount: 0,
				sidecarAttributedCount: 0,
				results: [],
				error: `invalid_origin_attribution:${originCheck.error}`
			};
		}
		validatedBatchOriginAttribution = originCheck.originAttribution;
	}

	let validatedFolderRoot: string | null = null;
	if (typeof options.folderPath === 'string' && options.folderPath.trim()) {
		const rawFolder = options.folderPath.trim();
		if (!existsSync(rawFolder)) {
			return {
				ok: false,
				totalFiles: 0,
				succeededCount: 0,
				failedCount: 0,
				quarantinedCount: 0,
				sidecarAttributedCount: 0,
				results: [],
				error: 'folder_not_found'
			};
		}
		const resolvedFolder = realpathSync(resolve(rawFolder));
		if (!isPathConfinedToAllowedBulkRoots(resolvedFolder, options.allowedRoots)) {
			return {
				ok: false,
				totalFiles: 0,
				succeededCount: 0,
				failedCount: 0,
				quarantinedCount: 0,
				sidecarAttributedCount: 0,
				results: [],
				error: 'bulk_port_path_outside_allowed_roots'
			};
		}
		if (!statSync(resolvedFolder).isDirectory()) {
			return {
				ok: false,
				totalFiles: 0,
				succeededCount: 0,
				failedCount: 0,
				quarantinedCount: 0,
				sidecarAttributedCount: 0,
				results: [],
				error: 'not_a_directory'
			};
		}
		validatedFolderRoot = resolvedFolder;
	}

	let targetFiles: Array<{ localPath: string; title: string; genre?: string }> = [];
	if (Array.isArray(options.files) && options.files.length > 0) {
		for (const f of options.files) {
			if (!f.localPath || !existsSync(f.localPath)) {
				return {
					ok: false,
					totalFiles: 0,
					succeededCount: 0,
					failedCount: 0,
					quarantinedCount: 0,
					sidecarAttributedCount: 0,
					results: [],
					error: `bulk_port_file_not_found:${f.localPath}`
				};
			}
			const resolvedPath = realpathSync(resolve(f.localPath));
			// (a) Confine to allowed bulk roots + sensitive exclusions
			if (!isPathConfinedToAllowedBulkRoots(resolvedPath, options.allowedRoots)) {
				return {
					ok: false,
					totalFiles: 0,
					succeededCount: 0,
					failedCount: 0,
					quarantinedCount: 0,
					sidecarAttributedCount: 0,
					results: [],
					error: `bulk_port_path_outside_allowed_roots:${f.localPath}`
				};
			}
			if (
				validatedFolderRoot &&
				resolvedPath !== validatedFolderRoot &&
				!resolvedPath.startsWith(`${validatedFolderRoot}${sep}`)
			) {
				return {
					ok: false,
					totalFiles: 0,
					succeededCount: 0,
					failedCount: 0,
					quarantinedCount: 0,
					sidecarAttributedCount: 0,
					results: [],
					error: `bulk_port_file_outside_folder:${f.localPath}`
				};
			}
			// (b) Confirm regular file (not directory, socket, FIFO, device)
			const lStat = lstatSync(resolvedPath);
			const fStat = statSync(resolvedPath);
			if (!lStat.isFile() || !fStat.isFile() || fStat.size <= 0) {
				return {
					ok: false,
					totalFiles: 0,
					succeededCount: 0,
					failedCount: 0,
					quarantinedCount: 0,
					sidecarAttributedCount: 0,
					results: [],
					error: `bulk_port_not_regular_file:${f.localPath}`
				};
			}
			// (c) Enforce media-only extension strictly inside BULK_PORT_MEDIA_EXTS
			const ext = extname(resolvedPath).toLowerCase();
			if (!BULK_PORT_MEDIA_EXTS.has(ext)) {
				return {
					ok: false,
					totalFiles: 0,
					succeededCount: 0,
					failedCount: 0,
					quarantinedCount: 0,
					sidecarAttributedCount: 0,
					results: [],
					error: `bulk_port_unsupported_media_ext:${f.localPath}`
				};
			}
			targetFiles.push({
				localPath: resolvedPath,
				title: f.title?.trim() || prettifyTrackTitle(basename(resolvedPath)),
				genre: f.genre
			});
		}
	} else if (options.folderPath) {
		const scanned = scanLocalFolderForBulkPort(options.folderPath, {
			allowedRoots: options.allowedRoots
		});
		if (!scanned.ok) {
			return {
				ok: false,
				totalFiles: 0,
				succeededCount: 0,
				failedCount: 0,
				quarantinedCount: 0,
				sidecarAttributedCount: 0,
				results: [],
				error: scanned.error
			};
		}
		targetFiles = scanned.files.map((f) => ({
			localPath: f.localPath,
			title: f.title
		}));
	}

	if (targetFiles.length === 0) {
		return {
			ok: false,
			totalFiles: 0,
			succeededCount: 0,
			failedCount: 0,
			quarantinedCount: 0,
			sidecarAttributedCount: 0,
			results: [],
			error: 'no_media_files_found'
		};
	}

	const origin = normalizeCubiOrigin(options.siteUrl);
	const results: Array<{
		localPath: string;
		title: string;
		ok: boolean;
		quarantined?: boolean;
		sidecarPath?: string;
		originSource?: string;
		licenseCode?: string;
		contentDid?: string;
		splitSheetDid?: string;
		isDuplicate?: boolean;
		error?: string;
	}> = [];
	const mintedDids: string[] = [];
	const quarantinedFiles: Array<{ localPath: string; sidecarPath?: string; error: string }> = [];
	let sidecarAttributedCount = 0;

	const mediaRootReal = existsSync(resolveMediaRoot()) ? realpathSync(resolveMediaRoot()) : null;

	for (const item of targetFiles) {
		const allowedBaseRoot =
			validatedFolderRoot ??
			(mediaRootReal &&
			(item.localPath === mediaRootReal || item.localPath.startsWith(`${mediaRootReal}${sep}`))
				? mediaRootReal
				: realpathSync(resolve(item.localPath, '..')));

		const sidecar = loadValidatedOriginSidecar(item.localPath, allowedBaseRoot);
		if (sidecar.found && !sidecar.ok) {
			const quarantinedError = `quarantined_origin_sidecar:${sidecar.error}`;
			quarantinedFiles.push({
				localPath: item.localPath,
				sidecarPath: sidecar.sidecarPath,
				error: quarantinedError
			});
			results.push({
				localPath: item.localPath,
				title: item.title,
				ok: false,
				quarantined: true,
				sidecarPath: sidecar.sidecarPath,
				error: quarantinedError
			});
			continue;
		}
		if (sidecar.found && sidecar.ok) {
			sidecarAttributedCount += 1;
		}

		const itemOriginAttribution =
			sidecar.found && sidecar.ok ? sidecar.originAttribution : validatedBatchOriginAttribution;

		const up = await uploadAndPublishToOcme({
			siteUrl: origin,
			gatewayUrl: options.gatewayUrl,
			localFilePath: item.localPath,
			title: item.title,
			genre: item.genre || options.genre || 'audio_release',
			keywords: options.keywords,
			allocations: options.allocations,
			attachRenditions: false,
			projectId: options.projectId,
			remixLicense:
				options.remixLicense && (options.remixLicense.enabled || options.remixLicense.remixEnabled)
					? { ...options.remixLicense, remixEnabled: true }
					: undefined,
			originAttribution: itemOriginAttribution,
			syncManifest: false,
			allowedBaseRoot,
			allowedRoots: options.allowedRoots,
			token: options.token,
			fetchImpl: options.fetchImpl,
			store: options.store,
			pollDelayMs: options.pollDelayMs
		});
		if (up.ok && up.contentDid) {
			mintedDids.push(up.contentDid);
		}
		results.push({
			localPath: item.localPath,
			title: item.title,
			ok: up.ok,
			...(sidecar.found ? { sidecarPath: sidecar.sidecarPath } : {}),
			...(itemOriginAttribution
				? {
						originSource: itemOriginAttribution.originSource,
						licenseCode: itemOriginAttribution.licenseCode
					}
				: {}),
			...(up.contentDid ? { contentDid: up.contentDid } : {}),
			...(up.splitSheetDid ? { splitSheetDid: up.splitSheetDid } : {}),
			...(up.isDuplicate ? { isDuplicate: true } : {}),
			...(up.error ? { error: up.error } : {})
		});
	}

	const collectionSlug = options.collectionSlug?.trim() || undefined;
	if (collectionSlug && mintedDids.length > 0) {
		await bindReleaseToCubiCollection(origin, collectionSlug, mintedDids[mintedDids.length - 1], {
			title: options.collectionTitle || collectionSlug,
			kind: options.collectionKind ?? 'album',
			// Append newly minted tracks onto any existing collection items discovered via cubi_list_collections
			appendContentDids: mintedDids.slice(0, -1),
			token: options.token,
			fetchImpl: options.fetchImpl
		});
	}

	let manifestSynced = false;
	if (mintedDids.length > 0) {
		const syncRes = await syncCubiManifest(origin, {
			token: options.token,
			fetchImpl: options.fetchImpl
		});
		manifestSynced = syncRes.ok;
	}

	const succeededCount = results.filter((r) => r.ok).length;
	const failedCount = results.length - succeededCount;
	const quarantinedCount = quarantinedFiles.length;
	return {
		ok: succeededCount > 0,
		totalFiles: results.length,
		succeededCount,
		failedCount,
		quarantinedCount,
		sidecarAttributedCount,
		...(quarantinedFiles.length > 0 ? { quarantinedFiles } : {}),
		...(collectionSlug ? { collectionSlug } : {}),
		manifestSynced,
		results
	};
}

const MAX_CREATE_UPLOAD_DERIVATIONS = 500;
const MAX_CREATE_UPLOAD_ATTRIBUTION_SEGMENTS = 500;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeOptionalString(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function assertValidOptionalDid(raw: unknown, fieldName: string): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'string') {
		throw new Error(`Invalid ${fieldName}: expected DID string.`);
	}
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const check = validateOcmeDid(trimmed, fieldName);
	if (!check.ok) throw new Error(check.error);
	return check.did;
}

function isPlainJsonObject(val: unknown): val is Record<string, unknown> {
	if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
	const proto = Object.getPrototypeOf(val);
	return proto === Object.prototype || proto === null;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
	if (depth > 8) {
		throw new Error('Invalid derivation metadata: exceeds maximum nesting depth.');
	}
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new Error('Invalid derivation metadata: non-finite number.');
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeJsonValue(item, depth + 1));
	}
	if (isPlainJsonObject(value)) {
		const out: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(value)) {
			if (FORBIDDEN_JSON_KEYS.has(key)) continue;
			const v = value[key];
			if (v !== undefined) {
				out[key] = sanitizeJsonValue(v, depth + 1);
			}
		}
		return out;
	}
	throw new Error('Invalid derivation metadata: expected plain JSON value.');
}

function parseStrictDerivationType(raw: unknown, fieldName: string): OcmeDerivationType | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'string') {
		throw new Error(`Invalid ${fieldName}: expected derivationType string.`);
	}
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (!(OCME_DERIVATION_TYPES as readonly string[]).includes(trimmed)) {
		throw new Error(`Invalid ${fieldName}: "${trimmed}" is not a supported derivationType.`);
	}
	return trimmed as OcmeDerivationType;
}

function parseStrictIntRange(raw: unknown, min: number, max: number, fieldName: string): number | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'number' || !Number.isFinite(raw)) {
		throw new Error(`Invalid ${fieldName}: expected finite number.`);
	}
	const rounded = Math.round(raw);
	if (rounded < min || rounded > max) {
		throw new Error(`Invalid ${fieldName}: must be between ${min} and ${max}.`);
	}
	return rounded;
}

function parseStrictNonNegInt(raw: unknown, fieldName: string): number | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
		throw new Error(`Invalid ${fieldName}: expected non-negative number.`);
	}
	return Math.round(raw);
}

export function normalizeOcmeDerivationsAndSegmentsForPublish(
	rawDerivations: ReadonlyArray<OcmeDerivationInput> | undefined,
	rawSegments: ReadonlyArray<OcmeAttributionSegmentInput> | undefined,
	options?: { sourceDurationMsByDid?: ReadonlyMap<string, number> }
): {
	derivations: CanonicalOcmeDerivationWire[];
	attributionSegments: CanonicalOcmeAttributionSegmentWire[];
} {
	const derivationsByPair = new Map<string, CanonicalOcmeDerivationWire>();
	const typesBySource = new Map<string, Set<OcmeDerivationType>>();

	const recordTypeForSource = (sourceContentDid: string, derivationType: OcmeDerivationType) => {
		let set = typesBySource.get(sourceContentDid);
		if (!set) {
			set = new Set<OcmeDerivationType>();
			typesBySource.set(sourceContentDid, set);
		}
		set.add(derivationType);
	};

	for (let i = 0; i < (rawDerivations ?? []).length; i++) {
		const d = rawDerivations![i];
		if (!d || typeof d !== 'object') {
			throw new Error(`Invalid derivations[${i}]: expected object.`);
		}
		// Validate both sourceContentDid and legacy parentContentDid if supplied
		const explicitSource = assertValidOptionalDid(d.sourceContentDid, `derivations[${i}].sourceContentDid`);
		const explicitParent = assertValidOptionalDid(d.parentContentDid, `derivations[${i}].parentContentDid`);
		const sourceContentDid = explicitSource ?? explicitParent;
		if (!sourceContentDid) {
			throw new Error(`Invalid derivations[${i}].sourceContentDid: DID is required.`);
		}
		const derivationType =
			parseStrictDerivationType(d.derivationType, `derivations[${i}].derivationType`) ?? 'dj_set_mix';
		const pairKey = `${sourceContentDid}\0${derivationType}`;

		const sourceMediaDid = assertValidOptionalDid(d.sourceMediaDid, `derivations[${i}].sourceMediaDid`);
		const partnerDid = assertValidOptionalDid(d.partnerDid, `derivations[${i}].partnerDid`);
		const licenseRuleId = normalizeOptionalString(d.licenseRuleId);
		const trustedAccessAuditId = normalizeOptionalString(d.trustedAccessAuditId);
		const attributionWeightBps = parseStrictIntRange(
			d.attributionWeightBps,
			0,
			10_000,
			`derivations[${i}].attributionWeightBps`
		);
		const totalAudibleMs = parseStrictNonNegInt(d.totalAudibleMs, `derivations[${i}].totalAudibleMs`);
		let metadata: Record<string, unknown> | undefined;
		if (d.metadata !== undefined && d.metadata !== null) {
			if (!isPlainJsonObject(d.metadata)) {
				throw new Error(`Invalid derivations[${i}].metadata: expected plain JSON object.`);
			}
			metadata = sanitizeJsonValue(d.metadata) as Record<string, unknown>;
		}

		const prev = derivationsByPair.get(pairKey);
		const next: CanonicalOcmeDerivationWire = {
			...(prev ?? {}),
			sourceContentDid,
			derivationType,
			...(sourceMediaDid ? { sourceMediaDid } : {}),
			...(licenseRuleId ? { licenseRuleId } : {}),
			...(trustedAccessAuditId ? { trustedAccessAuditId } : {}),
			...(attributionWeightBps !== undefined ? { attributionWeightBps } : {}),
			...(totalAudibleMs !== undefined ? { totalAudibleMs } : {}),
			...(partnerDid ? { partnerDid } : {}),
			...(metadata ? { metadata: prev?.metadata ? { ...prev.metadata, ...metadata } : metadata } : {})
		};
		derivationsByPair.set(pairKey, next);
		recordTypeForSource(sourceContentDid, derivationType);
	}

	const attributionSegments: CanonicalOcmeAttributionSegmentWire[] = [];
	for (let i = 0; i < (rawSegments ?? []).length; i++) {
		const seg = rawSegments![i];
		if (!seg || typeof seg !== 'object') {
			throw new Error(`Invalid attributionSegments[${i}]: expected object.`);
		}
		const explicitSource = assertValidOptionalDid(
			seg.sourceContentDid,
			`attributionSegments[${i}].sourceContentDid`
		);
		const explicitLegacy = assertValidOptionalDid(seg.contentDid, `attributionSegments[${i}].contentDid`);
		const sourceContentDid = explicitSource ?? explicitLegacy;
		if (!sourceContentDid) {
			throw new Error(`Invalid attributionSegments[${i}].sourceContentDid: DID is required.`);
		}

		const explicitType = parseStrictDerivationType(
			seg.derivationType,
			`attributionSegments[${i}].derivationType`
		);
		const inferredFromMedia: OcmeDerivationType | undefined =
			explicitType ??
			(seg.mediaType === 'video' ? 'music_video_sync' : seg.mediaType === 'audio' ? 'dj_set_mix' : undefined);

		let derivedStartMs = parseStrictNonNegInt(seg.derivedStartMs, `attributionSegments[${i}].derivedStartMs`);
		if (derivedStartMs === undefined) {
			if (seg.startSeconds !== undefined && seg.startSeconds !== null) {
				if (
					typeof seg.startSeconds !== 'number' ||
					!Number.isFinite(seg.startSeconds) ||
					seg.startSeconds < 0
				) {
					throw new Error(`Invalid attributionSegments[${i}].startSeconds: expected non-negative number.`);
				}
				derivedStartMs = Math.round(seg.startSeconds * 1000);
			}
		}

		let derivedEndMs = parseStrictNonNegInt(seg.derivedEndMs, `attributionSegments[${i}].derivedEndMs`);
		if (derivedEndMs === undefined && derivedStartMs !== undefined) {
			if (seg.durationSeconds !== undefined && seg.durationSeconds !== null) {
				if (
					typeof seg.durationSeconds !== 'number' ||
					!Number.isFinite(seg.durationSeconds) ||
					seg.durationSeconds <= 0
				) {
					throw new Error(`Invalid attributionSegments[${i}].durationSeconds: expected positive number.`);
				}
				derivedEndMs = derivedStartMs + Math.max(1, Math.round(seg.durationSeconds * 1000));
			}
		}

		if (derivedStartMs === undefined || derivedEndMs === undefined || derivedEndMs <= derivedStartMs) {
			throw new Error(`Invalid attributionSegments[${i}]: derivedEndMs must be greater than derivedStartMs.`);
		}

		// Ensure matching derivation exists for this segment cleanly before Pass 2 disambiguation
		const declaredBefore = typesBySource.get(sourceContentDid);
		let resolvedSegmentType = inferredFromMedia;
		if (!resolvedSegmentType) {
			if (!declaredBefore || declaredBefore.size === 0) {
				resolvedSegmentType = 'dj_set_mix';
			} else if (declaredBefore.size === 1) {
				resolvedSegmentType = Array.from(declaredBefore)[0];
			} else {
				throw new Error(
					`Ambiguous attributionSegments[${i}]: derivationType is required when multiple derivations share sourceContentDid.`
				);
			}
		}

		const declaredNow = typesBySource.get(sourceContentDid);
		if (!declaredNow?.has(resolvedSegmentType)) {
			const autoKey = `${sourceContentDid}\0${resolvedSegmentType}`;
			if (!derivationsByPair.has(autoKey)) {
				const segLicenseRuleId = normalizeOptionalString(seg.licenseRuleId);
				derivationsByPair.set(autoKey, {
					sourceContentDid,
					derivationType: resolvedSegmentType,
					...(segLicenseRuleId ? { licenseRuleId: segLicenseRuleId } : {})
				});
				recordTypeForSource(sourceContentDid, resolvedSegmentType);
			}
		}

		const sourceMediaDid = assertValidOptionalDid(
			seg.sourceMediaDid,
			`attributionSegments[${i}].sourceMediaDid`
		);
		const sourceStartMs = parseStrictNonNegInt(seg.sourceStartMs, `attributionSegments[${i}].sourceStartMs`);
		const sourceEndMs = parseStrictNonNegInt(seg.sourceEndMs, `attributionSegments[${i}].sourceEndMs`);
		if (sourceEndMs !== undefined && sourceEndMs <= (sourceStartMs ?? 0)) {
			throw new Error(`Invalid attributionSegments[${i}].sourceEndMs: must be greater than sourceStartMs.`);
		}
		const explicitSourceDurationMs = parseStrictNonNegInt(
			seg.sourceDurationMs,
			`attributionSegments[${i}].sourceDurationMs`
		);
		const boundDurationMs = explicitSourceDurationMs ?? options?.sourceDurationMsByDid?.get(sourceContentDid);
		if (
			sourceEndMs !== undefined &&
			boundDurationMs !== undefined &&
			boundDurationMs > 0 &&
			sourceEndMs > boundDurationMs
		) {
			throw new Error(
				`Invalid attributionSegments[${i}].sourceEndMs: exceeds source durationMs (${boundDurationMs}).`
			);
		}
		const audibleWeightBps = parseStrictIntRange(
			seg.audibleWeightBps,
			0,
			10_000,
			`attributionSegments[${i}].audibleWeightBps`
		);
		const channelLayer =
			normalizeOptionalString(seg.channelLayer)?.slice(0, 64) ??
			(seg.mediaType === 'video' ? 'V1' : seg.mediaType === 'audio' ? 'A1' : undefined);

		let detectionMethod: OcmeAttributionDetectionMethod | undefined;
		if (
			seg.detectionMethod !== undefined &&
			seg.detectionMethod !== null &&
			String(seg.detectionMethod).trim() !== ''
		) {
			const trimmedMethod = typeof seg.detectionMethod === 'string' ? seg.detectionMethod.trim() : '';
			if (!(OCME_ATTRIBUTION_DETECTION_METHODS as readonly string[]).includes(trimmedMethod)) {
				throw new Error(`Invalid attributionSegments[${i}].detectionMethod.`);
			}
			detectionMethod = trimmedMethod as OcmeAttributionDetectionMethod;
		} else if (seg.startSeconds !== undefined) {
			detectionMethod = 'daw_edl';
		}

		let confidence: number | undefined;
		if (seg.confidence !== undefined && seg.confidence !== null) {
			if (
				typeof seg.confidence !== 'number' ||
				!Number.isFinite(seg.confidence) ||
				seg.confidence < 0 ||
				seg.confidence > 1
			) {
				throw new Error(
					`Invalid attributionSegments[${i}].confidence: expected finite number between 0 and 1.`
				);
			}
			confidence = seg.confidence;
		}

		attributionSegments.push({
			sourceContentDid,
			derivationType: resolvedSegmentType,
			...(sourceMediaDid ? { sourceMediaDid } : {}),
			derivedStartMs,
			derivedEndMs,
			...(sourceStartMs !== undefined ? { sourceStartMs } : {}),
			...(sourceEndMs !== undefined ? { sourceEndMs } : {}),
			...(audibleWeightBps !== undefined ? { audibleWeightBps } : {}),
			...(channelLayer ? { channelLayer } : {}),
			...(detectionMethod ? { detectionMethod } : {}),
			...(confidence !== undefined ? { confidence } : {})
		});
	}

	// Pass 2 invariant: ensure no segment lacks derivationType when multiple derivations share sourceContentDid,
	// and enforce Gateway max item bounds (500 derivations, 500 attributionSegments).
	const derivations = Array.from(derivationsByPair.values());
	if (derivations.length > MAX_CREATE_UPLOAD_DERIVATIONS) {
		throw new Error(
			`Too many derivations (${derivations.length}): maximum is ${MAX_CREATE_UPLOAD_DERIVATIONS}.`
		);
	}
	if (attributionSegments.length > MAX_CREATE_UPLOAD_ATTRIBUTION_SEGMENTS) {
		throw new Error(
			`Too many attributionSegments (${attributionSegments.length}): maximum is ${MAX_CREATE_UPLOAD_ATTRIBUTION_SEGMENTS}.`
		);
	}
	for (let i = 0; i < attributionSegments.length; i++) {
		const seg = attributionSegments[i];
		const types = typesBySource.get(seg.sourceContentDid);
		if (!types || types.size === 0) {
			throw new Error(`Invalid attributionSegments[${i}]: missing matching entry in derivations.`);
		}
		if (types.size > 1 && !seg.derivationType) {
			throw new Error(
				`Ambiguous attributionSegments[${i}]: derivationType is required when multiple derivations share sourceContentDid.`
			);
		}
	}

	return {
		derivations,
		attributionSegments
	};
}

type ClipSourceWindowInput = {
	trimStartSeconds?: number;
	durationSeconds: number;
	speed?: number;
	sourceStartMs?: number;
	sourceEndMs?: number;
};

function resolveClipSourceWindowMs(
	clip: ClipSourceWindowInput,
	durationMs: number,
	sourceDurationMsMax?: number | null
): { sourceStartMs: number; sourceEndMs: number } {
	const hasExplicitStart =
		typeof clip.sourceStartMs === 'number' &&
		Number.isFinite(clip.sourceStartMs) &&
		clip.sourceStartMs >= 0;
	const sourceStartMs = hasExplicitStart
		? Math.round(clip.sourceStartMs!)
		: Math.max(0, Math.round((clip.trimStartSeconds ?? 0) * 1000));

	if (
		typeof clip.sourceEndMs === 'number' &&
		Number.isFinite(clip.sourceEndMs) &&
		clip.sourceEndMs <= sourceStartMs
	) {
		throw new Error(
			`Invalid clip source window: sourceEndMs (${clip.sourceEndMs}) must be greater than sourceStartMs (${sourceStartMs}).`
		);
	}
	const hasExplicitEnd =
		typeof clip.sourceEndMs === 'number' &&
		Number.isFinite(clip.sourceEndMs) &&
		clip.sourceEndMs > sourceStartMs;
	const speed =
		typeof clip.speed === 'number' && Number.isFinite(clip.speed) && clip.speed > 0
			? clip.speed
			: 1;
	const sourceDurationMs = Math.max(1, Math.round(durationMs * speed));
	const sourceEndMs = hasExplicitEnd
		? Math.round(clip.sourceEndMs!)
		: sourceStartMs + sourceDurationMs;

	if (
		typeof sourceDurationMsMax === 'number' &&
		Number.isFinite(sourceDurationMsMax) &&
		sourceDurationMsMax > 0 &&
		sourceEndMs > sourceDurationMsMax
	) {
		throw new Error(
			`Invalid clip source window: sourceEndMs (${sourceEndMs}) exceeds source durationMs (${sourceDurationMsMax}).`
		);
	}
	return { sourceStartMs, sourceEndMs };
}

export function resolveProjectAttributionLineage(
	projectId: string,
	store: StudioStore,
	master?: { canonicalPath: string; sha256: string; sources?: SourceObservations }
): {
	derivations: CanonicalOcmeDerivationWire[];
	attributionSegments: CanonicalOcmeAttributionSegmentWire[];
} {
	const binding = master ? store.getMeta(renderTimingKey(projectId, master.canonicalPath)) : null;
	let joined = store.listProjectAttributionWithAssets(projectId);
	if (binding === null && joined.length === 0) return { derivations: [], attributionSegments: [] };
	const timeline = store.getTimeline(projectId);
	const buses = master ? waveBuses(store, master.canonicalPath) : undefined;
	if (binding?.startsWith('sources-v1:')) {
		if (!master?.sources || !timeline.revision) throw new Error(changedSourceMessage);
		joined = contributingImports(timeline, joined, buses);
		const { fingerprint } = reviewSources(timeline, joined, master.sources, undefined, buses);
		if (!fingerprint || binding !== sourceBinding(timeline.revision, master.sha256, fingerprint)) {
			throw new Error(changedSourceMessage);
		}
	} else if (binding !== null && binding !== `${timeline.revision}:${master?.sha256}`) {
		throw new Error('The selected timeline master or cut changed. Render again before attribution.');
	}

	const grants = joined.map((j) => j.grant);
	const derivationsByPair = new Map<string, CanonicalOcmeDerivationWire>();
	const attributionSegments: CanonicalOcmeAttributionSegmentWire[] = [];

	const addDerivation = (
		grant: (typeof grants)[number],
		derivationType: OcmeDerivationType,
		totalMs?: number,
		sourceWindow?: { sourceStartMs: number; sourceEndMs: number }
	) => {
		const pairKey = `${grant.contentDid}\0${derivationType}`;
		const prev = derivationsByPair.get(pairKey);
		if (prev) {
			if (totalMs && totalMs > 0) {
				prev.totalAudibleMs = (prev.totalAudibleMs ?? 0) + Math.round(totalMs);
			}
			if (sourceWindow) {
				const prevMeta = (prev.metadata ?? {}) as Record<string, unknown>;
				const prevRanges = Array.isArray(prevMeta.sourceRanges)
					? (prevMeta.sourceRanges as Array<{ sourceStartMs: number; sourceEndMs: number }>)
					: [];
				const prevStart =
					typeof prevMeta.sourceStartMs === 'number' ? prevMeta.sourceStartMs : sourceWindow.sourceStartMs;
				const prevEnd =
					typeof prevMeta.sourceEndMs === 'number' ? prevMeta.sourceEndMs : sourceWindow.sourceEndMs;
				prev.metadata = {
					...prevMeta,
					sourceStartMs: Math.min(prevStart, sourceWindow.sourceStartMs),
					sourceEndMs: Math.max(prevEnd, sourceWindow.sourceEndMs),
					sourceRanges: [...prevRanges, sourceWindow]
				};
			}
			return;
		}
		derivationsByPair.set(pairKey, {
			sourceContentDid: grant.contentDid,
			derivationType,
			...(grant.licenseRuleId ? { licenseRuleId: grant.licenseRuleId } : {}),
			...(totalMs && totalMs > 0 ? { totalAudibleMs: Math.round(totalMs) } : {}),
			...(sourceWindow
				? {
						metadata: {
							sourceStartMs: sourceWindow.sourceStartMs,
							sourceEndMs: sourceWindow.sourceEndMs,
							sourceRanges: [sourceWindow]
						}
					}
				: {})
		});
	};

	const grantsByPath = new Map<string, { grant: (typeof grants)[number]; sourceDurationMs: number | null } | null>();
	for (const { grant, assetOutputPath, assetDurationSeconds } of joined) {
		if (assetOutputPath) {
			grantsByPath.set(assetOutputPath, grantsByPath.has(assetOutputPath) ? null : {
				grant,
				sourceDurationMs:
					typeof assetDurationSeconds === 'number' &&
					Number.isFinite(assetDurationSeconds) &&
					assetDurationSeconds > 0
						? Math.round(assetDurationSeconds * 1000)
						: null
			});
		}
	}

	if (binding !== null) {
		const { rows } = planContributions(timeline, buses);
		for (const row of rows) {
			if (conflictsWithSource(row)) {
				throw new Error('Invalid clip source window: explicit bounds disagree with the render plan.');
			}
			const entry = grantsByPath.get(row.clip.sourcePath);
			if (entry === null) throw new Error('Ambiguous attribution records for a contributing clip.');
			if (!entry) continue;
			const { grant, sourceDurationMs } = entry;
			const { sourceStartMs, sourceEndMs } = row;
			if (sourceEndMs != null && sourceDurationMs != null && sourceEndMs > sourceDurationMs) {
				throw new Error(
					`Invalid clip source window: sourceEndMs (${sourceEndMs}) exceeds source durationMs (${sourceDurationMs}).`
				);
			}
			const sourceWindow = sourceStartMs != null && sourceEndMs != null
				? { sourceStartMs, sourceEndMs }
				: undefined;
			const visual = row.lane === 'video' || row.lane === 'image';
			const derivationType = visual ? 'music_video_sync' : 'dj_set_mix';
			addDerivation(grant, derivationType, row.endMs - row.startMs, sourceWindow);
			attributionSegments.push({
				sourceContentDid: grant.contentDid,
				derivationType,
				derivedStartMs: row.startMs,
				derivedEndMs: row.endMs,
				...sourceWindow,
				channelLayer: visual ? 'V1' : 'A1',
				detectionMethod: 'daw_edl'
			});
		}
	} else {
		// Legacy and supplied files use the external edit list, including independent
		// start offsets and explicit archive ranges. Never assume a Studio render.
		for (const clip of [...timeline.videoClips, ...timeline.audioClips]) {
			const visual = 'kind' in clip;
			if (!visual && clip.muted) continue;
			const entry = grantsByPath.get(clip.sourcePath);
			if (entry === null) throw new Error('Ambiguous attribution records for a contributing clip.');
			if (!entry) continue;
			const startMs = Math.max(0, Math.round(clip.startSeconds * 1000));
			const durationMs = Math.max(1, Math.round(clip.durationSeconds * 1000));
			const source = resolveClipSourceWindowMs(clip, durationMs, entry.sourceDurationMs);
			const derivationType = visual ? 'music_video_sync' : 'dj_set_mix';
			addDerivation(entry.grant, derivationType, durationMs, source);
			attributionSegments.push({
				sourceContentDid: entry.grant.contentDid,
				derivationType,
				derivedStartMs: startMs,
				derivedEndMs: startMs + durationMs,
				...source,
				channelLayer: visual ? 'V1' : 'A1',
				detectionMethod: 'daw_edl'
			});
		}
		if (derivationsByPair.size === 0) {
			for (const g of grants) addDerivation(g, 'dj_set_mix');
		}
	}

	return {
		derivations: Array.from(derivationsByPair.values()),
		attributionSegments
	};
}

export interface ProxyVbvPlan {
	durationSec: number;
	maxBytes: number;
	targetBudgetBytes: number;
	videoBitrateKbps: number;
	maxrateKbps: number;
	bufsizeKbps: number;
	audioBitrateKbps: number;
	maxWidth: number;
	estimatedBytes: number;
	timeoutMs: number;
}

export function computeProxyVbvPlan(
	durationSec: number,
	maxBytes = 24 * 1024 * 1024
): ProxyVbvPlan {
	const safeDuration =
		typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
			? durationSec
			: 60;
	const safeMaxBytes =
		typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 1024 * 1024
			? Math.floor(maxBytes)
			: 24 * 1024 * 1024;
	const targetBudgetBytes = Math.floor(safeMaxBytes * (22 / 24));
	const totalKbpsBudget = (targetBudgetBytes * 8) / (safeDuration * 1000 * 1.02);
	const maxAllowedTotalKbps = Math.max(
		16,
		Math.floor((safeMaxBytes * 8) / (safeDuration * 1000 * 1.04))
	);

	let audioBitrateKbps =
		safeDuration > 1200 ? 32 : safeDuration > 600 ? 64 : safeDuration > 300 ? 80 : 96;
	if (maxAllowedTotalKbps < audioBitrateKbps + 48) {
		audioBitrateKbps = Math.max(
			16,
			Math.min(audioBitrateKbps, Math.floor(maxAllowedTotalKbps * 0.35))
		);
	}

	const rawVideoKbps = Math.floor(totalKbpsBudget - audioBitrateKbps);
	const maxAllowedVideoKbps = Math.max(8, maxAllowedTotalKbps - audioBitrateKbps);
	const minVideoFloor = Math.min(48, maxAllowedVideoKbps);
	const videoBitrateKbps = Math.max(
		minVideoFloor,
		Math.min(2500, Math.min(rawVideoKbps, maxAllowedVideoKbps))
	);
	const maxrateKbps = Math.min(
		Math.round(videoBitrateKbps * 1.15),
		Math.max(videoBitrateKbps, maxAllowedTotalKbps - audioBitrateKbps)
	);
	const bufsizeKbps = Math.max(videoBitrateKbps * 2, Math.round(videoBitrateKbps * 2));
	const estimatedBytes = Math.ceil(
		((videoBitrateKbps + audioBitrateKbps) * 1000 * safeDuration * 1.02) / 8
	);
	const maxWidth = safeDuration > 480 ? 960 : 1280;
	const timeoutMs = Math.max(120_000, Math.round(safeDuration * 1000));

	return {
		durationSec: safeDuration,
		maxBytes: safeMaxBytes,
		targetBudgetBytes,
		videoBitrateKbps,
		maxrateKbps,
		bufsizeKbps,
		audioBitrateKbps,
		maxWidth,
		estimatedBytes,
		timeoutMs
	};
}

/**
 * Native Direct-to-R2 OCME Upload & Publish (RIC Gateway v4.2 contract):
 * 1. POST /api/upload/check-duplicate -> canonical duplicate short-circuit or reusable storageKey
 * 2. POST /api/upload/init -> presigned R2 URLs + server-authoritative `completedParts` for resume
 * 3. PUT chunks directly to R2 presigned URLs (NO Authorization header!), or fallback POST /api/upload/chunk
 * 4. POST /api/upload/finalize (+ async poll via `pollPath` / `finalizeJobId` if HTTP 202 / `processing`)
 * 5. POST /api/content/{draftDid}/publish -> mints OCME Content DID + 10,000-bps Split Sheet DID (+ derivations & attributionSegments)
 * 6. Optional: attaches companion audioProxy (.m4a) & peaks.json, sets remix license, binds collection, syncs manifest, persists `published_releases`!
 */
export async function uploadAndPublishToOcme(options: {
	siteUrl: string;
	gatewayUrl?: string;
	expectedSha256?: string;
	localFilePath: string;
	audioProxyPath?: string | null;
	videoProxyPath?: string | null;
	posterPath?: string | null;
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
	derivations?: OcmeDerivationInput[];
	attributionSegments?: OcmeAttributionSegmentInput[];
	collectionSlug?: string;
	collectionTitle?: string;
	remixLicense?: Omit<OcmeRemixLicenseInput, 'contentDid'> & { enabled?: boolean };
	originAttribution?: OriginAttribution | null;
	ingredients?: C2paOriginAttribution[] | null;
	c2paManifestSha256?: string | null;
	syncManifest?: boolean;
	projectId?: string;
	renderReceiptId?: string;
	attachRenditions?: boolean;
	allowedBaseRoot?: string;
	allowedRoots?: string[];
	store?: StudioStore;
	token?: string;
	fetchImpl?: typeof fetch;
	pollDelayMs?: number;
	maxPollAttempts?: number;
	retryBaseDelayMs?: number;
	presignedUrlRefreshSafetyMs?: number;
	nowMs?: () => number;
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
	visibilityWarning?: string;
	renditionsAttached?: string[];
	renditionsFailed?: string[];
	derivationsCount?: number;
	attributionSegmentsCount?: number;
	collectionBound?: boolean;
	remixLicenseApplied?: boolean;
	manifestSynced?: boolean;
	originAttribution?: CanonicalOriginAttribution;
	originAttributionRecorded?: boolean;
	provenanceManifestSha256?: string;
	error?: string;
}> {
	let validatedOriginAttribution: CanonicalOriginAttribution | undefined;
	if (options.originAttribution !== undefined && options.originAttribution !== null) {
		const originCheck = validateOriginAttribution(options.originAttribution);
		if (!originCheck.ok) {
			return { ok: false, error: `invalid_origin_attribution:${originCheck.error}` };
		}
		validatedOriginAttribution = originCheck.originAttribution;
	}

	let validatedIngredients: C2paOriginAttribution[] | undefined;
	if (options.ingredients !== undefined && options.ingredients !== null) {
		if (!Array.isArray(options.ingredients)) {
			throw new Error('invalid_ingredients: expected array');
		}
		const checked: C2paOriginAttribution[] = [];
		for (let i = 0; i < options.ingredients.length; i++) {
			const raw = options.ingredients[i] as unknown;
			if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
				throw new Error(`invalid_ingredient_${i}:origin_attribution_must_be_object`);
			}
			const proto = Object.getPrototypeOf(raw);
			if (proto !== Object.prototype && proto !== null) {
				throw new Error(`invalid_ingredient_${i}:origin_attribution_invalid_prototype`);
			}
			for (const ownKey of Object.getOwnPropertyNames(raw)) {
				if (FORBIDDEN_JSON_KEYS.has(ownKey)) {
					throw new Error(`invalid_ingredient_${i}:origin_attribution_forbidden_key:${ownKey}`);
				}
			}
			const rec = raw as Record<string, unknown>;
			const {
				sourceStartMs,
				sourceEndMs,
				provenanceTier,
				ingredientFormat,
				relationship,
				...originPart
			} = rec;
			const ingCheck = validateOriginAttribution(originPart);
			if (!ingCheck.ok) {
				throw new Error(`invalid_ingredient_${i}:${ingCheck.error}`);
			}
			if (
				sourceStartMs !== undefined &&
				(typeof sourceStartMs !== 'number' || !Number.isFinite(sourceStartMs) || sourceStartMs < 0)
			) {
				throw new Error(`invalid_ingredient_${i}:invalid_source_start_ms`);
			}
			if (
				sourceEndMs !== undefined &&
				(typeof sourceEndMs !== 'number' ||
					!Number.isFinite(sourceEndMs) ||
					sourceEndMs <= (typeof sourceStartMs === 'number' ? sourceStartMs : 0))
			) {
				throw new Error(`invalid_ingredient_${i}:invalid_source_end_ms`);
			}
			checked.push({
				...ingCheck.originAttribution,
				...(typeof provenanceTier === 'string' && provenanceTier.trim()
					? { provenanceTier: provenanceTier.trim() }
					: {}),
				...(typeof ingredientFormat === 'string' && ingredientFormat.trim()
					? { ingredientFormat: ingredientFormat.trim() }
					: {}),
				...(relationship === 'parentOf' || relationship === 'inputTo' || relationship === 'componentOf'
					? { relationship }
					: {}),
				...(typeof sourceStartMs === 'number' ? { sourceStartMs: Math.round(sourceStartMs) } : {}),
				...(typeof sourceEndMs === 'number' ? { sourceEndMs: Math.round(sourceEndMs) } : {})
			});
		}
		validatedIngredients = deduplicateC2paIngredients(checked);
	}

	const origin = normalizeCubiOrigin(options.siteUrl);
	const gateway = resolveOcmeGatewayUrl(origin, options.gatewayUrl);
	let token = options.token?.trim() || resolveCubiBearerToken(origin).token;
	if (!token) return { ok: false, error: 'missing_cubi_bearer_token' };

	const fetchImpl = options.fetchImpl ?? fetch;
	const pollDelayMs = options.pollDelayMs ?? 1500;
	const maxPollAttempts = options.maxPollAttempts ?? 60;

	const rawLocalPath = resolve(options.localFilePath);
	if (!existsSync(rawLocalPath)) {
		return { ok: false, error: 'file_not_found' };
	}
	const filePath = realpathSync(rawLocalPath);
	const authorizedRoots = resolveAllAuthorizedMediaRoots();
	let insideAuthorizedMediaRoot = false;
	let matchedAuthorizedRoot: string | null = null;
	try {
		const checked = assertPathWithinMediaRoots(rawLocalPath, authorizedRoots);
		insideAuthorizedMediaRoot = true;
		matchedAuthorizedRoot =
			authorizedRoots.find((root) => root.id === checked.rootId)?.resolvedPath ?? null;
	} catch {
		insideAuthorizedMediaRoot = false;
	}
	let insideExplicitBulkRoot = false;
	let resolvedBulkRoot: string | null = null;
	if (!insideAuthorizedMediaRoot && options.allowedBaseRoot && existsSync(resolve(options.allowedBaseRoot))) {
		const bulkRoot = realpathSync(resolve(options.allowedBaseRoot));
		if (
			isPathConfinedToAllowedBulkRoots(bulkRoot, options.allowedRoots) &&
			(filePath === bulkRoot || filePath.startsWith(`${bulkRoot}${sep}`))
		) {
			insideExplicitBulkRoot = true;
			resolvedBulkRoot = bulkRoot;
		}
	}
	if (!insideAuthorizedMediaRoot && !insideExplicitBulkRoot) {
		return { ok: false, error: 'media_root_escape_refused' };
	}

	if (!validatedOriginAttribution) {
		const sidecarRoot = insideAuthorizedMediaRoot
			? (matchedAuthorizedRoot ?? realpathSync(resolveMediaRoot()))
			: resolvedBulkRoot!;
		const sidecar = loadValidatedOriginSidecar(filePath, sidecarRoot);
		if (sidecar.found) {
			if (!sidecar.ok) {
				return { ok: false, error: `invalid_origin_sidecar:${sidecar.error}` };
			}
			validatedOriginAttribution = sidecar.originAttribution;
		}
	}

	const store = options.store ?? (options.projectId ? getStudioStore() : null);
	const original = statSync(filePath, { bigint: true });
	const stamp = uploadSourceStamp(original);
	const fileHash = await streamSha256File(filePath);
	if (options.expectedSha256 !== undefined && options.expectedSha256 !== fileHash) {
		return { ok: false, error: 'selected_upload_changed' };
	}
	const receipts = store ?? getStudioStore();
	const matches = receipts.matchUploadReceipts(filePath, fileHash, options.renderReceiptId);
	if (matches.some((r) => r.kind !== 'timeline-master' || r.status !== 'completed' || r.audioProxyPath === filePath || r.peaksPath === filePath)) {
		return { ok: false, error: 'proof_or_proxy_not_publishable' };
	}
	const selected = matches.find((r) => r.outputPath === filePath && r.sha256 === fileHash &&
		r.projectId === options.projectId && (!options.renderReceiptId || r.id === options.renderReceiptId));
	if (!selected && !canSendWithoutRenderReceipt(receipts, filePath, options.projectId, fileHash)) {
		return { ok: false, error: 'proof_or_proxy_not_publishable' };
	}
	if ((options.renderReceiptId || matches.length) && (!selected || !store || !currentPassedRender(store, selected))) {
		return { ok: false, error: 'render_receipt_mismatch' };
	}
	const selectionCurrent = () => sameUploadSource(filePath, stamp) &&
		(selected ? Boolean(store && currentPassedRender(store, selected))
			: canSendWithoutRenderReceipt(receipts, filePath, options.projectId, fileHash));
	const sources =
		options.projectId && store ? await observeMasterInputs(store, options.projectId, filePath) : undefined;
	const autoLineage =
		options.projectId && store
			? resolveProjectAttributionLineage(options.projectId, store, {
					canonicalPath: filePath,
					sha256: fileHash,
					sources
				})
			: { derivations: [], attributionSegments: [] };

	const { derivations: mergedDerivations, attributionSegments: mergedAttributionSegments } =
		normalizeOcmeDerivationsAndSegmentsForPublish(
			[...autoLineage.derivations, ...(options.derivations ?? [])],
			[...autoLineage.attributionSegments, ...(options.attributionSegments ?? [])]
		);

	const fileSize = Number(original.size);
	const filename = basename(filePath);
	const mimeType = detectOcmeMimeType(filePath);
	const mediaType = detectOcmeMediaType(mimeType);
	const meta = probeMediaMetadata(filePath);
	if (!meta) return { ok: false, error: 'upload_duration_unavailable' };
	// Older responses do not include a digest. Compare evidence when returned, never infer a readback.
	const mismatchedReceipt = (...records: Record<string, unknown>[]) =>
		records.some((value) =>
			(value.fileHash != null && value.fileHash !== fileHash) ||
			(value.fileSize != null && value.fileSize !== fileSize) ||
			(value.fileSizeBytes != null && value.fileSizeBytes !== fileSize)
		);
	if (!selectionCurrent()) return { ok: false, error: 'selected_upload_changed' };

	let refreshAttempted = false;
	const refreshOnUnauthorized = async (): Promise<boolean> => {
		if (refreshAttempted || options.token?.trim() || !resolveCubiRefreshToken(origin)) return false;
		refreshAttempted = true;
		const refreshed = await refreshSentinelToken(origin, {
			currentAccessToken: token ?? undefined,
			fetchImpl
		});
		if (!refreshed.ok) return false;
		const freshToken = refreshed.token?.trim() || resolveCubiBearerToken(origin).token;
		if (!freshToken) return false;
		token = freshToken;
		return true;
	};

	// 1. Check duplicate on RIC Gateway v4.2
	let reuseStorageKey = '';
	let draftDid = '';
	let isDuplicate = false;
	try {
		let dupRes = await fetchImpl(`${gateway}/api/upload/check-duplicate`, {
			method: 'POST',
			redirect: 'error',
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify({ fileHash, fileName: filename, fileSize })
		});
		if (dupRes.status === 401 && (await refreshOnUnauthorized())) {
			dupRes = await fetchImpl(`${gateway}/api/upload/check-duplicate`, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${token}`
				},
				body: JSON.stringify({ fileHash, fileName: filename, fileSize })
			});
		}
		const dupBody = (await dupRes.json().catch(() => ({}))) as Record<string, unknown>;
		if (dupRes.ok && dupBody.success !== false) {
			const dupData = unwrapGatewayData(dupBody);
			if (mismatchedReceipt(dupBody, dupData)) return { ok: false, error: 'upload_receipt_mismatch' };
			const existingDid = String(dupData.existingContentDid ?? dupData.contentDid ?? '').trim();
			const isPartial = Boolean(dupData.isPartialUpload);
			const existingFiles = Array.isArray(dupData.existingFiles) ? dupData.existingFiles : [];
			const existingStorageKey = String(dupData.existingStorageKey ?? existingFiles[0] ?? '').trim();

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

	if (!selectionCurrent()) return { ok: false, error: 'selected_upload_changed' };
	let mediaDidFromFinalize: string | undefined;

	// 2. Upload bytes & finalize (unless duplicate canonical DID or existing draft can be reused directly)
	if (!draftDid) {
		let uploadId = 'existing';
		let storageKey = reuseStorageKey;
		const uploadedParts: Array<{ partNumber: number; etag: string }> = [];
		let multipartAborted = false;

		const abortActiveMultipart = async (): Promise<void> => {
			if (multipartAborted || !uploadId || uploadId === 'existing' || !storageKey) return;
			multipartAborted = true;
			const sendAbort = () =>
				fetchImpl(`${gateway}/api/upload/abort`, {
					method: 'POST',
					redirect: 'error',
					headers: {
						'content-type': 'application/json',
						authorization: `Bearer ${token}`
					},
					body: JSON.stringify({ uploadId, storageKey }),
					signal: AbortSignal.timeout(15_000)
				});
			try {
				let abortRes = await sendAbort();
				if (abortRes.status === 401 && (await refreshOnUnauthorized())) {
					abortRes = await sendAbort();
				}
			} catch {
				// Best-effort abort: never mask the primary chunk or finalize failure.
			}
		};

		if (!reuseStorageKey) {
			const sendUploadInit = () =>
				fetchImpl(`${gateway}/api/upload/init`, {
					method: 'POST',
					redirect: 'error',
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
			let initRes = await sendUploadInit();
			if (initRes.status === 401 && (await refreshOnUnauthorized())) {
				initRes = await sendUploadInit();
			}
			const initBody = (await initRes.json().catch(() => ({}))) as Record<string, unknown>;
			const initData = unwrapGatewayData(initBody);
			if (!initRes.ok || initBody.success === false || !initData.uploadId) {
				return {
					ok: false,
					error:
						(typeof initBody.error === 'string' && initBody.error) || `upload_init_http_${initRes.status}`
				};
			}

			uploadId = String(initData.uploadId);
			storageKey = String(initData.storageKey ?? initData.key ?? '');

			if (mismatchedReceipt(initBody, initData)) {
				await abortActiveMultipart();
				return { ok: false, error: 'upload_receipt_mismatch' };
			}
			if (uploadId !== 'existing') {
				const rawChunkSize = Number(initData.chunkSize ?? initData.partSize ?? 0);
				const chunkSize =
					Number.isFinite(rawChunkSize) && rawChunkSize > 0
						? rawChunkSize
						: planOcmeMultipartChunkSize(fileSize);
				const totalChunks = Number(initData.totalChunks ?? Math.max(1, Math.ceil(fileSize / chunkSize)));
				if (!Number.isSafeInteger(chunkSize) || totalChunks !== Math.ceil(fileSize / chunkSize)) {
					await abortActiveMultipart();
					return { ok: false, error: 'upload_part_plan_mismatch' };
				}
				const chunkTimeoutMs = computeOcmeChunkTimeoutMs(chunkSize);
				const nowFn = options.nowMs ?? Date.now;
				const retryBaseDelayMs = options.retryBaseDelayMs ?? OCME_DEFAULT_RETRY_BASE_MS;
				const refreshSafetyMs =
					options.presignedUrlRefreshSafetyMs ?? OCME_PRESIGNED_URL_REFRESH_SAFETY_MS;

				const initFetchedAt = nowFn();
				const urlMap = parsePresignedUploadUrlMap(initData.presignedUrls, { totalChunks });
				const urlFetchedAtMs = new Map<number, number>();
				for (const pn of urlMap.keys()) {
					urlFetchedAtMs.set(pn, initFetchedAt);
				}
				const hasMoreUrls = Boolean(initData.hasMoreUrls);
				const directPresignedMode = hasMoreUrls || urlMap.size > 0;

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

				const gatewayOrigin = new URL(gateway).origin;
				const validateSafePartUrl = (
					rawUrl: string,
					partNumber: number
				): { ok: true; url: string } | { ok: false; error: string } => {
					let parsedPartUrl: URL;
					try {
						parsedPartUrl = new URL(rawUrl);
					} catch {
						return { ok: false, error: `r2_chunk_${partNumber}_invalid_url` };
					}
					const hasCredentials = Boolean(parsedPartUrl.username || parsedPartUrl.password);
					const isSafePartUrl =
						!hasCredentials &&
						((parsedPartUrl.protocol === 'https:' &&
							!isPrivateOrMetadataHostname(parsedPartUrl.hostname)) ||
							(parsedPartUrl.protocol === 'http:' &&
								parsedPartUrl.origin === gatewayOrigin &&
								isLoopbackHostname(parsedPartUrl.hostname)));
					if (!isSafePartUrl) {
						return { ok: false, error: `r2_chunk_${partNumber}_unsafe_url` };
					}
					return { ok: true, url: parsedPartUrl.toString() };
				};

				const fetchPresignedBatch = async (
					partNumbers: number[]
				): Promise<{ ok: true } | { ok: false; error: string }> => {
					if (partNumbers.length === 0) return { ok: true };
					const payload = {
						uploadId,
						storageKey,
						totalChunks,
						remainingParts: partNumbers
					};
					const requestBatch = () =>
						fetchImpl(`${gateway}/api/upload/refresh-urls`, {
							method: 'POST',
							redirect: 'error',
							headers: {
								'content-type': 'application/json',
								authorization: `Bearer ${token}`
							},
							body: JSON.stringify(payload)
						});
					let res = await requestBatch();
					if (res.status === 401 && (await refreshOnUnauthorized())) {
						res = await requestBatch();
					}
					const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
					const data = unwrapGatewayData(body);
					if (!res.ok || body.success === false) {
						return {
							ok: false,
							error:
								(typeof body.error === 'string' && body.error) ||
								`upload_refresh_urls_http_${res.status}`
						};
					}
					const rawUrls = data.presignedUrls ?? data.urls;
					const startPart =
						typeof data.startPart === 'number' && Number.isInteger(data.startPart)
							? data.startPart
							: undefined;
					const parsed = parsePresignedUploadUrlMap(rawUrls, {
						totalChunks,
						requestedParts: partNumbers,
						startPart
					});
					const refreshedAt = nowFn();
					for (const [pn, u] of parsed.entries()) {
						urlMap.set(pn, u);
						urlFetchedAtMs.set(pn, refreshedAt);
					}
					return { ok: true };
				};

				// 3. Direct-to-R2 presigned PUT chunks (NO Authorization header!) with windowed URL batching + retries,
				//    or legacy /api/upload/chunk proxy ONLY when init returned zero presigned URLs and hasMoreUrls=false.
				const digest = createHash('sha256');
				const fd = openSync(filePath, 'r');
				try {
					for (let partNumber = 1; partNumber <= totalChunks; partNumber++) {
						if (!sameUploadSource(filePath, stamp, fd)) throw new Error('selected_upload_changed');
						const offset = (partNumber - 1) * chunkSize;
						const buf = readUploadPart(fd, offset, Math.min(chunkSize, fileSize - offset));
						digest.update(buf);
						const existingPart = completedMap.get(partNumber);
						if (existingPart) {
							uploadedParts.push(existingPart);
							continue;
						}

						if (directPresignedMode) {
							let forceRefresh = false;
							let partEtag = '';
							let lastError = '';

							for (let attempt = 0; attempt <= OCME_MAX_CHUNK_RETRIES; attempt++) {
								const fetchedAt = urlFetchedAtMs.get(partNumber) ?? 0;
								const isStale = fetchedAt > 0 && nowFn() - fetchedAt >= refreshSafetyMs;
								if (forceRefresh || !urlMap.has(partNumber) || isStale) {
									forceRefresh = false;
									const batch: number[] = [];
									for (
										let p = partNumber;
										p <= totalChunks && batch.length < OCME_PRESIGNED_URL_BATCH_SIZE;
										p++
									) {
										if (!completedMap.has(p)) {
											batch.push(p);
										}
									}
									const batchRes = await fetchPresignedBatch(batch);
									if (!batchRes.ok) {
										await abortActiveMultipart();
										return { ok: false, error: batchRes.error };
									}
								}

								const rawPartUrl = urlMap.get(partNumber);
								if (!rawPartUrl) {
									await abortActiveMultipart();
									return { ok: false, error: `r2_chunk_${partNumber}_missing_presigned_url` };
								}
								const checkedUrl = validateSafePartUrl(rawPartUrl, partNumber);
								if (!checkedUrl.ok) {
									await abortActiveMultipart();
									return { ok: false, error: checkedUrl.error };
								}

								try {
									const putRes = await fetchImpl(checkedUrl.url, {
										method: 'PUT',
										redirect: 'error',
										body: buf,
										signal: AbortSignal.timeout(chunkTimeoutMs)
									});
									if (!putRes.ok) {
										lastError = `r2_chunk_${partNumber}_http_${putRes.status}`;
										if (isRetryableChunkHttpStatus(putRes.status) && attempt < OCME_MAX_CHUNK_RETRIES) {
											if (putRes.status === 403) forceRefresh = true;
											await delayMs(
												computeChunkRetryDelayMs(
													attempt,
													retryBaseDelayMs,
													putRes.headers.get('retry-after')
												)
											);
											continue;
										}
										await abortActiveMultipart();
										return { ok: false, error: lastError };
									}
									const etag = (putRes.headers.get('etag') || '').replace(/"/g, '').trim();
									if (!etag) {
										lastError = `r2_chunk_${partNumber}_missing_etag`;
										if (attempt < OCME_MAX_CHUNK_RETRIES) {
											await delayMs(computeChunkRetryDelayMs(attempt, retryBaseDelayMs));
											continue;
										}
										await abortActiveMultipart();
										return { ok: false, error: lastError };
									}
									partEtag = etag;
									break;
								} catch (err) {
									lastError = `r2_chunk_${partNumber}_network_error:${err instanceof Error ? err.message : String(err)}`;
									if (attempt < OCME_MAX_CHUNK_RETRIES) {
										await delayMs(computeChunkRetryDelayMs(attempt, retryBaseDelayMs));
										continue;
									}
									await abortActiveMultipart();
									return { ok: false, error: lastError };
								}
							}
							if (!partEtag) {
								await abortActiveMultipart();
								return { ok: false, error: lastError || `r2_chunk_${partNumber}_failed` };
							}
							uploadedParts.push({ partNumber, etag: partEtag });
						} else {
							const query = new URLSearchParams({
								uploadId,
								storageKey,
								partNumber: String(partNumber)
							});
							let partEtag = '';
							let lastError = '';
							for (let attempt = 0; attempt <= OCME_MAX_CHUNK_RETRIES; attempt++) {
								try {
									const chunkRes = await fetchImpl(`${gateway}/api/upload/chunk?${query.toString()}`, {
										method: 'POST',
										redirect: 'error',
										headers: {
											'content-type': 'application/octet-stream',
											authorization: `Bearer ${token}`
										},
										body: buf,
										signal: AbortSignal.timeout(chunkTimeoutMs)
									});
									const chunkBody = (await chunkRes.json().catch(() => ({}))) as Record<
										string,
										unknown
									>;
									const chunkData = unwrapGatewayData(chunkBody);
									if (!chunkRes.ok || chunkBody.success === false) {
										lastError =
											(typeof chunkBody.error === 'string' && chunkBody.error) ||
											`proxied_chunk_${partNumber}_http_${chunkRes.status}`;
										if (
											isRetryableChunkHttpStatus(chunkRes.status) &&
											attempt < OCME_MAX_CHUNK_RETRIES
										) {
											await delayMs(
												computeChunkRetryDelayMs(
													attempt,
													retryBaseDelayMs,
													chunkRes.headers.get('retry-after')
												)
											);
											continue;
										}
										await abortActiveMultipart();
										return { ok: false, error: lastError };
									}
									const etag = String(chunkData.etag ?? '')
										.replace(/"/g, '')
										.trim();
									if (!etag) {
										await abortActiveMultipart();
										return { ok: false, error: `proxied_chunk_${partNumber}_missing_etag` };
									}
									partEtag = etag;
									break;
								} catch (err) {
									lastError = `proxied_chunk_${partNumber}_network_error:${err instanceof Error ? err.message : String(err)}`;
									if (attempt < OCME_MAX_CHUNK_RETRIES) {
										await delayMs(computeChunkRetryDelayMs(attempt, retryBaseDelayMs));
										continue;
									}
									await abortActiveMultipart();
									return { ok: false, error: lastError };
								}
							}
							if (!partEtag) {
								await abortActiveMultipart();
								return { ok: false, error: lastError || `proxied_chunk_${partNumber}_failed` };
							}
							uploadedParts.push({ partNumber, etag: partEtag });
						}
					}
					if (digest.digest('hex') !== fileHash || !sameUploadSource(filePath, stamp, fd)) {
						throw new Error('selected_upload_changed');
					}
				} catch (err) {
					await abortActiveMultipart();
					throw err;
				} finally {
					closeSync(fd);
				}
				uploadedParts.sort((a, b) => a.partNumber - b.partNumber);
			}
		}

		if (!selectionCurrent()) {
			await abortActiveMultipart();
			return { ok: false, error: 'selected_upload_changed' };
		}
		// 4. Finalize multipart upload (RIC Gateway v4.2 sync 200 or async 202 `finalizeJobId` + `pollPath`)
		const finalizeBodyJson = JSON.stringify({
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
				...(meta.height > 0 ? { height: meta.height } : {}),
				...(validatedOriginAttribution ? { originAttribution: validatedOriginAttribution } : {})
			}
		});
		const sendFinalize = () => {
			if (!selectionCurrent()) throw new Error('selected_upload_changed');
			return fetchImpl(`${gateway}/api/upload/finalize`, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${token}`
				},
				body: finalizeBodyJson
			});
		};

		let finRes: Response;
		try {
			finRes = await sendFinalize();
			if (finRes.status === 401 && (await refreshOnUnauthorized())) {
				finRes = await sendFinalize();
			}
		} catch (err) {
			await abortActiveMultipart();
			return {
				ok: false,
				error: `upload_finalize_network_error:${err instanceof Error ? err.message : String(err)}`
			};
		}
		const finBody = (await finRes.json().catch(() => ({}))) as Record<string, unknown>;
		if ((finRes.status !== 200 && finRes.status !== 202) || finBody.success === false) {
			await abortActiveMultipart();
			return {
				ok: false,
				error: (typeof finBody.error === 'string' && finBody.error) || `upload_finalize_http_${finRes.status}`
			};
		}

		// Once finalize is accepted (200 or 202 with success !== false), never abort on
		// sync completion, poll URL validation, transient poll errors, or poll timeout;
		// only abort if the server definitively reports async finalize status === 'failed'.
		const finData = unwrapGatewayData(finBody);
		if (mismatchedReceipt(finBody, finData)) return { ok: false, error: 'upload_receipt_mismatch' };
		draftDid = String(finData.draftId ?? finData.contentDid ?? finData.did ?? '').trim();
		mediaDidFromFinalize =
			typeof finData.mediaDid === 'string' && finData.mediaDid.trim() ? finData.mediaDid.trim() : undefined;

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
			const sendPoll = () =>
				fetchImpl(pollUrl, {
					redirect: 'error',
					headers: { authorization: `Bearer ${token}` }
				});
			for (let i = 0; i < maxPollAttempts; i++) {
				if (pollDelayMs > 0) {
					await new Promise((r) => setTimeout(r, pollDelayMs));
				}
				let pollRes: Response;
				try {
					pollRes = await sendPoll();
					if (pollRes.status === 401 && (await refreshOnUnauthorized())) {
						pollRes = await sendPoll();
					}
				} catch (err) {
					return {
						ok: false,
						error: `async_finalize_poll_network_error:${err instanceof Error ? err.message : String(err)}`
					};
				}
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
					if (mismatchedReceipt(pollBody, pollData, resultObj)) return { ok: false, error: 'upload_receipt_mismatch' };
					draftDid = String(resultObj.draftId ?? resultObj.contentDid ?? resultObj.did ?? '').trim();
					if (typeof resultObj.mediaDid === 'string' && resultObj.mediaDid.trim()) {
						mediaDidFromFinalize = resultObj.mediaDid.trim();
					}
					break;
				}
				if (pollStatus === 'failed') {
					await abortActiveMultipart();
					return {
						ok: false,
						error: String(pollData.error ?? 'async_finalize_failed')
					};
				}
			}
		}
		if (!draftDid) {
			return { ok: false, error: 'finalize_did_not_return_content_did' };
		}
	}

	if (!selectionCurrent()) return { ok: false, error: 'selected_upload_changed' };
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
		const normalizedAllocations = options.allocations.map((a, idx) => {
			const shares = a.shares ?? a.basisPoints;
			const normalizedRole =
				a.role === 'primary' || a.role === 'collaborator' || a.role === 'featured'
					? a.role
					: idx === 0
						? 'primary'
						: 'collaborator';
			const normalizedPercentage =
				typeof a.percentage === 'number' && Number.isFinite(a.percentage)
					? a.percentage
					: typeof shares === 'number' && Number.isFinite(shares)
						? Math.round((shares / 100) * 100) / 100
						: 100;
			return {
				...(a.creatorEmail?.trim() ? { creatorEmail: a.creatorEmail.trim() } : {}),
				...(a.creatorName ? { creatorName: a.creatorName } : {}),
				...(a.creatorDid ? { creatorDid: a.creatorDid } : {}),
				percentage: normalizedPercentage,
				...(hasExplicitBps && typeof shares === 'number' ? { shares } : {}),
				role: normalizedRole
			};
		});

		const pubRes = await fetchImpl(`${gateway}/api/content/${encodeURIComponent(draftDid)}/publish`, {
			method: 'POST',
			redirect: 'error',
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
				},
				...(mergedDerivations.length > 0 ? { derivations: mergedDerivations } : {}),
				...(mergedAttributionSegments.length > 0 ? { attributionSegments: mergedAttributionSegments } : {}),
				...(validatedOriginAttribution ? { originAttribution: validatedOriginAttribution } : {})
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

		if (mismatchedReceipt(pubBody, pubBody.data)) return { ok: false, error: 'upload_receipt_mismatch' };
		contentDid = pubBody.data.contentDid;
		mediaDid = pubBody.data.mediaDid ?? mediaDid;
		splitSheetDid = pubBody.data.splitSheetDid;
		pendingInvites = pubBody.data.pendingInvites ?? 0;
		invitationsSent = pubBody.data.invitationsSent ?? 0;
		pendingCollaboratorEmails = pubBody.data.pendingCollaboratorEmails ?? [];
		invitationWarning = pubBody.data.invitationWarning;
	}

	const renditionsAttached: string[] = [];
	const renditionsFailed: string[] = [];
	// Projectless bulk transfers share the same DID-to-master evidence.
	const accepted = receipts.runTransaction(() => {
		if (receipts.releaseHashConflicts(origin, contentDid, fileHash)) return false;
		receipts.rememberReleaseHash(origin, contentDid, fileHash);
		return true;
	});
	if (!accepted) return { ok: false, error: 'upload_receipt_mismatch' };

	// 6. Optional: Auto-attach companion renditions (stream.m4a, peaks.json, stream.mp4, poster.webp)
	//    to your Creator Cubi v2 so uploaded videos & audio play immediately on Showcase and in Assets.
	if (
		options.attachRenditions !== false &&
		isCanonicalWebVhDid(contentDid) &&
		/^[a-f0-9]{64}$/i.test(fileHash)
	) {
		// The master is already published. An optional upload cannot invalidate its
		// local receipt or prevent independent companions from being attempted.
		const attachmentToken = token;
		const attach = async (name: string, localFilePath: string, hint: RenditionOptions['hint'], generated = false) => {
			try {
				const result = await putRendition({
					siteUrl: origin, store: store ?? undefined, renderReceiptId: selected?.id,
					localFilePath, hint, contentDid, fileHash, token: attachmentToken, fetchImpl
				}, generated ? { sourcePath: filePath, sourceStamp: stamp } : undefined);
				if (result.ok) {
					renditionsAttached.push(name);
					return;
				}
			} catch {
				// Surface the failed companion without leaking paths or transport details.
			}
			renditionsFailed.push(name);
		};
		if (options.audioProxyPath) await attach('stream.m4a', options.audioProxyPath, 'audio_proxy');
		if (options.peaksPath) await attach('peaks.json', options.peaksPath, 'peaks_json');

		if (mediaType === 'video') {
			const MAX_SINGLE_PUT_BYTES = 24 * 1024 * 1024;
			const tempFiles: string[] = [];
			const ensureCacheDir = (): string => {
				const dir = join(resolveMediaRoot(), '.rendition-cache');
				if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
				return dir;
			};

			try {
				// 6a. Attach web video proxy (stream.mp4)
				let videoProxyToUpload: string | null = null;
				if (options.videoProxyPath) {
					videoProxyToUpload = assertPathWithinMediaRoots(options.videoProxyPath, authorizedRoots).realPath;
				} else {
					const ext = extname(filePath).toLowerCase();
					const isWebVideo = ext === '.mp4' || ext === '.webm';
					if (isWebVideo && fileSize > 0 && fileSize <= MAX_SINGLE_PUT_BYTES) {
						videoProxyToUpload = filePath;
					} else {
						const cacheDir = ensureCacheDir();
						const tempProxy = join(
							cacheDir,
							`${fileHash.slice(0, 16)}-${randomUUID().slice(0, 8)}-stream.mp4`
						);
						const vbvPlan = computeProxyVbvPlan(
							meta.durationSeconds > 0 ? meta.durationSeconds : 180,
							MAX_SINGLE_PUT_BYTES
						);
						const transcode = spawnSync(
							'ffmpeg',
							[
								'-y',
								'-i',
								filePath,
								'-vf',
								`scale='min(${vbvPlan.maxWidth},iw)':-2`,
								'-c:v',
								'libx264',
								'-preset',
								'veryfast',
								'-b:v',
								`${vbvPlan.videoBitrateKbps}k`,
								'-maxrate',
								`${vbvPlan.maxrateKbps}k`,
								'-bufsize',
								`${vbvPlan.bufsizeKbps}k`,
								'-pix_fmt',
								'yuv420p',
								'-c:a',
								'aac',
								'-b:a',
								`${vbvPlan.audioBitrateKbps}k`,
								'-fs',
								String(Math.floor(MAX_SINGLE_PUT_BYTES * 0.99)),
								'-movflags',
								'+faststart',
								tempProxy
							],
							{ stdio: 'ignore', timeout: vbvPlan.timeoutMs }
						);
						if (existsSync(tempProxy)) tempFiles.push(tempProxy);
						if (transcode.status === 0 && existsSync(tempProxy)) {
							const proxySize = statSync(tempProxy).size;
							if (proxySize > 0 && proxySize <= MAX_SINGLE_PUT_BYTES) {
								videoProxyToUpload = tempProxy;
							}
						}
					}
				}

				if (videoProxyToUpload && statSync(videoProxyToUpload).size <= MAX_SINGLE_PUT_BYTES &&
					completeVideoProxy(videoProxyToUpload, meta)) {
					await attach('stream.mp4', videoProxyToUpload, 'video_proxy',
						videoProxyToUpload === filePath || tempFiles.includes(videoProxyToUpload));
				} else {
					renditionsFailed.push('stream.mp4');
				}
			} catch {
				renditionsFailed.push('stream.mp4');
			}

			try {
				// 6b. Attach poster thumbnail (poster.webp)
				let posterToUpload: string | null = null;
				if (options.posterPath && existsSync(options.posterPath)) {
					posterToUpload = options.posterPath;
				} else {
					const cacheDir = ensureCacheDir();
					const tempPoster = join(
						cacheDir,
						`${fileHash.slice(0, 16)}-${randomUUID().slice(0, 8)}-poster.jpg`
					);
					for (const seek of ['0.5', '0']) {
						const snap = spawnSync(
							'ffmpeg',
							[
								'-y',
								'-ss',
								seek,
								'-i',
								filePath,
								'-frames:v',
								'1',
								'-vf',
								"scale='min(1280,iw)':-2",
								'-q:v',
								'3',
								tempPoster
							],
							{ stdio: 'ignore', timeout: 20_000 }
						);
						if (snap.status === 0 && existsSync(tempPoster) && statSync(tempPoster).size > 0) {
							tempFiles.push(tempPoster);
							posterToUpload = tempPoster;
							break;
						}
					}
				}

				if (posterToUpload) {
					await attach('poster.webp', posterToUpload, 'image', tempFiles.includes(posterToUpload));
				} else {
					renditionsFailed.push('poster.webp');
				}
			} catch {
				renditionsFailed.push('poster.webp');
			} finally {
				for (const tf of tempFiles) {
					try {
						if (existsSync(tf)) unlinkSync(tf);
					} catch {
						// ignore cleanup errors
					}
				}
			}
		}
	}

	const wantRemix = Boolean(
		options.remixLicense && (options.remixLicense.enabled || options.remixLicense.remixEnabled)
	);
	let remixLicenseApplied = false;
	let visibilityWarning: string | undefined;
	if (wantRemix && options.remixLicense) {
		if (/^[a-f0-9]{64}$/i.test(fileHash)) {
			// Ensure remix-enabled release is marked public so it surfaces in /api/remix-catalog
			const visRes = await callCubiMcpTool(
				origin,
				'cubi_set_content_visibility',
				{ contentDid, fileHash, isPublic: true },
				{ token, fetchImpl }
			);
			if (!visRes.ok) {
				visibilityWarning = `Failed to mark remix-enabled release public (${visRes.error || `HTTP ${visRes.status}`})`;
			}
		} else {
			visibilityWarning =
				'Skipped cubi_set_content_visibility because master fileHash is not a 64-character SHA-256 hex digest.';
		}
		const rlRes = await setOcmeRemixLicense(
			origin,
			{
				...options.remixLicense,
				contentDid,
				remixEnabled: true
			},
			{ token, fetchImpl }
		);
		remixLicenseApplied = rlRes.ok;
	}

	let collectionBound = false;
	const cleanCollectionSlug = options.collectionSlug?.trim() || undefined;
	if (cleanCollectionSlug) {
		const bindRes = await bindReleaseToCubiCollection(origin, cleanCollectionSlug, contentDid, {
			title: options.collectionTitle || cleanCollectionSlug,
			token,
			fetchImpl
		});
		collectionBound = bindRes.ok;
	}

	let manifestSynced = false;
	const shouldSyncManifest =
		options.syncManifest === true ||
		(options.syncManifest !== false && (!isDuplicate || Boolean(cleanCollectionSlug) || wantRemix));
	if (shouldSyncManifest) {
		const syncRes = await syncCubiManifest(origin, { token, fetchImpl });
		manifestSynced = syncRes.ok;
	}

	let originAttributionRecorded: boolean | undefined;
	if (validatedOriginAttribution && contentDid && /^[a-f0-9]{64}$/i.test(fileHash)) {
		const provRes = await recordCubiMediaProvenance(
			origin,
			{
				contentDid,
				fileHash,
				containerFormat: extname(filePath).replace(/^\./, '').toLowerCase() || undefined,
				...(meta.width > 0 ? { width: meta.width } : {}),
				...(meta.height > 0 ? { height: meta.height } : {}),
				...(meta.durationSeconds > 0 ? { durationSeconds: meta.durationSeconds } : {}),
				rawMetadata: {
					originAttribution: validatedOriginAttribution
				}
			},
			{ token, fetchImpl }
		);
		originAttributionRecorded = provRes.ok;
	}

	let resolvedManifestSha256: string | undefined;
	if (options.c2paManifestSha256 && /^[a-f0-9]{64}$/i.test(options.c2paManifestSha256)) {
		resolvedManifestSha256 = options.c2paManifestSha256.trim().toLowerCase();
	}
	if (!resolvedManifestSha256 && store && options.projectId) {
		try {
			const receipts = store.listRenderReceipts(options.projectId);
			const matchedReceipt =
				(options.renderReceiptId
					? receipts.find((r) => r.id === options.renderReceiptId)
					: undefined) ?? receipts.find((r) => r.outputPath === filePath);
			if (matchedReceipt?.c2paClaimPath && existsSync(matchedReceipt.c2paClaimPath)) {
				const parsedC2pa = JSON.parse(readFileSync(matchedReceipt.c2paClaimPath, 'utf8')) as {
					claimSha256?: unknown;
				};
				if (
					typeof parsedC2pa.claimSha256 === 'string' &&
					/^[a-f0-9]{64}$/i.test(parsedC2pa.claimSha256)
				) {
					resolvedManifestSha256 = parsedC2pa.claimSha256.toLowerCase();
				}
			}
			if (
				!resolvedManifestSha256 &&
				matchedReceipt?.c2paClaimSha256 &&
				/^[a-f0-9]{64}$/i.test(matchedReceipt.c2paClaimSha256)
			) {
				resolvedManifestSha256 = matchedReceipt.c2paClaimSha256.trim().toLowerCase();
			}
		} catch {
			// fall through to sibling .c2pa.json / sidecar lookup
		}
	}
	if (!resolvedManifestSha256) {
		try {
			const siblingC2paPath = filePath.replace(/\.[^.]+$/u, '.c2pa.json');
			if (siblingC2paPath !== filePath && existsSync(siblingC2paPath)) {
				const parsedC2pa = JSON.parse(readFileSync(siblingC2paPath, 'utf8')) as {
					claimSha256?: unknown;
				};
				if (
					typeof parsedC2pa.claimSha256 === 'string' &&
					/^[a-f0-9]{64}$/i.test(parsedC2pa.claimSha256)
				) {
					resolvedManifestSha256 = parsedC2pa.claimSha256.toLowerCase();
				}
			}
		} catch {
			// ignore unreadable .c2pa.json; try media sidecar below
		}
	}
	if (!resolvedManifestSha256) {
		try {
			const mediaSidecarPath = omarchyMediaSidecarPathFor(filePath);
			if (existsSync(mediaSidecarPath)) {
				const parsedSidecar = JSON.parse(readFileSync(mediaSidecarPath, 'utf8')) as {
					provenance?: { c2pa_present?: boolean; c2pa_manifest_sha256?: string | null };
				};
				const sidecarSha = parsedSidecar?.provenance?.c2pa_manifest_sha256;
				if (
					parsedSidecar?.provenance?.c2pa_present &&
					typeof sidecarSha === 'string' &&
					/^[a-f0-9]{64}$/i.test(sidecarSha)
				) {
					resolvedManifestSha256 = sidecarSha.toLowerCase();
				}
			}
		} catch {
			// ignore unreadable media sidecar; compute C2PA claim digest below
		}
	}
	if (!resolvedManifestSha256 && /^[a-f0-9]{64}$/i.test(fileHash)) {
		const fallbackClaimIngredients = validatedIngredients?.length
			? deduplicateC2paIngredients([
					...(validatedOriginAttribution ? [validatedOriginAttribution] : []),
					...validatedIngredients
				])
			: undefined;
		resolvedManifestSha256 = buildC2paDualBindingClaim({
			title: options.title.trim(),
			format: mimeType,
			assetSha256Hex: fileHash,
			durationSeconds: meta.durationSeconds > 0 ? meta.durationSeconds : undefined,
			ocmeContentId: contentDid,
			...(validatedOriginAttribution && !fallbackClaimIngredients
				? { originAttribution: validatedOriginAttribution }
				: {}),
			...(fallbackClaimIngredients?.length ? { ingredients: fallbackClaimIngredients } : {})
		}).claimSha256;
	}

	if (store && options.projectId) {
		const existingRelease = store
			.listPublishedReleases(options.projectId, { limit: 2000 })
			.find((r) => r.contentDid === contentDid);
		const preservedShowrunners = store.getPublishedShowrunnerSites(contentDid);
		store.savePublishedRelease({
			id: existingRelease?.id ?? `rel-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
			projectId: options.projectId,
			renderReceiptId: options.renderReceiptId ?? existingRelease?.renderReceiptId ?? null,
			contentDid,
			splitSheetDid: splitSheetDid ?? existingRelease?.splitSheetDid ?? null,
			cubiSiteUrl: origin,
			collectionSlug: cleanCollectionSlug ?? existingRelease?.collectionSlug ?? null,
			title: options.title.trim(),
			mediaType,
			remixEnabled: remixLicenseApplied || Boolean(existingRelease?.remixEnabled),
			publishedShowrunnerSites: preservedShowrunners,
			provenanceManifestSha256: resolvedManifestSha256 ?? fileHash
		});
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
		...(visibilityWarning ? { visibilityWarning } : {}),
		renditionsAttached,
		...(renditionsFailed.length ? { renditionsFailed } : {}),
		...(mergedDerivations.length > 0 ? { derivationsCount: mergedDerivations.length } : {}),
		...(mergedAttributionSegments.length > 0
			? { attributionSegmentsCount: mergedAttributionSegments.length }
			: {}),
		...(cleanCollectionSlug ? { collectionBound } : {}),
		...(wantRemix ? { remixLicenseApplied } : {}),
		...(shouldSyncManifest ? { manifestSynced } : {}),
		...(validatedOriginAttribution ? { originAttribution: validatedOriginAttribution } : {}),
		...(originAttributionRecorded !== undefined ? { originAttributionRecorded } : {}),
		...(resolvedManifestSha256 ? { provenanceManifestSha256: resolvedManifestSha256 } : {})
	};
}

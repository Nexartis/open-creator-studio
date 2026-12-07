// SPDX-License-Identifier: MIT
// Direct Creator Cubi v2 client:
// - Discovers /.well-known/mcp.json & /api/health
// - Resolves Sentinel Bearer JWT from OS keyring (`secret-tool` / macOS Keychain)
//   or an existing local `cubi-bridge` session (~/.config/nexartis-cubi-bridge/session*.json)
// - Calls POST /api/mcp (`tools/list`, `resources/list`) and uploads renditions via PUT /api/workspace/renditions

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { resolveMediaRoot } from '$lib/server/studio-store';

const KEYRING_SERVICE = 'open-creator-studio-cubi';
const KEYRING_ACCOUNT = 'sentinel-bearer';

export interface CubiAuthStatus {
	configured: boolean;
	source: 'env' | 'keyring' | 'cubi-bridge-session' | 'none';
	sessionHint?: string;
}

function readCubiBridgeToken(siteUrl?: string): { token: string; hint: string } | null {
	const dir = join(homedir(), '.config', 'nexartis-cubi-bridge');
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
				expiresAt?: number;
			};
			const tok = (parsed.accessToken || parsed.token || '').trim();
			if (tok) return { token: tok, hint: `~/.config/nexartis-cubi-bridge/${file}` };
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
			status: { configured: true, source: 'cubi-bridge-session', sessionHint: bridge.hint }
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
			const res = spawnSync(
				'/usr/bin/security',
				[
					'add-generic-password',
					'-U',
					'-s',
					KEYRING_SERVICE,
					'-a',
					KEYRING_ACCOUNT,
					'-w',
					cleaned
				],
				{ encoding: 'utf8', timeout: 2000 }
			);
			return res.status === 0
				? { ok: true, backend: 'macos-keychain' }
				: { ok: false, backend: 'macos-keychain', error: res.stderr || 'keychain_write_failed' };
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

export function normalizeCubiOrigin(rawUrl: string): string {
	const parsed = new URL(rawUrl.trim());
	if (!['https:', 'http:'].includes(parsed.protocol)) {
		throw new Error('Only http:// or https:// Creator Cubi origins are allowed.');
	}
	return parsed.origin;
}

export async function probeCreatorCubiSite(rawUrl: string): Promise<{
	ok: boolean;
	origin: string;
	auth: CubiAuthStatus;
	health: Record<string, unknown> | null;
	mcpDiscovery: Record<string, unknown> | null;
	mcpTools: Array<{ name: string; description?: string }>;
	error?: string;
}> {
	const origin = normalizeCubiOrigin(rawUrl);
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
			auth,
			health,
			mcpDiscovery,
			mcpTools
		};
	} catch (err) {
		return {
			ok: false,
			origin,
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
		return {
			ok: false,
			status: 403,
			response: { error: 'media_root_escape_refused' }
		};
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

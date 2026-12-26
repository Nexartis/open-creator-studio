// SPDX-License-Identifier: MIT
// 1-Click Browser -> Human Creativity Studio AEAD Pairing Client.
// Exchanges a single-use 60s pairing code server-to-server against an operator-approved Creator Cubi V2
// origin, decrypts the AES-256-GCM payload using the ephemeral #fragment key (never logged),
// enforces fail-closed origin & freshness binding, stores Sentinel tokens strictly in the OS Keyring,
// persists custom paired origins, and probes Cubi.

import { createDecipheriv } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	isTrustedCubiTokenOrigin,
	normalizeCubiOrigin,
	probeCreatorCubiSite,
	registerPairedCubiEmail,
	registerTrustedCubiOrigin,
	saveCubiBearerToken,
	saveCubiRefreshToken
} from '$lib/server/creator-cubi-client';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';

const PAIR_CODE_RE = /^pair_[a-f0-9]{48,64}$/;
const EPHEMERAL_KEY_B64URL_RE = /^[A-Za-z0-9_-]{43}=?$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_CIPHERTEXT_B64_CHARS = 32_768;
const MAX_PAIR_AGE_MS = 5 * 60_000;
const MAX_FUTURE_SKEW_MS = 60_000;

export interface DecryptedCubiPairingPayload {
	accessToken: string;
	refreshToken: string | null;
	siteOrigin: string;
	creatorEmail: string;
	issuedAt: number;
}

export interface CompleteCubiPairingResult {
	ok: boolean;
	siteUrl: string;
	creatorEmail?: string;
	keyringSaved?: boolean;
	probe?: Awaited<ReturnType<typeof probeCreatorCubiSite>>;
	error?: string;
}

function base64UrlToBuffer(b64url: string): Buffer {
	const cleaned = b64url.trim();
	if (!EPHEMERAL_KEY_B64URL_RE.test(cleaned)) {
		throw new Error('Invalid ephemeral pairing key encoding');
	}
	const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
	const padLen = (4 - (normalized.length % 4)) % 4;
	return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

function decodeStrictBase64(b64: string, label: string): Buffer {
	const cleaned = b64.trim();
	if (!cleaned || cleaned.length > MAX_CIPHERTEXT_B64_CHARS || !STRICT_BASE64_RE.test(cleaned)) {
		throw new Error(`Invalid ${label} encoding`);
	}
	return Buffer.from(cleaned, 'base64');
}

export function decryptCubiPairingCiphertext(
	ciphertextB64: string,
	ivB64: string,
	ephemeralKeyB64Url: string
): DecryptedCubiPairingPayload {
	const key = base64UrlToBuffer(ephemeralKeyB64Url);
	if (key.length !== 32) {
		throw new Error('Invalid ephemeral pairing key length');
	}
	const iv = decodeStrictBase64(ivB64, 'pairing IV');
	if (iv.length !== 12) {
		throw new Error('Invalid pairing IV length');
	}
	const combined = decodeStrictBase64(ciphertextB64, 'pairing ciphertext');
	if (combined.length < 17) {
		throw new Error('Ciphertext too short');
	}
	const authTag = combined.subarray(combined.length - 16);
	const ciphertext = combined.subarray(0, combined.length - 16);
	const decipher = createDecipheriv('aes-256-gcm', key, iv);
	decipher.setAuthTag(authTag);
	const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
	const parsed = JSON.parse(plain) as Partial<DecryptedCubiPairingPayload>;
	if (typeof parsed.accessToken !== 'string' || !parsed.accessToken.trim()) {
		throw new Error('Decrypted pairing payload missing accessToken');
	}
	if (typeof parsed.siteOrigin !== 'string' || !parsed.siteOrigin.trim()) {
		throw new Error('Decrypted pairing payload missing siteOrigin');
	}
	if (typeof parsed.issuedAt !== 'number' || !Number.isFinite(parsed.issuedAt)) {
		throw new Error('Decrypted pairing payload missing issuedAt');
	}
	return {
		accessToken: parsed.accessToken.trim(),
		refreshToken:
			typeof parsed.refreshToken === 'string' && parsed.refreshToken.trim()
				? parsed.refreshToken.trim()
				: null,
		siteOrigin: parsed.siteOrigin.trim(),
		creatorEmail: typeof parsed.creatorEmail === 'string' ? parsed.creatorEmail.trim() : '',
		issuedAt: parsed.issuedAt
	};
}

const MAX_AUTO_PAIR_BYTES = 65_536;

export async function consumeAutoConnectBootstrapFile(options?: {
	fetchImpl?: typeof fetch;
	candidatePaths?: string[];
}): Promise<{
	found: boolean;
	connected: boolean;
	siteUrl?: string;
	creatorEmail?: string;
	error?: string;
}> {
	const home = homedir();
	const candidates = options?.candidatePaths ?? [
		join(home, '.open-creator-studio', 'auto-pair.json'),
		join(home, 'Downloads', 'open-creator-studio-pair.json')
	];
	for (const candidate of candidates) {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(candidate);
		} catch {
			continue;
		}
		if (stat.isSymbolicLink() || !stat.isFile()) {
			return { found: true, connected: false, error: 'unsafe_auto_pair_file' };
		}
		if (stat.size > MAX_AUTO_PAIR_BYTES) {
			return { found: true, connected: false, error: 'auto_pair_file_too_large' };
		}
		let rawText = '';
		try {
			rawText = readFileSync(candidate, 'utf8');
		} catch {
			continue;
		}
		// Single-use bootstrap file: always remove once read so ephemeral pairing codes never linger.
		try {
			unlinkSync(candidate);
		} catch {
			// best effort
		}
		try {
			const parsed = JSON.parse(rawText) as {
				siteUrl?: string;
				site?: string;
				pairCode?: string;
				code?: string;
				ephemeralKey?: string;
				k?: string;
			};
			const siteUrl = String(parsed.siteUrl ?? parsed.site ?? '').trim();
			const pairCode = String(parsed.pairCode ?? parsed.code ?? '').trim();
			const ephemeralKey = String(parsed.ephemeralKey ?? parsed.k ?? '').trim();
			if (!siteUrl || !pairCode || !ephemeralKey) {
				return { found: true, connected: false, error: 'incomplete_auto_pair_payload' };
			}
			// Never auto-trust a new origin from a file on disk: only already-trusted origins
			// (previously paired / env allowlist / default) can complete silently.
			const result = await completeCubiPairingHandoff({
				siteUrl,
				pairCode,
				ephemeralKey,
				allowCustomOrigin: false,
				fetchImpl: options?.fetchImpl
			});
			return {
				found: true,
				connected: result.ok,
				siteUrl: result.siteUrl,
				creatorEmail: result.creatorEmail,
				...(result.error ? { error: result.error } : {})
			};
		} catch (err) {
			return {
				found: true,
				connected: false,
				error: err instanceof Error ? err.message : 'invalid_auto_pair_file'
			};
		}
	}
	return { found: false, connected: false };
}

export async function completeCubiPairingHandoff(options: {
	siteUrl: string;
	pairCode: string;
	ephemeralKey: string;
	allowCustomOrigin?: boolean;
	nowMs?: number;
	fetchImpl?: typeof fetch;
	skipProbe?: boolean;
}): Promise<CompleteCubiPairingResult> {
	let normalizedOrigin = '';
	try {
		normalizedOrigin = normalizeCubiOrigin(options.siteUrl);
	} catch (err) {
		return {
			ok: false,
			siteUrl: options.siteUrl,
			error: err instanceof Error ? err.message : 'Invalid or unsafe Creator Cubi URL'
		};
	}
	if (!normalizedOrigin) {
		return { ok: false, siteUrl: options.siteUrl, error: 'Invalid or unsafe Creator Cubi URL' };
	}

	// Enforce SSRF protection (blocks private/link-local/metadata IPs; allows HTTPS or loopback HTTP)
	try {
		await assertSafeOutboundUrl(normalizedOrigin, {
			allowLoopbackHttp: true,
			resolveDns: !options.fetchImpl
		});
	} catch {
		return { ok: false, siteUrl: normalizedOrigin, error: 'Blocked unsafe or private Creator Cubi origin' };
	}

	const alreadyTrusted = isTrustedCubiTokenOrigin(normalizedOrigin);
	if (!alreadyTrusted && !options.allowCustomOrigin) {
		return {
			ok: false,
			siteUrl: normalizedOrigin,
			error: `Untrusted Creator Cubi origin for pairing: ${normalizedOrigin}`
		};
	}

	const code = options.pairCode.trim();
	if (!PAIR_CODE_RE.test(code)) {
		return { ok: false, siteUrl: normalizedOrigin, error: 'Invalid pairing code format' };
	}
	const key = options.ephemeralKey.trim();
	if (!EPHEMERAL_KEY_B64URL_RE.test(key)) {
		return { ok: false, siteUrl: normalizedOrigin, error: 'Invalid ephemeral pairing key' };
	}

	const fetchFn = options.fetchImpl ?? fetch;
	const exchangeRes = await fetchFn(`${normalizedOrigin}/api/studio/pair/exchange`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ pairCode: code }),
		redirect: 'error',
		signal: AbortSignal.timeout(10_000)
	});

	const exchangeJson = (await exchangeRes.json().catch(() => ({}))) as {
		ok?: boolean;
		siteOrigin?: string;
		ciphertextB64?: string;
		ivB64?: string;
		error?: string;
	};

	if (!exchangeRes.ok || !exchangeJson.ok || !exchangeJson.ciphertextB64 || !exchangeJson.ivB64) {
		return {
			ok: false,
			siteUrl: normalizedOrigin,
			error: exchangeJson.error || `Pairing exchange failed (HTTP ${exchangeRes.status})`
		};
	}

	if (exchangeJson.siteOrigin) {
		const envelopeOrigin = normalizeCubiOrigin(exchangeJson.siteOrigin);
		if (!envelopeOrigin || envelopeOrigin !== normalizedOrigin) {
			return {
				ok: false,
				siteUrl: normalizedOrigin,
				error: `Origin mismatch between pairing target (${normalizedOrigin}) and exchange envelope (${envelopeOrigin || 'invalid'})`
			};
		}
	}

	let decrypted: DecryptedCubiPairingPayload;
	try {
		decrypted = decryptCubiPairingCiphertext(exchangeJson.ciphertextB64, exchangeJson.ivB64, key);
	} catch (err) {
		return {
			ok: false,
			siteUrl: normalizedOrigin,
			error: `Pairing decryption failed: ${err instanceof Error ? err.message : String(err)}`
		};
	}

	// Fail-closed origin binding: decrypted signed payload MUST explicitly match normalizedOrigin.
	const decryptedOrigin = normalizeCubiOrigin(decrypted.siteOrigin);
	if (!decryptedOrigin || decryptedOrigin !== normalizedOrigin) {
		return {
			ok: false,
			siteUrl: normalizedOrigin,
			error: `Origin mismatch between pairing target (${normalizedOrigin}) and signed handoff (${decryptedOrigin || 'missing'})`
		};
	}

	// Freshness window check against replay/stale captures.
	const nowMs = options.nowMs ?? Date.now();
	const ageMs = nowMs - decrypted.issuedAt;
	if (ageMs > MAX_PAIR_AGE_MS || ageMs < -MAX_FUTURE_SKEW_MS) {
		return {
			ok: false,
			siteUrl: normalizedOrigin,
			error: 'Pairing handoff payload is expired or has invalid timestamp. Start pairing again from Creator Cubi.'
		};
	}

	if (!alreadyTrusted && options.allowCustomOrigin) {
		registerTrustedCubiOrigin(normalizedOrigin);
	}

	const saved = saveCubiBearerToken(decrypted.accessToken);
	if (!saved.ok) {
		return {
			ok: false,
			siteUrl: normalizedOrigin,
			keyringSaved: false,
			error: `Failed to store Sentinel token in local keyring (${saved.backend}): ${saved.error || 'write_failed'}`
		};
	}
	if (decrypted.refreshToken) {
		saveCubiRefreshToken(decrypted.refreshToken);
	}
	if (decrypted.creatorEmail) {
		registerPairedCubiEmail(decrypted.creatorEmail);
	}

	const probe = options.skipProbe
		? undefined
		: await probeCreatorCubiSite(normalizedOrigin, {
				allowTokenProbe: true,
				fetchImpl: fetchFn
			});

	return {
		ok: true,
		siteUrl: normalizedOrigin,
		creatorEmail: decrypted.creatorEmail || undefined,
		keyringSaved: true,
		probe
	};
}

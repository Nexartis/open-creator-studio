// SPDX-License-Identifier: MIT
// 1-Click Browser -> Open Creator Studio AEAD Pairing Client.
// Exchanges a single-use 60s pairing code server-to-server against a trusted Creator Cubi V2
// origin, decrypts the AES-256-GCM payload using the ephemeral #fragment key (never logged),
// verifies origin binding, stores Sentinel tokens strictly in the OS Keyring, and probes Cubi.

import { createDecipheriv } from 'node:crypto';
import {
	isTrustedCubiTokenOrigin,
	normalizeCubiOrigin,
	probeCreatorCubiSite,
	saveCubiBearerToken,
	saveCubiRefreshToken
} from '$lib/server/creator-cubi-client';

const PAIR_CODE_RE = /^pair_[a-f0-9]{48,64}$/;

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
	const normalized = b64url.trim().replace(/-/g, '+').replace(/_/g, '/');
	const padLen = (4 - (normalized.length % 4)) % 4;
	return Buffer.from(normalized + '='.repeat(padLen), 'base64');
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
	const iv = Buffer.from(ivB64, 'base64');
	if (iv.length !== 12) {
		throw new Error('Invalid pairing IV length');
	}
	const combined = Buffer.from(ciphertextB64, 'base64');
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
	return {
		accessToken: parsed.accessToken.trim(),
		refreshToken:
			typeof parsed.refreshToken === 'string' && parsed.refreshToken.trim()
				? parsed.refreshToken.trim()
				: null,
		siteOrigin: typeof parsed.siteOrigin === 'string' ? parsed.siteOrigin.trim() : '',
		creatorEmail: typeof parsed.creatorEmail === 'string' ? parsed.creatorEmail.trim() : '',
		issuedAt: typeof parsed.issuedAt === 'number' ? parsed.issuedAt : Date.now()
	};
}

export async function completeCubiPairingHandoff(options: {
	siteUrl: string;
	pairCode: string;
	ephemeralKey: string;
	fetchImpl?: typeof fetch;
	skipProbe?: boolean;
}): Promise<CompleteCubiPairingResult> {
	const normalizedOrigin = normalizeCubiOrigin(options.siteUrl);
	if (!normalizedOrigin) {
		return { ok: false, siteUrl: options.siteUrl, error: 'Invalid or unsafe Creator Cubi URL' };
	}
	if (!isTrustedCubiTokenOrigin(normalizedOrigin)) {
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
	if (!key || key.length < 32 || key.length > 128) {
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

	const decryptedOrigin = normalizeCubiOrigin(decrypted.siteOrigin);
	if (decryptedOrigin && decryptedOrigin !== normalizedOrigin) {
		return {
			ok: false,
			siteUrl: normalizedOrigin,
			error: `Origin mismatch between pairing target (${normalizedOrigin}) and signed handoff (${decryptedOrigin})`
		};
	}

	saveCubiBearerToken(decrypted.accessToken);
	if (decrypted.refreshToken) {
		saveCubiRefreshToken(decrypted.refreshToken);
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

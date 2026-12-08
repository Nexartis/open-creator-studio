// SPDX-License-Identifier: MIT
// Shared OS keychain helper for Open Creator Studio.
// Uses macOS Keychain (`security -i` over stdin so secrets never appear in argv),
// Linux Secret Service (`secret-tool` over stdin), and an explicit 0600 local fallback file.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveStudioDataDir } from '$lib/server/studio-store';

export type KeyringStoreKind =
	| 'env'
	| 'macos-keychain'
	| 'linux-secret-tool'
	| 'local-file-0600'
	| 'none';

export interface KeyringReadResult {
	secret: string | null;
	store: KeyringStoreKind;
}

export interface KeyringWriteResult {
	ok: boolean;
	store: KeyringStoreKind;
	error?: string;
}

function fallbackSecretsPath(): string {
	return join(resolveStudioDataDir(), 'secrets.json');
}

function readFallbackMap(filePath = fallbackSecretsPath()): Record<string, string> {
	if (!existsSync(filePath)) return {};
	try {
		const raw = JSON.parse(readFileSync(filePath, 'utf8'));
		return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {};
	} catch {
		return {};
	}
}

function writeFallbackMap(data: Record<string, string>, filePath = fallbackSecretsPath()): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', {
		encoding: 'utf8',
		mode: 0o600
	});
	try {
		chmodSync(filePath, 0o600);
	} catch {
		// ignore if filesystem does not support POSIX chmod
	}
}

function compositeKey(service: string, account: string): string {
	return `${service}::${account}`;
}

function sanitizeSegment(value: string): string {
	const trimmed = value.trim();
	if (!trimmed || /[\r\n"'\\\0]/.test(trimmed)) {
		throw new Error('invalid_keyring_identifier');
	}
	return trimmed;
}

export function getKeyringSecret(
	service: string,
	account: string,
	options?: { fallbackPath?: string; disableOsKeyring?: boolean }
): KeyringReadResult {
	const safeService = sanitizeSegment(service);
	const safeAccount = sanitizeSegment(account);

	if (!options?.disableOsKeyring && process.env.OPEN_CREATOR_DISABLE_OS_KEYRING !== '1') {
		try {
			if (process.platform === 'darwin') {
				const res = spawnSync(
					'/usr/bin/security',
					['find-generic-password', '-s', safeService, '-a', safeAccount, '-w'],
					{ encoding: 'utf8', timeout: 1500 }
				);
				const val = (res.stdout || '').trim();
				if (res.status === 0 && val) {
					return { secret: val, store: 'macos-keychain' };
				}
			} else if (process.platform === 'linux') {
				const res = spawnSync(
					'secret-tool',
					['lookup', 'service', safeService, 'account', safeAccount],
					{ encoding: 'utf8', timeout: 1500 }
				);
				const val = (res.stdout || '').trim();
				if (res.status === 0 && val) {
					return { secret: val, store: 'linux-secret-tool' };
				}
			}
		} catch {
			// Fall through to 0600 local fallback
		}
	}

	const map = readFallbackMap(options?.fallbackPath);
	const local = map[compositeKey(safeService, safeAccount)];
	if (typeof local === 'string' && local.trim()) {
		return { secret: local.trim(), store: 'local-file-0600' };
	}

	return { secret: null, store: 'none' };
}

export function setKeyringSecret(
	service: string,
	account: string,
	secret: string,
	options?: { label?: string; fallbackPath?: string; disableOsKeyring?: boolean }
): KeyringWriteResult {
	const safeService = sanitizeSegment(service);
	const safeAccount = sanitizeSegment(account);
	const cleaned = secret.trim();
	if (!cleaned) {
		return { ok: false, store: 'none', error: 'empty_secret' };
	}

	if (!options?.disableOsKeyring && process.env.OPEN_CREATOR_DISABLE_OS_KEYRING !== '1') {
		try {
			if (process.platform === 'darwin') {
				if (/[\r\n"'\\\0]/.test(cleaned)) {
					return { ok: false, store: 'macos-keychain', error: 'invalid_secret_characters' };
				}
				// Pass via stdin (`security -i`) so the secret never appears in `ps` argv
				const cmd = `add-generic-password -U -s "${safeService}" -a "${safeAccount}" -w "${cleaned}"\n`;
				const res = spawnSync('/usr/bin/security', ['-i'], {
					input: cmd,
					encoding: 'utf8',
					timeout: 2000
				});
				if (res.status === 0 && !(res.stderr || '').includes('security:')) {
					return { ok: true, store: 'macos-keychain' };
				}
			} else if (process.platform === 'linux') {
				const label = options?.label ?? `Open Creator Studio (${safeService})`;
				const res = spawnSync(
					'secret-tool',
					['store', `--label=${label}`, 'service', safeService, 'account', safeAccount],
					{ input: cleaned, encoding: 'utf8', timeout: 2000 }
				);
				if (res.status === 0) {
					return { ok: true, store: 'linux-secret-tool' };
				}
			}
		} catch {
			// Fall through to 0600 local fallback
		}
	}

	try {
		const path = options?.fallbackPath ?? fallbackSecretsPath();
		const map = readFallbackMap(path);
		map[compositeKey(safeService, safeAccount)] = cleaned;
		writeFallbackMap(map, path);
		return { ok: true, store: 'local-file-0600' };
	} catch (err) {
		return {
			ok: false,
			store: 'none',
			error: err instanceof Error ? err.message : 'keyring_write_failed'
		};
	}
}

export function deleteKeyringSecret(
	service: string,
	account: string,
	options?: { fallbackPath?: string; disableOsKeyring?: boolean }
): { ok: boolean } {
	const safeService = sanitizeSegment(service);
	const safeAccount = sanitizeSegment(account);

	if (!options?.disableOsKeyring && process.env.OPEN_CREATOR_DISABLE_OS_KEYRING !== '1') {
		try {
			if (process.platform === 'darwin') {
				spawnSync(
					'/usr/bin/security',
					['delete-generic-password', '-s', safeService, '-a', safeAccount],
					{ encoding: 'utf8', timeout: 1500 }
				);
			} else if (process.platform === 'linux') {
				spawnSync('secret-tool', ['clear', 'service', safeService, 'account', safeAccount], {
					encoding: 'utf8',
					timeout: 1500
				});
			}
		} catch {
			// ignore OS keyring clear errors
		}
	}

	const path = options?.fallbackPath ?? fallbackSecretsPath();
	if (existsSync(path)) {
		const map = readFallbackMap(path);
		if (compositeKey(safeService, safeAccount) in map) {
			delete map[compositeKey(safeService, safeAccount)];
			writeFallbackMap(map, path);
		}
	}
	return { ok: true };
}

export function resolveSecretWithEnv(
	envVar: string,
	service: string,
	account: string,
	options?: { fallbackPath?: string; disableOsKeyring?: boolean }
): KeyringReadResult {
	const fromEnv = process.env[envVar]?.trim();
	if (fromEnv) {
		return { secret: fromEnv, store: 'env' };
	}
	return getKeyringSecret(service, account, options);
}

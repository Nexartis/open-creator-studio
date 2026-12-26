// SPDX-License-Identifier: MIT
// Shared OS keychain helper for Open Creator Studio.
// Uses macOS Keychain (`security -i` over stdin so secrets never appear in argv),
// Linux Secret Service (`secret-tool` over stdin), Windows DPAPI (`ProtectedData` over stdin),
// and an explicit 0600 local fallback file.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { resolveStudioDataDir } from '$lib/server/studio-store';

import type { KeyringStoreKind } from '$lib/studio/dto';

export type { KeyringStoreKind };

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
	writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, {
		encoding: 'utf8',
		mode: 0o600
	});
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

function windowsDpapiPath(service: string, account: string): string {
	const digest = createHash('sha256').update(compositeKey(service, account)).digest('hex').slice(0, 32);
	return join(resolveStudioDataDir(), 'dpapi', `${digest}.bin`);
}

function runWindowsDpapi(mode: 'protect' | 'unprotect', inputText: string): string | null {
	const script =
		mode === 'protect'
			? 'Add-Type -AssemblyName System.Security; $raw=[Console]::In.ReadToEnd(); $b=[Text.Encoding]::UTF8.GetBytes($raw); $enc=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($enc))'
			: 'Add-Type -AssemblyName System.Security; $raw=[Console]::In.ReadToEnd().Trim(); $b=[Convert]::FromBase64String($raw); $dec=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($dec))';
	const res = spawnSync(
		'powershell.exe',
		['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
		{ input: inputText, encoding: 'utf8', timeout: 3000 }
	);
	if (res.status !== 0) return null;
	const out = (res.stdout || '').trim();
	return out.length > 0 ? out : null;
}

export function getKeyringSecret(
	service: string,
	account: string,
	options?: { fallbackPath?: string; disableOsKeyring?: boolean; secureOnly?: boolean }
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
				const res = spawnSync('secret-tool', ['lookup', 'service', safeService, 'account', safeAccount], {
					encoding: 'utf8',
					timeout: 1500
				});
				const val = (res.stdout || '').trim();
				if (res.status === 0 && val) {
					return { secret: val, store: 'linux-secret-tool' };
				}
			} else if (process.platform === 'win32') {
				const blobPath = windowsDpapiPath(safeService, safeAccount);
				if (existsSync(blobPath)) {
					const cipher = readFileSync(blobPath, 'utf8').trim();
					const plain = runWindowsDpapi('unprotect', cipher);
					if (plain) {
						return { secret: plain, store: 'windows-dpapi' };
					}
				}
			}
		} catch {
			// Fall through to 0600 local fallback
		}
	}

	if (options?.secureOnly) return { secret: null, store: 'none' };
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
	options?: { label?: string; fallbackPath?: string; disableOsKeyring?: boolean; secureOnly?: boolean }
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
				const label = options?.label ?? `Human Creativity Studio (${safeService})`;
				const res = spawnSync(
					'secret-tool',
					['store', `--label=${label}`, 'service', safeService, 'account', safeAccount],
					{ input: cleaned, encoding: 'utf8', timeout: 2000 }
				);
				if (res.status === 0) {
					return { ok: true, store: 'linux-secret-tool' };
				}
			} else if (process.platform === 'win32') {
				const cipher = runWindowsDpapi('protect', cleaned);
				if (cipher) {
					const blobPath = windowsDpapiPath(safeService, safeAccount);
					mkdirSync(join(resolveStudioDataDir(), 'dpapi'), { recursive: true, mode: 0o700 });
					writeFileAtomic(blobPath, `${cipher}\n`, { mode: 0o600 });
					return { ok: true, store: 'windows-dpapi' };
				}
			}
		} catch {
			// Fall through to 0600 local fallback
		}
	}

	if (options?.secureOnly) return { ok: false, store: 'none', error: 'secure_store_unavailable' };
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
	options?: { fallbackPath?: string; disableOsKeyring?: boolean; secureOnly?: boolean }
): { ok: boolean } {
	const safeService = sanitizeSegment(service);
	const safeAccount = sanitizeSegment(account);

	if (!options?.disableOsKeyring && process.env.OPEN_CREATOR_DISABLE_OS_KEYRING !== '1') {
		try {
			if (process.platform === 'darwin') {
				const deletion = spawnSync(
					'/usr/bin/security',
					['delete-generic-password', '-s', safeService, '-a', safeAccount],
					{ encoding: 'utf8', timeout: 1500 }
				);
				if (options?.secureOnly) {
					// security exits 44 for errSecItemNotFound. A locked or missing keychain
					// must never count as proof that an interrupted deletion completed.
					if (deletion.status !== 0 && deletion.status !== 44) return { ok: false };
					const lookup = spawnSync(
						'/usr/bin/security',
						['find-generic-password', '-s', safeService, '-a', safeAccount],
						{
							stdio: 'ignore',
							timeout: 1500
						}
					);
					return { ok: lookup.status === 44 };
				}
			} else if (process.platform === 'linux') {
				const deletion = spawnSync('secret-tool', ['clear', 'service', safeService, 'account', safeAccount], {
					encoding: 'utf8',
					timeout: 1500
				});
				if (options?.secureOnly) {
					// clear also exits 1 on no match. Confirm with a non-unlocking search, including locked items.
					if (deletion.status !== 0 && (deletion.status !== 1 || deletion.stderr)) return { ok: false };
					const lookup = spawnSync(
						'secret-tool',
						['search', '--all', 'service', safeService, 'account', safeAccount],
						{ encoding: 'utf8', timeout: 1500 }
					);
					return { ok: lookup.status === 0 && !lookup.stdout && !lookup.stderr };
				}
			} else if (process.platform === 'win32') {
				const blobPath = windowsDpapiPath(safeService, safeAccount);
				try {
					unlinkSync(blobPath);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
				}
				if (options?.secureOnly) return { ok: true };
			}
		} catch {
			if (options?.secureOnly) return { ok: false };
		}
		if (options?.secureOnly) return { ok: false };
	}
	if (options?.secureOnly) return { ok: false };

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
	options?: { fallbackPath?: string; disableOsKeyring?: boolean; secureOnly?: boolean }
): KeyringReadResult {
	const fromEnv = process.env[envVar]?.trim();
	if (fromEnv) {
		return { secret: fromEnv, store: 'env' };
	}
	return getKeyringSecret(service, account, options);
}

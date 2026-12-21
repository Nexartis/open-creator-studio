// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { mediaConnections } from './db/schema';
import { deleteKeyringSecret, getKeyringSecret, setKeyringSecret } from './keyring';
import { getStudioStore } from './studio-store';

const service = 'open-creator-studio-fal';
const legacyAccount = 'personal-key';
const cleanupKey = 'media_fal_retired_account';
const strict = { secureOnly: true };

function connection() {
	return getStudioStore()
		.drizzleDb.select()
		.from(mediaConnections)
		.where(eq(mediaConnections.provider, 'fal'))
		.get();
}

function update(source: string, account: string, enabled: boolean) {
	const row = connection();
	const values = {
		provider: 'fal',
		source,
		account,
		enabled,
		revision: (row?.revision ?? 0) + 1,
		updatedAt: new Date().toISOString()
	};
	getStudioStore()
		.drizzleDb.insert(mediaConnections)
		.values(values)
		.onConflictDoUpdate({ target: mediaConnections.provider, set: values })
		.run();
	return values;
}

// Resolve only the selected source. Removing a saved key cannot activate an environment key.
export function falAccess() {
	const row = connection();
	const account = row?.account ?? legacyAccount;
	const enabled = row?.enabled ?? true;
	const revision = row?.revision ?? 0;
	const env = process.env.FAL_KEY?.trim() || null;
	const legacy = !!getKeyringSecret(service, legacyAccount, { disableOsKeyring: true }).secret;
	const stored = !row || row.source === 'vault' ? getKeyringSecret(service, account, strict) : null;
	const source = row?.source ?? (stored?.secret ? 'vault' : legacy ? 'legacy' : 'none');
	const secret = source === 'vault' ? stored?.secret : source === 'env' ? env : null;
	const available = enabled && !!secret && !legacy;
	return {
		secret: available ? secret : null,
		account,
		status: {
			pendingCleanup: !!getStudioStore().getMeta(cleanupKey),
			enabled,
			revision,
			source,
			legacy,
			hasEnv: !!env,
			store: stored?.store ?? 'none',
			configured: available
		}
	};
}

export type ConnectionAction =
	'save_key' | 'clear_key' | 'disable' | 'enable' | 'use_env' | 'migrate_key' | 'cleanup' | 'clear_legacy';

function cleanup() {
	const store = getStudioStore();
	return store.runTransaction(() => {
		const retired = store.getMeta(cleanupKey);
		if (!retired) return { ok: true };
		const legacy = retired === 'legacy';
		const account = legacy ? legacyAccount : retired;
		const options = legacy ? { disableOsKeyring: true } : strict;
		if (
			!deleteKeyringSecret(service, account, options).ok ||
			getKeyringSecret(service, account, options).secret
		) {
			return {
				ok: false,
				error:
					'Connection updated. Previous credential cleanup needs attention. Unlock storage and retry cleanup.'
			};
		}
		store.setMeta(cleanupKey, '');
		return { ok: true };
	});
}

export function changeFalConnection(action: ConnectionAction, revision: number, key?: string) {
	const store = getStudioStore();
	const changed = store.runTransaction(() => {
		const { account, status } = falAccess();
		if (status.revision !== revision) return { ok: false, error: 'Settings changed. Refresh and try again.' };
		const { source, legacy } = status;
		if (action === 'disable' || action === 'enable') {
			update(source, account, action === 'enable');
			return { ok: true };
		}
		if (action === 'cleanup') return { ok: true, cleanup: true };
		if (status.pendingCleanup) return { ok: false, error: 'Retry cleanup of the previous key first.' };
		if (action === 'use_env') {
			if (!status.hasEnv || source === 'vault' || legacy)
				return { ok: false, error: 'Remove the stored key before selecting FAL_KEY.' };
			update('env', legacyAccount, true);
			return { ok: true };
		}
		if (action === 'clear_legacy' && legacy && source === 'vault') {
			store.setMeta(cleanupKey, 'legacy');
			update(source, account, status.enabled);
			return { ok: true, cleanup: true };
		}
		if (action === 'clear_key') {
			if (legacy && source === 'vault') return { ok: false, error: 'Resolve the legacy file key first.' };
			if (source === 'vault' || legacy) store.setMeta(cleanupKey, legacy ? 'legacy' : account);
			update('none', legacyAccount, false);
			return { ok: true, cleanup: true };
		}
		if (legacy && (action !== 'migrate_key' || source === 'vault'))
			return { ok: false, error: 'Resolve the legacy file key before saving a new key.' };
		const raw =
			action === 'migrate_key'
				? getKeyringSecret(service, legacyAccount, { disableOsKeyring: true }).secret
				: key;
		const value = raw?.trim().replace(/^Key\s+/i, '') ?? '';
		if (!/^[A-Za-z0-9._:+/=-]{16,512}$/.test(value))
			return { ok: false, error: 'Check your fal key format.' };
		const next = randomUUID();
		const saved = setKeyringSecret(service, next, value, {
			...strict,
			label: 'Open Creator Studio · fal.ai'
		});
		if (!saved.ok || getKeyringSecret(service, next, strict).secret !== value) {
			if (saved.ok) deleteKeyringSecret(service, next, strict);
			return { ok: false, error: 'Secure storage unavailable. Unlock the OS vault and retry.' };
		}
		if (source === 'vault' || legacy) store.setMeta(cleanupKey, legacy ? 'legacy' : account);
		update('vault', next, status.enabled);
		return { ok: true, cleanup: true };
	});
	// Retire old credentials only after committing the new vault reference.
	return changed.cleanup ? cleanup() : changed;
}

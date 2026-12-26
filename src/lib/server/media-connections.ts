// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { providerRead } from './provider-read';
import { eq } from 'drizzle-orm';
import { mediaConnections } from './db/schema';
import { deleteKeyringSecret, getKeyringSecret, setKeyringSecret } from './keyring';
import { getStudioStore } from './studio-store';

const service = 'open-creator-studio-fal';
const legacyAccount = 'personal-key';
const cleanupKey = 'media_fal_retired_account';
const priceEndpoint =
	'https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai%2Fkling-video%2Fv3%2Fpro%2Fimage-to-video';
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
			label: 'Human Creativity Studio · fal.ai'
		});
		if (!saved.ok || getKeyringSecret(service, next, strict).secret !== value) {
			if (!deleteKeyringSecret(service, next, strict).ok) store.setMeta(cleanupKey, next);
			return { ok: false, error: 'Secure storage unavailable. Unlock the OS vault and retry.' };
		}
		if (source === 'vault' || legacy) store.setMeta(cleanupKey, legacy ? 'legacy' : account);
		update('vault', next, status.enabled);
		return { ok: true, cleanup: true };
	});
	// Retire old credentials only after committing the new vault reference.
	return changed.cleanup ? cleanup() : changed;
}

// This permission check does not quote a job or grant consent to spend.
export async function checkFalAccess(revision: number) {
	const failure = (error: string) => ({ ok: false as const, error });
	if (process.env.OPEN_CREATOR_CLOUD_SANDBOX) return failure('Live checks are unavailable in the demo.');
	const initial = falAccess();
	if (!initial.secret || initial.status.revision !== revision)
		return failure('Refresh the fal connection and try again.');
	function authorize() {
		const access = falAccess();
		if (
			!access.secret ||
			initial.secret !== access.secret ||
			access.status.revision !== revision ||
			process.env.OPEN_CREATOR_CLOUD_SANDBOX
		)
			throw Error('access_changed');
		return 'Key ' + access.secret;
	}
	try {
		const response = await providerRead(priceEndpoint, authorize);
		if (response.status === 401 || response.status === 403)
			return failure('fal declined the pricing check. Verify the key and its permissions.');
		if (response.status === 429) return failure('fal is rate limiting requests. Wait before checking again.');
		if (!response.ok) return failure('fal pricing is unavailable. Try again later.');
		const body = await response.json();
		const price =
			Array.isArray(body?.prices) &&
			body.prices.find(
				(item: { endpoint_id?: string }) => item?.endpoint_id === 'fal-ai/kling-video/v3/pro/image-to-video'
			);
		if (!price || !Number.isFinite(price.unit_price) || price.unit_price < 0)
			return failure('Could not verify the fal pricing response.');
		authorize();
		return { ok: true as const, checkedAt: Date.now(), revision };
	} catch {
		return failure('Could not verify fal pricing access. Refresh the connection and try again.');
	}
}

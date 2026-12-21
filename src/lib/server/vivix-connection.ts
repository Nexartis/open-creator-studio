// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { VivixConnection, VivixReadError, VivixReadResult } from '$lib/studio/dto';
import { mediaConnections } from './db/schema';
import { getStudioStore } from './studio-store';
import { deleteKeyringSecret, getKeyringSecret, setKeyringSecret } from './keyring';
import { assertSafeOutboundUrl } from './net-guard';
import { readVivixBalance, readVivixModel, VivixIssue, type VivixReadPath } from './vivix';

const service = 'open-creator-studio-vivix';
const strict = { secureOnly: true } as const;
const metadata = 'vivix_read_access_v1';
const revision = z.number().int().nonnegative();
export const vivixCommand = z.union([
	z.strictObject({
		action: z.literal('save'),
		revision,
		key: z
			.string()
			.trim()
			.regex(/^[a-zA-Z0-9._~+\/=:-]{8,512}$/)
	}),
	z.strictObject({ action: z.enum(['check', 'disable', 'enable', 'remove', 'discard', 'cleanup']), revision })
]);
const disabled = () =>
	!!process.env.OPEN_CREATOR_CLOUD_SANDBOX || process.env.OPEN_CREATOR_VIVIX_READS !== '1';
const conflict = () => ({ ok: false as const, error: 'Vivix settings changed. Refresh and try again.' });
const refused = (error: string) => ({ ok: false as const, error });
const success = { ok: true as const };

interface State {
	account: string;
	enabled: boolean;
	revision: number;
	replacement: string;
	retired: string[];
	checkingUntil: number;
	retryAt: number;
	result: VivixReadResult | null;
}
function load(): State {
	const store = getStudioStore();
	const row = store.drizzleDb
		.select()
		.from(mediaConnections)
		.where(eq(mediaConnections.provider, 'vivix'))
		.get();
	const raw = store.getMeta(metadata);
	const extra = raw ? JSON.parse(raw) : null;
	if (row && extra?.revision !== row.revision) throw Error('vivix_state_mismatch');
	return {
		account: row?.account ?? '',
		enabled: row?.enabled ?? false,
		revision: row?.revision ?? 0,
		replacement: extra?.replacement ?? '',
		retired: extra?.retired ?? [],
		checkingUntil: extra?.checkingUntil ?? 0,
		retryAt: extra?.retryAt ?? 0,
		result: extra?.result ?? null
	};
}
// Call inside an immediate transaction. Vault item IDs are unique to a single key version.
function write(state: State) {
	state.revision++;
	const { account, enabled, revision, ...extra } = state;
	const row = {
		provider: 'vivix',
		source: account ? 'vault' : 'none',
		account,
		enabled,
		revision,
		updatedAt: new Date().toISOString()
	};
	const store = getStudioStore();
	store.drizzleDb
		.insert(mediaConnections)
		.values(row)
		.onConflictDoUpdate({ target: mediaConnections.provider, set: row })
		.run();
	store.setMeta(metadata, JSON.stringify({ ...extra, revision }));
}

// Never unlock the vault or contact a provider as a side effect of displaying settings.
export function vivixConnection(): VivixConnection {
	const s = getStudioStore().runTransaction(load);
	const allowed = !disabled();
	return {
		readsAllowed: allowed,
		saved: !!s.account,
		enabled: s.enabled,
		replacement: !!s.replacement,
		pendingCleanup: s.retired.length > 0,
		revision: s.revision,
		checkingUntil: s.checkingUntil,
		retryAt: s.retryAt,
		result: allowed && s.enabled ? s.result : null
	};
}

function cleanup(expected: number) {
	return getStudioStore().runTransaction(() => {
		const s = load();
		if (s.revision !== expected) return conflict();
		if (!s.retired.length) return success;
		s.retired = s.retired.filter((id) => {
			if (!id || id === s.account || id === s.replacement) throw Error('invalid_retired_key');
			return !deleteKeyringSecret(service, id, strict).ok || !!getKeyringSecret(service, id, strict).secret;
		});
		write(s);
		return s.retired.length
			? refused('Key cleanup is incomplete. Unlock the OS vault and retry cleanup.')
			: success;
	});
}

function save(expected: number, key: string) {
	const store = getStudioStore();
	const id = randomUUID();
	// Journal the new slot first so an interrupted process leaves a discoverable cleanup action.
	const intent = store.runTransaction(() => {
		const s = load();
		if (s.revision !== expected) return conflict();
		if (s.retired.length || s.replacement) return refused('Finish pending replacement or cleanup first.');
		if (s.checkingUntil > Date.now()) return refused('Wait for the current access check or disable Vivix.');
		s.retired = [id];
		write(s);
		return { ok: true as const, revision: s.revision };
	});
	if (!intent.ok) return intent;
	return store.runTransaction(() => {
		const s = load();
		if (disabled() || s.revision !== intent.revision || s.retired[0] !== id) return conflict();
		const saved = setKeyringSecret(service, id, key, { ...strict, label: 'Open Creator Studio · Vivix' });
		if (!saved.ok || getKeyringSecret(service, id, strict).secret !== key) {
			// A timeout can happen after a successful OS write. Only verified cleanup retires the slot.
			if (deleteKeyringSecret(service, id, strict).ok && !getKeyringSecret(service, id, strict).secret)
				s.retired = [];
			write(s);
			return refused('Could not verify secure storage. Unlock the OS vault and try again.');
		}
		s.retired = [];
		if (s.account) s.replacement = id;
		else {
			s.account = id;
			s.enabled = true;
		}
		s.result = null;
		s.checkingUntil = 0;
		write(s);
		return success;
	});
}

// The only authorized destinations are literals. Never follow redirects or attach media.
const urls = {
	'/v1/models': 'https://api.vivix.ai/v1/models',
	'/v1/balance': 'https://api.vivix.ai/v1/balance'
} as const;
async function read(path: VivixReadPath, current: () => string) {
	if (!Object.hasOwn(urls, path) || disabled()) throw new VivixIssue('changed');
	const url = urls[path];
	const signal = AbortSignal.timeout(12000);
	await Promise.race([
		assertSafeOutboundUrl(url, { resolveDns: true }),
		new Promise<never>((_, reject) =>
			signal.addEventListener('abort', () => reject(new VivixIssue('unavailable')), { once: true })
		)
	]);
	const key = current();
	signal.throwIfAborted();
	const response = await fetch(url, {
		method: 'GET',
		redirect: 'error',
		credentials: 'omit',
		cache: 'no-store',
		signal,
		headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' }
	});
	const max = 256 * 1024;
	if (
		response.redirected ||
		(response.status >= 300 && response.status < 400) ||
		Number(response.headers.get('content-length')) > max
	) {
		await response.body?.cancel();
		throw new VivixIssue('unexpected_response');
	}
	const reader = response.body?.getReader();
	const chunks: Buffer[] = [];
	let length = 0;
	if (reader)
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				length += chunk.value.byteLength;
				if (length > max) throw new VivixIssue('unexpected_response');
				chunks.push(Buffer.from(chunk.value));
			}
		} finally {
			await reader.cancel().catch(() => {});
		}
	return new Response(length ? new Uint8Array(Buffer.concat(chunks)) : null, {
		status: response.status,
		headers: response.headers
	});
}

const reasons: VivixReadError[] = [
	'locked',
	'changed',
	'invalid_key',
	'denied',
	'rate_limited',
	'billing',
	'balance_unknown',
	'unavailable',
	'unexpected_response',
	'model_unavailable'
];
async function check(expected: number) {
	const store = getStudioStore();
	const claim = store.runTransaction(() => {
		const s = load();
		if (s.revision !== expected) return conflict();
		if (!s.enabled || !s.account) return refused('Save and enable a Vivix key first.');
		if (s.checkingUntil > Date.now() || s.retryAt > Date.now()) return refused('Wait before checking again.');
		s.checkingUntil = Date.now() + 45000;
		s.result = null;
		write(s);
		return { ok: true as const, revision: s.revision, id: s.replacement || s.account };
	});
	if (!claim.ok) return claim;
	let original: string | undefined;
	function verifyClaim() {
		const s = store.runTransaction(load);
		if (
			!claim.ok ||
			disabled() ||
			s.revision !== claim.revision ||
			!s.enabled ||
			(s.replacement || s.account) !== claim.id ||
			s.checkingUntil <= Date.now()
		)
			throw new VivixIssue('changed');
	}
	const current = () => {
		verifyClaim();
		const value = getKeyringSecret(service, claim.id, strict).secret;
		verifyClaim();
		if (!value) throw new VivixIssue('locked');
		if (original && value !== original) throw new VivixIssue('changed');
		original = value;
		return value;
	};
	const result: VivixReadResult = { checkedAt: 0, expiresAt: 0, model: null, availableW: null, error: null };
	let retryAt = 0;
	try {
		current();
		const get = (path: VivixReadPath) => read(path, current);
		result.model = await readVivixModel(get);
		result.availableW = await readVivixBalance(get);
		current();
	} catch (err) {
		const issue = err instanceof VivixIssue ? err : new VivixIssue('unavailable');
		result.error = reasons.find((r) => r === issue.reason) ?? 'unexpected_response';
		if (result.error === 'changed' || result.error === 'locked') result.model = null;
		result.availableW = null;
		retryAt = issue.retryAt;
	}
	const done = store.runTransaction(() => {
		const s = load();
		if (s.revision !== claim.revision || disabled() || !s.enabled || s.checkingUntil <= Date.now())
			return conflict();
		result.checkedAt = Date.now();
		result.expiresAt = result.checkedAt + 300000;
		s.result = result;
		s.retryAt = retryAt;
		s.checkingUntil = 0;
		if (s.replacement && !result.error && result.model === 'base' && result.availableW !== null) {
			s.retired.push(s.account);
			s.account = s.replacement;
			s.replacement = '';
		}
		write(s);
		return { ok: true as const, revision: s.revision, cleanup: s.retired.length > 0 };
	});
	return done.ok && done.cleanup ? cleanup(done.revision) : done;
}

export async function manageVivix(command: z.infer<typeof vivixCommand>) {
	const { action, revision } = command;
	if (process.env.OPEN_CREATOR_CLOUD_SANDBOX) return refused('Unavailable in the offline demo.');
	if (disabled() && ['save', 'enable', 'check'].includes(action))
		return refused('Read-only checks are off for this installation.');
	if (action === 'check') return check(revision);
	if (action === 'save') return save(revision, command.key);
	if (action === 'cleanup') return cleanup(revision);
	const changed = getStudioStore().runTransaction(() => {
		const s = load();
		if (s.revision !== revision) return conflict();
		if (!s.account) return refused('No Vivix connection is saved.');
		if (action === 'discard' || action === 'remove') {
			if (action === 'discard' && !s.replacement) return refused('There is no pending replacement.');
			if (s.replacement) s.retired.push(s.replacement);
			s.replacement = '';
			if (action === 'remove') {
				s.retired.push(s.account);
				s.account = '';
				s.enabled = false;
			}
		} else s.enabled = action === 'enable';
		s.result = null;
		s.checkingUntil = 0;
		write(s);
		return { ok: true as const, revision: s.revision };
	});
	return changed.ok && (action === 'remove' || action === 'discard') ? cleanup(changed.revision) : changed;
}

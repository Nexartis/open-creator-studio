// SPDX-License-Identifier: MIT
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as keyring from '$lib/server/keyring';
import * as guard from '$lib/server/net-guard';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';
import { cloudClipOverview, quoteCloudClip } from '$lib/server/cloud-clip-service';
import { manageVivix, vivixConnection, vivixCommand } from '$lib/server/vivix-connection';
import { GET, POST } from '../../src/routes/api/media-providers/vivix/+server';

const service = 'open-creator-studio-vivix';
const canary = 'test-only-first-key-29c31';
const replacement = 'test-only-next-key-39bc1';
const vault = new Map<string, string>();
const transport = vi.fn<typeof fetch>();
const ok = (data: unknown) => Response.json({ code: 0, data });
const models = () => ok({ models: [{ name: 'vivix-w1.2' }] });
const balance = (available = 8.625) =>
	ok({
		workspace_id: 'private-workspace',
		balances: [
			{ scope: 'A', available: 999 },
			{ scope: 'W', available }
		]
	});
const save = (key = canary) => manageVivix({ action: 'save', key, revision: vivixConnection().revision });
const run = (action: 'check' | 'disable' | 'enable' | 'cleanup' | 'remove' | 'discard') =>
	manageVivix({ action, revision: vivixConnection().revision });
function route(body?: object, headers: Record<string, string> = {}) {
	const url = new URL('http://127.0.0.1:5185/api/media-providers/vivix');
	const request = new Request(url, {
		method: body ? 'POST' : 'GET',
		headers: { host: url.host, origin: url.origin, 'content-type': 'application/json', ...headers },
		body: body ? JSON.stringify(body) : undefined
	});
	return (body ? POST : GET)({ url, request } as Parameters<typeof POST>[0]);
}

describe('operator-only Vivix reads', () => {
	let root: string;
	beforeEach(() => {
		resetStudioStoreSingleton();
		root = mkdtempSync(join(tmpdir(), 'ocs-read-'));
		vi.stubEnv('OPEN_CREATOR_DATA_DIR', root);
		vi.stubEnv('OPEN_CREATOR_VIVIX_READS', '1');
		vi.stubEnv('OPEN_CREATOR_CLOUD_SANDBOX', undefined);
		vi.stubEnv('VIVIX_API_KEY', 'unused-environment-canary');
		vi.stubGlobal('fetch', transport.mockReset().mockRejectedValue(Error('unexpected request')));
		vi.spyOn(guard, 'assertSafeOutboundUrl').mockImplementation(async (url) => new URL(url));
		vi.spyOn(keyring, 'getKeyringSecret').mockImplementation((name, id, options) => {
			if (name !== service) return { secret: null, store: 'none' };
			expect(options?.secureOnly).toBe(true);
			return { secret: vault.get(id) ?? null, store: 'macos-keychain' };
		});
		vi.spyOn(keyring, 'setKeyringSecret').mockImplementation((name, id, key, options) => {
			expect(name).toBe(service);
			expect(options?.secureOnly).toBe(true);
			vault.set(id, key);
			return { ok: true, store: 'macos-keychain' };
		});
		vi.spyOn(keyring, 'deleteKeyringSecret').mockImplementation((name, id, options) => {
			expect(name).toBe(service);
			expect(options?.secureOnly).toBe(true);
			vault.delete(id);
			return { ok: true };
		});
	});
	afterEach(() => {
		resetStudioStoreSingleton();
		vault.clear();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		rmSync(root, { recursive: true, force: true });
	});
	it('rejects invalid nonce, origin, extra inputs, unexpected and oversized bodies before storage', async () => {
		const payload = { action: 'save', key: canary, revision: 0 };
		expect((await route(payload, { 'x-studio-operator-nonce': 'bogus' })).status).toBe(403);
		expect((await route(payload, { origin: 'https://example.invalid' })).status).toBe(403);
		for (const body of [
			{ ...payload, url: 'https://example.invalid' },
			{ ...payload, key: 'abc\ninvalid' },
			{ ...payload, key: 'a'.repeat(5000) },
			{ action: 'check', revision: 0, key: canary },
			{ action: 'submit', revision: 0 }
		]) {
			const response = await route(body);
			expect(response.status).toBe(400);
			expect(await response.text()).not.toContain(canary);
		}
		expect(keyring.setKeyringSecret).not.toHaveBeenCalled();
		expect(transport).not.toHaveBeenCalled();
	});
	it('defaults off and isolates sandbox and environment credentials', async () => {
		vi.stubEnv('OPEN_CREATOR_VIVIX_READS', undefined);
		expect(vivixConnection()).toMatchObject({ saved: false, readsAllowed: false });
		expect((await save()).ok).toBe(false);
		vi.stubEnv('OPEN_CREATOR_VIVIX_READS', '1');
		vi.stubEnv('OPEN_CREATOR_CLOUD_SANDBOX', root);
		expect((await save()).ok).toBe(false);
		expect(vivixCommand.safeParse({ action: 'save', key: 'Bearer ' + canary, revision: 0 }).success).toBe(
			false
		);
		expect(vault.size).toBe(0);
		expect(transport).not.toHaveBeenCalled();
	});
	it('only sends two guarded GETs on explicit check and keeps generation blocked even after success', async () => {
		const response = await route({ action: 'save', key: canary, revision: 0 });
		expect(response.status).toBe(200);
		expect(await response.text()).not.toContain(canary);
		expect(vivixConnection()).toMatchObject({ saved: true, enabled: true, result: null });
		resetStudioStoreSingleton();
		vi.mocked(keyring.getKeyringSecret).mockClear();
		const local = await route();
		expect(local.headers.get('cache-control')).toBe('no-store');
		expect(keyring.getKeyringSecret).not.toHaveBeenCalled();
		expect(transport).not.toHaveBeenCalled();
		transport.mockResolvedValueOnce(models()).mockResolvedValueOnce(balance());
		const checked = await route({ action: 'check', revision: vivixConnection().revision });
		expect(checked.status).toBe(200);
		const text = await checked.text();
		expect(text).not.toContain(canary);
		expect(text).not.toContain('private-workspace');
		expect(JSON.parse(text).connection.result).toMatchObject({
			model: 'base',
			availableW: 8.625,
			error: null
		});
		expect(transport).toHaveBeenCalledTimes(2);
		for (const [index, path] of ['models', 'balance'].entries()) {
			const url = 'https://api.vivix.ai/v1/' + path;
			expect(guard.assertSafeOutboundUrl).toHaveBeenNthCalledWith(index + 1, url, { resolveDns: true });
			const [target, options] = transport.mock.calls[index];
			expect(target).toBe(url);
			expect(options).toMatchObject({
				headers: { Authorization: 'Bearer ' + canary },
				method: 'GET',
				redirect: 'error',
				credentials: 'omit',
				cache: 'no-store',
				signal: expect.any(AbortSignal)
			});
			expect(options?.body).toBeUndefined();
		}
		const state = cloudClipOverview();
		expect(state.connections.vivix.configured).toBe(false);
		expect(state.models.find((m) => m.provider === 'vivix')?.blocked).toBeTruthy();
		expect(
			quoteCloudClip({
				modelId: 'vivix/w1.2/text-to-video',
				projectId: 'proj-creator-launch',
				prompt: 'test',
				resolution: '720p',
				durationSeconds: 5,
				aspect: '16:9'
			})
		).toMatchObject({ code: 'model_unavailable' });
		expect(existsSync(join(root, 'secrets.json'))).toBe(false);
		for (const file of readdirSync(root, { withFileTypes: true }))
			if (file.isFile()) expect(readFileSync(join(root, file.name)).includes(canary)).toBe(false);
	});
	it('keeps the original key until a replacement verifies, including a valid zero W balance', async () => {
		await save();
		await save(replacement);
		transport
			.mockResolvedValueOnce(ok({ models: [{ name: 'vivix-w1.2', tag: 'latest' }] }))
			.mockResolvedValueOnce(balance(50));
		await run('check');
		expect(vivixConnection()).toMatchObject({
			replacement: true,
			result: { model: 'tagged', availableW: 50 }
		});
		expect(vault.size).toBe(2);
		await run('discard');
		expect([...vault.values()]).toEqual([canary]);
		await save(replacement);
		transport.mockResolvedValueOnce(models()).mockResolvedValueOnce(balance(0));
		await run('check');
		expect(vivixConnection()).toMatchObject({
			replacement: false,
			result: { model: 'base', availableW: 0, error: null }
		});
		expect([...vault.values()]).toEqual([replacement]);
		expect(
			transport.mock.calls.every(
				([, init]) => new Headers(init?.headers).get('authorization') === 'Bearer ' + replacement
			)
		).toBe(true);
	});
	it('rejects stale changes, preserves disable on replacement and still permits removal with the launch switch off', async () => {
		await save();
		expect((await manageVivix({ action: 'remove', revision: 0 })).ok).toBe(false);
		await run('disable');
		await save(replacement);
		expect((await run('check')).ok).toBe(false);
		vi.stubEnv('OPEN_CREATOR_VIVIX_READS', '0');
		expect((await run('enable')).ok).toBe(false);
		expect((await run('remove')).ok).toBe(true);
		expect(vault.size).toBe(0);
		expect(transport).not.toHaveBeenCalled();
	});
	it('recovers an uncertain write with failed deletion after restart', async () => {
		vi.mocked(keyring.setKeyringSecret).mockImplementationOnce((_service, id, key) => {
			vault.set(id, key);
			return { ok: false, store: 'none', error: 'timeout' };
		});
		vi.mocked(keyring.deleteKeyringSecret).mockReturnValueOnce({ ok: false });
		expect((await save()).ok).toBe(false);
		resetStudioStoreSingleton();
		expect(vivixConnection()).toMatchObject({ saved: false, pendingCleanup: true });
		expect((await save()).ok).toBe(false);
		expect((await run('cleanup')).ok).toBe(true);
		expect(vault.size).toBe(0);
		expect((await save()).ok).toBe(true);
	});
	it('journals a crash before write and permits cleanup of an already absent slot', async () => {
		vi.mocked(keyring.setKeyringSecret).mockImplementationOnce(() => {
			throw Error('interrupted');
		});
		expect((await route({ action: 'save', key: canary, revision: 0 })).status).toBe(503);
		resetStudioStoreSingleton();
		expect(vivixConnection().pendingCleanup).toBe(true);
		expect((await run('cleanup')).ok).toBe(true);
		await save();
		vi.mocked(keyring.deleteKeyringSecret).mockImplementationOnce((_service, id) => {
			vault.delete(id);
			throw Error('interrupted');
		});
		await expect(run('remove')).rejects.toThrow('interrupted');
		resetStudioStoreSingleton();
		expect(vivixConnection()).toMatchObject({ pendingCleanup: true, enabled: false, saved: false });
		expect((await run('cleanup')).ok).toBe(true);
	});
	it('checks the lease again after unlocking and suppresses stale results on disable', async () => {
		await save();
		const original = vi.mocked(keyring.getKeyringSecret).getMockImplementation()!;
		vi.mocked(keyring.getKeyringSecret)
			.mockImplementationOnce(original)
			.mockImplementationOnce((...args) => {
				void run('disable');
				return original(...args);
			});
		expect((await run('check')).ok).toBe(false);
		expect(transport).not.toHaveBeenCalled();
		await run('enable');
		transport.mockImplementationOnce(async () => {
			await run('disable');
			return models();
		});
		expect((await run('check')).ok).toBe(false);
		expect(transport).toHaveBeenCalledOnce();
		expect(vivixConnection()).toMatchObject({ enabled: false, result: null });
	});
	it('honors Retry-After across restarts and refuses another simultaneous check', async () => {
		await save();
		const before = Date.now();
		transport.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
		const first = run('check');
		expect((await run('check')).ok).toBe(false);
		await first;
		resetStudioStoreSingleton();
		expect(vivixConnection().retryAt).toBeGreaterThanOrEqual(before + 120000);
		expect((await run('check')).ok).toBe(false);
		expect(transport).toHaveBeenCalledOnce();
	});
	it('fails closed on a locked vault or rejected DNS', async () => {
		await save();
		vi.mocked(keyring.getKeyringSecret).mockReturnValueOnce({ secret: null, store: 'none' });
		await run('check');
		expect(vivixConnection().result?.error).toBe('locked');
		vi.mocked(guard.assertSafeOutboundUrl).mockRejectedValueOnce(Error('blocked'));
		await run('check');
		expect(vivixConnection().result?.error).toBe('unavailable');
		expect(transport).not.toHaveBeenCalled();
	});
	it.each([
		['invalid_key', 403, 10003],
		['denied', 200, 10009],
		['unavailable', 503, 0],
		['unexpected_response', 302, 0]
	] as const)('redacts %s and stops after the failed first read', async (reason, status, code) => {
		await save();
		transport.mockResolvedValueOnce(Response.json({ code, message: canary, data: null }, { status }));
		await run('check');
		expect(vivixConnection().result).toMatchObject({ error: reason, availableW: null });
		expect(transport).toHaveBeenCalledOnce();
		expect(JSON.stringify(vivixConnection())).not.toContain(canary);
	});
	it('separates empty, missing, oversized, invalid balance and stale evidence', async () => {
		await save();
		for (const [entries, expected] of [
			[[], 'empty'],
			[[{ name: 'vivix-w1.2-fast' }], 'missing']
		] as const) {
			transport
				.mockResolvedValueOnce(ok({ models: entries }))
				.mockResolvedValueOnce(ok({ balances: [{ scope: 'A', available: 300 }] }));
			await run('check');
			expect(vivixConnection().result).toMatchObject({
				model: expected,
				error: 'balance_unknown',
				availableW: null
			});
		}
		transport.mockResolvedValueOnce(new Response('x'.repeat(262145)));
		await run('check');
		const evidence = vivixConnection().result!;
		expect(evidence.error).toBe('unexpected_response');
		expect(evidence.expiresAt - evidence.checkedAt).toBe(300000);
		expect(getStudioStore().getMeta('vivix_read_access_v1')).not.toContain(canary);
	});
});

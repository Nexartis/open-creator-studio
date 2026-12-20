// SPDX-License-Identifier: MIT
import { createCubiCubeManagerPlugin } from '@open-creator-studio/addon-cubicube-manager';
import type { PluginCubiAuthContext, PluginHttpHandler } from '@open-creator-studio/plugin-sdk';
import { describe, expect, it, vi } from 'vitest';

const plane = 'https://cubicube.com';
const domainId = 'installed_42';
const domain = { id: domainId, hasCubiCube: true, domainName: 'custom.example.test' };
const profile = {
	success: true,
	data: { creator: { local: { id: 'user-1', email: 'owner@example.test' } } }
};
const dev = {
	appId: 'app-1',
	host: 'dev.custom.example.test',
	generation: 1,
	activity: 0,
	releaseId: null,
	candidateId: null,
	reviewer: null,
	canReplace: false,
	canPublish: false,
	canBuild: false,
	blockers: [],
	services: [],
	feedback: []
};

async function fixture(controlPlaneUrl = plane, token: string | null = 'fixture', connected = false) {
	const fetchImpl = vi.fn<typeof fetch>();
	const getCubiAuth = vi.fn(
		(_origin?: string): PluginCubiAuthContext => ({
			token,
			source: 'keyring',
			hasRefreshToken: false,
			email: 'Owner@example.test'
		})
	);
	const setMeta = vi.fn();
	let read!: (id: string) => Promise<unknown>;
	let handler!: PluginHttpHandler;
	await createCubiCubeManagerPlugin({ fetchImpl }).activate({
		pluginId: 'cubicube-manager',
		getConfig: <T extends Record<string, unknown>>() => ({}) as T,
		setConfig: () => {},
		getMeta: () =>
			JSON.stringify({
				controlPlaneUrl,
				connectedControlPlane: connected,
				cubicubes: connected ? [{ domainId }] : []
			}),
		setMeta,
		getCubiAuth,
		getActiveCubiSiteUrl: () => '',
		registerStation: () => {},
		registerSkill: () => {},
		registerAction: (tool) => {
			if (tool.name !== 'cubicube_get_dev_review') return;
			expect(tool.mutates).toBe(false);
			expect(tool.authorityTier).toBe('observe');
			read = async (id) => tool.run(tool.schema.parse({ domainId: id }));
		},
		registerHttpHandler: (h) => {
			handler = h;
		}
	});
	return { read, handler, fetchImpl, getCubiAuth, setMeta };
}

describe('Account-scoped private Dev read', () => {
	it.each([plane, 'https://dev.cubicube.com'])(
		'reads an unhydrated custom app exclusively at %s',
		async (origin) => {
			const { read, handler, fetchImpl, getCubiAuth, setMeta } = await fixture(origin);
			fetchImpl
				.mockResolvedValueOnce(Response.json(profile))
				.mockResolvedValueOnce(Response.json({ success: true, domains: [domain] }))
				.mockResolvedValueOnce(Response.json({ ok: true, dev, accessUrl: 'ignored' }));
			expect(await read(domainId)).toEqual({
				ok: true,
				dev,
				setupUrl: `${origin}/workspace/${domainId}/dev/setup`
			});
			expect(getCubiAuth.mock.calls).toEqual([[origin]]);
			expect(setMeta).not.toHaveBeenCalled();
			expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
				`${origin}/api/creators/profile`,
				`${origin}/api/flow/owned-domains`,
				`${origin}/api/v1/workspace/${domainId}/dev`
			]);
			for (const [, init] of fetchImpl.mock.calls) {
				expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
				expect(init?.headers).toEqual({ accept: 'application/json', authorization: 'Bearer fixture' });
			}
			const mutation = await handler({
				method: 'POST',
				path: 'dev',
				query: {},
				headers: {},
				body: {
					domainId,
					action: 'publish',
					releaseId: null,
					candidateId: null,
					generation: 1,
					activity: 0,
					confirmed: true
				}
			});
			expect(mutation.status).toBe(404);
			expect(fetchImpl).toHaveBeenCalledTimes(3);
		}
	);

	it('rejects missing credentials and custom control-plane origins before fetching', async () => {
		for (const origin of [
			'https://tenant.cubicube.com',
			'https://cubicube.com/path',
			'https://cubicube.com:444',
			'https://custom.example.test'
		]) {
			const { read, fetchImpl, getCubiAuth } = await fixture(origin);
			expect(await read(domainId)).toMatchObject({ ok: false, error: 'dev_invalid_control_plane' });
			expect(fetchImpl).not.toHaveBeenCalled();
			expect(getCubiAuth).not.toHaveBeenCalled();
		}
		const { read, fetchImpl } = await fixture(plane, null);
		expect(await read(domainId)).toMatchObject({ ok: false, error: 'dev_sign_in_required' });
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('rechecks membership on a cached app and never falls back to cookies or unknown accounts', async () => {
		const { read, fetchImpl } = await fixture(plane, 'fixture', true);
		fetchImpl.mockResolvedValueOnce(Response.json({ error: 'private detail' }, { status: 401 }));
		expect(await read(domainId)).toEqual({ ok: false, error: 'dev_account_unverified' });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		fetchImpl.mockResolvedValueOnce(
			Response.json({
				success: true,
				data: { creator: { local: { id: 'other', email: 'changed@example.test' } } }
			})
		);
		expect(await read(domainId)).toEqual({ ok: false, error: 'cubicube_account_changed' });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		for (const domains of [
			[],
			[{ ...domain, id: 'other' }],
			[{ ...domain, hasCubiCube: false }],
			[domain, domain]
		]) {
			fetchImpl
				.mockResolvedValueOnce(Response.json(profile))
				.mockResolvedValueOnce(Response.json({ success: true, domains }));
			expect(await read(domainId)).toEqual({ ok: false, error: 'dev_app_not_in_fleet' });
		}
		expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith('/dev'))).toBe(false);
	});

	it('keeps the actual platform blocker and only derives a setup link from the trusted origin', async () => {
		const { read, fetchImpl } = await fixture();
		fetchImpl
			.mockResolvedValueOnce(Response.json(profile))
			.mockResolvedValueOnce(Response.json({ success: true, domains: [domain] }))
			.mockResolvedValueOnce(
				Response.json(
					{ error: 'DEV_PLAN_UNAVAILABLE', setupUrl: 'https://untrusted.example.test' },
					{ status: 409 }
				)
			);
		expect(await read(domainId)).toEqual({
			ok: false,
			error: 'DEV_PLAN_UNAVAILABLE',
			setupUrl: `${plane}/workspace/${domainId}/dev/setup`
		});
	});
});

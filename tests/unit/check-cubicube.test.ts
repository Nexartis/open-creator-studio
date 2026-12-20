// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	checkCubicube,
	DEFAULT_CONTROL_PLANE_URL,
	DEV_CONTROL_PLANE_URL,
	main as runCheckCubicubeCli,
	normalizeControlPlaneUrl,
	parseCheckCubicubeArgs
} from '../../scripts/check-cubicube.mjs';

const app = { domainId: 'domain-1', cubicubeId: 'app-1', domainName: 'site.example', status: 'active' };
const inventory = 'cubicube_account_inventory';
const origin = DEFAULT_CONTROL_PLANE_URL;
const email = 'operator@example.test';
const scriptPath = fileURLToPath(new URL('../../scripts/check-cubicube.mjs', import.meta.url));

function fixture(
	options: {
		error?: string;
		changed?: boolean;
		match?: boolean;
		managed?: boolean;
		held?: boolean;
		qa?: boolean;
		ocme?: boolean;
		controlPlaneUrl?: string;
		fleetControlPlaneUrl?: string;
	} = {}
) {
	const expectedOrigin = options.controlPlaneUrl ?? origin;
	const target = {
		...app,
		domainName: options.qa ? 'test.cubicube-qa.link' : app.domainName,
		status: options.held ? 'takedown' : app.status
	};
	const log: string[] = [];
	const pages: string[] = [];
	const reads: Record<string, unknown> = {
		cubicube_list_fleet: {
			controlPlaneUrl: options.fleetControlPlaneUrl ?? expectedOrigin,
			authConfigured: true,
			authEmail: email
		},
		[inventory]: null,
		cubi_code_status: {
			...target,
			domainStatus: 'active',
			mode: options.managed ? 'managed_core_cubi' : 'universal_app',
			activeRelease: options.managed
				? null
				: {
						id: 'release',
						previewId: 'preview',
						workspaceMode: 'universal_app',
						artifactSha256: 'a'.repeat(64)
					}
		},
		cubicube_get_evolvable: { ...app, blockers: ['private details'] },
		cubicube_store_summary: { feedback: [app, { cubicubeId: 'unrelated' }], submissions: [] }
	};
	const siteUrl = `https://${target.domainName}`;
	if (options.ocme) {
		reads.studio_cubi_probe = {
			origin: siteUrl,
			ready: true,
			mcpDiscovery: {},
			mcpAuthStatus: 'authenticated'
		};
		reads.studio_search_ocme_catalog = {
			succeededSites: [siteUrl],
			failedSites: [],
			items: [
				{
					title: 'private fixture',
					contentDid: 'private-work',
					creator: { did: 'private-creator' },
					fileHash: 'f'.repeat(64),
					sourceSite: { origin: siteUrl }
				}
			]
		};
		reads.studio_verify_ocme_release = {
			ok: true,
			scope: 'metadata_only',
			origin: siteUrl,
			contentDid: 'private-work',
			creatorDid: 'private-creator',
			fileHash: 'f'.repeat(64),
			checks: Object.fromEntries(
				[
					'tenantRelease',
					'publicShowcase',
					'gatewayCreator',
					'gatewayWork',
					'tenantSplits',
					'gatewaySplits',
					'provenance'
				].map((key) => [key, 'matched'])
			)
		};
	}
	const client = {
		listTools: () => ({
			tools: Object.keys(reads).map((name) => ({ name, annotations: { readOnlyHint: true } }))
		}),
		callTool: ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
			expect(Object.keys(reads)).toContain(name);
			if (name === 'studio_cubi_probe') expect(args).toEqual({ siteUrl });
			else if (name === 'studio_verify_ocme_release')
				expect(args).toEqual({ siteUrl, contentDid: 'private-work', expectedCreatorDid: 'private-creator' });
			else if (name === 'studio_search_ocme_catalog')
				expect(args).toEqual({ sites: [siteUrl], cubiSiteUrl: siteUrl, limit: 1 });
			else if (name !== 'cubicube_list_fleet') expect(args.controlPlaneUrl).toBe(expectedOrigin);
			let data = reads[name];
			if (name === inventory) {
				pages.push(`${args.source}-${args.offset}`);
				if (args.source === 'inventory' && options.error)
					return { isError: true, structuredContent: { actionName: name, ok: false, error: options.error } };
				data = {
					source: args.source,
					email: args.offset && options.changed ? 'another@example.test' : email,
					domains:
						args.offset && options.match !== false
							? [target]
							: [{ ...app, domainName: 'other.site.example' }],
					nextOffset: args.offset ? null : 50
				};
			}
			return { structuredContent: { ok: true, actionName: name, data } };
		}
	};
	const run = () =>
		checkCubicube(
			client,
			target.domainName,
			true,
			(line: string) => log.push(line),
			options.ocme,
			options.controlPlaneUrl
		);
	return { run, log, pages, reads };
}

describe('read-only CubiCube check', () => {
	it('checks only the requested catalog and excludes item data from the report', async () => {
		const { run, log } = fixture({ ocme: true });
		expect(await run()).toBe(0);
		expect(log.join(' ')).toContain('A catalog item');
		expect(log.join(' ')).not.toContain('private fixture');
	});
	it.each([
		{
			succeededSites: [],
			failedSites: ['https://site.example'],
			errors: [{ site: 'https://site.example', error: 'catalog_http_404' }]
		},
		{ succeededSites: ['https://site.example'], items: [] },
		{ succeededSites: ['https://another.example'], items: [{}] }
	])('keeps OCME incomplete when discovery alone succeeds', async (catalog) => {
		const { run, reads } = fixture({ ocme: true });
		reads.studio_search_ocme_catalog = catalog;
		expect(await run()).toBe(1);
	});
	it.each([
		{ ok: false },
		{ scope: 'unknown' },
		{ fileHash: '0'.repeat(64) },
		{ origin: 'https://other.example' },
		{ creatorDid: 'changed' },
		{ contentDid: 'changed' },
		{ checks: {} }
	])('requires a complete, matching OCME verification receipt for %o', async (patch) => {
		const { run, reads, log } = fixture({ ocme: true });
		Object.assign(reads.studio_verify_ocme_release as object, patch);
		expect(await run()).toBe(1);
		expect(log.join(' ')).not.toContain('private');
	});
	it('matches a hostname on a later page and prints only counts for that app', async () => {
		const { run, pages, log } = fixture();
		expect(await run()).toBe(0);
		expect(pages).toEqual(['inventory-0', 'inventory-50']);
		expect(log.join('\n')).toContain('Feedback 1 · Submissions 0');
		expect(log.join('\n')).not.toMatch(/@|private|other\.site|unrelated|domain-1/);
	});
	it('uses legacy discovery only after an inventory 404 and reports incomplete verification', async () => {
		const { run, pages } = fixture({ error: 'cubicube_404_unavailable' });
		expect(await run()).toBe(1);
		expect(pages).toEqual(['inventory-0', 'creator_profile-0', 'creator_profile-50']);
	});
	it.each(['cubicube_401_unavailable', 'studio_daemon_http_404', 'private error cubicube_404_detail'])(
		'does not fall back or expose errors for %s',
		async (error) => {
			const { run, pages, log } = fixture({ error });
			await expect(run()).rejects.toThrow();
			expect(log.join('\n')).not.toContain(error);
			expect(pages).toEqual(['inventory-0']);
		}
	);
	it.each([{ changed: true }, { match: false }, { managed: true }, { held: true }, { qa: true }])(
		'blocks an incomplete check for %o',
		async (options) => {
			expect(await fixture(options).run()).toBe(1);
		}
	);
	it('requires read-only tool discovery before account reads', async () => {
		const { run, reads, pages } = fixture();
		delete reads.cubi_code_status;
		expect(await run()).toBe(1);
		expect(pages).toEqual([]);
	});

	it('targets dev.cubicube.com when explicitly requested and enforces matching Studio session origin', async () => {
		const okRun = fixture({ controlPlaneUrl: DEV_CONTROL_PLANE_URL });
		expect(await okRun.run()).toBe(0);
		expect(okRun.pages).toEqual(['inventory-0', 'inventory-50']);

		const mismatch = fixture({
			controlPlaneUrl: DEV_CONTROL_PLANE_URL,
			fleetControlPlaneUrl: DEFAULT_CONTROL_PLANE_URL
		});
		expect(await mismatch.run()).toBe(1);
		expect(mismatch.log.join('\n')).toContain('dev.cubicube.com');
		expect(mismatch.pages).toEqual([]);
	});

	it('fails closed with exit code 2 when checkCubicube receives a non-allowlisted controlPlaneUrl', async () => {
		let listed = false;
		const log: string[] = [];
		const client = {
			listTools: () => {
				listed = true;
				return { tools: [] };
			},
			callTool: () => {
				throw new Error('should not be called');
			}
		};
		expect(
			await checkCubicube(
				client,
				app.domainName,
				false,
				(line: string) => log.push(line),
				false,
				'https://evil.example'
			)
		).toBe(2);
		expect(listed).toBe(false);
		expect(log.join('\n')).toContain('https://cubicube.com');
		expect(log.join('\n')).toContain('https://dev.cubicube.com');
	});

	it('parses --dev and allowlisted --control-plane flags strictly', () => {
		expect(parseCheckCubicubeArgs(['Site.Example'])).toEqual({
			host: 'site.example',
			withSummary: false,
			withOcme: false,
			controlPlaneUrl: DEFAULT_CONTROL_PLANE_URL
		});
		expect(parseCheckCubicubeArgs(['site.example', '--dev', '--summary', '--ocme'])).toEqual({
			host: 'site.example',
			withSummary: true,
			withOcme: true,
			controlPlaneUrl: DEV_CONTROL_PLANE_URL
		});
		expect(parseCheckCubicubeArgs(['site.example', '--control-plane', 'https://dev.cubicube.com/'])).toEqual({
			host: 'site.example',
			withSummary: false,
			withOcme: false,
			controlPlaneUrl: DEV_CONTROL_PLANE_URL
		});
		expect(parseCheckCubicubeArgs(['--control-plane=HTTPS://CUBICUBE.COM', 'site.example'])).toEqual({
			host: 'site.example',
			withSummary: false,
			withOcme: false,
			controlPlaneUrl: DEFAULT_CONTROL_PLANE_URL
		});
	});

	it.each([
		'http://cubicube.com',
		'http://dev.cubicube.com',
		'https://staging.cubicube.com',
		'https://cubicube.com.evil.example',
		'https://dev.cubicubes.ai',
		'https://cubicube.com/api',
		'https://cubicube.com:443',
		'https://cubicube.com:8443',
		'https://cubicube.com?next=1',
		'https://cubicube.com#frag',
		'https://user@cubicube.com',
		'https://127.0.0.1',
		' https://cubicube.com ',
		''
	])('rejects disallowed control-plane origin %j', (disallowed) => {
		expect(normalizeControlPlaneUrl(disallowed)).toBeNull();
		expect(parseCheckCubicubeArgs(['site.example', '--control-plane', disallowed])).toBeNull();
		expect(parseCheckCubicubeArgs(['site.example', `--control-plane=${disallowed}`])).toBeNull();
	});

	it.each([
		['site.example', '--dev', '--control-plane', DEFAULT_CONTROL_PLANE_URL],
		['site.example', '--dev', '--dev'],
		['site.example', '--control-plane'],
		['site.example', '--control-plane', DEFAULT_CONTROL_PLANE_URL, '--control-plane', DEV_CONTROL_PLANE_URL],
		['site.example', '--control-plane', 'https://evil.example'],
		['site.example', '--unknown'],
		['--dev'],
		['site.example', 'other.example']
	])('fails closed with exit code 2 for invalid CLI args %j', async (...argv) => {
		const errors: string[] = [];
		expect(await runCheckCubicubeCli(argv, (line: string) => errors.push(line))).toBe(2);
		expect(errors.join('\n')).toContain('--control-plane');
	});

	it('exits with code 2 from the CLI process on disallowed --control-plane origins', () => {
		const res = spawnSync(
			process.execPath,
			[scriptPath, 'site.example', '--control-plane', 'https://evil.example'],
			{ encoding: 'utf8' }
		);
		expect(res.status).toBe(2);
		expect(res.stderr).toContain('--control-plane');
	});
});

#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_CONTROL_PLANE_URL = 'https://cubicube.com';
export const DEV_CONTROL_PLANE_URL = 'https://dev.cubicube.com';
const ALLOWED_CONTROL_PLANES = new Set([DEFAULT_CONTROL_PLANE_URL, DEV_CONTROL_PLANE_URL]);
const inventory = 'cubicube_account_inventory';
const listing = 'cubicube_get_evolvable';
const summary = 'cubicube_store_summary';
const update = 'Update Studio, enable CubiCube Manager and restart Studio.';
const usage =
	'Run node scripts/check-cubicube.mjs mysite.example [--summary] [--ocme] [--dev | --control-plane https://cubicube.com|https://dev.cubicube.com]';
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const id = /^[a-zA-Z0-9_-]{1,199}$/;

export function normalizeControlPlaneUrl(raw) {
	if (typeof raw !== 'string' || !raw || /\s/.test(raw)) return null;
	let parsed;
	try {
		parsed = new URL(raw);
	} catch {
		return null;
	}
	const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
	if (
		parsed.protocol !== 'https:' ||
		parsed.username ||
		parsed.password ||
		parsed.port ||
		parsed.pathname !== '/' ||
		parsed.search ||
		parsed.hash ||
		!ALLOWED_CONTROL_PLANES.has(parsed.origin) ||
		trimmed.toLowerCase() !== parsed.origin
	) {
		return null;
	}
	return parsed.origin;
}

export function parseCheckCubicubeArgs(argv) {
	let host = null;
	let withSummary = false;
	let withOcme = false;
	let controlPlaneUrl = null;
	let usedDevFlag = false;
	let usedControlPlaneFlag = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--summary') {
			if (withSummary) return null;
			withSummary = true;
		} else if (arg === '--ocme') {
			if (withOcme) return null;
			withOcme = true;
		} else if (arg === '--dev') {
			if (usedDevFlag || usedControlPlaneFlag) return null;
			usedDevFlag = true;
			controlPlaneUrl = DEV_CONTROL_PLANE_URL;
		} else if (arg === '--control-plane' || arg.startsWith('--control-plane=')) {
			if (usedControlPlaneFlag || usedDevFlag) return null;
			usedControlPlaneFlag = true;
			const rawUrl = arg === '--control-plane' ? argv[++i] : arg.slice('--control-plane='.length);
			const normalized = normalizeControlPlaneUrl(rawUrl);
			if (!normalized) return null;
			controlPlaneUrl = normalized;
		} else if (arg.startsWith('-')) {
			return null;
		} else {
			if (host !== null) return null;
			host = arg.toLowerCase();
		}
	}

	if (!host || host.length > 253 || !hostname.test(host)) return null;
	return {
		host,
		withSummary,
		withOcme,
		controlPlaneUrl: controlPlaneUrl ?? DEFAULT_CONTROL_PLANE_URL
	};
}

export async function checkCubicube(
	client,
	host,
	withSummary,
	log = console.log,
	withOcme = false,
	rawControlPlaneUrl = DEFAULT_CONTROL_PLANE_URL
) {
	const controlPlaneUrl = normalizeControlPlaneUrl(rawControlPlaneUrl);
	if (!controlPlaneUrl) {
		log(`Control plane must be ${DEFAULT_CONTROL_PLANE_URL} or ${DEV_CONTROL_PLANE_URL}.`);
		return 2;
	}
	const controlPlaneHost = new URL(controlPlaneUrl).host;
	const signIn = `Sign in to ${controlPlaneHost} in Studio and check the selected Operator account.`;
	const tools = new Map();
	let cursor;
	const cursors = new Set();
	do {
		if (cursors.has(cursor)) throw new Error();
		cursors.add(cursor);
		const page = await client.listTools({ cursor });
		for (const tool of page.tools) tools.set(tool.name, tool.annotations?.readOnlyHint);
		cursor = page.nextCursor;
	} while (cursor);
	const fail = (message) => {
		log(message);
		return 1;
	};
	const required = ['cubicube_list_fleet', inventory, 'cubi_code_status'];
	if (withSummary) required.push(summary);
	if (withOcme)
		required.push('studio_cubi_probe', 'studio_search_ocme_catalog', 'studio_verify_ocme_release');
	for (const name of required) {
		if (tools.get(name) !== true) return fail(`Missing read-only action ${name}. ${update}`);
	}

	// Keep remote data, errors and MCP receipts out of terminal output.
	async function read(name, args = {}) {
		const result = await client.callTool({ name, arguments: args });
		const response = result.structuredContent ?? JSON.parse(result.content[0].text);
		if (response.actionName !== name) throw new Error();
		if (response.ok === true && !result.isError) return response.data;
		const code = response.error;
		if (response.ok === false && result.isError && /^cubicube_404_[\w-]+$/.test(code)) {
			if (name === listing || (name === inventory && args.source === 'inventory' && args.offset === 0))
				return null;
		}
		if (code === 'cubicube_403_REQUIRED_AGREEMENTS_PENDING')
			log('Review the required agreements in CubiCube.');
		else if (response.blockedBy === 'human_wheel') log('Resume agent control in Studio when ready.');
		else log(`Could not read ${name}. ${signIn}`);
		throw new Error();
	}

	const fleet = await read('cubicube_list_fleet');
	if (fleet.controlPlaneUrl !== controlPlaneUrl || !fleet.authConfigured || !fleet.authEmail)
		return fail(signIn);
	let source = 'inventory';
	let offset = 0;
	let app;
	let incomplete = false;
	for (;;) {
		const page = await read(inventory, { controlPlaneUrl, source, offset });
		if (page === null) {
			source = 'creator_profile';
			incomplete = true;
			log(
				'Older CubiCube server. Using creator profile for discovery only. Recheck after the inventory rollout.'
			);
			continue;
		}
		if (page.source !== source || page.email?.toLowerCase() !== fleet.authEmail.toLowerCase())
			return fail(signIn);
		for (const row of page.domains) {
			if (row.domainName?.toLowerCase() !== host) continue;
			if (app) return fail('Multiple apps match this hostname. Ask CubiCube support to verify ownership.');
			app = row;
		}
		if (page.nextOffset === null) break;
		if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset || page.nextOffset > 999999999)
			return fail('Inventory pagination failed. Retry after Studio reconnects.');
		offset = page.nextOffset;
	}
	if (!id.test(app?.domainId ?? '') || !id.test(app?.cubicubeId ?? ''))
		return fail('No owned app matched. Check the full hostname and sign in as its owner.');
	log('Studio account and exact app hostname match.');
	if (/(^|\.)cubicube-qa\.link$/.test(host))
		return fail('This is a QA site. Select the production hostname.');
	if (app.status === 'takedown')
		return fail('This app has a takedown hold. Contact CubiCube support before continuing.');
	const target = { controlPlaneUrl, domainId: app.domainId };
	const status = await read('cubi_code_status', target);
	if (status.domainId !== app.domainId || status.domainName?.toLowerCase() !== host) return fail(signIn);
	if (status.domainStatus !== 'active' || (source === 'inventory' && app.status !== 'active'))
		return fail('The domain is inactive. Check provisioning and any QA or takedown hold before continuing.');

	const { mode, activeRelease, lineage } = status;
	if (
		activeRelease &&
		(activeRelease.workspaceMode !== mode ||
			!activeRelease.previewId ||
			!/^[a-f0-9]{64}$/i.test(activeRelease.artifactSha256) ||
			(mode === 'managed_core_cubi' &&
				(activeRelease.gitCommitSha || activeRelease.baseCommitSha) !== lineage?.baseCommitSha))
	) {
		incomplete = true;
		log(
			'Release metadata does not match the workspace. Verify the latest Pegasus deployment before pulling.'
		);
	} else if (mode === 'universal_app' && !activeRelease) {
		incomplete = true;
		log(
			status.latestPromotedPreviewId
				? 'No active release. Use promoted_preview only for historical recovery in a new directory.'
				: 'No verified release. Ask CubiCube support to check promotion history and source recovery.'
		);
	} else if (
		mode === 'managed_core_cubi' &&
		(!lineage?.ready || !/^[a-f0-9]{40}$/i.test(lineage.baseCommitSha))
	) {
		incomplete = true;
		log('Complete a managed Pegasus deployment with a recorded Git commit before pulling.');
	} else if (mode === 'managed_core_cubi' || mode === 'universal_app') {
		log(`Active ${mode} domain. Use cubi_code_pull with active_release in a new directory to verify source.`);
	} else return fail(`Unknown workspace mode. ${update}`);

	if (tools.get(listing) === true) {
		const view = await read(listing, target);
		if (view === null) {
			incomplete = true;
			log('Starter inspection unavailable. Check the server rollout and app ownership.');
		} else if (view.domainId !== app.domainId || view.cubicubeId !== app.cubicubeId) return fail(signIn);
		else if (view.deployedTemplate !== 'core-cubi-creator-v2')
			log(
				'Starter needs a confirmed Creator v2 deployment. Check the installed template before porting changes.'
			);
		else if (!view.hasCreatorDid || !view.requiredCubesActive)
			log('Check the OCME creator DID and activate Database, Sentinel and CubiSync before submission.');
		else if (view.blockers.length || !view.commitSha)
			log('Review Git writeback, workspace assets and moderation status with cubicube_get_evolvable.');
		else log('Creator v2 starter preflight passed. Verify the live site and OCME before submission.');
	} else log(`Starter checks unavailable. ${update}`);

	if (withOcme) {
		const siteUrl = `https://${host}`;
		const [probe, catalog] = await Promise.all([
			read('studio_cubi_probe', { siteUrl }),
			read('studio_search_ocme_catalog', { sites: [siteUrl], cubiSiteUrl: siteUrl, limit: 1 })
		]);
		if (probe?.origin !== siteUrl || !probe.ready || !probe.mcpDiscovery) {
			incomplete = true;
			log('Health or MCP discovery could not be confirmed on this hostname.');
		} else if (probe.mcpAuthStatus !== 'authenticated') {
			incomplete = true;
			log(
				'MCP discovery responded. Pair the intended Creator site in Studio to verify authenticated access.'
			);
		} else log('Health, MCP discovery and authenticated tool discovery responded.');
		if (!catalog?.succeededSites?.includes(siteUrl) || catalog.failedSites?.includes(siteUrl)) {
			incomplete = true;
			const error = catalog?.errors?.find((entry) => entry.site === siteUrl)?.error;
			log(
				error === 'catalog_http_404'
					? 'OCME catalog returned HTTP 404. Verify the managed Creator deployment and catalog route.'
					: 'OCME catalog unavailable. Check the site and its public catalog response.'
			);
		} else if (!catalog.items?.length) {
			incomplete = true;
			log('The catalog responded without a usable sample. Verify a public work and its credits separately.');
		} else if (
			probe?.origin === siteUrl &&
			probe.ready &&
			probe.mcpDiscovery &&
			probe.mcpAuthStatus === 'authenticated'
		) {
			const item = catalog.items[0];
			const contentDid = item?.contentDid;
			const expectedCreatorDid = item?.creator?.did;
			if (
				item?.sourceSite?.origin !== siteUrl ||
				typeof contentDid !== 'string' ||
				!contentDid ||
				typeof expectedCreatorDid !== 'string' ||
				!expectedCreatorDid ||
				!/^[a-f0-9]{64}$/i.test(item?.fileHash ?? '')
			) {
				incomplete = true;
				log('The sample lacks a site, work, creator or file identity. Review the public catalog metadata.');
			} else {
				const proof = await read('studio_verify_ocme_release', { siteUrl, contentDid, expectedCreatorDid });
				const keys = [
					'tenantRelease',
					'publicShowcase',
					'gatewayCreator',
					'gatewayWork',
					'tenantSplits',
					'gatewaySplits',
					'provenance'
				];
				if (
					proof?.ok !== true ||
					proof.scope !== 'metadata_only' ||
					proof.origin !== siteUrl ||
					proof.creatorDid !== expectedCreatorDid ||
					proof.contentDid !== contentDid ||
					proof.fileHash !== item.fileHash.toLowerCase() ||
					keys.some((key) => proof.checks?.[key] !== 'matched')
				) {
					incomplete = true;
					log(
						'Could not confirm the same public work, owner, stored splits and provenance through the OCME gateway and Creator site.'
					);
				} else
					log(
						'A catalog item matched the public showcase, owner, Registry work, stored credits and provenance metadata. Media and usage rights require separate checks.'
					);
			}
		}
	}

	if (withSummary) {
		const data = await read(summary, { controlPlaneUrl });
		const count = (rows) => rows.filter((row) => row.cubicubeId === app.cubicubeId).length;
		log(`Recent app records · Feedback ${count(data.feedback)} · Submissions ${count(data.submissions)}`);
		if (data.possiblyTruncated) log('Recent results may be incomplete. Check the listing inbox.');
	}
	return Number(incomplete);
}

export async function main(argv, errorLog = console.error) {
	const parsed = parseCheckCubicubeArgs(argv);
	if (!parsed) {
		errorLog(usage);
		return 2;
	}
	const [{ Client }, { StdioClientTransport }] = await Promise.all([
		import('@modelcontextprotocol/sdk/client/index.js'),
		import('@modelcontextprotocol/sdk/client/stdio.js')
	]);
	const client = new Client({ name: 'studio-cubicube-check', version: '1.0.0' });
	try {
		await client.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: ['scripts/run-mcp.mjs'],
				cwd: fileURLToPath(new URL('../', import.meta.url)),
				stderr: 'ignore'
			})
		);
		return await checkCubicube(
			client,
			parsed.host,
			parsed.withSummary,
			console.log,
			parsed.withOcme,
			parsed.controlPlaneUrl
		);
	} finally {
		await client.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.exitCode = await main(process.argv.slice(2)).catch(() => {
		console.error('Check Studio MCP connectivity and installed dependencies, then retry.');
		return 1;
	});
}

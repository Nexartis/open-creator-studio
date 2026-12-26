// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
	isTrustedCubiTokenOrigin,
	listTrustedPairedCubiOrigins,
	normalizeCubiOrigin,
	registerTrustedCubiOrigin,
	resolveCubiBearerToken,
	resolveCubiPlane
} from '$lib/server/creator-cubi-client';
import { cubiCodeStatus, DEFAULT_CUBICUBE_CONTROL_PLANE } from '$lib/server/cubicube-workspace-client';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';

const plane = DEFAULT_CUBICUBE_CONTROL_PLANE;
const maxBytes = 1024 * 1024;
const dns = { resolveDns: true, allowOfflineDnsFailure: false };
const hostname = z
	.string()
	.max(253)
	.regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
	.refine((value) => !value.includes('--preview.'));

export const creatorHomepageSchema = z.strictObject({
	controlPlaneUrl: z.literal(plane).optional(),
	domainId: z
		.string()
		.min(1)
		.max(128)
		.regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/)
		.refine((id) => !id.includes('..')),
	expectedHostname: hostname,
	expectedLiterals: z.array(z.string().min(1).max(160).regex(/\S/)).min(1).max(6)
});

type HomepageRequest = z.infer<typeof creatorHomepageSchema>;

// Bound decompressed bytes even when there's no Content-Length or it understates the body.
export async function boundedBody(response: Response, url: URL, contentType: string, signal: AbortSignal) {
	const reader = response.body?.getReader();
	if (!reader) throw new Error('missing_body');
	let complete = false;
	try {
		const length = response.headers.get('content-length');
		if (
			response.status !== 200 ||
			response.redirected ||
			(response.url && response.url !== url.href) ||
			response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== contentType ||
			(length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))
		)
			throw new Error('invalid_response');
		const body = Buffer.alloc(maxBytes);
		let bytes = 0;
		while (true) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			if (value.byteLength > maxBytes - bytes) throw new Error('response_too_large');
			body.set(value, bytes);
			bytes += value.byteLength;
		}
		if (!bytes) throw new Error('empty_body');
		complete = true;
		return body.subarray(0, bytes);
	} finally {
		if (!complete) void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

// The owner record confirms the template and commit of the completed deployment.
// Both authenticated reads stay on the production control plane.
export async function verifiedOrigin(
	args: Pick<HomepageRequest, 'domainId' | 'expectedHostname'>,
	signal: AbortSignal,
	pin?: { expectedCommitSha: string; artifactSha256: string } | ForkProof
) {
	const token = resolveCubiBearerToken(plane).token;
	if (!token) return null;
	const { domainId } = args;
	const ownerUrl = await assertSafeOutboundUrl(
		`${plane}/api/v1/workspace/${encodeURIComponent(domainId)}/evolvable`,
		dns
	);
	signal.throwIfAborted();
	const [state, owner] = await Promise.all([
		cubiCodeStatus({ controlPlaneUrl: plane, domainId, agentToken: token, signal }),
		fetch(ownerUrl.href, {
			headers: { authorization: `Bearer ${token}` },
			credentials: 'omit',
			redirect: 'error',
			signal
		}).then(async (res) =>
			JSON.parse((await boundedBody(res, ownerUrl, 'application/json', signal)).toString())
		)
	]);
	const lineage = state.lineage;
	if (
		state.domainId !== domainId ||
		state.domainName !== args.expectedHostname ||
		state.domainStatus !== 'active' ||
		state.mode !== 'managed_core_cubi' ||
		lineage?.ready !== true ||
		lineage.templateRepoOwner !== 'Nexartis' ||
		lineage.templateRepoName !== 'core-cubi-creator-v2' ||
		lineage.coreCubiId !== 'cc-ocme-creator-v2' ||
		typeof lineage.cubicubeId !== 'string' ||
		!lineage.cubicubeId ||
		typeof lineage.baseCommitSha !== 'string' ||
		!/^[a-f0-9]{40}$/.test(lineage.baseCommitSha) ||
		owner?.ok !== true ||
		owner.domainId !== domainId ||
		owner.cubicubeId !== lineage.cubicubeId ||
		owner.coreCubiId !== lineage.coreCubiId ||
		owner.deployedTemplate !== lineage.templateRepoName ||
		typeof owner.deploymentId !== 'string' ||
		!owner.deploymentId ||
		owner.commitSha !== lineage.baseCommitSha
	)
		return null;
	if (pin && 'parentCommitSha' in pin) {
		// A completed first fork has no workspace promotion or preview artifact.
		// It needs its own proof of the live job, lineage and original app.
		if (
			state.activeRelease !== null ||
			state.rollbackTarget !== null ||
			state.latestPreview !== null ||
			state.latestPromotedPreviewId !== null ||
			!Array.isArray(state.recentPreviews) ||
			state.recentPreviews.length ||
			!Array.isArray(state.recentReleases) ||
			state.recentReleases.length ||
			state.workerUrl !== pin.siteUrl ||
			lineage.templateRepoRef !== pin.parentCommitSha ||
			typeof lineage.branchName !== 'string' ||
			!lineage.branchName ||
			owner.cubicubeId !== pin.cubicubeId ||
			owner.deploymentId !== pin.deploymentId ||
			owner.commitSha !== pin.expectedCommitSha ||
			owner.artifactSha256 !== null ||
			owner.hasCreatorDid !== true ||
			owner.requiredCubesActive !== true ||
			!(await verifyForkJob(pin, lineage.branchName, token, signal))
		)
			return null;
	} else if (pin) {
		const release = state.activeRelease;
		if (
			release?.status !== 'active' ||
			!release.id ||
			release.deploymentId !== owner.deploymentId ||
			release.gitCommitSha !== pin.expectedCommitSha ||
			release.artifactSha256 !== pin.artifactSha256 ||
			owner.artifactSha256 !== pin.artifactSha256 ||
			owner.commitSha !== pin.expectedCommitSha ||
			owner.hasCreatorDid !== true ||
			owner.requiredCubesActive !== true
		)
			return null;
	}
	return normalizeCubiOrigin(`https://${state.domainName}`);
}

export async function verifyCreatorHomepage(input: HomepageRequest, caller?: AbortSignal) {
	const deadline = AbortSignal.timeout(12_000);
	const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
	let deploymentVerified = false;
	try {
		signal.throwIfAborted();
		const args = creatorHomepageSchema.parse(input);
		const origin = await verifiedOrigin(args, signal);
		if (!origin || origin !== `https://${args.expectedHostname}`) return { ok: false, deploymentVerified };
		deploymentVerified = true;

		// As in the anonymous Studio probe, do not pair the site or send its operator's credentials.
		const url = await assertSafeOutboundUrl(`${origin}/`, dns);
		signal.throwIfAborted();
		const response = await fetch(url.href, {
			credentials: 'omit',
			redirect: 'error',
			cache: 'no-store',
			headers: { accept: 'text/html' },
			signal
		});
		const bytes = await boundedBody(response, url, 'text/html', signal);
		signal.throwIfAborted();
		const matches = args.expectedLiterals.map((literal) => bytes.includes(literal, 0, 'utf8'));
		return {
			ok: matches.every(Boolean),
			deploymentVerified,
			matches,
			byteCount: bytes.length,
			htmlSha256: createHash('sha256').update(bytes).digest('hex')
		};
	} catch {
		return { ok: false, deploymentVerified, cancelled: signal.aborted };
	}
}

export const pairCreatorSchema = z.strictObject({
	siteUrl: z
		.string()
		.max(261)
		.refine((value) => value.startsWith('https://') && hostname.safeParse(value.slice(8)).success),
	permission: z.literal('Remember this origin for future authenticated Studio requests'),
	controlPlaneUrl: z.literal(plane),
	domainId: creatorHomepageSchema.shape.domainId,
	expectedCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
	artifactSha256: z.string().regex(/^[a-f0-9]{64}$/)
});

export const pairOwnedSiteSchema = z.strictObject({
	siteUrl: z
		.string()
		.max(261)
		.refine((value) => value.startsWith('https://') && hostname.safeParse(value.slice(8)).success),
	permission: z.literal('Remember this origin for future authenticated Studio requests'),
	controlPlaneUrl: z.enum([plane, 'https://dev.cubicube.com']).default(plane),
	domainId: creatorHomepageSchema.shape.domainId
});

export async function pairOwnedSite(
	input: z.input<typeof pairOwnedSiteSchema>,
	caller?: AbortSignal
): Promise<{
	ok: boolean;
	origin?: string;
	domainId?: string;
	domainName?: string;
	mode?: string | null;
	templateName?: string | null;
	coreCubiId?: string | null;
	trusted?: boolean;
	paired?: boolean;
	code?: string;
}> {
	const deadline = AbortSignal.timeout(12_000);
	const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
	try {
		signal.throwIfAborted();
		const args = pairOwnedSiteSchema.parse(input);
		const cpUrl = args.controlPlaneUrl;
		const origin = normalizeCubiOrigin(args.siteUrl);
		if (origin !== args.siteUrl) return { ok: false, code: 'ownership_mismatch' };
		if (resolveCubiPlane(origin) !== resolveCubiPlane(cpUrl)) {
			return { ok: false, code: 'plane_mismatch' };
		}
		const account = resolveCubiBearerToken(cpUrl).token;
		if (!account) return { ok: false, code: 'authentication_required' };

		const state = await cubiCodeStatus({
			controlPlaneUrl: cpUrl,
			domainId: args.domainId,
			agentToken: account,
			signal
		});
		const expectedHostname = args.siteUrl.slice(8);
		const stateDomain = typeof state.domainName === 'string' ? state.domainName.trim().toLowerCase() : '';
		let stateWorkerOrigin: string | null = null;
		if (typeof state.workerUrl === 'string' && state.workerUrl.startsWith('https://')) {
			try {
				stateWorkerOrigin = normalizeCubiOrigin(state.workerUrl);
			} catch {
				stateWorkerOrigin = null;
			}
		}
		const hostnameMatches =
			stateDomain === expectedHostname ||
			(cpUrl === 'https://dev.cubicube.com' &&
				stateWorkerOrigin === args.siteUrl &&
				expectedHostname.endsWith('.cubicubes.ai'));
		const modeValid =
			state.mode === undefined ||
			state.mode === 'managed_core_cubi' ||
			state.mode === 'universal_app';
		if (
			state.domainId !== args.domainId ||
			state.domainStatus !== 'active' ||
			!hostnameMatches ||
			!modeValid
		) {
			return { ok: false, code: 'ownership_mismatch' };
		}

		await assertSafeOutboundUrl(origin, dns);
		signal.throwIfAborted();
		if (account !== resolveCubiBearerToken(cpUrl).token) {
			return { ok: false, code: 'operator_changed' };
		}

		const saved = listTrustedPairedCubiOrigins();
		const paired = saved.includes(origin);
		if (!paired) {
			if (saved.length >= 32) return { ok: false, code: 'paired_sites_full' };
			registerTrustedCubiOrigin(origin);
		}
		if (!listTrustedPairedCubiOrigins().includes(origin) || !isTrustedCubiTokenOrigin(origin)) {
			return { ok: false, code: 'trust_not_saved' };
		}
		const lineage =
			state.lineage && typeof state.lineage === 'object'
				? (state.lineage as Record<string, unknown>)
				: null;
		return {
			ok: true,
			origin,
			domainId: args.domainId,
			domainName: stateDomain || expectedHostname,
			mode: typeof state.mode === 'string' ? state.mode : null,
			templateName: typeof lineage?.templateRepoName === 'string' ? lineage.templateRepoName : null,
			coreCubiId: typeof lineage?.coreCubiId === 'string' ? lineage.coreCubiId : null,
			trusted: true,
			paired: true
		};
	} catch {
		return { ok: false, code: signal.aborted ? 'cancelled' : 'pairing_checks_failed' };
	}
}

export const creatorForkSchema = pairCreatorSchema
	.omit({ artifactSha256: true })
	.extend({
		cubicubeId: z.string().regex(/^cubicube-[a-zA-Z0-9_-]{1,128}$/),
		parentListingId: z.string().regex(/^cubicube-[a-zA-Z0-9_-]{1,128}$/),
		parentCommitSha: pairCreatorSchema.shape.expectedCommitSha,
		deploymentId: z
			.string()
			.regex(/^deploy-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
	})
	.refine((a) => a.cubicubeId !== a.parentListingId);
type ForkProof = z.infer<typeof creatorForkSchema>;

async function verifyForkJob(pin: ForkProof, branch: string, token: string, signal: AbortSignal) {
	const hostname = pin.siteUrl.slice(8);
	async function get(path: string) {
		const url = await assertSafeOutboundUrl(plane + path, dns);
		signal.throwIfAborted();
		const response = await fetch(url.href, {
			headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
			credentials: 'omit',
			redirect: 'error',
			cache: 'no-store',
			signal
		});
		return JSON.parse((await boundedBody(response, url, 'application/json', signal)).toString());
	}
	const [parent, job] = await Promise.all([
		get(`/api/cubicubes/${pin.cubicubeId}/forkable`),
		get(`/api/deployments/${pin.deploymentId}/status?phases=false&logs=false&artifacts=false`)
	]);
	const base = parent?.base;
	if (
		parent?.success !== true ||
		base?.id !== pin.cubicubeId ||
		base.domain !== hostname ||
		base.branchName !== branch ||
		base.repoUrl !== 'Nexartis/core-cubi-creator-v2' ||
		base.workerUrl !== pin.siteUrl ||
		base.parentCubicubeId !== pin.parentListingId ||
		job?.deployment_id !== pin.deploymentId ||
		job.status !== 'completed' ||
		job.deployment_status !== 'completed' ||
		job.domain !== hostname ||
		job.worker_url !== pin.siteUrl ||
		job.branch_name !== branch ||
		job.error_message
	)
		return false;
	for (let offset = 0; offset < 1000; offset += 100) {
		const owned = await get(`/api/voice/cubicubes?limit=100&offset=${offset}`);
		if (owned?.success !== true || !Array.isArray(owned.cubicubes) || owned.cubicubes.length > 100)
			return false;
		const app = owned.cubicubes.find((row: { id?: string }) => row?.id === pin.cubicubeId);
		if (app)
			return (
				app.domainId === pin.domainId &&
				app.domainName === hostname &&
				app.deploymentCount === 1 &&
				app.lastDeployment?.id === pin.deploymentId &&
				app.lastDeployment?.status === 'completed'
			);
		if (owned.cubicubes.length < 100) return false;
	}
	return false;
}

// Keep discovery anonymous even if a different client pairs the site concurrently.
async function anonymousMetadata(
	origin: string,
	path: '/api/health' | '/.well-known/mcp.json',
	signal: AbortSignal
) {
	const url = await assertSafeOutboundUrl(origin + path, dns);
	signal.throwIfAborted();
	const response = await fetch(url.href, {
		credentials: 'omit',
		cache: 'no-store',
		redirect: 'error',
		signal,
		headers: { accept: 'application/json' }
	});
	return JSON.parse((await boundedBody(response, url, 'application/json', signal)).toString());
}

export async function pairOwnedCreatorSite(input: z.infer<typeof pairCreatorSchema>, caller?: AbortSignal) {
	return checkAndPair(input, 'release', caller);
}

export async function checkOwnedCreatorFork(input: ForkProof, caller?: AbortSignal) {
	return checkAndPair(input, 'checkFork', caller);
}

export async function pairOwnedCreatorFork(input: ForkProof, caller?: AbortSignal) {
	return checkAndPair(input, 'pairFork', caller);
}

async function checkAndPair(
	input: unknown,
	mode: 'release' | 'checkFork' | 'pairFork',
	caller?: AbortSignal
) {
	const deadline = AbortSignal.timeout(12_000);
	const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
	try {
		signal.throwIfAborted();
		const args = mode === 'release' ? pairCreatorSchema.parse(input) : creatorForkSchema.parse(input);
		const account = resolveCubiBearerToken(plane).token;
		const origin = await verifiedOrigin(
			{ domainId: args.domainId, expectedHostname: args.siteUrl.slice(8) },
			signal,
			args
		);
		if (!origin || origin !== args.siteUrl) return { ok: false, code: 'release_mismatch' };
		const [health, discovery] = await Promise.all([
			anonymousMetadata(origin, '/api/health', signal),
			anonymousMetadata(origin, '/.well-known/mcp.json', signal)
		]);
		if (
			health?.status !== 'healthy' ||
			health.ok === false ||
			health.readiness?.siteOwnerConfigured !== true ||
			health.readiness.sentinelConfigured !== true ||
			typeof discovery?.protocolVersion !== 'string' ||
			!discovery.protocolVersion.trim()
		)
			return { ok: false, code: 'site_not_ready' };
		signal.throwIfAborted();
		if (!account || account !== resolveCubiBearerToken(plane).token)
			return { ok: false, code: 'operator_changed' };
		if (
			mode !== 'release' &&
			(health.environment !== 'production' ||
				discovery?.serverName !== 'core-cubi-creator-v2-mcp' ||
				discovery.endpoint !== origin + '/api/mcp')
		)
			return { ok: false, code: 'discovery_mismatch' };
		// Configured or default origins can be trusted without a saved operator pairing.
		const saved = listTrustedPairedCubiOrigins();
		const paired = saved.includes(origin);
		if (mode === 'checkFork')
			return { ok: true, origin, eligible: true, trusted: isTrustedCubiTokenOrigin(origin), paired };
		if (!paired) {
			if (saved.length >= 32) return { ok: false, code: 'paired_sites_full' };
			registerTrustedCubiOrigin(origin);
		}
		if (!listTrustedPairedCubiOrigins().includes(origin) || !isTrustedCubiTokenOrigin(origin))
			return { ok: false, code: 'trust_not_saved' };
		return { ok: true, origin, trusted: true, paired: true };
	} catch {
		return { ok: false, code: signal.aborted ? 'cancelled' : 'pairing_checks_failed' };
	}
}

export const reservedSubdomainSchema = z.strictObject({
	domainName: hostname.refine((value) => !value.endsWith('.cubicube.com') && !value.startsWith('www.')),
	permission: z.literal('Refresh DNS and certificate validation and activate this unused hostname if ready'),
	controlPlaneUrl: z.literal(plane),
	domainId: creatorHomepageSchema.shape.domainId
});

// Only the platform can validate or activate a custom hostname. Recheck the
// authenticated child inventory immediately before the single refresh.
export async function verifyReservedSubdomain(
	input: z.infer<typeof reservedSubdomainSchema>,
	caller?: AbortSignal
) {
	const deadline = AbortSignal.timeout(27_000);
	const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
	let dispatched = false;
	try {
		signal.throwIfAborted();
		const { domainId, domainName } = reservedSubdomainSchema.parse(input);
		const token = resolveCubiBearerToken(plane).token;
		if (!token) return { ok: false, code: 'authentication_required' };
		const request = async (path: 'subdomains' | 'verify') => {
			const url = await assertSafeOutboundUrl(
				`${plane}/api/domains/${encodeURIComponent(domainId)}/${path}`,
				dns
			);
			signal.throwIfAborted();
			dispatched = path === 'verify';
			const res = await fetch(url.href, {
				method: dispatched ? 'POST' : 'GET',
				headers: { authorization: `Bearer ${token}` },
				redirect: 'error',
				credentials: 'omit',
				cache: 'no-store',
				signal
			});
			return JSON.parse((await boundedBody(res, url, 'application/json', signal)).toString());
		};
		const inventory = await request('subdomains');
		const matches = Array.isArray(inventory?.subdomains)
			? inventory.subdomains.filter(
					(row: Record<string, unknown>) => row?.id === domainId || row?.domainName === domainName
				)
			: [];
		const child = matches[0];
		if (
			inventory?.success !== true ||
			inventory.isSubdomain !== true ||
			!inventory.parentDomainId ||
			inventory.parentDomainId === domainId ||
			inventory.parentDomainName !== domainName.slice(domainName.indexOf('.') + 1) ||
			matches.length !== 1 ||
			child.id !== domainId ||
			child.domainName !== domainName ||
			child.cubicubeId !== null ||
			child.workerUrl !== null ||
			// Preparation reserves this script name before any worker is installed.
			child.workerScriptName !== domainName.replaceAll('.', '-') ||
			!['pending', 'propagating'].includes(child.status)
		)
			return { ok: false, code: 'not_an_unused_reservation' };
		const result = await request('verify');
		if (
			result?.success !== true ||
			result.domainId !== domainId ||
			result.domainName !== domainName ||
			!['active', 'propagating', 'pending'].includes(result.status)
		)
			return { ok: false, code: 'refresh_not_confirmed' };
		const validated =
			result.isValidated === true &&
			result.status === 'active' &&
			result.cloudflare?.hostnameStatus === 'active';
		return { ok: true, domainName, validated, certificateActive: result.cloudflare?.sslStatus === 'active' };
	} catch {
		return { ok: false, code: dispatched ? 'refresh_not_confirmed' : 'inventory_check_failed' };
	}
}

// SPDX-License-Identifier: MIT
import { z } from 'zod';
import {
	isTrustedCubiTokenOrigin,
	listTrustedPairedCubiOrigins,
	resolveCubiBearerToken,
	resolveCubiPlane
} from '$lib/server/creator-cubi-client';
import { boundedBody, pairCreatorSchema, verifiedOrigin } from '$lib/server/creator-homepage';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';

export const creatorConnectCheckSchema = z.strictObject({
	controlPlaneUrl: pairCreatorSchema.shape.controlPlaneUrl,
	domainId: pairCreatorSchema.shape.domainId,
	siteUrl: pairCreatorSchema.shape.siteUrl
});

const accountId = z
	.string()
	.max(255)
	.regex(/^acct_[a-zA-Z0-9_-]+$/);
const connectResponse = z.object({
	mode: z.literal('broker'),
	stripeConfigured: z.literal(true),
	localMockEnabled: z.literal(false),
	account: z.object({ stripeAccountId: accountId }).nullable(),
	ownerAccounts: z
		.array(
			z.object({
				accountId,
				accountType: z.enum(['standard', 'express', 'v2_full']),
				status: z.enum(['active', 'pending', 'restricted']),
				chargesEnabled: z.boolean(),
				payoutsEnabled: z.boolean()
			})
		)
		.max(20),
	error: z.never().optional()
});

function unknown(code: string, accountSnapshot: 'present' | 'absent' | 'unknown' = 'unknown') {
	return {
		ok: false,
		registration: 'unknown',
		evidence: 'none',
		siteConnection: 'unconfirmed',
		accountSnapshot,
		code
	} as const;
}

function paired(origin: string) {
	return isTrustedCubiTokenOrigin(origin) && listTrustedPairedCubiOrigins().includes(origin);
}

// This fixed owner GET can update Creator’s local health cache. Keep it out of
// observe mode and never return account details or upstream errors.
export async function checkCreatorConnect(
	input: z.infer<typeof creatorConnectCheckSchema>,
	caller?: AbortSignal
) {
	const deadline = AbortSignal.timeout(15_000);
	const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
	try {
		signal.throwIfAborted();
		const parsed = creatorConnectCheckSchema.safeParse(input);
		if (!parsed.success) return unknown('invalid_request');
		const { domainId, siteUrl, controlPlaneUrl } = parsed.data;
		if (resolveCubiPlane(siteUrl) !== 'prod' || siteUrl === controlPlaneUrl || !paired(siteUrl)) {
			return unknown('paired_production_site_required');
		}
		const owner = resolveCubiBearerToken(controlPlaneUrl).token;
		if (!owner) return unknown('owner_sign_in_required');
		const origin = await verifiedOrigin({ domainId, expectedHostname: siteUrl.slice(8) }, signal);
		if (origin !== siteUrl) return unknown('deployment_mismatch');
		const target = `${origin}/api/workspace/commerce/connect?refresh=1`;
		const url = await assertSafeOutboundUrl(target, { resolveDns: true, allowOfflineDnsFailure: false });
		signal.throwIfAborted();
		if (url.href !== target || !paired(origin)) return unknown('pairing_changed');
		const siteToken = resolveCubiBearerToken(origin).token;
		if (!siteToken || siteToken !== owner) return unknown('pairing_changed');
		const response = await fetch(url.href, {
			method: 'GET',
			redirect: 'error',
			credentials: 'omit',
			cache: 'no-store',
			headers: { accept: 'application/json', authorization: `Bearer ${siteToken}` },
			signal
		});
		const bytes = await boundedBody(response, url, 'application/json', signal);
		signal.throwIfAborted();
		if (
			!/^0+$/.test(response.headers.get('age') ?? '0') ||
			/^(hit|stale|updating)$/i.test(response.headers.get('cf-cache-status') ?? '')
		)
			return unknown('cached_response');
		const result = connectResponse.safeParse(JSON.parse(bytes.toString()));
		if (!result.success) return unknown('broker_response_unavailable');
		// Creator fills ownerAccounts only from a successful live broker
		// response. A missing account and a rejected request can both yield [].
		// A previously attached site may also have a stale cached account.
		const { ownerAccounts, account } = result.data;
		const accountSnapshot = account ? 'present' : 'absent';
		if (!ownerAccounts.length) return unknown('no_live_evidence', accountSnapshot);
		return {
			ok: true,
			registration: 'authenticated',
			evidence: 'live_owner_accounts',
			siteConnection: account ? 'unconfirmed' : 'not_attached',
			accountSnapshot
		} as const;
	} catch {
		return unknown(signal.aborted ? 'cancelled' : 'refresh_unavailable');
	}
}

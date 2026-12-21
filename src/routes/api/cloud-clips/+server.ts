// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	cloudClipOverview,
	quoteCloudClip,
	submitCloudClip,
	resolveCloudJob,
	draftSchema
} from '$lib/server/cloud-clip-service';
import { changeVivixDemo } from '$lib/server/vivix';
import { cloudSandbox } from '$lib/server/cloud-sandbox';
import { changeFalConnection, checkFalAccess } from '$lib/server/media-connections';
import { setDailyCeilingUsd } from '$lib/server/media-budget';

const reply = (body: unknown, status = 200) =>
	json(body, { status, headers: { 'cache-control': 'no-store' } });
const unavailable = () =>
	reply({ ok: false, error: 'Cloud storage unavailable. Check the database and legacy spend ledger.' }, 503);
export const GET: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event);
	if (blocked) return blocked;
	try {
		return reply({ ok: true, ...cloudClipOverview(event.url.searchParams.get('projectId') || undefined) });
	} catch {
		return unavailable();
	}
};
const revision = z.number().int().nonnegative();
const command = z.union([
	z.strictObject({ action: z.literal('check_fal'), revision }),
	z.strictObject({ action: z.literal('check_vivix_demo'), revision }),
	z.strictObject({ action: z.literal('disable_vivix_demo'), revision }),
	z.strictObject({ action: z.literal('save_key'), revision, key: z.string().max(540) }),
	z.strictObject({
		action: z.enum(['clear_key', 'disable', 'enable', 'use_env', 'migrate_key', 'clear_legacy', 'cleanup']),
		revision
	}),
	z.strictObject({ action: z.literal('set_ceiling'), revision, ceilingUsd: z.number() }),
	z.strictObject({ action: z.enum(['retrieve', 'count_estimate']), jobId: z.string() }),
	z.strictObject({ action: z.literal('quote'), draft: draftSchema }),
	z.strictObject({ action: z.literal('submit'), draft: draftSchema, reviewId: z.uuid() })
]);
export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event);
	if (blocked) return blocked;
	const raw = await event.request.json().catch(() => null);
	const parsed = command.safeParse(raw);
	if (!parsed.success)
		return reply(
			{
				ok: false,
				error: raw?.action === 'submit' ? 'Review this request before sending.' : 'Invalid request.',
				code: raw?.action === 'submit' ? 'review_required' : 'invalid_input'
			},
			400
		);
	const body = parsed.data;
	try {
		if (body.action === 'check_fal') {
			const result = await checkFalAccess(body.revision);
			return reply(result, result.ok ? 200 : 409);
		}
		if (body.action === 'check_vivix_demo' || body.action === 'disable_vivix_demo') {
			const result = await changeVivixDemo(body.action, body.revision);
			return reply(result, result.ok ? 200 : 409);
		}
		if (body.action === 'save_key' && cloudSandbox())
			return reply({ ok: false, error: 'Key entry is disabled in the demo.' }, 403);
		if (body.action === 'submit') {
			const result = await submitCloudClip(body.draft, body.reviewId);
			return reply(result, result.ok ? 202 : result.code === 'spend_ceiling_exceeded' ? 402 : 409);
		}
		if (body.action === 'quote') {
			const result = quoteCloudClip(body.draft);
			return reply(result, result.ok ? 200 : 400);
		}
		const result =
			'jobId' in body
				? resolveCloudJob(body.jobId, body.action)
				: body.action === 'set_ceiling'
					? setDailyCeilingUsd(body.ceilingUsd, body.revision)
					: changeFalConnection(body.action, body.revision, 'key' in body ? body.key : undefined);
		return reply(result, result.ok ? 200 : 400);
	} catch {
		return unavailable();
	}
};

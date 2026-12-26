// SPDX-License-Identifier: MIT
// Local Authenticated Playlist Review Ledger API (`/api/local/agent-os/playlist-review`):
// - GET: loopback-guarded staged playlist review inbox (pathless metadata only)
// - POST action="stage": OPERATOR-ONLY (guardOperatorControlRequest), pathless-only over HTTP (`allowSameHostLocalPaths: false`),
//   host-derived principal & Privacy Shield tier (never reads caller-supplied principal/privacyTier)
// - POST action="status": OPERATOR-ONLY exact pathless handoff, local receipt only.
// - POST action="decide": OPERATOR-ONLY (guardOperatorControlRequest) bound to persisted host principal & live host privacy tier.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	decideLocalPlaylistReview,
	getAgentOsHub,
	listStagedPlaylistReviews,
	lookupLocalPlaylistReview,
	stageLocalPlaylistReview
} from '$lib/server/agent-os/hub';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	redactSnapshotForClient,
	type PlaylistReviewDecision
} from '@open-creator-studio/agent-os';

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, {
		pathname: '/api/local/agent-os/playlist-review'
	});
	if (blocked) return blocked;
	return json(
		{
			ok: true,
			reviews: listStagedPlaylistReviews()
		},
		{ headers: { 'cache-control': 'no-store' } }
	);
};

export const POST: RequestHandler = async (event) => {
	const opBlocked = guardOperatorControlRequest(event, {
		pathname: '/api/local/agent-os/playlist-review'
	});
	if (opBlocked) return opBlocked;

	let body: Record<string, unknown>;
	try {
		body = (await event.request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	const action = typeof body?.action === 'string' ? body.action.trim() : '';
	if (action === 'status') {
		const receipt =
			Object.keys(body).length === 2 && Object.hasOwn(body, 'handoff')
				? lookupLocalPlaylistReview(body.handoff)
				: null;
		return json(receipt ? { ok: true, receipt } : { ok: false, error: 'review_unavailable' }, {
			status: receipt ? 200 : 404,
			headers: { 'cache-control': 'no-store' }
		});
	}

	const hub = getAgentOsHub();

	if (action === 'stage') {
		const handoff = body.handoff ?? body.document;
		if (handoff === undefined) {
			return json({ ok: false, error: 'handoff_required' }, { status: 400 });
		}
		try {
			// Over HTTP, reject local_path/sidecar_path and derive principal & privacyTier strictly from host state.
			const staged = stageLocalPlaylistReview(handoff, {
				allowSameHostLocalPaths: false
			});
			return json(
				{
					ok: true,
					receipt: staged.receipt,
					review: staged.summary,
					snapshot: redactSnapshotForClient(hub.getSnapshot())
				},
				{ status: 201, headers: { 'cache-control': 'no-store' } }
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : 'playlist_review_stage_failed';
			const status = message.includes('privacy') ? 403 : message.includes('replay') ? 409 : 400;
			return json({ ok: false, error: message }, { status, headers: { 'cache-control': 'no-store' } });
		}
	}

	if (action === 'decide') {
		const handoffId = typeof body.handoffId === 'string' ? body.handoffId.trim() : '';
		const decision = body.decision;
		if (
			!handoffId ||
			(decision !== 'approved' && decision !== 'rejected' && decision !== 'cancelled')
		) {
			return json({ ok: false, error: 'handoffId_and_decision_required' }, { status: 400 });
		}

		let noteOpt: { clipIndex?: number; positionMs: number; text: string } | undefined;
		if (body.note && typeof body.note === 'object') {
			const n = body.note as Record<string, unknown>;
			if (
				typeof n.text === 'string' &&
				n.text.trim() &&
				typeof n.positionMs === 'number' &&
				Number.isSafeInteger(n.positionMs) &&
				n.positionMs >= 0
			) {
				noteOpt = {
					clipIndex:
						typeof n.clipIndex === 'number' && Number.isInteger(n.clipIndex) && n.clipIndex >= 0
							? n.clipIndex
							: 0,
					positionMs: n.positionMs,
					text: n.text.trim()
				};
			}
		}

		try {
			const decided = await decideLocalPlaylistReview(
				handoffId,
				decision as PlaylistReviewDecision,
				{ note: noteOpt }
			);
			return json(
				{
					ok: true,
					receipt: decided.receipt,
					review: decided.summary,
					...(decided.outboundReply ? { outboundReply: decided.outboundReply } : {}),
					snapshot: redactSnapshotForClient(hub.getSnapshot())
				},
				{ headers: { 'cache-control': 'no-store' } }
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : 'playlist_review_decide_failed';
			const status = message.includes('no matching pending')
				? 404
				: message.includes('privacy')
					? 403
					: 400;
			return json({ ok: false, error: message }, { status, headers: { 'cache-control': 'no-store' } });
		}
	}

	return json(
		{ ok: false, error: `unsupported_playlist_review_action:${action || 'empty'}` },
		{ status: 400 }
	);
};

// SPDX-License-Identifier: MIT
// Playlist Handoff local control route (`/api/local/handoffs/playlist`).
// GET lists pending sanitized handoffs from mesh.sock + local staged inbox.
// POST (`accept | reject | dismiss | send`) is STRICTLY gated by `guardOperatorControlRequest`
// (per-process operator nonce required — never callable by unauthenticated or MCP loopback callers).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	acceptPlaylistHandoff,
	listIncomingPlaylistHandoffs,
	resolvePlaylistHandoff,
	sendPlaylistHandoff
} from '$lib/server/playlist-handoff-service';

const NO_STORE = { 'cache-control': 'no-store' };

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/handoffs/playlist' });
	if (blocked) return blocked;

	const listed = await listIncomingPlaylistHandoffs();
	return json(
		{
			ok: true,
			handoffs: listed.handoffs,
			meshOnline: listed.meshOnline,
			privacyTier: listed.privacyTier,
			banner: listed.banner
		},
		{ headers: NO_STORE }
	);
};

export const POST: RequestHandler = async (event) => {
	// STRICT operator-nonce gate (Board H6): never allow unauthenticated/MCP loopback accept or send
	const blocked = guardOperatorControlRequest(event, {
		pathname: '/api/local/handoffs/playlist',
		enforceInTest: true
	});
	if (blocked) return blocked;

	let body: Record<string, unknown>;
	try {
		body = (await event.request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400, headers: NO_STORE });
	}

	const action = typeof body.action === 'string' ? body.action.trim() : '';

	if (action === 'accept') {
		const handoffId = typeof body.handoffId === 'string' ? body.handoffId.trim() : '';
		if (!handoffId) {
			return json({ ok: false, error: 'handoff_id_required' }, { status: 400, headers: NO_STORE });
		}
		const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
		const res = await acceptPlaylistHandoff(handoffId, { projectId });
		if (!res.ok) {
			return json({ ok: false, error: res.error }, { status: res.status, headers: NO_STORE });
		}
		return json(
			{
				ok: true,
				action: 'accept',
				project: res.project,
				assets: res.assets,
				verifiedLocalCount: res.verifiedLocalCount,
				markerCount: res.markerCount,
				meshAcked: res.meshAcked
			},
			{ headers: NO_STORE }
		);
	}

	if (action === 'reject' || action === 'dismiss') {
		const handoffId = typeof body.handoffId === 'string' ? body.handoffId.trim() : '';
		if (!handoffId) {
			return json({ ok: false, error: 'handoff_id_required' }, { status: 400, headers: NO_STORE });
		}
		const reason = typeof body.reason === 'string' ? body.reason : undefined;
		const res = await resolvePlaylistHandoff(handoffId, action, { reason });
		if (!res.ok) {
			return json({ ok: false, error: res.error }, { status: res.status, headers: NO_STORE });
		}
		return json(
			{
				ok: true,
				action,
				status: res.status,
				meshAcked: res.meshAcked
			},
			{ headers: NO_STORE }
		);
	}

	if (action === 'send') {
		const res = await sendPlaylistHandoff(body.handoff, {
			stripLocalPaths: body.stripLocalPaths === true
		});
		if (!res.ok) {
			return json({ ok: false, error: res.error }, { status: res.status, headers: NO_STORE });
		}
		return json(
			{
				ok: true,
				action: 'send',
				handoff: res.handoff,
				meshQueued: res.meshQueued,
				...(res.meshMessageId ? { meshMessageId: res.meshMessageId } : {})
			},
			{ headers: NO_STORE }
		);
	}

	return json(
		{ ok: false, error: 'invalid_action_expected_accept_reject_dismiss_or_send' },
		{ status: 400, headers: NO_STORE }
	);
};

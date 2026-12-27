// SPDX-License-Identifier: MIT
// Active HITL Door Router API (`/api/local/agent-os/door`):
// - GET: loopback-guarded Door presence & pending delegated approvals status
// - POST action="heartbeat": loopback-guarded focus presence heartbeat from Studio UI
// - POST action="request_approval": loopback-guarded inbound DelegatedApprovalRequestV1 (fail-closed)
// - POST action="decide" | "revoke": OPERATOR-ONLY (guardOperatorControlRequest) returning signed attenuated grant / revocation notice.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { desktopReviews, openVoyagerApprovals, voyagerAvailable } from '$lib/server/agent-os/desktop-review';
import { getAgentOsDoorRouter, getAgentOsHub } from '$lib/server/agent-os/hub';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import {
	redactSnapshotForClient,
	type DelegatedApprovalRequestV1,
	type DoorPrivacyTier
} from '@open-creator-studio/agent-os';

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/door' });
	if (blocked) return blocked;
	const router = getAgentOsDoorRouter();
	return json(
		{
			ok: true,
			status: router.getStatus()
		},
		{ headers: { 'cache-control': 'no-store' } }
	);
};

export const POST: RequestHandler = async (event) => {
	const loopbackBlocked = guardLoopbackRequest(event.request, {
		pathname: '/api/local/agent-os/door'
	});
	if (loopbackBlocked) return loopbackBlocked;

	let body: Record<string, unknown>;
	try {
		body = (await event.request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	const action = typeof body.action === 'string' ? body.action.trim() : '';
	const router = getAgentOsDoorRouter();
	const hub = getAgentOsHub();

	if (action === 'open_voyager') {
		const refused = guardOperatorControlRequest(event);
		if (refused) return refused;
		if (
			event.request.headers.get('sec-fetch-site') !== 'same-origin' ||
			!event.request.headers.has('origin') ||
			Object.keys(body).length !== 1
		) {
			return new Response(null, { status: 403 });
		}
		const opened = await openVoyagerApprovals();
		return json({ opened }, { status: opened ? 200 : 503, headers: { 'cache-control': 'no-store' } });
	}

	if (action === 'heartbeat' || action === 'unregister') {
		const refused = guardOperatorControlRequest(event);
		if (refused) return refused;
		if (
			typeof body.doorId !== 'string' ||
			typeof body.sequence !== 'number' ||
			typeof body.focused !== 'boolean'
		) {
			return json({ ok: false, error: 'invalid_window' }, { status: 400 });
		}
		const status = desktopReviews.presence(
			body.doorId,
			body.sequence,
			action === 'unregister' ? null : body.focused
		);
		if (!status) return json({ ok: false, error: 'stale_window' }, { status: 409 });
		hub.emitDoorEvent('DOOR_PRESENCE_UPDATE', {
			activeDoorId: status.activeDoor?.doorId ?? null,
			focused: Boolean(status.activeDoor?.focused),
			privacyBlocked: status.privacyBlocked
		});
		return json(
			{ ok: true, voyagerAvailable: voyagerAvailable() },
			{ headers: { 'cache-control': 'no-store' } }
		);
	}

	if (action === 'request_approval') {
		const reqPayload = (body.request ?? body) as DelegatedApprovalRequestV1;
		// Never accept caller-supplied expectedAudience / expectedTxnContextHash policy overrides.
		const res = router.submitDelegatedApproval(reqPayload);
		if (!res.ok) {
			const statusCode = res.errorCode === 'approval_routing_privacy_blocked' ? 403 : 400;
			return json(
				{ ok: false, error: res.errorCode, reason: res.reason },
				{ status: statusCode, headers: { 'cache-control': 'no-store' } }
			);
		}
		hub.emitDoorEvent('DELEGATED_APPROVAL_UPDATED', {
			requestId: res.record.id,
			status: res.record.status,
			peerApp: res.record.peerApp,
			peerAgent: res.record.peerAgent
		});
		return json(
			{
				ok: true,
				record: res.record,
				snapshot: redactSnapshotForClient(hub.getSnapshot())
			},
			{ status: 201, headers: { 'cache-control': 'no-store' } }
		);
	}

	if (action === 'decide') {
		const opBlocked = guardOperatorControlRequest(event, {
			pathname: '/api/local/agent-os/door'
		});
		if (opBlocked) return opBlocked;

		const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
		const decision = body.decision;
		if (!requestId || (decision !== 'approved' && decision !== 'rejected')) {
			return json({ ok: false, error: 'requestId_and_decision_required' }, { status: 400 });
		}
		const approvedScopes = Array.isArray(body.approvedScopes)
			? body.approvedScopes.filter((s): s is string => typeof s === 'string')
			: undefined;
		const ttlMs = typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) ? body.ttlMs : undefined;

		const res = router.decideDelegatedApproval(requestId, decision, {
			approvedScopes,
			ttlMs
		});
		if (!res.ok) {
			const statusCode =
				res.errorCode === 'request_not_found'
					? 404
					: res.errorCode === 'approval_routing_privacy_blocked'
						? 403
						: 400;
			return json(
				{ ok: false, error: res.errorCode, reason: res.reason },
				{ status: statusCode, headers: { 'cache-control': 'no-store' } }
			);
		}
		hub.emitDoorEvent('DELEGATED_APPROVAL_UPDATED', {
			requestId: res.record.id,
			status: res.record.status,
			grantId: res.grant?.grant_id ?? null
		});
		return json(
			{
				ok: true,
				record: res.record,
				grant: res.grant,
				snapshot: redactSnapshotForClient(hub.getSnapshot())
			},
			{ headers: { 'cache-control': 'no-store' } }
		);
	}

	if (action === 'revoke') {
		const opBlocked = guardOperatorControlRequest(event, {
			pathname: '/api/local/agent-os/door'
		});
		if (opBlocked) return opBlocked;

		const grantId = typeof body.grantId === 'string' ? body.grantId.trim() : '';
		if (!grantId) {
			return json({ ok: false, error: 'grantId_required' }, { status: 400 });
		}
		const reason = typeof body.reason === 'string' ? body.reason : 'operator_revoked';
		const notice = router.revokeGrant(grantId, reason);
		hub.emitDoorEvent('DELEGATED_APPROVAL_UPDATED', {
			grantId,
			status: 'revoked',
			revocationId: notice.revocation_id
		});
		return json(
			{
				ok: true,
				revocation: notice,
				snapshot: redactSnapshotForClient(hub.getSnapshot())
			},
			{ headers: { 'cache-control': 'no-store' } }
		);
	}

	if (action === 'set_privacy_tier') {
		const opBlocked = guardOperatorControlRequest(event, {
			pathname: '/api/local/agent-os/door'
		});
		if (opBlocked) return opBlocked;
		const tier = body.privacyTier;
		if (
			tier !== 'standard' &&
			tier !== 'confidential' &&
			tier !== 'local_only' &&
			tier !== 'existence_hidden'
		) {
			return json({ ok: false, error: 'invalid_privacy_tier' }, { status: 400 });
		}
		router.setHostPrivacyTier(tier as DoorPrivacyTier);
		const status = router.getStatus();
		hub.emitDoorEvent('DOOR_PRESENCE_UPDATE', {
			activeDoorId: status.activeDoor?.doorId ?? null,
			focused: Boolean(status.activeDoor?.focused),
			privacyBlocked: status.privacyBlocked
		});
		return json(
			{ ok: true, status, snapshot: redactSnapshotForClient(hub.getSnapshot()) },
			{ headers: { 'cache-control': 'no-store' } }
		);
	}

	return json({ ok: false, error: `unsupported_door_action:${action || 'empty'}` }, { status: 400 });
};

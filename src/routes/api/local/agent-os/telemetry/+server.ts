// SPDX-License-Identifier: MIT
// Operator telemetry ingestion endpoint (throttled DOM target, pointer, station, and optional human preemption).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAgentOsConsentStore, getAgentOsHub } from '$lib/server/agent-os/hub';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';

export const POST: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/telemetry' });
	if (blocked) return blocked;
	const hub = getAgentOsHub();
	const consent = getAgentOsConsentStore();

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	// Human Priority Law: ALWAYS preempt an acting agent on operator interaction,
	// regardless of whether `live_telemetry_spotlight` consent is granted.
	// Uses 5s auto-yield by default so smooth Co-Drive resumes once the operator finishes their gesture.
	const snap = hub.getSnapshot();
	if (
		body.humanInterrupt === true &&
		(snap.presence.status === 'acting' || snap.activeTurn !== null)
	) {
		const autoYieldMs =
			body.permanent === true
				? undefined
				: typeof body.autoYieldMs === 'number'
					? body.autoYieldMs
					: 5_000;
		hub.takeTheWheel('operator_dom_interaction', autoYieldMs);
	}

	if (!consent.isGranted('live_telemetry_spotlight')) {
		return json({
			ok: true,
			ignored: true,
			reason: 'consent_not_granted:live_telemetry_spotlight',
			wheelHeldByOperator: hub.isWheelHeldByOperator()
		});
	}

	const telemetry = hub.updateTelemetry({
		station: typeof body.station === 'string' ? body.station : undefined,
		projectId: typeof body.projectId === 'string' || body.projectId === null ? (body.projectId as string | null) : undefined,
		sceneId: typeof body.sceneId === 'string' || body.sceneId === null ? (body.sceneId as string | null) : undefined,
		focusedTarget:
			typeof body.focusedTarget === 'string' || body.focusedTarget === null
				? (body.focusedTarget as string | null)
				: undefined,
		focusedItemId:
			typeof body.focusedItemId === 'string' || body.focusedItemId === null
				? (body.focusedItemId as string | null)
				: undefined,
		pointerX: typeof body.pointerX === 'number' ? body.pointerX : undefined,
		pointerY: typeof body.pointerY === 'number' ? body.pointerY : undefined,
		viewportWidth: typeof body.viewportWidth === 'number' ? body.viewportWidth : undefined,
		viewportHeight: typeof body.viewportHeight === 'number' ? body.viewportHeight : undefined,
		operatorActive: typeof body.operatorActive === 'boolean' ? body.operatorActive : true
	});

	return json({
		ok: true,
		telemetry,
		wheelHeldByOperator: hub.isWheelHeldByOperator()
	});
};

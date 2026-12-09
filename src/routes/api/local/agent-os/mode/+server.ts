// SPDX-License-Identifier: MIT
// Autonomy mode, receipt depth (L1/L2/L3), Human Priority wheel preemption, and approval decisions.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAgentOsHub } from '$lib/server/agent-os/hub';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import type { AutonomyMode, ReceiptDepth } from '@open-creator-studio/agent-os/types';

const VALID_MODES = new Set<AutonomyMode>(['observe', 'codrive', 'autopilot']);
const VALID_DEPTHS = new Set<ReceiptDepth>(['L1', 'L2', 'L3']);

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/mode' });
	if (blocked) return blocked;
	const hub = getAgentOsHub();
	return json({ ok: true, snapshot: hub.getSnapshot() });
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/local/agent-os/mode' });
	if (blocked) return blocked;
	const { request } = event;
	const hub = getAgentOsHub();
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	if (typeof body.mode === 'string') {
		if (!VALID_MODES.has(body.mode as AutonomyMode)) {
			return json({ ok: false, error: 'invalid_autonomy_mode' }, { status: 400 });
		}
		hub.setMode(body.mode as AutonomyMode);
	}

	if (typeof body.receiptDepth === 'string') {
		if (!VALID_DEPTHS.has(body.receiptDepth as ReceiptDepth)) {
			return json({ ok: false, error: 'invalid_receipt_depth' }, { status: 400 });
		}
		hub.setReceiptDepth(body.receiptDepth as ReceiptDepth);
	}

	if (body.action === 'take_wheel') {
		hub.takeTheWheel(typeof body.reason === 'string' ? body.reason : 'operator_button');
	} else if (body.action === 'resume_wheel') {
		hub.resumeAgentDriving();
	} else if (
		body.action === 'decide_approval' &&
		typeof body.promptId === 'string' &&
		(body.decision === 'approved' || body.decision === 'rejected')
	) {
		const prompt = hub.decideApproval(body.promptId, body.decision);
		if (!prompt) {
			return json({ ok: false, error: 'approval_prompt_not_found' }, { status: 404 });
		}
		return json({ ok: true, prompt, snapshot: hub.getSnapshot() });
	}

	return json({ ok: true, snapshot: hub.getSnapshot() });
};

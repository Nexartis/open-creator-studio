// SPDX-License-Identifier: MIT
// Autonomy mode, receipt depth (L1/L2/L3), Human Priority wheel preemption, and approval decisions.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAgentOsConsentStore, getAgentOsHub } from '$lib/server/agent-os/hub';
import { buildRelatedScopeSuggestion } from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';
import { MAX_DEPLOYMENT_MINUTES, redactSnapshotForClient } from '@open-creator-studio/agent-os/session-hub';
import type { ApprovalScopeGrant, AutonomyMode, ReceiptDepth } from '@open-creator-studio/agent-os/types';

const VALID_MODES = new Set<AutonomyMode>(['observe', 'codrive', 'autopilot']);
const VALID_DEPTHS = new Set<ReceiptDepth>(['L1', 'L2', 'L3']);

function parseDurationMs(raw: unknown, fallbackMinutes: number, maximum = 120): number {
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallbackMinutes * 60_000;
	return Math.max(5, Math.min(maximum, Math.round(raw))) * 60_000;
}

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/mode' });
	if (blocked) return blocked;
	const hub = getAgentOsHub();
	return json({ ok: true, snapshot: redactSnapshotForClient(hub.getSnapshot()) });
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
		// Only the first decision may run follow-up effects, including a related
		// grant. An already decided prompt can still be retrieved by ID.
		const existing = hub.getApproval(body.promptId);
		if (existing && existing.status !== 'pending') {
			const error = existing.actionName === 'cubicube_purchase_domain'
				? 'domain_approval_already_decided'
				: 'approval_already_decided';
			return json({ ok: false, error }, { status: 409 });
		}
		const executionTtlMs =
			typeof body.durationMinutes === 'number' && Number.isFinite(body.durationMinutes)
				? Math.max(1, Math.min(120, Math.round(body.durationMinutes))) * 60_000
				: undefined;
		const prompt = hub.decideApproval(
			body.promptId,
			body.decision,
			{ executionTtlMs, domainRenewalAccepted: body.domainRenewalAccepted === true }
		);
		if (!prompt) {
			return json({ ok: false, error: 'approval_prompt_not_found' }, { status: 404 });
		}
		let grantedScope: ApprovalScopeGrant | null = null;
		if (
			body.decision === 'approved' &&
			prompt.status === 'approved' &&
			body.grantScope &&
			typeof body.grantScope === 'object'
		) {
			const grantReq = body.grantScope as Record<string, unknown>;
			const suggestion = buildRelatedScopeSuggestion(prompt.actionName, prompt.argsPreview ?? {});
			if (suggestion) {
				const allowedActions =
					grantReq.includeRelated === false ? [prompt.actionName] : suggestion.allowedActions;
				grantedScope = hub.grantScopeDirect({
					label: suggestion.label,
					summary: suggestion.summary,
					allowedActions,
					target: suggestion.target,
					maxRiskLevel: suggestion.maxRiskLevel,
					includesHighRisk: suggestion.includesHighRisk,
					ttlMs: parseDurationMs(grantReq.durationMinutes, 45),
					maxCalls:
						typeof grantReq.maxCalls === 'number' && Number.isFinite(grantReq.maxCalls)
							? grantReq.maxCalls
							: 25,
					source: prompt.source ?? 'ui',
					agentId: prompt.agentId
				});
			}
		}
		return json({
			ok: true,
			prompt: redactSnapshotForClient({ ...hub.getSnapshot(), pendingApprovals: [prompt] }).pendingApprovals[0],
			...(grantedScope
				? {
						grantedScope: redactSnapshotForClient({
							...hub.getSnapshot(),
							approvalScopes: [grantedScope]
						}).approvalScopes![0]
					}
				: {}),
			snapshot: redactSnapshotForClient(hub.getSnapshot())
		});
	} else if (
		body.action === 'decide_scope' &&
		typeof body.scopeId === 'string' &&
		(body.decision === 'approved' || body.decision === 'rejected')
	) {
		const existing = hub.getApprovalScope(body.scopeId);
		if (existing && existing.status !== 'pending') {
			return json({ ok: false, error: 'approval_scope_already_decided' }, { status: 409 });
		}
		const ttlMs =
			typeof body.durationMinutes === 'number' && Number.isFinite(body.durationMinutes)
				? parseDurationMs(body.durationMinutes, 45, MAX_DEPLOYMENT_MINUTES)
				: undefined;
		const maxCalls =
			typeof body.maxCalls === 'number' && Number.isFinite(body.maxCalls)
				? body.maxCalls
				: undefined;
		const scope = hub.decideApprovalScope(body.scopeId, body.decision, {
			...(ttlMs ? { ttlMs } : {}),
			...(maxCalls ? { maxCalls } : {})
		});
		if (!scope) {
			return json({ ok: false, error: 'approval_scope_not_found' }, { status: 404 });
		}
		if (
			body.decision === 'approved' &&
			scope.status === 'active' &&
			!scope.allowedActions.includes('cubicube_deploy_stack') &&
			body.grantSafeLocalWrites === true
		) {
			getAgentOsConsentStore().setConsent('safe_local_writes', true, 'operator');
		}
		const redactedScope = redactSnapshotForClient({
			...hub.getSnapshot(),
			approvalScopes: [scope]
		}).approvalScopes![0];
		return json({ ok: true, scope: redactedScope, snapshot: redactSnapshotForClient(hub.getSnapshot()) });
	} else if (body.action === 'revoke_scope' && typeof body.scopeId === 'string') {
		const scope = hub.revokeApprovalScope(body.scopeId);
		if (!scope) {
			return json({ ok: false, error: 'approval_scope_not_found' }, { status: 404 });
		}
		const redactedScope = redactSnapshotForClient({
			...hub.getSnapshot(),
			approvalScopes: [scope]
		}).approvalScopes![0];
		return json({ ok: true, scope: redactedScope, snapshot: redactSnapshotForClient(hub.getSnapshot()) });
	}

	return json({ ok: true, snapshot: redactSnapshotForClient(hub.getSnapshot()) });
};

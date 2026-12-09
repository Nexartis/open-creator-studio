// SPDX-License-Identifier: MIT
// Self-Extensibility (`studio_dev_*`) API endpoint for inspecting and executing worktree-isolated code iteration.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { studioDevStatus } from '$lib/server/agent-os/self-evolution';
import { executeStudioAction } from '$lib/server/agent-os/studio-actions';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';

const ALLOWED_SELF_DEV_ACTIONS = new Set([
	'studio_dev_status',
	'studio_dev_search_code',
	'studio_dev_read_file',
	'studio_dev_diff',
	'studio_dev_checkout_workspace',
	'studio_dev_apply_patch',
	'studio_dev_verify',
	'studio_dev_commit'
]);

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/self-dev' });
	if (blocked) return blocked;
	return json({
		ok: true,
		status: studioDevStatus()
	});
};

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/local/agent-os/self-dev' });
	if (blocked) return blocked;
	const { request } = event;
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json_body' }, { status: 400 });
	}

	const action = typeof body.action === 'string' ? body.action.trim() : '';
	if (!ALLOWED_SELF_DEV_ACTIONS.has(action)) {
		return json({ ok: false, error: `unsupported_self_dev_action:${action}` }, { status: 400 });
	}

	const res = await executeStudioAction(action, (body.args as Record<string, unknown>) ?? {}, {
		approvalPromptId: typeof body.approvalPromptId === 'string' ? body.approvalPromptId : undefined
	});
	return json({ ...res, status: studioDevStatus() });
};

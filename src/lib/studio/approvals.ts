// SPDX-License-Identifier: MIT
import type { AgentOsSnapshot } from '@open-creator-studio/agent-os/types';

export type ApprovalConnection = 'connecting' | 'live' | 'offline';
export type ApprovalNotice = { tone: 'info' | 'error'; text: string } | null;

// A scope has separate deadlines for requesting access and using an active grant.
// Never infer a request from a job, chat turn, receipt or interactive question.
export function approvalQueue(snapshot: AgentOsSnapshot | null, now: number) {
	let nextExpiry = Number.POSITIVE_INFINITY;
	function current(deadline: string | null) {
		const expires = deadline ? Date.parse(deadline) : Number.NaN;
		if (!Number.isFinite(expires) || expires <= now) return false;
		nextExpiry = Math.min(nextExpiry, expires);
		return true;
	}

	const prompts = (snapshot?.pendingApprovals ?? []).filter(
		(item) => item.status === 'pending' && current(item.expiresAt)
	);
	const scopes = (snapshot?.approvalScopes ?? []).filter(
		(item) => item.status === 'pending' && current(item.pendingExpiresAt)
	);
	const delegated = (snapshot?.delegatedApprovals ?? []).filter(
		(item) => item.status === 'pending' && current(item.expiresAt)
	);
	const active = (snapshot?.approvalScopes ?? []).filter(
		(item) => item.status === 'active' && current(item.expiresAt)
	);
	return {
		prompts,
		scopes,
		delegated,
		active,
		nextExpiry,
		count: prompts.length + scopes.length + delegated.length
	};
}

export type ApprovalQueue = ReturnType<typeof approvalQueue>;

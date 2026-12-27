// SPDX-License-Identifier: MIT
import type { AgentOsSnapshot } from '@open-creator-studio/agent-os/types';
import { describe, expect, it } from 'vitest';
import { approvalQueue } from '../../src/lib/studio/approvals';

const now = Date.parse('2026-01-01T00:00:00Z');
const soon = new Date(now + 1000).toISOString();
const later = new Date(now + 2000).toISOString();
const past = new Date(now - 1).toISOString();

describe('Studio approvals', () => {
	it('counts only current, actionable requests and separates active grants', () => {
		const snapshot = {
			activeTurn: { status: 'running' },
			pendingChoices: [{ id: 'question', status: 'pending' }],
			pendingApprovals: [
				{ id: 'prompt', status: 'pending', expiresAt: soon },
				{ id: 'done', status: 'approved', expiresAt: later },
				{ id: 'bad-time', status: 'pending', expiresAt: 'invalid' }
			],
			approvalScopes: [
				{ id: 'deploy', status: 'pending', pendingExpiresAt: later, expiresAt: null },
				{ id: 'granted', status: 'active', pendingExpiresAt: past, expiresAt: later },
				{ id: 'past', status: 'active', pendingExpiresAt: later, expiresAt: past },
				{ id: 'expired', status: 'pending', pendingExpiresAt: past, expiresAt: later }
			],
			delegatedApprovals: [
				{ id: 'peer', status: 'pending', expiresAt: later },
				{ id: 'revoked', status: 'revoked', expiresAt: later }
			]
		} as unknown as AgentOsSnapshot;
		expect(approvalQueue(snapshot, now)).toMatchObject({
			count: 3,
			nextExpiry: now + 1000,
			prompts: [{ id: 'prompt' }],
			active: [{ id: 'granted' }],
			scopes: [{ id: 'deploy' }],
			delegated: [{ id: 'peer' }]
		});
		expect(approvalQueue(snapshot, now + 1000)).toMatchObject({ count: 2, nextExpiry: now + 2000 });
		expect(approvalQueue(snapshot, now + 2000)).toMatchObject({ count: 0, active: [], nextExpiry: Infinity });
	});

	it('handles a snapshot without optional lists', () => {
		expect(approvalQueue(null, now).count).toBe(0);
		expect(approvalQueue({ pendingApprovals: [] } as unknown as AgentOsSnapshot, now).count).toBe(0);
	});
});

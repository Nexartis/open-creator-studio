// SPDX-License-Identifier: MIT
// Desktop activation is navigation only. Do not issue a grant, take a URL,
// or put a live request ID or a set of action arguments in desktop history.
import { createHash } from 'node:crypto';
import type { AgentOsSessionHub } from '@open-creator-studio/agent-os/session-hub';

// Closed delegated requests can be evicted and their caller-supplied IDs reused.
export function desktopReviewRef(sessionId: string, request: { id: string; createdAt: string }): string {
	return createHash('sha256')
		.update(JSON.stringify([sessionId, request.id, request.createdAt]))
		.digest('hex')
		.slice(0, 32);
}

type ReviewHub = Pick<AgentOsSessionHub, 'sessionId' | 'getSnapshot' | 'emitUiCommand'>;

export class DesktopReviews {
	private hub: ReviewHub | null = null;
	private streams = 0;
	private waiting: { ref?: string; until: number } | null = null;

	// Only call after sending the initial snapshot and subscribing to the hub.
	// A click during startup or a brief reconnect should arrive once, as a live event.
	connect(hub: ReviewHub) {
		this.hub = hub;
		this.streams++;
		const pending = this.waiting;
		this.waiting = null;
		if (pending && pending.until > Date.now()) this.open(pending.ref);
		return () => {
			if (--this.streams === 0) this.hub = null;
		};
	}

	receive(message: unknown) {
		if (!message || typeof message !== 'object') return;
		const { type, ref } = message as Record<string, unknown>;
		if (type !== 'studio:approvals') return;
		if (ref !== undefined && (typeof ref !== 'string' || !/^[0-9a-f]{32}$/.test(ref))) return;
		this.open(ref);
	}

	private open(ref?: string) {
		const hub = this.hub;
		if (!hub) {
			this.waiting = { ref, until: Date.now() + 30_000 };
			return;
		}
		if (!ref) {
			hub.emitUiCommand('studio.openApprovals');
			return;
		}
		const snapshot = hub.getSnapshot();
		const requests = [
			...snapshot.pendingApprovals,
			...(snapshot.approvalScopes ?? []),
			...(snapshot.delegatedApprovals ?? [])
		];
		const target = requests.find(
			(item) => item.status === 'pending' && desktopReviewRef(hub.sessionId, item) === ref
		);
		// A stale notification must not focus a different request.
		hub.emitUiCommand('studio.reviewApproval', { approvalId: target?.id ?? 'missing_request' });
	}
}

export const desktopReviews = new DesktopReviews();

export function listenForDesktopReviews() {
	if (process.platform === 'linux' && process.env.OPEN_CREATOR_DESKTOP_SHELL === '1' && process.send) {
		process.on('message', (message) => desktopReviews.receive(message));
	}
}

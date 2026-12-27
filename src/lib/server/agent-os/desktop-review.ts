// SPDX-License-Identifier: MIT
// Desktop activation is navigation only. Do not issue a grant, take a URL,
// or put a live request ID or a set of action arguments in desktop history.
import { createHash, randomUUID } from 'node:crypto';
import type { DoorRouter } from '@open-creator-studio/agent-os';
import { approvalQueue } from '$lib/studio/approvals';
import type { AgentOsSessionHub } from '@open-creator-studio/agent-os/session-hub';

// Closed delegated requests can be evicted and their caller-supplied IDs reused.
export function desktopReviewRef(sessionId: string, request: { id: string; createdAt: string }): string {
	return createHash('sha256')
		.update(JSON.stringify([sessionId, request.id, request.createdAt]))
		.digest('hex')
		.slice(0, 32);
}

type ReviewHub = Pick<AgentOsSessionHub, 'sessionId' | 'getSnapshot' | 'emitUiCommand' | 'canProjectReview'>;

export class DesktopReviews {
	private hub: ReviewHub | null = null;
	private router: DoorRouter | null = null;
	private readonly windows = new Map<string, { sequence: number }>();
	private waiting: { ref?: string; until: number } | null = null;

	// A door lives only as long as its operator-authenticated stream. A late
	// disconnect cannot remove a reconnected window or a different process.
	connect(hub: ReviewHub, router: DoorRouter, doorId: string) {
		this.hub = hub;
		this.router = router;
		const connection = { sequence: 0 };
		this.windows.set(doorId, connection);
		return () => {
			if (this.windows.get(doorId) !== connection) return;
			this.windows.delete(doorId);
			router.unregisterDoor(doorId);
			if (!this.windows.size) {
				this.hub = null;
				this.router = null;
			}
		};
	}

	presence(doorId: string, sequence: number, focused: boolean | null) {
		const stream = this.windows.get(doorId);
		if (!stream || !this.router || !Number.isSafeInteger(sequence) || sequence <= stream.sequence)
			return null;
		stream.sequence = sequence;
		if (focused === null) return this.router.unregisterDoor(doorId);
		const status = this.router.recordFocusHeartbeat({ doorId, focused });
		const pending = this.waiting;
		this.waiting = null;
		if (pending && pending.until > Date.now()) this.open(pending.ref);
		return status;
	}

	// Credentials, titles, grant bodies, paths and raw request IDs never leave Studio.
	summary() {
		const hub = this.hub;
		const status = this.router?.getStatus();
		if (
			!hub ||
			!status?.activeDoor ||
			status.privacyTier !== 'standard' ||
			status.pendingRequests.some((item) => item.privacyTier !== 'standard')
		)
			return null;
		const queue = approvalQueue(hub.getSnapshot(), Date.now());
		if (queue.count > 256 || [...queue.prompts, ...queue.scopes].some((item) => !hub.canProjectReview(item))) return null;
		const items = [...queue.prompts, ...queue.scopes, ...queue.delegated].map((item) => ({
			ref: desktopReviewRef(hub.sessionId, item)
		}));
		return { schema: 'studio.approval-inbox/v1', context: 'work', pendingCount: items.length, items };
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
		const windowId = this.router?.getActiveDoor()?.doorId;
		if (!hub || !windowId) {
			this.waiting = { ref, until: Date.now() + 30_000 };
			return;
		}
		if (!ref) {
			hub.emitUiCommand('studio.openApprovals', { windowId });
			return;
		}
		const queue = approvalQueue(hub.getSnapshot(), Date.now());
		const requests = [...queue.prompts, ...queue.scopes, ...queue.delegated];
		const target = requests.find(
			(item) => item.status === 'pending' && desktopReviewRef(hub.sessionId, item) === ref
		);
		// A stale notification must not focus a different request.
		hub.emitUiCommand('studio.reviewApproval', { windowId, approvalId: target?.id ?? 'missing_request' });
	}
}

export const desktopReviews = new DesktopReviews();

export function voyagerAvailable() {
	return (
		process.platform === 'linux' &&
		process.env.OPEN_CREATOR_DESKTOP_SHELL === '1' &&
		process.env.OPEN_CREATOR_REVIEW_CONTEXT === 'work' &&
		process.env.OPEN_CREATOR_VOYAGER_READY === '1' &&
		process.connected &&
		typeof process.send === 'function' &&
		desktopReviews.summary() !== null
	);
}

let launching = false;
export async function openVoyagerApprovals() {
	if (!voyagerAvailable() || launching) return false;
	launching = true;
	try {
		return await new Promise<boolean>((resolve) => {
			const requestId = randomUUID();
			const finish = (ok: boolean) => {
				clearTimeout(timer);
				process.off('message', reply);
				resolve(ok);
			};
			const reply = (message: unknown) => {
				if (!message || typeof message !== 'object') return;
				const m = message as Record<string, unknown>;
				if (m.type === 'studio:open-voyager' && m.requestId === requestId) finish(m.opened === true);
			};
			const timer = setTimeout(() => finish(false), 1500);
			process.on('message', reply);
			process.send?.({ type: 'studio:open-voyager', requestId }, (error: Error | null) => {
				if (error) finish(false);
			});
		});
	} finally {
		launching = false;
	}
}

export function listenForDesktopReviews() {
	if (process.platform === 'linux' && process.env.OPEN_CREATOR_DESKTOP_SHELL === '1' && process.send) {
		process.on('message', (message) => {
			if (
				message &&
				typeof message === 'object' &&
				'type' in message &&
				message.type === 'studio:inbox' &&
				'requestId' in message &&
				typeof message.requestId === 'string' &&
				process.env.OPEN_CREATOR_REVIEW_CONTEXT === 'work'
			) {
				let summary = null;
				try {
					summary = desktopReviews.summary();
				} catch {
					// An unreadable authority never returns a healthy empty queue.
				}
				if (process.connected)
					process.send?.({ type: 'studio:inbox', requestId: message.requestId, summary }, () => {});
				return;
			}
			desktopReviews.receive(message);
		});
	}
}

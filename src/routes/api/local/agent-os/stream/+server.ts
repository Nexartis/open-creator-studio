// SPDX-License-Identifier: MIT
// AG-UI / OAEI Server-Sent Events stream for live Co-Drive presence, spotlight, receipts, and UI commands.
// Hardened with Last-Event-ID replay, subscriber cap, abort cleanup, and zero-leak timer teardown.

import type { RequestHandler } from './$types';
import {
	formatSseEvent,
	redactEventForClient,
	redactSnapshotForClient
} from '@open-creator-studio/agent-os/session-hub';
import { desktopReviews } from '$lib/server/agent-os/desktop-review';
import { getAgentOsHub, getAgentOsDoorRouter } from '$lib/server/agent-os/hub';
import { guardLoopbackRequest, guardOperatorControlRequest } from '$lib/server/loopback-guard';

const MAX_SSE_SUBSCRIBERS = 32;

export const GET: RequestHandler = async (event) => {
	const { request } = event;
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/stream' });
	if (blocked) return blocked;
	const doorId = event.url.searchParams.get('window');
	if (doorId !== null) {
		const refused = guardOperatorControlRequest(event);
		if (refused) return refused;
		if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(doorId)) {
			return new Response(null, { status: 400 });
		}
	}
	const hub = getAgentOsHub();

	if (hub.getSubscriberCount() >= MAX_SSE_SUBSCRIBERS) {
		return new Response(
			JSON.stringify({ ok: false, code: 'sse_subscriber_limit', error: 'Too many active SSE subscribers.' }),
			{ status: 429, headers: { 'content-type': 'application/json' } }
		);
	}

	const rawLastEventId = request.headers.get('last-event-id')?.trim();
	const lastSeq = rawLastEventId && /^\d+$/.test(rawLastEventId) ? Number(rawLastEventId) : 0;

	const encoder = new TextEncoder();
	let detachReview: (() => void) | null = null;
	let unsubscribe: (() => void) | null = null;
	let heartbeat: ReturnType<typeof setInterval> | null = null;
	let cleaned = false;

	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		detachReview?.();
		if (heartbeat) {
			clearInterval(heartbeat);
			heartbeat = null;
		}
		if (unsubscribe) {
			unsubscribe();
			unsubscribe = null;
		}
	};

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const sendRaw = (chunk: string) => {
				if (cleaned) return;
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					cleanup();
				}
			};

			// Send initial full snapshot immediately
			const initialEvent = {
				type: 'SNAPSHOT' as const,
				sessionId: hub.sessionId,
				seq: hub.getLatestSeq(),
				timestamp: new Date().toISOString(),
				payload: { snapshot: redactSnapshotForClient(hub.getSnapshot()) }
			};
			sendRaw(formatSseEvent(initialEvent));

			// Replay any missed events when client reconnects with Last-Event-ID
			if (lastSeq > 0) {
				for (const missed of hub.getEventsSince(lastSeq)) {
					if (
						missed.type === 'UI_COMMAND' &&
						(missed.payload.command === 'studio.reviewApproval' ||
							missed.payload.command === 'studio.openApprovals')
					)
						continue;
					sendRaw(formatSseEvent(redactEventForClient(missed)));
				}
			}

			unsubscribe = hub.subscribe((event) => {
				if (
					event.type === 'UI_COMMAND' &&
					(event.payload.command === 'studio.reviewApproval' ||
						event.payload.command === 'studio.openApprovals')
				) {
					const args = event.payload.args as Record<string, unknown> | undefined;
					if (!doorId || args?.windowId !== doorId) return;
				}
				const frame = redactEventForClient(event);
				// Keep summaries out of the shared event history. Reconnect already sends
				// a current snapshot, so replayed notifications need no additional data.
				if (
					event.type === 'DELEGATED_APPROVAL_UPDATED' ||
					event.type === 'PLAYLIST_REVIEW_UPDATED' ||
					event.type === 'DOOR_PRESENCE_UPDATE'
				) {
					const snapshot = redactSnapshotForClient(hub.getSnapshot());
					if (event.type === 'PLAYLIST_REVIEW_UPDATED') {
						frame.payload.stagedPlaylistReviews = snapshot.stagedPlaylistReviews;
					} else if (event.type === 'DELEGATED_APPROVAL_UPDATED') {
						frame.payload.delegatedApprovals = snapshot.delegatedApprovals;
					} else {
						frame.payload.doorPresence = snapshot.doorPresence;
					}
				}
				sendRaw(formatSseEvent(frame));
			});

			if (doorId) detachReview = desktopReviews.connect(hub, getAgentOsDoorRouter(), doorId);
			heartbeat = setInterval(() => {
				sendRaw(`: heartbeat ${Date.now()}\n\n`);
			}, 15_000);

			request.signal.addEventListener('abort', cleanup, { once: true });
		},
		cancel() {
			cleanup();
		}
	});

	return new Response(stream, {
		headers: {
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-cache, no-transform',
			connection: 'keep-alive',
			'x-accel-buffering': 'no'
		}
	});
};

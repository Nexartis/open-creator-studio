// SPDX-License-Identifier: MIT
// AG-UI / OAEI Server-Sent Events stream for live Co-Drive presence, spotlight, receipts, and UI commands.

import type { RequestHandler } from './$types';
import { getAgentOsHub } from '$lib/server/agent-os/hub';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';
import { formatSseEvent } from '../../../../../../packages/agent-os/src/session-hub.ts';

export const GET: RequestHandler = async ({ request }) => {
	const blocked = guardLoopbackRequest(request, { pathname: '/api/local/agent-os/stream' });
	if (blocked) return blocked;
	const hub = getAgentOsHub();
	const encoder = new TextEncoder();
	let unsubscribe: (() => void) | null = null;
	let heartbeat: ReturnType<typeof setInterval> | null = null;

	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const sendRaw = (chunk: string) => {
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					// stream closed
				}
			};

			// Send initial full snapshot immediately
			const initialEvent = {
				type: 'SNAPSHOT' as const,
				sessionId: hub.sessionId,
				seq: 0,
				timestamp: new Date().toISOString(),
				payload: { snapshot: hub.getSnapshot() }
			};
			sendRaw(formatSseEvent(initialEvent));

			unsubscribe = hub.subscribe((event) => {
				sendRaw(formatSseEvent(event));
			});

			heartbeat = setInterval(() => {
				sendRaw(`: heartbeat ${Date.now()}\n\n`);
			}, 15_000);
		},
		cancel() {
			if (heartbeat) clearInterval(heartbeat);
			if (unsubscribe) unsubscribe();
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

// SPDX-License-Identifier: MIT
// Plugin HTTP Sub-Router (`/api/plugins/[pluginId]/[...path]`).
// Dispatches authenticated loopback requests directly to active external add-on packages.

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { dispatchPluginHttpRequest } from '$lib/server/plugins/manager';

async function handlePluginRequest(
	event: Parameters<RequestHandler>[0]
): Promise<Response> {
	const pluginId = (event.params.pluginId ?? '').trim();
	const subPath = event.params.path ?? '';
	if (!pluginId || !/^[a-z0-9][a-z0-9._-]*$/i.test(pluginId)) {
		return json({ ok: false, error: 'invalid_plugin_id' }, { status: 400 });
	}

	const query: Record<string, string> = {};
	for (const [k, v] of event.url.searchParams.entries()) {
		query[k] = v;
	}

	let body: unknown = undefined;
	if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
		body = await event.request.json().catch(() => ({}));
	}

	const headers: Record<string, string> = {};
	event.request.headers.forEach((v, k) => {
		headers[k.toLowerCase()] = v;
	});

	const res = await dispatchPluginHttpRequest(pluginId, {
		method: event.request.method,
		path: subPath,
		query,
		body,
		headers
	});
	return json(res.body, { status: res.status });
}

export const GET: RequestHandler = (event) => handlePluginRequest(event);
export const POST: RequestHandler = (event) => handlePluginRequest(event);
export const PUT: RequestHandler = (event) => handlePluginRequest(event);
export const PATCH: RequestHandler = (event) => handlePluginRequest(event);
export const DELETE: RequestHandler = (event) => handlePluginRequest(event);

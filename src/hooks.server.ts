// SPDX-License-Identifier: MIT
// SvelteKit server hook enforcing strict loopback Host/Origin/CSRF protection across all local routes.

import type { Handle } from '@sveltejs/kit/hooks';
import { guardLoopbackRequest } from '$lib/server/loopback-guard';

export const handle: Handle = async ({ event, resolve }) => {
	const pathname = event.url.pathname;
	const isMcp = pathname === '/api/mcp' || pathname.startsWith('/api/mcp/');
	const blocked = guardLoopbackRequest(event.request, { pathname, isMcp });
	if (blocked) {
		return blocked;
	}
	return resolve(event);
};

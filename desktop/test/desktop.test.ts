// SPDX-License-Identifier: MIT
import {
	BUNDLED_RUNTIME_PORT,
	createGatewayHandler,
	DESKTOP_GATEWAY_PORT,
	DEV_RUNTIME_PORT,
	resolveDataDir,
	WINDOW_CONFIG
} from '../main.ts';
import { probeHttpOrigin, STUDIO_SERVICE_ID } from '../src/attach.ts';

function assert(cond: unknown, msg: string): void {
	if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

Deno.test('desktop window and port defaults are configured for Open Creator Studio', () => {
	assert(WINDOW_CONFIG.title === 'Open Creator Studio', 'window title mismatch');
	assert(DESKTOP_GATEWAY_PORT === 5186, 'gateway port mismatch');
	assert(BUNDLED_RUNTIME_PORT === 5195, 'bundled port mismatch');
	assert(DEV_RUNTIME_PORT === 5185, 'dev port mismatch');
	assert(STUDIO_SERVICE_ID === 'open-creator-studio', 'service id mismatch');
	assert(resolveDataDir().includes('open-creator-studio') || resolveDataDir().includes('Open Creator Studio'), 'data dir mismatch');
});

Deno.test('gateway handler serves /health directly without upstream dependency', async () => {
	const handler = createGatewayHandler('http://127.0.0.1:59999');
	const res = await handler(new Request('http://127.0.0.1:5186/health'));
	assert(res.status === 200, 'health status should be 200');
	const body = await res.json();
	assert(body.ok === true, 'health ok should be true');
	assert(body.service === 'open-creator-studio-desktop', 'service name mismatch');
});

Deno.test('probeHttpOrigin rejects non-loopback origins', async () => {
	const ok = await probeHttpOrigin('https://example.com');
	assert(ok === false, 'remote origin must be rejected');
});

Deno.test('gateway handler blocks DNS-rebinding Host, cross-origin Origin, and cross-site mutations', async () => {
	const handler = createGatewayHandler('http://127.0.0.1:59999');

	const rebindRes = await handler(
		new Request('http://127.0.0.1:5186/api/projects', {
			headers: { host: 'attacker.example:5186' }
		})
	);
	assert(rebindRes.status === 403, `expected 403 for non-loopback Host, got ${rebindRes.status}`);

	const crossOriginRes = await handler(
		new Request('http://127.0.0.1:5186/api/projects', {
			method: 'POST',
			headers: { host: '127.0.0.1:5186', origin: 'http://127.0.0.1:3000' }
		})
	);
	assert(crossOriginRes.status === 403, `expected 403 for cross-port Origin, got ${crossOriginRes.status}`);

	const crossSiteRes = await handler(
		new Request('http://127.0.0.1:5186/api/projects', {
			method: 'POST',
			headers: { host: '127.0.0.1:5186', 'sec-fetch-site': 'cross-site' }
		})
	);
	assert(crossSiteRes.status === 403, `expected 403 for cross-site POST, got ${crossSiteRes.status}`);
});

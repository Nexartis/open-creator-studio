// SPDX-License-Identifier: MIT
import { mediaPath, missingRenderFilters } from '../src/media-path.mjs';
import { readDesktopProfile } from '../src/profile-reader.ts';
import {
	BUNDLED_RUNTIME_PORT,
	createGatewayHandler,
	desktopMediaTools,
	DESKTOP_GATEWAY_FALLBACK_PORT,
	DESKTOP_GATEWAY_PORT,
	DEV_RUNTIME_PORT,
	resolveDataDir,
	WINDOW_CONFIG
} from '../main.ts';
import { desktopGatewayProfile } from '../src/gateway-profile.ts';
import { probeHttpOrigin, STUDIO_SERVICE_ID } from '../src/attach.ts';

function assert(cond: unknown, msg: string): void {
	if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

Deno.test('desktop window and port defaults are configured for Human Creativity Studio', () => {
	assert(WINDOW_CONFIG.title === 'Human Creativity Studio', 'window title mismatch');
	assert(DESKTOP_GATEWAY_PORT === 5185, 'gateway port mismatch');
	assert(DESKTOP_GATEWAY_FALLBACK_PORT === 5186, 'gateway fallback port mismatch');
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
		new Request('http://127.0.0.1:5185/api/projects', {
			method: 'POST',
			headers: { host: '127.0.0.1:5185', 'sec-fetch-site': 'cross-site' }
		})
	);
	assert(crossSiteRes.status === 403, `expected 403 for cross-site POST, got ${crossSiteRes.status}`);
});

Deno.test('gateway handler preserves Content-Length on HTTP 206 Range and streams SSE + pairing routes', async () => {
	const controller = new AbortController();
	const upstream = Deno.serve(
		{ hostname: '127.0.0.1', port: 0, signal: controller.signal },
		(req) => {
			const url = new URL(req.url);
			if (url.pathname === '/api/media') {
				const slice = new TextEncoder().encode('0123456789');
				return new Response(slice, {
					status: 206,
					headers: {
						'content-type': 'video/mp4',
						'content-length': String(slice.byteLength),
						'content-range': 'bytes 0-9/100',
						'accept-ranges': 'bytes'
					}
				});
			}
			if (url.pathname === '/api/local/agent-os/stream') {
				return new Response('event: SNAPSHOT\ndata: {"ok":true}\n\n', {
					status: 200,
					headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }
				});
			}
			if (url.pathname === '/api/assets' && req.method === 'POST') {
				return Response.json({
					origin: req.headers.get('origin'),
					forwardedHost: req.headers.get('x-forwarded-host'),
					forwardedProto: req.headers.get('x-forwarded-proto')
				});
			}
			return new Response(`ok:${url.pathname}${url.search}`, { status: 200 });
		}
	);
	try {
		const port = (upstream.addr as Deno.NetAddr).port;
		const handler = createGatewayHandler(`http://127.0.0.1:${port}`);

		const rangeRes = await handler(
			new Request('http://127.0.0.1:5185/api/media?path=clip.mp4', {
				headers: { host: '127.0.0.1:5185', range: 'bytes=0-9' }
			})
		);
		assert(rangeRes.status === 206, `expected 206, got ${rangeRes.status}`);
		assert(rangeRes.headers.get('content-length') === '10', 'Content-Length must be preserved on 206 Range');
		assert(rangeRes.headers.get('content-range') === 'bytes 0-9/100', 'Content-Range must be preserved');
		assert((await rangeRes.text()) === '0123456789', 'Range body mismatch');

		const sseRes = await handler(
			new Request('http://127.0.0.1:5185/api/local/agent-os/stream', {
				headers: { host: '127.0.0.1:5185', accept: 'text/event-stream' }
			})
		);
		assert(sseRes.status === 200, 'SSE should return 200');
		assert(sseRes.headers.get('content-type')?.includes('text/event-stream'), 'SSE content-type mismatch');
		assert((await sseRes.text()).includes('event: SNAPSHOT'), 'SSE payload mismatch');

		const pairRes = await handler(
			new Request('http://127.0.0.1:5185/?pair=1', {
				headers: { host: '127.0.0.1:5185' }
			})
		);
		assert(pairRes.status === 200, 'Pairing route should return 200');
		assert((await pairRes.text()) === 'ok:/?pair=1', 'Pairing query string should pass through');

		const csrfRes = await handler(
			new Request('http://127.0.0.1:5185/api/assets', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5185',
					origin: 'http://127.0.0.1:5185',
					'content-type': 'application/json'
				},
				body: JSON.stringify({ test: true })
			})
		);
		assert(csrfRes.status === 200, 'Proxied POST should return 200');
		const csrfHeaders = (await csrfRes.json()) as {
			origin: string | null;
			forwardedHost: string | null;
			forwardedProto: string | null;
		};
		assert(
			csrfHeaders.origin === 'http://127.0.0.1:5185',
			`Origin must match X-Forwarded-Host for adapter-node CSRF, got ${csrfHeaders.origin}`
		);
		assert(csrfHeaders.forwardedHost === '127.0.0.1:5185', 'X-Forwarded-Host mismatch');
		assert(csrfHeaders.forwardedProto === 'http', 'X-Forwarded-Proto mismatch');

		// Non-media JSON route retains 32 MiB budget -> 413 payload_too_large
		const oversizedJsonRes = await handler(
			new Request('http://127.0.0.1:5185/api/projects', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5185',
					origin: 'http://127.0.0.1:5185',
					'content-type': 'application/json',
					'content-length': String(64 * 1024 * 1024)
				}
			})
		);
		assert(
			oversizedJsonRes.status === 413,
			`expected 413 for oversized non-media JSON request, got ${oversizedJsonRes.status}`
		);

		// Streaming multipart media upload on POST /api/assets bypasses 32 MiB gateway cap
		const largeMultipartRes = await handler(
			new Request('http://127.0.0.1:5185/api/assets', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5185',
					origin: 'http://127.0.0.1:5185',
					'content-type': 'multipart/form-data; boundary=----ocsTestBoundary',
					'content-length': String(64 * 1024 * 1024)
				}
			})
		);
		assert(
			largeMultipartRes.status === 200,
			`expected 200 passthrough for large multipart /api/assets, got ${largeMultipartRes.status}`
		);
	} finally {
		controller.abort();
		await upstream.finished;
	}
});

Deno.test('desktop gateway profile never mixes a bearer and destination across sources', () => {
	const file = {
		GEN_AI_GATEWAY_URL: 'https://gateway.example.test',
		GEN_AI_GATEWAY_ID: 'studio',
		GEN_AI_GATEWAY_MODEL: '@cf/test/example',
		GEN_AI_TENANT_ID: 'tenant',
		GEN_AI_API_TOKEN: 'fixture-only',
		UNRELATED: 'ignored'
	};
	const fromFile = desktopGatewayProfile(() => undefined, file);
	assert(Object.keys(fromFile).length === 5 && !('UNRELATED' in fromFile), 'profile allowlist');
	for (const field of Object.keys(fromFile)) {
		const mixed = desktopGatewayProfile((key) => key === field ? 'override' : undefined, file);
		assert(Object.keys(mixed).length === 0, 'partial process profile must prevent fallback');
	}
	const env = desktopGatewayProfile((key) => fromFile[key], { GEN_AI_GATEWAY_URL: 'https://other.example.test' });
	assert(env.GEN_AI_GATEWAY_URL === file.GEN_AI_GATEWAY_URL, 'all fields must come from the process');
});

Deno.test('desktop profile reads a bounded regular file and refuses non-private Unix profiles', () => {
	const dir = Deno.makeTempDirSync();
	const path = dir + '/env';
	try {
		Deno.writeTextFileSync(path, 'LANG="en_US"\n', { mode: 0o600 });
		if (Deno.build.os !== 'windows') Deno.chmodSync(path, 0o600);
		const result = readDesktopProfile(path);
		assert(result.values.LANG === 'en_US', 'private regular file read');
		assert(result.ownerOnly === (Deno.build.os !== 'windows'), 'managed profile eligibility');
		if (Deno.build.os !== 'windows') {
			Deno.symlinkSync(path, dir + '/alias');
			assert(!readDesktopProfile(dir + '/alias').values.LANG, 'refuse symlink');
			Deno.chmodSync(path, 0o644);
			assert(!readDesktopProfile(path).values.LANG, 'refuse exposed file');
			Deno.chmodSync(path, 0o600);
		}
		Deno.writeTextFileSync(path, 'LANG=en_US\n' + ' '.repeat(65536));
		assert(!readDesktopProfile(path).values.LANG, 'refuse oversized profile');
	} finally {
		Deno.removeSync(dir, { recursive: true });
	}
});

Deno.test('bundled runtime preserves media tool overrides without copying unrelated values', () => {
	const profile = {
		OPEN_CREATOR_FFPROBE_PATH: '/media tools/ffprobe',
		OPEN_CREATOR_FFMPEG_PATH: '/media tools/ffmpeg',
		UNRELATED: 'private'
	};
	const env = desktopMediaTools((key) => key === 'OPEN_CREATOR_FFPROBE_PATH' ? '/custom/probe' : undefined, profile);
	assert(env.OPEN_CREATOR_FFPROBE_PATH === '/custom/probe', 'process override wins');
	assert(env.OPEN_CREATOR_FFMPEG_PATH === profile.OPEN_CREATOR_FFMPEG_PATH, 'independent encoder path');
	assert(!('UNRELATED' in env), 'no unrelated profile data');
	const finder = desktopMediaTools(() => undefined, profile);
	assert(finder.OPEN_CREATOR_FFPROBE_PATH === profile.OPEN_CREATOR_FFPROBE_PATH, 'Finder profile');
	assert(Object.keys(desktopMediaTools(() => undefined, {})).length === 0, 'keep PATH lookup by default');
});

Deno.test('Finder finds full Homebrew FFmpeg before the standard build', () => {
	const paths = mediaPath('darwin', '/opt/homebrew/bin:/usr/bin').split(':');
	for (const prefix of ['/opt/homebrew', '/usr/local']) {
		const full = paths.indexOf(prefix + '/opt/ffmpeg-full/bin');
		assert(full >= 0 && full < paths.indexOf(prefix + '/bin'), 'full build must win');
	}
	assert(mediaPath('linux', '/custom') === '/custom', 'preserve non-Mac paths');
});

Deno.test('render checks require filter names, not mentions in descriptions', () => {
	const partial = ' .. ass V->V Render subtitles\n T. drawtext V->V Draw text';
	assert(missingRenderFilters(partial).join() === 'subtitles', 'missing subtitle renderer');
	assert(missingRenderFilters(partial + '\n .. subtitles V->V Render').length === 0, 'complete build');
	assert(missingRenderFilters('').length === 2, 'empty filter list');
});

// SPDX-License-Identifier: MIT
// Open Creator Studio — Native Cross-Platform Desktop Shell (macOS Apple Silicon + Linux Omarchy ARM64/x86_64)
// Uses Deno.serve loopback gateway + Deno.BrowserWindow.navigate so `deno desktop --backend webview`
// always attaches cleanly with zero "Server not ready" / Connection refused states.
import { desktopGatewayProfile } from './src/gateway-profile.ts';
import { dirname, join } from 'node:path';
import { probeHttpOrigin } from './src/attach.ts';

export const WINDOW_CONFIG = {
	title: 'Open Creator Studio',
	width: 1440,
	height: 920
};

export const DESKTOP_GATEWAY_PORT = 5185;
export const DESKTOP_GATEWAY_FALLBACK_PORT = 5186;
export const BUNDLED_RUNTIME_PORT = 5195;
export const DEV_RUNTIME_PORT = 5185;

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_GATEWAY_BODY_BYTES = 32 * 1024 * 1024;

function isValidPort(raw: string | undefined): boolean {
	if (raw === undefined) return true;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function validateGatewayRequest(req: Request): { ok: true; host: string } | { ok: false; status: 403; error: string } {
	const rawHost = req.headers.has('host')
		? (req.headers.get('host') ?? '').trim()
		: (() => {
				try {
					return new URL(req.url).host.trim();
				} catch {
					return '';
				}
			})();
	const hostMatch = LOOPBACK_HOST_RE.exec(rawHost);
	if (!hostMatch || !isValidPort(hostMatch[2])) {
		return { ok: false, status: 403, error: 'non_loopback_host_refused' };
	}

	const method = (req.method || 'GET').toUpperCase();
	const pathname = (() => {
		try {
			return new URL(req.url).pathname;
		} catch {
			return '';
		}
	})();
	const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? '';
	if (secFetchSite === 'cross-site') {
		const secFetchMode = req.headers.get('sec-fetch-mode')?.trim().toLowerCase() ?? '';
		const secFetchDest = req.headers.get('sec-fetch-dest')?.trim().toLowerCase() ?? '';
		const isTopLevelDocNav =
			method === 'GET' &&
			secFetchMode === 'navigate' &&
			secFetchDest === 'document' &&
			!pathname.startsWith('/api/');
		if (!isTopLevelDocNav) {
			return { ok: false, status: 403, error: 'cross_site_request_refused' };
		}
	}

	const origin = req.headers.get('origin');
	if (origin !== null) {
		const trimmed = origin.trim();
		const originMatch = LOOPBACK_ORIGIN_RE.exec(trimmed);
		if (!originMatch || !isValidPort(originMatch[2])) {
			return { ok: false, status: 403, error: 'non_loopback_origin_refused' };
		}
		try {
			const originHost = new URL(trimmed).host.toLowerCase();
			if (originHost !== rawHost.toLowerCase()) {
				return { ok: false, status: 403, error: 'cross_origin_host_mismatch' };
			}
		} catch {
			return { ok: false, status: 403, error: 'invalid_origin_refused' };
		}
	}

	return { ok: true, host: rawHost };
}

function exists(path: string): boolean {
	try {
		Deno.statSync(path);
		return true;
	} catch {
		return false;
	}
}

export function resolveDataDir(): string {
	const explicit = Deno.env.get('OPEN_CREATOR_DATA_DIR')?.trim();
	if (explicit) return explicit;
	const home = Deno.env.get('HOME') ?? Deno.env.get('USERPROFILE') ?? Deno.cwd();
	if (Deno.build.os === 'darwin') {
		return join(home, 'Library', 'Application Support', 'Open Creator Studio');
	}
	if (Deno.build.os === 'windows') {
		const appData = Deno.env.get('LOCALAPPDATA')?.trim() || Deno.env.get('APPDATA')?.trim() || join(home, 'AppData', 'Local');
		return join(appData, 'Open Creator Studio', 'data');
	}
	const xdg = Deno.env.get('XDG_DATA_HOME')?.trim();
	return join(
		xdg && xdg.length > 0 ? xdg : join(home, '.local', 'share'),
		'open-creator-studio',
		'data'
	);
}

function findBundledRuntime(): { runtimeRoot: string; nodePath: string; entryPath: string } | null {
	const execPath = Deno.execPath();
	const execDir = dirname(execPath);
	const parentDir = dirname(execDir);
	const explicit = Deno.env.get('OPEN_CREATOR_RUNTIME_ROOT')?.trim();
	const nodeBin = Deno.build.os === 'windows' ? 'node.exe' : 'node';
	const candidates = [
		...(explicit ? [explicit] : []),
		join(parentDir, 'Resources', 'StudioRuntime'),
		join(execDir, 'StudioRuntime'),
		join(parentDir, 'StudioRuntime')
	];
	for (const runtimeRoot of candidates) {
		const nodePath = join(runtimeRoot, nodeBin);
		const entryPath = join(runtimeRoot, 'build', 'index.js');
		if (exists(nodePath) && exists(entryPath)) {
			return { runtimeRoot, nodePath, entryPath };
		}
	}
	return null;
}

async function startRuntime(): Promise<{ origin: string; stop: () => void }> {
	const devOrigin = `http://127.0.0.1:${DEV_RUNTIME_PORT}`;
	if (await probeHttpOrigin(devOrigin, 400)) {
		console.log(`[open-creator-desktop] attached to dev runtime at ${devOrigin}`);
		return { origin: devOrigin, stop: () => {} };
	}

	const bundledOrigin = `http://127.0.0.1:${BUNDLED_RUNTIME_PORT}`;
	if (await probeHttpOrigin(bundledOrigin, 400)) {
		console.log(`[open-creator-desktop] attached to running bundled runtime at ${bundledOrigin}`);
		return { origin: bundledOrigin, stop: () => {} };
	}

	const plan = findBundledRuntime();
	if (!plan) {
		throw new Error('bundled_runtime_absent: run pnpm run desktop:install or pnpm run dev first');
	}

	const dataDir = resolveDataDir();
	Deno.mkdirSync(dataDir, { recursive: true });
	const home = Deno.env.get('HOME') ?? Deno.env.get('USERPROFILE') ?? dataDir;

	const envFilePath =
		Deno.build.os === 'windows'
			? join(
					Deno.env.get('LOCALAPPDATA')?.trim() ||
						Deno.env.get('APPDATA')?.trim() ||
						join(home, 'AppData', 'Local'),
					'Open Creator Studio',
					'env'
				)
			: join(
					Deno.env.get('XDG_CONFIG_HOME')?.trim() || join(home, '.config'),
					'open-creator-studio',
					'env'
				);
	const fileEnv: Record<string, string> = {};
	let ownerOnlyProfile = false;
	try {
		const stat = Deno.lstatSync(envFilePath);
		if (stat.isFile && !stat.isSymlink) {
			const raw = Deno.readTextFileSync(envFilePath);
			for (const rawLine of raw.split('\n')) {
				const line = rawLine.trim();
				if (!line || line.startsWith('#')) continue;
				const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
				if (!match) continue;
				let val = match[2];
				if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
					val = val.slice(1, -1);
				}
				fileEnv[match[1]] = val;
			}
			// If a custom launcher omits sys=uid, only the managed profile stays disabled.
			ownerOnlyProfile = Deno.build.os !== 'windows' && stat.uid === Deno.uid() &&
				stat.mode !== null && (stat.mode & 0o077) === 0;
		}
	} catch {
		// env file optional
	}

	const passthroughEnvKeys = [
		'DBUS_SESSION_BUS_ADDRESS',
		'XDG_DATA_HOME',
		'XDG_CONFIG_HOME',
		'XDG_CACHE_HOME',
		'XDG_RUNTIME_DIR',
		'DISPLAY',
		'WAYLAND_DISPLAY',
		'OPEN_CREATOR_TOOLBOX_DIR',
		'OPEN_CREATOR_TOOLBOX_ROOT',
		'OPEN_CREATOR_EXTRA_TOOLBOX_DIRS',
		'OPEN_CREATOR_MODELS_ROOT',
		'OPEN_CREATOR_EXTRA_MODEL_DIRS',
		'OPEN_CREATOR_ENGINES_DIRS',
		'OPEN_CREATOR_LOW_VRAM',
		'OPEN_CREATOR_MEDIA_ROOTS',
		'NEXARTIS_MEDIA_ROOTS',
		'OPEN_CREATOR_FFMPEG_PATH',
		'OPEN_CREATOR_VAAPI_DEVICE',
		'OPEN_CREATOR_LOG_LEVEL',
		'OLLAMA_HOST',
		'COMFYUI_URL',
		'CUBICUBE_CONTROL_PLANE_URL',
		'OPEN_CREATOR_TRUSTED_CUBI_ORIGINS',
		'OPEN_CREATOR_STUDIO_SYNC_ORIGIN',
		'OPEN_CREATOR_WORKSPACE_ROOT',
		'CUBI_BEARER_TOKEN',
		'CUBI_REFRESH_TOKEN',
		'CUBICUBE_AGENT_TOKEN',
		'OPEN_CREATOR_ALLOW_LOCAL_CUBICUBE_HTTP',
		'OPEN_CREATOR_DISABLE_OS_KEYRING',
		'OPEN_CREATOR_VIVIX_READS',
		'USERPROFILE',
		'APPDATA',
		'LOCALAPPDATA',
		'SystemRoot',
		'PATHEXT'
	];

	const childEnv: Record<string, string> = {
		HOME: home,
		// Finder's default PATH omits Homebrew, where Apple Silicon installs FFmpeg.
		PATH: Deno.build.os === 'darwin'
			? (Deno.env.get('PATH') || '/usr/bin:/bin') + ':/opt/homebrew/bin:/usr/local/bin'
			: Deno.env.get('PATH') ?? '/usr/local/bin:/usr/bin:/bin',
		PORT: String(BUNDLED_RUNTIME_PORT),
		HOST: '127.0.0.1',
		HOST_HEADER: 'x-forwarded-host',
		PROTOCOL_HEADER: 'x-forwarded-proto',
		BODY_SIZE_LIMIT: 'Infinity',
		OPEN_CREATOR_DATA_DIR: dataDir,
		OPEN_CREATOR_RUNTIME_ROOT: plan.runtimeRoot,
		OPEN_CREATOR_MEDIA_ROOT:
			Deno.env.get('OPEN_CREATOR_MEDIA_ROOT') ?? join(home, 'Media', 'open-creator-studio')
	};
	for (const key of passthroughEnvKeys) {
		const val = Deno.env.get(key) ?? fileEnv[key];
		if (val) childEnv[key] = val;
	}
	Object.assign(childEnv, desktopGatewayProfile((name) => Deno.env.get(name), ownerOnlyProfile ? fileEnv : {}));
	const cubiUrl = Deno.env.get('OPEN_CREATOR_STUDIO_CUBI_URL')?.trim() || fileEnv.OPEN_CREATOR_STUDIO_CUBI_URL;
	if (cubiUrl) {
		childEnv.OPEN_CREATOR_STUDIO_CUBI_URL = cubiUrl;
	}

	const child = new Deno.Command(plan.nodePath, {
		args: [plan.entryPath],
		cwd: dataDir,
		env: childEnv,
		stdout: 'inherit',
		stderr: 'inherit'
	}).spawn();

	let childExitCode: number | null = null;
	void child.status.then((status) => {
		childExitCode = status.code;
	});

	const started = Date.now();
	while (Date.now() - started < 30_000) {
		if (childExitCode !== null) {
			throw new Error(`bundled_runtime_exited_early:${childExitCode}`);
		}
		if (await probeHttpOrigin(bundledOrigin, 800)) {
			console.log(`[open-creator-desktop] bundled runtime ready at ${bundledOrigin}`);
			return {
				origin: bundledOrigin,
				stop: () => {
					try {
						child.kill('SIGTERM');
					} catch {
						// already exited
					}
				}
			};
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	try {
		child.kill('SIGTERM');
	} catch {
		// ignore
	}
	throw new Error('bundled_runtime_timeout');
}

export function createGatewayHandler(targetOrigin: string): (req: Request) => Promise<Response> {
	return async (req: Request): Promise<Response> => {
		const guard = validateGatewayRequest(req);
		if (!guard.ok) {
			return Response.json({ ok: false, error: guard.error }, { status: guard.status });
		}

		const url = new URL(req.url);
		if (url.pathname === '/health') {
			return Response.json({
				ok: true,
				service: 'open-creator-studio-desktop',
				platform: Deno.build.os,
				arch: Deno.build.arch,
				targetOrigin
			});
		}

		const isStreamingMediaUpload =
			req.method.toUpperCase() === 'POST' &&
			url.pathname === '/api/assets' &&
			(req.headers.get('content-type') ?? '').toLowerCase().includes('multipart/form-data');

		const contentLength = Number(req.headers.get('content-length') ?? '0');
		if (
			!isStreamingMediaUpload &&
			Number.isFinite(contentLength) &&
			contentLength > MAX_GATEWAY_BODY_BYTES
		) {
			return Response.json({ ok: false, error: 'payload_too_large' }, { status: 413 });
		}

		const upstreamUrl = new URL(`${url.pathname}${url.search}`, targetOrigin);
		const headers = new Headers(req.headers);
		// Safe to forward validated loopback Host/Origin ONLY AFTER validateGatewayRequest verified
		// loopback Host + matching Origin. Keep Origin aligned with X-Forwarded-Host so SvelteKit's
		// adapter-node CSRF check (which derives url.origin from X-Forwarded-Host/Proto) matches.
		headers.set('host', new URL(targetOrigin).host);
		headers.set('x-forwarded-host', guard.host);
		headers.set('x-forwarded-proto', 'http');
		if (req.headers.has('origin')) {
			headers.set('origin', `http://${guard.host}`);
		}
		headers.delete('accept-encoding');
		headers.delete('connection');

		const hasBody = req.method !== 'GET' && req.method !== 'HEAD';

		try {
			const res = await fetch(upstreamUrl, {
				method: req.method,
				headers,
				body: hasBody ? req.body : undefined,
				signal: req.signal,
				redirect: 'manual'
			});
			const outHeaders = new Headers(res.headers);
			// Only drop Content-Length when Deno decoded a compressed upstream body;
			// keep Content-Length intact for HTTP 206 Range / uncompressed media streams.
			if (res.headers.has('content-encoding')) {
				outHeaders.delete('content-encoding');
				outHeaders.delete('content-length');
			}
			outHeaders.delete('transfer-encoding');
			outHeaders.delete('connection');
			return new Response(res.body, {
				status: res.status,
				statusText: res.statusText,
				headers: outHeaders
			});
		} catch (error) {
			return Response.json(
				{
					ok: false,
					error: 'studio_runtime_unreachable',
					detail: error instanceof Error ? error.message : String(error)
				},
				{ status: 503 }
			);
		}
	};
}

async function main(): Promise<void> {
	const runtime = await startRuntime();
	const controller = new AbortController();

	let server: Deno.HttpServer | null = null;
	for (const candidatePort of [DESKTOP_GATEWAY_PORT, DESKTOP_GATEWAY_FALLBACK_PORT, 0]) {
		try {
			server = Deno.serve(
				{
					hostname: '127.0.0.1',
					port: candidatePort,
					signal: controller.signal
				},
				createGatewayHandler(runtime.origin)
			);
			break;
		} catch {
			// Port busy — try next fallback port
		}
	}
	if (!server) {
		throw new Error('desktop_gateway_bind_failed');
	}

	const activePort = (server.addr as Deno.NetAddr).port;
	const appUrl = `http://127.0.0.1:${activePort}/`;
	console.log(`[open-creator-desktop] local gateway ready at ${appUrl} -> ${runtime.origin}`);

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`[open-creator-desktop] received ${signal}; shutting down`);
		try {
			controller.abort();
			await server.shutdown();
		} catch {
			// ignore
		}
		runtime.stop();
		Deno.exit(0);
	};

	for (const sig of ['SIGINT', 'SIGTERM'] as const) {
		try {
			Deno.addSignalListener(sig, () => {
				void shutdown(sig);
			});
		} catch {
			// unsupported signal
		}
	}

	const BrowserWindow = (globalThis as { Deno?: { BrowserWindow?: new (opts: typeof WINDOW_CONFIG) => { navigate: (u: string) => Promise<void> } } }).Deno?.BrowserWindow;
	if (typeof BrowserWindow === 'function') {
		const win = new BrowserWindow({ ...WINDOW_CONFIG });
		await win.navigate(appUrl);
		console.log(`[open-creator-desktop] native desktop window navigated to ${appUrl}`);
	} else {
		console.log(`[open-creator-desktop] headless gateway active at ${appUrl}`);
	}

	await server.finished;
}

if (import.meta.main) {
	await main();
}

// SPDX-License-Identifier: MIT
// Open Creator Studio — Native Cross-Platform Desktop Shell (macOS Apple Silicon + Linux Omarchy ARM64/x86_64)
// Uses Deno.serve loopback gateway + Deno.BrowserWindow.navigate so `deno desktop --backend webview`
// always attaches cleanly with zero "Server not ready" / Connection refused states.
import { dirname, join } from 'node:path';

export const WINDOW_CONFIG = {
	title: 'Open Creator Studio',
	width: 1440,
	height: 920
};

export const DESKTOP_GATEWAY_PORT = 5186;
export const BUNDLED_RUNTIME_PORT = 5195;
export const DEV_RUNTIME_PORT = 5185;

function exists(path: string): boolean {
	try {
		Deno.statSync(path);
		return true;
	} catch {
		return false;
	}
}

async function probe(origin: string, timeoutMs = 800): Promise<boolean> {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetch(`${origin}/api/health`, { signal: ctrl.signal });
		return res.ok;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

export function resolveDataDir(): string {
	const explicit = Deno.env.get('OPEN_CREATOR_DATA_DIR')?.trim();
	if (explicit) return explicit;
	const home = Deno.env.get('HOME') ?? Deno.cwd();
	if (Deno.build.os === 'darwin') {
		return join(home, 'Library', 'Application Support', 'Open Creator Studio');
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
	const candidates = [
		...(explicit ? [explicit] : []),
		join(parentDir, 'Resources', 'StudioRuntime'),
		join(execDir, 'StudioRuntime'),
		join(parentDir, 'StudioRuntime')
	];
	for (const runtimeRoot of candidates) {
		const nodePath = join(runtimeRoot, 'node');
		const entryPath = join(runtimeRoot, 'build', 'index.js');
		if (exists(nodePath) && exists(entryPath)) {
			return { runtimeRoot, nodePath, entryPath };
		}
	}
	return null;
}

async function startRuntime(): Promise<{ origin: string; stop: () => void }> {
	const devOrigin = `http://127.0.0.1:${DEV_RUNTIME_PORT}`;
	if (await probe(devOrigin, 400)) {
		console.log(`[open-creator-desktop] attached to dev runtime at ${devOrigin}`);
		return { origin: devOrigin, stop: () => {} };
	}

	const bundledOrigin = `http://127.0.0.1:${BUNDLED_RUNTIME_PORT}`;
	if (await probe(bundledOrigin, 400)) {
		console.log(`[open-creator-desktop] attached to running bundled runtime at ${bundledOrigin}`);
		return { origin: bundledOrigin, stop: () => {} };
	}

	const plan = findBundledRuntime();
	if (!plan) {
		throw new Error('bundled_runtime_absent: run pnpm run desktop:install or pnpm run dev first');
	}

	const dataDir = resolveDataDir();
	Deno.mkdirSync(dataDir, { recursive: true });
	const home = Deno.env.get('HOME') ?? dataDir;

	const envFilePath = join(
		Deno.env.get('XDG_CONFIG_HOME')?.trim() || join(home, '.config'),
		'open-creator-studio',
		'env'
	);
	const fileEnv: Record<string, string> = {};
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
		}
	} catch {
		// env file optional
	}

	const cubiUrl = Deno.env.get('OPEN_CREATOR_STUDIO_CUBI_URL')?.trim() || fileEnv.OPEN_CREATOR_STUDIO_CUBI_URL;
	const childEnv: Record<string, string> = {
		HOME: home,
		PATH: Deno.env.get('PATH') ?? '/usr/local/bin:/usr/bin:/bin',
		PORT: String(BUNDLED_RUNTIME_PORT),
		HOST: '127.0.0.1',
		ORIGIN: bundledOrigin,
		BODY_SIZE_LIMIT: '32M',
		OPEN_CREATOR_DATA_DIR: dataDir,
		OPEN_CREATOR_MEDIA_ROOT:
			Deno.env.get('OPEN_CREATOR_MEDIA_ROOT') ?? join(home, 'Media', 'open-creator-studio')
	};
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

	const started = Date.now();
	while (Date.now() - started < 30_000) {
		if (await probe(bundledOrigin, 800)) {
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

		const upstreamUrl = new URL(`${url.pathname}${url.search}`, targetOrigin);
		const headers = new Headers(req.headers);
		headers.set('host', new URL(targetOrigin).host);
		headers.set('origin', targetOrigin);
		headers.delete('accept-encoding');

		const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
		const body = hasBody ? await req.arrayBuffer() : undefined;

		try {
			const res = await fetch(upstreamUrl, {
				method: req.method,
				headers,
				body,
				redirect: 'manual'
			});
			const outHeaders = new Headers(res.headers);
			outHeaders.delete('content-encoding');
			outHeaders.delete('content-length');
			outHeaders.delete('transfer-encoding');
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

	let server: Deno.HttpServer;
	try {
		server = Deno.serve(
			{
				hostname: '127.0.0.1',
				port: DESKTOP_GATEWAY_PORT,
				signal: controller.signal
			},
			createGatewayHandler(runtime.origin)
		);
	} catch {
		// Fallback to ephemeral loopback port if 5186 is busy.
		server = Deno.serve(
			{
				hostname: '127.0.0.1',
				port: 0,
				signal: controller.signal
			},
			createGatewayHandler(runtime.origin)
		);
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

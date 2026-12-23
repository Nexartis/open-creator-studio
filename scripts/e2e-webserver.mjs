// SPDX-License-Identifier: MIT
// Isolated Playwright E2E server launcher: boots Open Creator Studio in a disposable temp sandbox
// so E2E tests never mutate the developer's local SQLite DB, media library, or OS keyring,
// and optionally serves a deterministic local mock OCME remix catalog unless E2E_LIVE=1.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_ROOT = join(REPO, 'desktop', 'package', 'runtime');
const ENTRY = join(RUNTIME_ROOT, 'build', 'index.js');

if (!existsSync(ENTRY)) {
	console.error(`[e2e-webserver] Missing staged runtime at ${ENTRY}. Run 'pnpm run desktop:runtime' first.`);
	process.exit(1);
}

const port = process.env.PORT || '5195';
const origin = process.env.ORIGIN || `http://127.0.0.1:${port}`;
const sandbox = mkdtempSync(join(tmpdir(), 'ocs-e2e-sandbox-'));
const dataDir = join(sandbox, 'data');
const mediaRoot = join(sandbox, 'media');
const configHome = join(sandbox, 'config');
mkdirSync(dataDir, { recursive: true });
mkdirSync(mediaRoot, { recursive: true });
mkdirSync(configHome, { recursive: true });

// Deterministic local mock OCME catalog server for offline-safe E2E runs (unless E2E_LIVE=1).
let mockServer = null;
let mockOrigin = null;
if (process.env.E2E_LIVE !== '1') {
	mockServer = createServer((req, res) => {
		const url = new URL(req.url || '/', 'http://127.0.0.1');
		if (url.pathname === '/api/remix-catalog') {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify({
					schema: 'ocme-remix-catalog-v1',
					site: { title: 'Mock Creator Cubi', origin: mockOrigin },
					items: [
						{
							contentDid: 'did:ocme:mock-stem-001',
							title: 'Mock Obsidian Beat Stem (122 BPM)',
							mediaType: 'audio',
							genre: 'Electronic',
							bpm: 122,
							creator: { name: 'Mock Artist', email: 'mock@example.com' },
							licenseRule: {
								schema: 'ocme-license-v1',
								allowRemix: true,
								attributionRequired: true,
								revShareMode: 'fixed_bps',
								fixedBps: 1500
							},
							media: {
								fileName: 'mock-stem.wav',
								mimeType: 'audio/wav',
								downloadUrl: `${mockOrigin}/media/mock-stem.wav`
							}
						}
					]
				})
			);
			return;
		}
		res.writeHead(404, { 'content-type': 'application/json' });
		res.end(JSON.stringify({ ok: false, error: 'not_found' }));
	});
	await new Promise((resolveListen) => {
		mockServer.listen(0, '127.0.0.1', () => {
			const addr = mockServer.address();
			mockOrigin = `http://127.0.0.1:${addr.port}`;
			resolveListen();
		});
	});
}

const child = spawn(process.execPath, [ENTRY], {
	cwd: sandbox,
	env: {
		...process.env,
		OPEN_CREATOR_CLOUD_SANDBOX: sandbox,
		VIVIX_API_KEY: '',
		VIVIX_KEY: '',
		FAL_KEY: 'isolated-test-credential',
		MAX_DAILY_SPEND_USD: '25',
		HOST: '127.0.0.1',
		PORT: String(port),
		ORIGIN: origin,
		OPEN_CREATOR_RUNTIME_ROOT: RUNTIME_ROOT,
		OPEN_CREATOR_DATA_DIR: dataDir,
		OPEN_CREATOR_MEDIA_ROOT: mediaRoot,
		OPEN_CREATOR_MEDIA_ROOTS: '',
		NEXARTIS_MEDIA_ROOTS: '',
		XDG_CONFIG_HOME: configHome,
		OPEN_CREATOR_DISABLE_OS_KEYRING: '1',
		...(mockOrigin ? { OPEN_CREATOR_STUDIO_CUBI_URL: mockOrigin } : {})
	},
	stdio: 'inherit'
});

let cleaning = false;
function cleanup(code = 0) {
	if (cleaning) return;
	cleaning = true;
	try {
		child.kill('SIGTERM');
	} catch {
		// already exited
	}
	try {
		mockServer?.close();
	} catch {
		// ignore
	}
	try {
		rmSync(sandbox, { recursive: true, force: true });
	} catch {
		// best-effort cleanup
	}
	process.exit(code);
}

process.on('SIGINT', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));
child.on('exit', (code) => cleanup(code ?? 0));

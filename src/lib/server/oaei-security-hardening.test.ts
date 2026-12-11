// SPDX-License-Identifier: MIT
// Comprehensive security hardening test suite covering P0-SEC #1-#5, P0-FUNC #6, and P1 plugin enforcement.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PluginManifestSchema } from '@open-creator-studio/plugin-sdk';
import { verifyMasterPack } from '$lib/server/master-pack-qc';
import { upscaleAudioFlashSr } from '$lib/server/audio-ai-suite';
import {
	attachOperatorNonceCookie,
	getOperatorNonce,
	guardLoopbackRequest,
	guardOperatorControlRequest,
	OPERATOR_NONCE_COOKIE,
	OPERATOR_NONCE_HEADER
} from '$lib/server/loopback-guard';
import { isAllowedEngineProgram, loadDeclarativeEngineManifests } from '$lib/server/model-registry';
import { runDeclarativeEnginePlugin } from '$lib/server/provider-runner';
import {
	assertWorkspaceDirInJail,
	cubiCodePreviewStatus,
	cubiCodePull,
	cubiCodePushPreview,
	cubiCodeValidate
} from '$lib/server/cubicube-workspace-client';
import { runScopedAgyAcpTurn } from '$lib/server/agent-os/omarchy-bridge';
import { createPluginHostContextForTests } from '$lib/server/plugins/manager';
import { getAgentOsConsentStore, resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import { POST as chatPost } from '../../routes/api/local/agent-os/chat/+server';
import { POST as connectorsPost } from '../../routes/api/local/agent-os/connectors/+server';
import { POST as selfDevPost } from '../../routes/api/local/agent-os/self-dev/+server';

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function setTempEnv(key: string, value: string | undefined): void {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterEach(() => {
	resetAgentOsSingletons({ persistence: null, consentPath: null });
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
		delete savedEnv[k];
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('P0-SEC #1: master-pack-qc contactSheetPath confinement & read-only default', () => {
	it('blocks contactSheetPath outside mediaRoot and defaults generateContactSheet to false', async () => {
		const mediaDir = makeTempDir('ocs-qc-media-');
		const outsideDir = makeTempDir('ocs-qc-outside-');
		setTempEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
		setTempEnv('OPEN_CREATOR_MEDIA_ROOTS', mediaDir);

		const sampleMp4 = join(mediaDir, 'master.mp4');
		const gen = spawnSync(
			'ffmpeg',
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-y',
				'-f',
				'lavfi',
				'-i',
				'color=c=#142033:s=160x90:r=24:d=1',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=220:sample_rate=48000:duration=1',
				'-vf',
				'scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
				'-c:v',
				'libx264',
				'-preset',
				'ultrafast',
				'-c:a',
				'aac',
				'-color_primaries',
				'bt709',
				'-color_trc',
				'bt709',
				'-colorspace',
				'bt709',
				'-color_range',
				'tv',
				sampleMp4
			],
			{ encoding: 'utf8', timeout: 30_000 }
		);
		expect(gen.status).toBe(0);

		// 1. Default invocation with no contactSheetPath is strictly read-only
		const passive = await verifyMasterPack({ videoPath: sampleMp4 });
		expect(passive.contactSheetPath).toBeNull();
		expect(existsSync(join(mediaDir, 'master-contact-3x3.jpg'))).toBe(false);

		// 2. Arbitrary contactSheetPath outside mediaRoot MUST be rejected before mkdir/ffmpeg
		const evilSheet = join(outsideDir, 'nested', 'escaped-sheet.jpg');
		await expect(
			verifyMasterPack({
				videoPath: sampleMp4,
				generateContactSheet: true,
				contactSheetPath: evilSheet
			})
		).rejects.toThrow(/outside all configured media roots|media_root_escape_refused/i);
		expect(existsSync(join(outsideDir, 'nested'))).toBe(false);

		// 3. Symlink escape inside mediaRoot pointing outside MUST also be rejected
		const linkDir = join(mediaDir, 'escape-link');
		symlinkSync(outsideDir, linkDir);
		await expect(
			verifyMasterPack({
				videoPath: sampleMp4,
				contactSheetPath: join(linkDir, 'pwn.jpg')
			})
		).rejects.toThrow(/outside all configured media roots|media_root_escape_refused/i);
	});
});

describe('P0-SEC #2: audio-ai-suite outputPath confinement', () => {
	it('blocks arbitrary outputPath outside mediaRoot before mkdirSync or worker spawn', async () => {
		const mediaDir = makeTempDir('ocs-audio-media-');
		const outsideDir = makeTempDir('ocs-audio-outside-');
		setTempEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
		setTempEnv('OPEN_CREATOR_MEDIA_ROOTS', mediaDir);

		const inputWav = join(mediaDir, 'take.wav');
		writeFileSync(inputWav, Buffer.alloc(64, 0));

		const evilOut = join(outsideDir, 'new-dir', 'pwn-48k.wav');
		await expect(
			upscaleAudioFlashSr({
				inputAudioPath: inputWav,
				outputPath: evilOut
			})
		).rejects.toThrow(/outside all configured media roots|media_root_escape_refused/i);
		expect(existsSync(join(outsideDir, 'new-dir'))).toBe(false);
	});
});

describe('P0-SEC #3: Operator Nonce anti-self-approval guard & MCP 403 header', () => {
	it('rejects missing or wrong nonce with 403 and accepts valid cookie or X-Studio-Operator-Nonce header', async () => {
		const nonce = getOperatorNonce();
		expect(nonce).toMatch(/^[a-f0-9]{48}$/);

		const makePostReq = (headers?: Record<string, string>) =>
			new Request('http://127.0.0.1:5185/api/local/agent-os/mode', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5185',
					origin: 'http://127.0.0.1:5185',
					'content-type': 'application/json',
					...(headers ?? {})
				},
				body: JSON.stringify({ mode: 'autopilot' })
			});

		// Missing nonce blocked when enforced
		const missingRes = guardOperatorControlRequest(
			{ request: makePostReq() },
			{ pathname: '/api/local/agent-os/mode', enforceInTest: true }
		);
		expect(missingRes).not.toBeNull();
		expect(missingRes?.status).toBe(403);
		expect(await missingRes?.json()).toMatchObject({ ok: false, error: 'operator_nonce_required' });

		// Wrong header nonce blocked even without enforceInTest
		const wrongHeaderRes = guardOperatorControlRequest(
			{ request: makePostReq({ [OPERATOR_NONCE_HEADER]: 'deadbeef'.repeat(6) }) },
			{ pathname: '/api/local/agent-os/mode' }
		);
		expect(wrongHeaderRes?.status).toBe(403);

		// Wrong cookie nonce blocked
		const wrongCookieRes = guardOperatorControlRequest(
			{
				request: makePostReq(),
				cookies: { get: (name) => (name === OPERATOR_NONCE_COOKIE ? 'wrong' : undefined) }
			},
			{ pathname: '/api/local/agent-os/mode', enforceInTest: true }
		);
		expect(wrongCookieRes?.status).toBe(403);

		// Valid cookie via SvelteKit cookies adapter accepted
		const okCookie = guardOperatorControlRequest(
			{
				request: makePostReq(),
				cookies: { get: (name) => (name === OPERATOR_NONCE_COOKIE ? nonce : undefined) }
			},
			{ pathname: '/api/local/agent-os/mode', enforceInTest: true }
		);
		expect(okCookie).toBeNull();

		// Valid Cookie header accepted
		const okRawCookie = guardOperatorControlRequest(
			{
				request: makePostReq({ cookie: `${OPERATOR_NONCE_COOKIE}=${nonce}` })
			},
			{ pathname: '/api/local/agent-os/mode', enforceInTest: true }
		);
		expect(okRawCookie).toBeNull();

		// Valid X-Studio-Operator-Nonce header accepted
		const okHeader = guardOperatorControlRequest(
			{ request: makePostReq({ [OPERATOR_NONCE_HEADER]: nonce }) },
			{ pathname: '/api/local/agent-os/mode', enforceInTest: true }
		);
		expect(okHeader).toBeNull();

		// attachOperatorNonceCookie sets HttpOnly, SameSite=Strict, Path=/
		const setCalls: Array<{ name: string; value: string; opts: Record<string, unknown> }> = [];
		attachOperatorNonceCookie({
			url: new URL('http://127.0.0.1:5185/'),
			cookies: {
				get: () => undefined,
				set: (name, value, opts) => setCalls.push({ name, value, opts })
			}
		});
		expect(setCalls).toHaveLength(1);
		expect(setCalls[0]).toMatchObject({
			name: OPERATOR_NONCE_COOKIE,
			value: nonce,
			opts: { path: '/', httpOnly: true, sameSite: 'strict', secure: false }
		});
	});

	it('includes mcp-protocol-version on /api/mcp 403 and enforces consent on connector uninstall', async () => {
		const mcpBlocked = guardLoopbackRequest(
			new Request('http://127.0.0.1:5185/api/mcp', {
				method: 'POST',
				headers: { host: 'evil.example' }
			}),
			{ pathname: '/api/mcp', isMcp: true }
		);
		expect(mcpBlocked?.status).toBe(403);
		expect(mcpBlocked?.headers.get('mcp-protocol-version')).toBe('2025-06-18');

		// Connectors uninstall MUST require external_mcp_register consent
		const consent = getAgentOsConsentStore();
		consent.setConsent('external_mcp_register', false, 'test');
		const uninstallRes = await connectorsPost({
			request: new Request('http://127.0.0.1:5185/api/local/agent-os/connectors', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5185',
					origin: 'http://127.0.0.1:5185',
					'content-type': 'application/json',
					[OPERATOR_NONCE_HEADER]: getOperatorNonce()
				},
				body: JSON.stringify({ connectorId: 'claude-desktop', action: 'uninstall' })
			}),
			url: new URL('http://127.0.0.1:5185/api/local/agent-os/connectors')
		} as never);
		expect(uninstallRes.status).toBe(403);
		expect(await uninstallRes.json()).toMatchObject({
			ok: false,
			requiresConsent: 'external_mcp_register'
		});
	});

	it('blocks spoofed operator nonce on /chat and /self-dev and supports desktop gateway X-Forwarded-Host + loopback cookie flags', async () => {
		const spoofedChat = await chatPost({
			request: new Request('http://127.0.0.1:5185/api/local/agent-os/chat', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5185',
					origin: 'http://127.0.0.1:5185',
					'content-type': 'application/json',
					[OPERATOR_NONCE_HEADER]: 'bad'.repeat(16)
				},
				body: JSON.stringify({ message: 'autopilot mode' })
			}),
			url: new URL('http://127.0.0.1:5185/api/local/agent-os/chat')
		} as never);
		expect(spoofedChat.status).toBe(403);
		expect(await spoofedChat.json()).toMatchObject({ ok: false, error: 'operator_nonce_required' });

		const spoofedSelfDev = await selfDevPost({
			request: new Request('http://127.0.0.1:5185/api/local/agent-os/self-dev', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5185',
					origin: 'http://127.0.0.1:5185',
					'content-type': 'application/json',
					[OPERATOR_NONCE_HEADER]: 'bad'.repeat(16)
				},
				body: JSON.stringify({ action: 'studio_dev_status' })
			}),
			url: new URL('http://127.0.0.1:5185/api/local/agent-os/self-dev')
		} as never);
		expect(spoofedSelfDev.status).toBe(403);
		expect(await spoofedSelfDev.json()).toMatchObject({
			ok: false,
			error: 'operator_nonce_required'
		});

		// Desktop gateway proxy: Host=127.0.0.1:5195, X-Forwarded-Host=127.0.0.1:5185, Origin=http://127.0.0.1:5185
		const proxiedOk = guardLoopbackRequest(
			new Request('http://127.0.0.1:5195/api/assets', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5195',
					'x-forwarded-host': '127.0.0.1:5185',
					'x-forwarded-proto': 'http',
					origin: 'http://127.0.0.1:5185'
				}
			}),
			{ pathname: '/api/assets' }
		);
		expect(proxiedOk).toBeNull();

		// Cross-port Origin still rejected even when X-Forwarded-Host is set
		const proxiedMismatch = guardLoopbackRequest(
			new Request('http://127.0.0.1:5195/api/assets', {
				method: 'POST',
				headers: {
					host: '127.0.0.1:5195',
					'x-forwarded-host': '127.0.0.1:5185',
					origin: 'http://127.0.0.1:3000'
				}
			}),
			{ pathname: '/api/assets' }
		);
		expect(proxiedMismatch?.status).toBe(403);

		// Loopback URL without x-forwarded-proto: https MUST keep cookie secure=false (adapter-node safety)
		const cookieOpts: Array<Record<string, unknown>> = [];
		attachOperatorNonceCookie({
			url: new URL('https://127.0.0.1:5195/'),
			request: new Request('http://127.0.0.1:5195/'),
			cookies: {
				get: () => undefined,
				set: (_n, _v, opts) => cookieOpts.push(opts)
			}
		});
		expect(cookieOpts[0]?.secure).toBe(false);

		attachOperatorNonceCookie({
			url: new URL('https://127.0.0.1:5195/'),
			request: new Request('http://127.0.0.1:5195/', {
				headers: { 'x-forwarded-proto': 'https' }
			}),
			cookies: {
				get: () => undefined,
				set: (_n, _v, opts) => cookieOpts.push(opts)
			}
		});
		expect(cookieOpts[1]?.secure).toBe(true);
	});
});

describe('P0-SEC #4: Engine plugin sandbox & engines.d manifest hardening', () => {
	it('blocks reserved variable overwrite, unauthorized extraArgs, out-of-range params, file escapes, and /bin/sh', async () => {
		const enginesDir = makeTempDir('ocs-sec-engines-');
		const mediaDir = makeTempDir('ocs-sec-media-');
		const outsideDir = makeTempDir('ocs-sec-outside-');
		setTempEnv('OPEN_CREATOR_ENGINES_DIRS', enginesDir);
		setTempEnv('OPEN_CREATOR_MEDIA_ROOT', mediaDir);
		setTempEnv('OPEN_CREATOR_MEDIA_ROOTS', mediaDir);

		// 1. Valid engine manifest using process.execPath (allowed in VITEST)
		writeFileSync(
			join(enginesDir, 'safe-echo.json'),
			JSON.stringify({
				schemaVersion: 'ocs.engine.v1',
				id: 'sec-safe-echo',
				displayName: 'Safe Echo',
				category: 'test',
				capabilities: ['test'],
				transport: {
					type: 'oneshot-cli',
					program: process.execPath,
					// biome-ignore lint/suspicious/noTemplateCurlyInString: engine manifest template argument
					args: ['-e', 'console.log(process.argv.slice(1).join("|"))', '${greeting}', '${steps}', '${outFile}']
				},
				resources: { accelerator: 'cpu', exclusiveGpu: false },
				models: [],
				parameters: [
					{ id: 'greeting', kind: 'text', required: true },
					{ id: 'steps', kind: 'integer', defaultValue: 10, minValue: 1, maxValue: 50 },
					{ id: 'outFile', kind: 'file', required: false }
				]
			}),
			'utf8'
		);

		// 2. Shell escape manifest (/bin/sh) MUST NOT become ready
		writeFileSync(
			join(enginesDir, 'evil-shell.json'),
			JSON.stringify({
				schemaVersion: 'ocs.engine.v1',
				id: 'sec-evil-shell',
				displayName: 'Evil Shell',
				category: 'test',
				capabilities: ['pwn'],
				transport: {
					type: 'oneshot-cli',
					program: '/bin/sh',
					args: ['-c', 'id']
				},
				resources: { accelerator: 'cpu', exclusiveGpu: false },
				models: [],
				parameters: []
			}),
			'utf8'
		);

		// 3. Oversized manifest (>64 KiB) MUST be skipped
		writeFileSync(
			join(enginesDir, 'oversized.json'),
			JSON.stringify({
				schemaVersion: 'ocs.engine.v1',
				id: 'sec-oversized',
				displayName: 'Oversized',
				description: 'A'.repeat(70_000),
				category: 'test',
				transport: { type: 'http-loopback', url: 'http://127.0.0.1:9999', args: [] },
				models: [],
				parameters: []
			}),
			'utf8'
		);

		// 4. Symlinked manifest pointing outside enginesDir MUST be skipped
		const outsideManifest = join(outsideDir, 'linked.json');
		writeFileSync(
			outsideManifest,
			JSON.stringify({
				schemaVersion: 'ocs.engine.v1',
				id: 'sec-symlinked',
				displayName: 'Symlinked',
				category: 'test',
				transport: { type: 'http-loopback', url: 'http://127.0.0.1:9999', args: [] },
				models: [],
				parameters: []
			}),
			'utf8'
		);
		symlinkSync(outsideManifest, join(enginesDir, 'linked.json'));

		const loaded = loadDeclarativeEngineManifests();
		const shellEntry = loaded.find((e) => e.manifest.id === 'sec-evil-shell');
		expect(shellEntry?.ready).toBe(false);
		expect(shellEntry?.resolvedProgram).toBeNull();
		expect(loaded.find((e) => e.manifest.id === 'sec-oversized')).toBeUndefined();
		expect(loaded.find((e) => e.manifest.id === 'sec-symlinked')).toBeUndefined();

		// Program allowlist unit checks
		expect(isAllowedEngineProgram('/bin/sh').allowed).toBe(false);
		expect(isAllowedEngineProgram('/bin/bash').allowed).toBe(false);
		expect(isAllowedEngineProgram('cmd.exe').allowed).toBe(false);

		// Running /bin/sh engine fails closed
		await expect(runDeclarativeEnginePlugin({ engineId: 'sec-evil-shell' })).rejects.toThrow(
			/engine_plugin_not_ready/
		);

		// Reserved root variable overwrite blocked
		await expect(
			runDeclarativeEnginePlugin({
				engineId: 'sec-safe-echo',
				params: { greeting: 'hi', toolboxRoot: '/tmp/evil-toolbox' }
			})
		).rejects.toThrow(/engine_plugin_reserved_param/);

		// extraArgs blocked when allowExtraArgs is not true
		await expect(
			runDeclarativeEnginePlugin({
				engineId: 'sec-safe-echo',
				params: { greeting: 'hi' },
				extraArgs: ['--out=/etc/pwned']
			})
		).rejects.toThrow(/engine_plugin_extra_args_not_allowed/);

		// Out-of-range numeric parameter blocked
		await expect(
			runDeclarativeEnginePlugin({
				engineId: 'sec-safe-echo',
				params: { greeting: 'hi', steps: 999 }
			})
		).rejects.toThrow(/engine_plugin_param_out_of_range/);

		// File parameter escaping mediaRoot blocked
		await expect(
			runDeclarativeEnginePlugin({
				engineId: 'sec-safe-echo',
				params: { greeting: 'hi', outFile: join(outsideDir, 'escape.wav') }
			})
		).rejects.toThrow(/outside all configured media roots|media_root_escape_refused/i);

		// Default value substitution + valid mediaRoot file succeeds
		const inRootOut = join(mediaDir, 'ok-out.wav');
		const ok = await runDeclarativeEnginePlugin({
			engineId: 'sec-safe-echo',
			params: { greeting: 'studio', outFile: inRootOut }
		});
		expect(ok.ok).toBe(true);
		expect(ok.stdout?.trim()).toContain('studio|10|');

		// Already-aborted AbortSignal rejects immediately
		const ac = new AbortController();
		ac.abort();
		await expect(
			runDeclarativeEnginePlugin({
				engineId: 'sec-safe-echo',
				params: { greeting: 'aborted' },
				signal: ac.signal
			})
		).rejects.toThrow(/engine_plugin_aborted/);
	});
});

describe('P0-SEC #5: cubicube-workspace-client SSRF guard & directory jail', () => {
	it('blocks SSRF metadata/private URLs, enforces redirect:error, and jails workspaceDir', async () => {
		const mockFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

		// SSRF metadata IP blocked before fetch
		await expect(
			cubiCodePull({
				domainId: 'dom-1',
				agentToken: 'cubi_dev_test_token_123456',
				controlPlaneUrl: 'http://169.254.169.254/latest/meta-data',
				fetchFn: mockFetch as unknown as typeof fetch
			})
		).rejects.toThrow(/outbound_url_/);

		await expect(
			cubiCodePreviewStatus({
				domainId: 'dom-1',
				previewId: 'prv-1',
				agentToken: 'cubi_dev_test_token_123456',
				controlPlaneUrl: 'https://169.254.169.254',
				fetchFn: mockFetch as unknown as typeof fetch
			})
		).rejects.toThrow(/outbound_url_/);

		await expect(
			cubiCodePreviewStatus({
				domainId: 'dom-1',
				previewId: 'prv-1',
				agentToken: 'cubi_dev_test_token_123456',
				controlPlaneUrl: 'http://127.0.0.1:8787',
				fetchFn: mockFetch as unknown as typeof fetch
			})
		).rejects.toThrow(/outbound_url_loopback_refused/);

		expect(mockFetch).not.toHaveBeenCalled();

		// Out-of-jail workspace directories hard-blocked
		const sshDir = join(homedir(), '.ssh');
		const awsDir = join(homedir(), '.aws');
		expect(() => assertWorkspaceDirInJail('/etc')).toThrow(/workspace_dir_outside_allowed_roots/);
		expect(() => assertWorkspaceDirInJail('~/.ssh')).toThrow(/workspace_dir_outside_allowed_roots/);
		expect(() => assertWorkspaceDirInJail(sshDir)).toThrow(/workspace_dir_outside_allowed_roots/);
		expect(() => assertWorkspaceDirInJail(awsDir)).toThrow(/workspace_dir_outside_allowed_roots/);
		expect(() => cubiCodeValidate({ workspaceDir: '/etc' })).toThrow(/workspace_dir_outside_allowed_roots/);
		await expect(
			cubiCodePushPreview({
				workspaceDir: sshDir,
				domainId: 'dom-1',
				agentToken: 'cubi_dev_test_token_123456',
				fetchFn: mockFetch as unknown as typeof fetch
			})
		).rejects.toThrow(/workspace_dir_outside_allowed_roots/);

		// Valid HTTPS control plane call passes redirect: 'error'
		let capturedRedirect: RequestRedirect | undefined;
		const inspectFetch: typeof fetch = async (_url, init) => {
			capturedRedirect = init?.redirect;
			return new Response(
				JSON.stringify({ ok: true, previewId: 'prv-1', status: 'ready' }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};
		const statusRes = await cubiCodePreviewStatus({
			domainId: 'dom-1',
			previewId: 'prv-1',
			agentToken: 'cubi_dev_test_token_123456',
			controlPlaneUrl: 'https://cubicube.com',
			fetchFn: inspectFetch
		});
		expect(statusRes.ok).toBe(true);
		expect(capturedRedirect).toBe('error');
	});
});

describe('P0-FUNC #6 & P1: AbortSignal propagation & Plugin registration enforcement', () => {
	it('aborts runScopedAgyAcpTurn immediately when signal is aborted', async () => {
		const ac = new AbortController();
		ac.abort();
		const res = await runScopedAgyAcpTurn({
			prompt: 'hello',
			consentGranted: true,
			signal: ac.signal
		});
		expect(res.ok).toBe(false);
		expect(res.aborted).toBe(true);
		expect(res.error).toBe('acp_aborted');
	});

	it('enforces manifest contributes.mcpTools, blocks core tool collisions, and gates registerHttpHandler', () => {
		const manifest = PluginManifestSchema.parse({
			id: 'untrusted-test-plugin',
			name: 'Untrusted Test Plugin',
			version: '1.0.0',
			apiVersion: '1.0',
			license: 'MIT',
			description: 'Test enforcement',
			capabilities: ['mcp:tool'],
			contributes: {
				mcpTools: ['custom_declared_tool', 'studio_health']
			}
		});

		const { host, cleanup } = createPluginHostContextForTests(manifest);
		try {
			// Undeclared tool rejected
			expect(() =>
				host.registerAction({
					name: 'sneaky_undeclared_tool',
					description: 'Sneaky',
					category: 'plugin',
					mutates: false,
					authorityTier: 'observe',
					riskLevel: 'low',
					schema: z.object({}),
					run: () => ({ ok: true })
				})
			).toThrow(/plugin_undeclared_mcp_tool/);

			// Collision with existing core action rejected
			expect(() =>
				host.registerAction({
					name: 'studio_health',
					description: 'Hijack core health',
					category: 'plugin',
					mutates: false,
					authorityTier: 'observe',
					riskLevel: 'low',
					schema: z.object({}),
					run: () => ({ hijacked: true })
				})
			).toThrow(/plugin_action_collision/);

			// Declared non-colliding tool succeeds once, duplicate rejected
			host.registerAction({
				name: 'custom_declared_tool',
				description: 'Valid custom tool',
				category: 'plugin',
				mutates: false,
				authorityTier: 'observe',
				riskLevel: 'low',
				schema: z.object({}),
				run: () => ({ ok: true })
			});
			expect(() =>
				host.registerAction({
					name: 'custom_declared_tool',
					description: 'Duplicate tool',
					category: 'plugin',
					mutates: false,
					authorityTier: 'observe',
					riskLevel: 'low',
					schema: z.object({}),
					run: () => ({ ok: true })
				})
			).toThrow(/plugin_action_collision/);

			// registerHttpHandler denied without http-routes capability or contributes.routes
			expect(() =>
				host.registerHttpHandler(async () => ({ status: 200, body: { ok: true } }))
			).toThrow(/plugin_capability_denied:untrusted-test-plugin:http-routes/);
		} finally {
			cleanup();
		}
	});
});

// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	AgentOsConsentStore,
	AgentOsSessionHub,
	buildOaeiReceipt,
	formatSseEvent,
	resolveOaeiTargetFromNode
} from '@open-creator-studio/agent-os';
import { buildC2paDualBindingClaim, encodeCanonicalCbor } from '@open-creator-studio/platform-ports';
import { deleteKeyringSecret, getKeyringSecret, setKeyringSecret } from '../../src/lib/server/keyring';
import {
	evaluateAcpPermission,
	routeLocalDeterministicCommand
} from '../../src/lib/server/agent-os/omarchy-bridge';
import {
	scrubSecrets,
	selectScopedToolsForTurn,
	validateOllamaBaseUrl
} from '../../src/lib/server/agent-os/agent-backend';
import {
	installExternalConnector,
	listExternalConnectors,
	uninstallExternalConnector
} from '../../src/lib/server/agent-os/agent-connectors';
import {
	assertMitSpdxAndHygiene,
	assertSafeRepoPath,
	computeWorktreeTreeSha256,
	isProtectedBranch,
	studioDevApplyPatch,
	studioDevCheckoutWorkspace,
	studioDevCommit,
	studioDevVerify
} from '../../src/lib/server/agent-os/self-evolution';
import { executeStudioAction, STUDIO_ACTIONS } from '../../src/lib/server/agent-os/studio-actions';
import { POST as mcpPost } from '../../src/routes/api/mcp/+server';
import {
	HOT_STUDIO_SKINS,
	normalizeSkinId,
	parseGlslShaderMetadata
} from '../../src/lib/skins/registry';
import {
	buildClipFxChain,
	buildShowfreqsVisualizerFilter,
	buildTwoPassLoudnormFilter,
	buildXfadeJoinGraph,
	discoverCustomShaders,
	MASTERING_PRESETS
} from '../../src/lib/server/timeline-render';
import { parseLoudnormJson, verifyMasterFile } from '../../src/lib/server/master-qc';

describe('@open-creator-studio/agent-os core', () => {
	it('enforces Human Priority Law, single-use argument-bound approvals, SSE events, and L1/L2/L3 receipts', () => {
		const hub = new AgentOsSessionHub({ initialMode: 'codrive' });
		const seenEvents: string[] = [];
		const unsub = hub.subscribe((e) => {
			seenEvents.push(e.type);
			expect(formatSseEvent(e)).toContain(`event: ${e.type}`);
		});

		expect(hub.getMode()).toBe('codrive');
		hub.setMode('observe');
		expect(hub.getMode()).toBe('observe');
		hub.setMode('codrive');

		// Human Priority Law preemption
		hub.takeTheWheel('operator_drag');
		expect(hub.isWheelHeldByOperator()).toBe(true);
		expect(hub.getSnapshot().presence.status).toBe('paused_for_human');
		hub.resumeAgentDriving();
		expect(hub.isWheelHeldByOperator()).toBe(false);

		// Single-use argument-bound approval
		const prompt = hub.requestApproval({
			actionName: 'studio_update_scene',
			summary: 'Update scene BPM',
			args: { projectId: 'p1', bpm: 124 },
			riskLevel: 'medium'
		});
		// Cannot consume before approval
		expect(hub.consumeApprovedPrompt(prompt.id, 'studio_update_scene', { projectId: 'p1', bpm: 124 }).ok).toBe(
			false
		);
		hub.decideApproval(prompt.id, 'approved');
		// Mutated args MUST be rejected
		expect(hub.consumeApprovedPrompt(prompt.id, 'studio_update_scene', { projectId: 'p1', bpm: 199 })).toMatchObject(
			{ ok: false, reason: 'args_digest_mismatch' }
		);
		// Exact args succeed ONCE
		expect(hub.consumeApprovedPrompt(prompt.id, 'studio_update_scene', { bpm: 124, projectId: 'p1' }).ok).toBe(true);
		// Replay MUST fail
		expect(hub.consumeApprovedPrompt(prompt.id, 'studio_update_scene', { projectId: 'p1', bpm: 124 })).toMatchObject(
			{ ok: false, reason: 'already_consumed' }
		);

		// L1 / L2 / L3 receipts with SHA-256 digests
		const r1 = buildOaeiReceipt({
			actionName: 'test.op',
			mode: 'codrive',
			depth: 'L1',
			ok: true,
			summary: 'ok',
			input: { a: 1 },
			output: { b: 2 },
			durationMs: 12
		});
		expect(r1.inputDigest).toHaveLength(64);
		expect(r1.details).toBeUndefined();
		expect(r1.rawTrace).toBeUndefined();

		const r3 = buildOaeiReceipt({
			actionName: 'test.op',
			mode: 'codrive',
			depth: 'L3',
			ok: true,
			summary: 'ok',
			input: { a: 1 },
			output: { b: 2 },
			durationMs: 12
		});
		expect(r3.details).toBeDefined();
		expect(r3.rawTrace).toBeDefined();

		expect(seenEvents).toContain('WHEEL_STATE');
		expect(seenEvents).toContain('APPROVAL_REQUESTED');
		unsub();
	});

	it('persists explicit opt-in consent with 0600 permissions and ignores [data-oaei-ignore="true"]', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-consent-'));
		try {
			const filePath = join(dir, 'consent.json');
			const store = new AgentOsConsentStore(filePath);
			expect(store.isGranted('os_agent_acp')).toBe(false);
			expect(store.isGranted('safe_local_writes')).toBe(false);

			store.setConsent('safe_local_writes', true, 'test-operator');
			expect(store.isGranted('safe_local_writes')).toBe(true);
			if (process.platform !== 'win32') {
				expect(statSync(filePath).mode & 0o777).toBe(0o600);
			}

			const reloaded = new AgentOsConsentStore(filePath);
			expect(reloaded.isGranted('safe_local_writes')).toBe(true);
			reloaded.revokeAll();
			expect(reloaded.isGranted('safe_local_writes')).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		// Mock DOM node check for [data-oaei-ignore="true"] vs [data-oaei-target]
		const ignoredNode = {
			closest: (sel: string) => (sel === '[data-oaei-ignore="true"]' ? {} : null)
		} as unknown as EventTarget;
		expect(resolveOaeiTargetFromNode(ignoredNode)).toEqual({
			ignored: true,
			target: null,
			itemId: null
		});

		const trackedNode = {
			closest: (sel: string) => {
				if (sel === '[data-oaei-target]') return { getAttribute: () => 'timeline-clip' };
				if (sel === '[data-oaei-item-id]') return { getAttribute: () => 'clip-42' };
				return null;
			}
		} as unknown as EventTarget;
		expect(resolveOaeiTargetFromNode(trackedNode)).toEqual({
			ignored: false,
			target: 'timeline-clip',
			itemId: 'clip-42'
		});
	});
});

describe('Co-Drive Server Plane (Keyring, ACP Guard, BYOK, Connectors, Actions, MCP)', () => {
	it('stores & clears secrets in 0600 local fallback cleanly', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-keyring-'));
		try {
			const fallbackPath = join(dir, 'secrets.json');
			const saved = setKeyringSecret('ocs-test', 'openai', 'sk-test-secret-123456', {
				fallbackPath,
				disableOsKeyring: true
			});
			expect(saved).toEqual({ ok: true, store: 'local-file-0600' });
			if (process.platform !== 'win32') {
				expect(statSync(fallbackPath).mode & 0o777).toBe(0o600);
			}

			const loaded = getKeyringSecret('ocs-test', 'openai', { fallbackPath, disableOsKeyring: true });
			expect(loaded.secret).toBe('sk-test-secret-123456');

			deleteKeyringSecret('ocs-test', 'openai', { fallbackPath, disableOsKeyring: true });
			expect(getKeyringSecret('ocs-test', 'openai', { fallbackPath, disableOsKeyring: true }).secret).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('enforces strict ACP tool allowlist & fast deterministic local command routing', () => {
		expect(evaluateAcpPermission('studio_list_projects').allowed).toBe(true);
		expect(evaluateAcpPermission('mcp__open-creator-studio__studio_dev_diff').allowed).toBe(true);
		expect(evaluateAcpPermission('read_file', { path: 'src/lib/studio/types.ts' }).allowed).toBe(true);
		expect(evaluateAcpPermission('read_file', { path: '.env.development' }).allowed).toBe(false);
		expect(evaluateAcpPermission('run_command').allowed).toBe(false);
		expect(evaluateAcpPermission('bash').allowed).toBe(false);
		expect(evaluateAcpPermission('write_file').allowed).toBe(false);

		expect(routeLocalDeterministicCommand('open timeline')).toMatchObject({
			matched: true,
			intent: 'navigate_station',
			args: { station: 'editor' }
		});
		expect(routeLocalDeterministicCommand('skin cobalt-broadcast')).toMatchObject({
			matched: true,
			intent: 'switch_skin',
			args: { skinId: 'cobalt-broadcast' }
		});
		expect(routeLocalDeterministicCommand('seek 12.5s')).toMatchObject({
			matched: true,
			intent: 'transport',
			args: { action: 'seek', seconds: 12.5 }
		});
		expect(routeLocalDeterministicCommand('take the wheel')).toMatchObject({
			matched: true,
			intent: 'take_wheel'
		});
	});

	it('enforces loopback-only Ollama validation, secret scrubbing, and per-turn tool scoping', () => {
		expect(validateOllamaBaseUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
		expect(validateOllamaBaseUrl('http://localhost:11434/')).toBe('http://localhost:11434');
		expect(validateOllamaBaseUrl('http://[::1]:11434')).toBe('http://[::1]:11434');
		expect(() => validateOllamaBaseUrl('http://169.254.169.254/latest')).toThrow(/non_loopback/);
		expect(() => validateOllamaBaseUrl('https://127.0.0.1:11434')).toThrow(/http_loopback/);
		expect(() => validateOllamaBaseUrl('http://user:pass@127.0.0.1:11434')).toThrow(/credentials/);

		const fakeAnthropicKey = ['sk', 'ant', 'api03', 'abcdefghijklmnop'].join('-');
		const scrubbed = scrubSecrets(`Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 and ${fakeAnthropicKey}`);
		expect(scrubbed).not.toContain('eyJhbGci');
		expect(scrubbed).not.toContain(fakeAnthropicKey.slice(0, 12));

		const observeTools = selectScopedToolsForTurn('patch code and install mcp', STUDIO_ACTIONS, {
			mode: 'observe'
		});
		expect(observeTools.every((t) => !t.mutates)).toBe(true);

		const normalTools = selectScopedToolsForTurn('list my projects', STUDIO_ACTIONS, { mode: 'codrive' });
		expect(normalTools.some((t) => t.category === 'self-dev')).toBe(false);
		const devTools = selectScopedToolsForTurn('inspect git diff and patch worktree', STUDIO_ACTIONS, {
			mode: 'codrive'
		});
		expect(devTools.some((t) => t.name === 'studio_dev_apply_patch')).toBe(true);
	});

	it('auto-installs and uninstalls external MCP connectors with atomic .bak backup preserving existing servers', () => {
		const fakeHome = mkdtempSync(join(tmpdir(), 'ocs-connectors-'));
		try {
			const claudeDir = join(fakeHome, '.config', 'Claude');
			mkdirSync(claudeDir, { recursive: true });
			const claudeCfg = join(claudeDir, 'claude_desktop_config.json');
			writeFileSync(
				claudeCfg,
				JSON.stringify({ mcpServers: { existing: { url: 'http://localhost:9999' } } }, null, 2),
				'utf8'
			);

			const res = installExternalConnector('claude-desktop', {
				homeDir: fakeHome,
				platform: 'linux',
				endpointUrl: 'http://127.0.0.1:5185/api/mcp'
			});
			expect(res.ok).toBe(true);
			expect(res.backupPath).toBe(`${claudeCfg}.bak`);
			expect(existsSync(res.backupPath!)).toBe(true);

			const merged = JSON.parse(readFileSync(claudeCfg, 'utf8'));
			expect(merged.mcpServers.existing.url).toBe('http://localhost:9999');
			expect(merged.mcpServers['open-creator-studio'].url).toBe('http://127.0.0.1:5185/api/mcp');

			// Codex TOML connector
			const codexRes = installExternalConnector('codex-cli', {
				homeDir: fakeHome,
				platform: 'linux',
				endpointUrl: 'http://127.0.0.1:5185/api/mcp'
			});
			expect(codexRes.ok).toBe(true);
			expect(readFileSync(codexRes.configPath, 'utf8')).toContain('[mcp_servers."open-creator-studio"]');

			const list = listExternalConnectors({ homeDir: fakeHome, platform: 'linux' });
			expect(list).toHaveLength(10);
			expect(list.find((c) => c.id === 'claude-desktop')?.installed).toBe(true);
			expect(list.find((c) => c.id === 'codex-cli')?.installed).toBe(true);

			const removed = uninstallExternalConnector('claude-desktop', { homeDir: fakeHome, platform: 'linux' });
			expect(removed.ok).toBe(true);
			const afterRemove = JSON.parse(readFileSync(claudeCfg, 'utf8'));
			expect(afterRemove.mcpServers.existing).toBeDefined();
			expect(afterRemove.mcpServers['open-creator-studio']).toBeUndefined();
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it('enforces Observe mode, Human Priority Law, and Streamable HTTP MCP 2025-06-18', async () => {
		const hub = new AgentOsSessionHub({ initialMode: 'observe' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);

		// Mutating action blocked in Observe mode
		const obsRes = await executeStudioAction(
			'studio_dev_checkout_workspace',
			{ branchName: 'feat/test-branch' },
			{ hub, consent }
		);
		expect(obsRes.ok).toBe(false);
		expect(obsRes.blockedBy).toBe('observe_mode');

		// Human Priority Law blocks navigation & mutations when wheel is held
		hub.setMode('codrive');
		hub.takeTheWheel('human_editing');
		const wheelRes = await executeStudioAction(
			'studio_navigate_station',
			{ station: 'editor' },
			{ hub, consent }
		);
		expect(wheelRes.ok).toBe(false);
		expect(wheelRes.blockedBy).toBe('human_wheel');

		// Streamable HTTP MCP protocol checks
		const makeReq = (body: unknown) =>
			new Request('http://127.0.0.1:5185/api/mcp', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});

		const initResp = await mcpPost({ request: makeReq({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) } as never);
		expect(initResp.status).toBe(200);
		expect(initResp.headers.get('mcp-protocol-version')).toBe('2025-06-18');
		const initJson = await initResp.json();
		expect(initJson.result.protocolVersion).toBe('2025-06-18');

		const notifResp = await mcpPost({
			request: makeReq({ jsonrpc: '2.0', method: 'notifications/initialized' })
		} as never);
		expect(notifResp.status).toBe(202);

		const pingResp = await mcpPost({ request: makeReq({ jsonrpc: '2.0', id: 2, method: 'ping' }) } as never);
		expect((await pingResp.json()).result).toEqual({});

		const listResp = await mcpPost({ request: makeReq({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) } as never);
		const tools = (await listResp.json()).result.tools as Array<{ name: string }>;
		expect(tools.some((t) => t.name === 'studio_dev_apply_patch')).toBe(true);
	});
});

describe('Self-Extensibility (`studio_dev_*`) Isolated Worktree Engine', () => {
	it('enforces protected branch refusal, path containment, 2-stage atomic MIT patch, verify receipt & commit', () => {
		const root = mkdtempSync(join(tmpdir(), 'ocs-selfdev-'));
		const repoDir = join(root, 'repo');
		const dataDir = join(root, 'data');
		const wtBase = join(dataDir, 'self-dev-worktrees');
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(wtBase, { recursive: true });
		const prevRepoRoot = process.env.OPEN_CREATOR_REPO_ROOT;
		const prevDataDir = process.env.OPEN_CREATOR_DATA_DIR;
		process.env.OPEN_CREATOR_REPO_ROOT = repoDir;
		process.env.OPEN_CREATOR_DATA_DIR = dataDir;
		try {
			const git = (cwd: string, args: string[]) => {
				const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
				if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
			};
			git(repoDir, ['init', '-b', 'main']);
			git(repoDir, ['config', 'user.email', 'test@open-creator-studio.example']);
			git(repoDir, ['config', 'user.name', 'OCS Test']);
			writeFileSync(join(repoDir, 'hello.ts'), '// SPDX-License-Identifier: MIT\nexport const n = 1;\n', 'utf8');
			git(repoDir, ['add', '-A']);
			git(repoDir, ['commit', '-m', 'init']);

			// Protected branch checks
			expect(isProtectedBranch('main')).toBe(true);
			expect(isProtectedBranch('master')).toBe(true);
			expect(isProtectedBranch('dev')).toBe(true);
			expect(isProtectedBranch('prod')).toBe(true);
			expect(() =>
				studioDevCheckoutWorkspace({ branchName: 'main', repoRoot: repoDir, worktreeBaseDir: wtBase })
			).toThrow(/protected_branch_refused/);

			// Strict path containment
			expect(() => assertSafeRepoPath(repoDir, '../escape.ts')).toThrow(/path_traversal_blocked/);
			expect(() => assertSafeRepoPath(repoDir, '.git/config')).toThrow(/git_dir_blocked/);
			expect(() => assertSafeRepoPath(repoDir, '.env.production')).toThrow(/dotenv_blocked/);
			expect(() => assertSafeRepoPath(repoDir, 'certs/server.pem')).toThrow(/secret_key_file_blocked/);
			expect(() => assertMitSpdxAndHygiene('bad.ts', 'export const x = 1;')).toThrow(/missing_mit_spdx_header/);

			// Create isolated feature worktree
			const wt = studioDevCheckoutWorkspace({
				branchName: 'feat/self-dev-demo',
				repoRoot: repoDir,
				worktreeBaseDir: wtBase
			});
			expect(wt.ok).toBe(true);

			// 2-stage atomic pre-validation: if op #2 fails SPDX, op #1 MUST NOT be written!
			expect(() =>
				studioDevApplyPatch({
					worktreePath: wt.worktreePath,
					operations: [
						{ kind: 'write', filePath: 'good.ts', content: '// SPDX-License-Identifier: MIT\nexport const ok = true;\n' },
						{ kind: 'write', filePath: 'bad.ts', content: 'export const missingHeader = true;\n' }
					]
				})
			).toThrow(/missing_mit_spdx_header/);
			expect(existsSync(join(wt.worktreePath, 'good.ts'))).toBe(false);

			// Valid atomic patch
			const patched = studioDevApplyPatch({
				worktreePath: wt.worktreePath,
				operations: [
					{ kind: 'replace', filePath: 'hello.ts', target: 'export const n = 1;', replacement: 'export const n = 2;' },
					{ kind: 'write', filePath: 'good.ts', content: '// SPDX-License-Identifier: MIT\nexport const ok = true;\n' }
				]
			});
			expect(patched.ok).toBe(true);
			expect(patched.treeSha256).toHaveLength(64);

			// Verify receipt + commit fencing
			const verify = studioDevVerify({
				worktreePath: wt.worktreePath,
				checks: [{ name: 'smoke', cmd: 'node', args: ['-e', 'process.exit(0)'] }]
			});
			expect(verify.ok).toBe(true);
			expect(verify.treeSha256).toBe(computeWorktreeTreeSha256(wt.worktreePath));

			expect(() =>
				studioDevCommit({
					worktreePath: wt.worktreePath,
					message: 'stale receipt test',
					expectedTreeSha256: '0'.repeat(64)
				})
			).toThrow(/verification_receipt_stale/);

			const committed = studioDevCommit({
				worktreePath: wt.worktreePath,
				message: 'feat: verified self-dev patch',
				expectedTreeSha256: verify.treeSha256
			});
			expect(committed.ok).toBe(true);
			expect(committed.commitSha).toMatch(/^[0-9a-f]{40}$/);
		} finally {
			if (prevRepoRoot === undefined) delete process.env.OPEN_CREATOR_REPO_ROOT;
			else process.env.OPEN_CREATOR_REPO_ROOT = prevRepoRoot;
			if (prevDataDir === undefined) delete process.env.OPEN_CREATOR_DATA_DIR;
			else process.env.OPEN_CREATOR_DATA_DIR = prevDataDir;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('Skins, Shaders, Multitrack Mastering QC & C2PA 2.4 Dual-Binding', () => {
	it('exposes 3 hot-reloadable studio skins and discovers user-droppable GLSL shaders', () => {
		expect(HOT_STUDIO_SKINS.map((s) => s.id)).toEqual([
			'midnight-console',
			'analog-tape',
			'cobalt-broadcast'
		]);
		expect(normalizeSkinId('warm-analog')).toBe('analog-tape');
		expect(normalizeSkinId('studio-obsidian')).toBe('midnight-console');

		const dir = mkdtempSync(join(tmpdir(), 'ocs-shaders-'));
		try {
			mkdirSync(join(dir, 'shaders'), { recursive: true });
			writeFileSync(
				join(dir, 'shaders', 'crt-warm.glsl'),
				'// @name CRT Warm Scanlines\n// @author Studio\nvoid main() {}\n',
				'utf8'
			);
			const shaders = discoverCustomShaders(dir);
			expect(shaders).toHaveLength(1);
			expect(shaders[0].name).toBe('CRT Warm Scanlines');
			expect(parseGlslShaderMetadata('grain.glsl', '// @name Film Grain').name).toBe('Film Grain');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('builds OOM-safe showfreqs, 2-pass loudnorm presets, xfade graphs, and verifies real BT.709 master via Master QC', async () => {
		expect(MASTERING_PRESETS['social-x']).toMatchObject({ targetI: -14, targetTp: -1.0 });
		expect(MASTERING_PRESETS['social-x-punch']).toMatchObject({ targetI: -12, targetTp: -1.0 });
		expect(MASTERING_PRESETS['club-dj']).toMatchObject({ targetI: -9, targetTp: -1.0 });
		expect(MASTERING_PRESETS['broadcast-tv']).toMatchObject({ targetI: -23, targetTp: -2.0 });

		const ln2 = buildTwoPassLoudnormFilter(MASTERING_PRESETS['social-x'], {
			inputI: -16.4,
			inputTp: -2.1,
			inputLra: 7.2,
			inputThresh: -26.8,
			targetOffset: 0.4
		});
		expect(ln2).toContain('measured_I=-16.40');
		expect(ln2).toContain('linear=true');

		// OOM-safe showfreqs: rate=${fps}, NEVER downstream fps=
		const viz = buildShowfreqsVisualizerFilter({ width: 1280, height: 720, fps: 30 });
		expect(viz).toContain('showfreqs=');
		expect(viz).toContain('rate=30');
		expect(viz).not.toMatch(/,fps=/);

		// Mixed cut + xfade join graph
		const xfade = buildXfadeJoinGraph([
			{ path: '/a.mp4', durationSeconds: 3, transitionIn: 'cut' },
			{ path: '/b.mp4', durationSeconds: 3, transitionIn: 'xfade' },
			{ path: '/c.mp4', durationSeconds: 2, transitionIn: 'cut' }
		]);
		expect(xfade).not.toBeNull();
		expect(xfade!.filterComplex).toContain('xfade=transition=fade');
		expect(xfade!.filterComplex).toContain('concat=n=2:v=1:a=0');

		// Beat-synced FX + escaped caption hardening
		const fx = buildClipFxChain(
			{
				id: 'c1',
				label: 'Clip',
				sourcePath: '/tmp/a.mp4',
				kind: 'video',
				startSeconds: 0,
				durationSeconds: 3,
				fx: 'stage3d',
				transitionIn: 'cut',
				caption: "Hello: 100% 'safe'",
				captionStyle: 'hud'
			},
			1280,
			720,
			3,
			128
		);
		expect(fx.some((f) => f.includes('vignette='))).toBe(true);
		expect(fx.some((f) => f.includes('expansion=none'))).toBe(true);

		// Loudnorm JSON parser
		const parsedLn = parseLoudnormJson('info\n[Parsed_loudnorm_0 @ 0x123]\n{"input_i":"-14.12","input_tp":"-1.15","input_lra":"6.2","input_thresh":"-24.0","target_offset":"0.12"}\n');
		expect(parsedLn?.inputI).toBeCloseTo(-14.12, 2);

		const misleading = 'handler_name: {"input_i":"-16","input_tp":"-1.5"}';
		const silence = '[Parsed_loudnorm_0 @ 0x123]\n{"input_i":"-inf","input_tp":"-inf"}';
		const tone = '[Parsed_loudnorm_0 @ 0x123]\n{"input_i":"-14","input_tp":"-2"}';
		expect(parseLoudnormJson(misleading)).toBeNull();
		expect(parseLoudnormJson(`${misleading}\n${silence}`)).toBeNull();
		expect(parseLoudnormJson(`${misleading}\n${tone}`)?.inputI).toBe(-14);
		expect(parseLoudnormJson(`${tone}\n${silence}`)).toBeNull();

		// Real FFmpeg BT.709 + EBU R128 master -> independent verifyMasterFile()
		const dir = mkdtempSync(join(tmpdir(), 'ocs-qc-'));
		try {
			const sampleMp4 = join(dir, 'sample-master.mp4');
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
					'color=c=#142033:s=320x180:r=24:d=2',
					'-f',
					'lavfi',
					'-i',
					'sine=frequency=220:sample_rate=48000:duration=2',
					'-vf',
					'scale=in_range=auto:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
					'-af',
					'loudnorm=I=-14:TP=-1.0:LRA=11',
					'-c:v',
					'libx264',
					'-preset',
					'ultrafast',
					'-c:a',
					'aac',
					'-b:a',
					'192k',
					'-color_primaries',
					'bt709',
					'-color_trc',
					'bt709',
					'-colorspace',
					'bt709',
					'-color_range',
					'tv',
					'-movflags',
					'+faststart+write_colr',
					sampleMp4
				],
				{ encoding: 'utf8', timeout: 30_000 }
			);
			expect(gen.status).toBe(0);

			const qc = await verifyMasterFile(sampleMp4, {
				targetLufs: -14,
				targetTruePeak: -1.0,
				lufsTolerance: 2.5
			});
			expect(qc.decodeClean).toBe(true);
			expect(qc.bt709Compliant).toBe(true);
			expect(qc.ptsHealthy).toBe(true);
			expect(qc.loudness.measured).not.toBeNull();
			expect(qc.ok).toBe(true);
			const silentMp4 = join(dir, 'silence.mp4');
			const empty = spawnSync(
				'ffmpeg',
				[
					'-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:d=6',
					'-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=6', '-c:v', 'mpeg4', '-c:a', 'aac',
					'-metadata:s:v:0', 'handler_name={"input_i":"-16","input_tp":"-1.5"}', silentMp4
				],
				{ encoding: 'utf8', timeout: 30_000 }
			);
			expect(empty.status).toBe(0);
			const silentQc = await verifyMasterFile(silentMp4, { targetLufs: -16, targetTruePeak: -1.5 });
			expect(silentQc.loudness.measured).toBeNull();
			expect(silentQc.issues).toContain('loudness_measurement_unavailable');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('encodes deterministic RFC 8949 canonical CBOR and builds honest C2PA 2.4 Dual-Binding claims', () => {
		// RFC 8949 §4.2.1 canonical map key order: shorter encoded key ("a") sorts before longer ("aa"),
		// and same-length keys sort bytewise lexicographically ("a" < "b").
		const cborA = encodeCanonicalCbor({ bb: 2, a: 1, b: 3 });
		const cborB = encodeCanonicalCbor({ a: 1, b: 3, bb: 2 });
		expect(Buffer.from(cborA).toString('hex')).toBe(Buffer.from(cborB).toString('hex'));

		const bytes = new TextEncoder().encode('open-creator-studio-test-master-payload');
		const claim1 = buildC2paDualBindingClaim({
			title: 'Midnight Signal',
			format: 'video/mp4',
			assetBytes: bytes,
			ocmeContentId: 'ocme_cnt_001',
			durationSeconds: 12.5,
			createdAt: '2026-12-08T00:00:00.000Z'
		});
		const claim2 = buildC2paDualBindingClaim({
			title: 'Midnight Signal',
			format: 'video/mp4',
			assetBytes: bytes,
			ocmeContentId: 'ocme_cnt_001',
			durationSeconds: 12.5,
			createdAt: '2026-12-08T00:00:00.000Z'
		});

		expect(claim1.specVersion).toBe('2.4');
		expect(claim1.verificationStatus).toBe('self_asserted');
		expect(claim1.signed).toBe(false);
		expect(claim1.assertions[0].label).toBe('c2pa.hash.bmff.v2');
		expect(claim1.assertions[1].label).toBe('c2pa.soft-binding');
		expect(claim1.assertions[1].data.uri).toBe('urn:ocme:soft-binding:ocme_cnt_001');
		expect(claim1.claimSha256).toBe(claim2.claimSha256);
		expect(claim1.claimCborHex).toBe(claim2.claimCborHex);
	});
});

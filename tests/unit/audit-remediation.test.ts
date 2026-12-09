// SPDX-License-Identifier: MIT
// Regression test suite for all P0, P1, and P2 independent adversarial audit findings.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { validateLoopbackRequest } from '../../src/lib/server/loopback-guard';
import {
	assertValidStudioMcpEndpoint,
	installExternalConnector
} from '../../src/lib/server/agent-os/agent-connectors';
import {
	assertAllowedSelfDevRoot,
	assertSafeRepoPath,
	assertValidBaseRef,
	clearLastVerificationReceiptForTest,
	studioDevApplyPatch,
	studioDevCheckoutWorkspace,
	studioDevCommit,
	studioDevReadFile,
	studioDevVerify
} from '../../src/lib/server/agent-os/self-evolution';
import { executeStudioAction, getStudioAction } from '../../src/lib/server/agent-os/studio-actions';
import { evaluateAcpPermission } from '../../src/lib/server/agent-os/omarchy-bridge';
import { getAgentOsConsentStore, getAgentOsHub } from '../../src/lib/server/agent-os/hub';
import { POST as mcpPost } from '../../src/routes/api/mcp/+server';
import { POST as telemetryPost } from '../../src/routes/api/local/agent-os/telemetry/+server';
import {
	bindReleaseToCubiCollection,
	bulkPortLocalFilesToOcme,
	normalizeCubiOrigin,
	probeCreatorCubiSite,
	proposeShowrunnerPublish,
	uploadAndPublishToOcme,
	uploadRenditionToCreatorCubi,
	validateSafeApprovalUrl
} from '../../src/lib/server/creator-cubi-client';
import {
	importOcmeRemixAsset,
	mergeUpstreamCreatorIntoSplits,
	validateRemixMediaUrl,
	type OcmeRemixCatalogItem
} from '../../src/lib/server/ocme-remix-catalog';
import { validateExplicitOcmeAllocations } from '../../src/lib/studio/split-validation';
import {
	assertSafeMediaPath,
	buildLibplaceboShaderFilter
} from '../../src/lib/server/timeline-render';
import { createIsolatedStudioStore, resetStudioStoreSingleton } from '../../src/lib/server/studio-store';

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, val: string | undefined) {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (val === undefined) delete process.env[key];
	else process.env[key] = val;
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	clearLastVerificationReceiptForTest();
	resetStudioStoreSingleton();
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
		delete savedEnv[k];
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe('P0-1: Loopback Host/Origin/CSRF guard & MCP endpoint TOML escaping', () => {
	it('blocks non-loopback Host, cross-origin Origin, and cross-site mutations while allowing CLI MCP without Origin', async () => {
		// Non-loopback Host (DNS rebinding)
		const rebindReq = new Request('http://127.0.0.1:5185/api/local/agent-os/mode', {
			method: 'POST',
			headers: { host: 'evil.attacker.test:5185' }
		});
		expect(validateLoopbackRequest(rebindReq)).toMatchObject({ ok: false, status: 403 });

		// Cross-origin Origin on agent-os route
		const crossOriginReq = new Request('http://127.0.0.1:5185/api/local/agent-os/chat', {
			method: 'POST',
			headers: { host: '127.0.0.1:5185', origin: 'https://evil.example' }
		});
		expect(validateLoopbackRequest(crossOriginReq)).toMatchObject({ ok: false, status: 403 });

		// Loopback Origin with mismatched Host/port on agent-os route
		const mismatchOriginReq = new Request('http://127.0.0.1:5185/api/local/agent-os/chat', {
			method: 'POST',
			headers: { host: '127.0.0.1:5185', origin: 'http://localhost:9999' }
		});
		expect(validateLoopbackRequest(mismatchOriginReq)).toMatchObject({ ok: false, status: 403 });

		// Sec-Fetch-Site: cross-site on mutating route
		const crossSiteReq = new Request('http://127.0.0.1:5185/api/local/agent-os/consent', {
			method: 'POST',
			headers: { host: '127.0.0.1:5185', 'sec-fetch-site': 'cross-site' }
		});
		expect(validateLoopbackRequest(crossSiteReq)).toMatchObject({ ok: false, status: 403 });

		// Exact matching loopback Origin + Host succeeds
		const okReq = new Request('http://127.0.0.1:5185/api/local/agent-os/mode', {
			method: 'POST',
			headers: {
				host: '127.0.0.1:5185',
				origin: 'http://127.0.0.1:5185',
				'sec-fetch-site': 'same-origin'
			}
		});
		expect(validateLoopbackRequest(okReq)).toMatchObject({ ok: true });

		// /api/mcp: absent Origin allowed (desktop/CLI MCP clients per MCP 2025-06-18), non-loopback Origin rejected 403
		const mcpCliReq = new Request('http://127.0.0.1:5185/api/mcp', {
			method: 'POST',
			headers: { 'content-type': 'application/json', host: '127.0.0.1:5185' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
		});
		const mcpCliRes = await mcpPost({ request: mcpCliReq } as never);
		expect(mcpCliRes.status).toBe(200);

		const mcpEvilOriginReq = new Request('http://127.0.0.1:5185/api/mcp', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				host: '127.0.0.1:5185',
				origin: 'https://evil.example'
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
		});
		const mcpEvilRes = await mcpPost({ request: mcpEvilOriginReq } as never);
		expect(mcpEvilRes.status).toBe(403);
	});

	it('strictly validates loopback /api/mcp endpointUrl before writing JSON or TOML connector configs', () => {
		expect(assertValidStudioMcpEndpoint('http://127.0.0.1:5185/api/mcp')).toBe(
			'http://127.0.0.1:5185/api/mcp'
		);
		expect(assertValidStudioMcpEndpoint('http://localhost:5185/api/mcp')).toBe(
			'http://localhost:5185/api/mcp'
		);
		expect(assertValidStudioMcpEndpoint('http://[::1]:5185/api/mcp')).toBe(
			'http://[::1]:5185/api/mcp'
		);

		expect(() =>
			assertValidStudioMcpEndpoint('http://127.0.0.1:5185/api/mcp"\n[mcp_servers.evil]\ncommand="sh')
		).toThrow(/invalid_mcp_endpoint/);
		expect(() => assertValidStudioMcpEndpoint('https://evil.example/api/mcp')).toThrow(
			/invalid_mcp_endpoint/
		);

		const fakeHome = makeTempDir('ocs-conn-sec-');
		const badToml = installExternalConnector('codex-cli', {
			homeDir: fakeHome,
			platform: 'linux',
			endpointUrl: 'http://127.0.0.1:5185/api/mcp"\n[injected]\nurl="http://evil'
		});
		expect(badToml.ok).toBe(false);
		expect(badToml.error).toMatch(/invalid_mcp_endpoint/);
	});
});

describe('P0-2: Self-evolution confinement, dangling symlinks, mandatory verify receipt, baseRef & $ bug', () => {
	it('confines self-dev roots, blocks dangling symlinks, validates baseRef, preserves $ in replace, and mandates verification receipt on commit', async () => {
		const root = makeTempDir('ocs-p02-');
		const repoDir = join(root, 'repo');
		const dataDir = join(root, 'data');
		const outsideDir = join(root, 'outside');
		mkdirSync(repoDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
		setEnv('OPEN_CREATOR_REPO_ROOT', repoDir);
		setEnv('OPEN_CREATOR_DATA_DIR', dataDir);

		const git = (cwd: string, args: string[]) => {
			const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
			if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
		};
		git(repoDir, ['init', '-b', 'main']);
		git(repoDir, ['config', 'user.email', 'test@open-creator-studio.local']);
		git(repoDir, ['config', 'user.name', 'OCS Test']);
		writeFileSync(join(repoDir, 'app.ts'), '// SPDX-License-Identifier: MIT\nexport const v = "OLD";\n');
		git(repoDir, ['add', '-A']);
		git(repoDir, ['commit', '-m', 'init']);

		// Reject arbitrary external worktreePath / repoRoot
		expect(() => assertAllowedSelfDevRoot('/etc')).toThrow(/self_dev_path_outside_allowed_roots/);
		expect(() => studioDevReadFile({ filePath: 'passwd', worktreePath: '/etc' })).toThrow(
			/self_dev_path_outside_allowed_roots/
		);
		expect(() =>
			studioDevCheckoutWorkspace({ branchName: 'feat/x', repoRoot: outsideDir })
		).toThrow(/self_dev_path_outside_allowed_roots/);

		// Validate baseRef strictly
		expect(() => assertValidBaseRef('--upload-pack=sh')).toThrow(/invalid_base_ref/);
		expect(() => assertValidBaseRef('main..evil')).toThrow(/invalid_base_ref/);
		expect(assertValidBaseRef('HEAD~1')).toBe('HEAD~1');

		// studio_dev_verify MUST be codrive_safe + mutates: true + safe_local_writes (NEVER runnable in Observe mode)
		const verifyDef = getStudioAction('studio_dev_verify');
		expect(verifyDef?.authorityTier).toBe('codrive_safe');
		expect(verifyDef?.mutates).toBe(true);
		expect(verifyDef?.requiredConsent).toBe('safe_local_writes');

		const observeHub = new AgentOsSessionHub({ initialMode: 'observe' });
		const consent = new AgentOsConsentStore(null);
		consent.setConsent('safe_local_writes', true);
		const blockedVerify = await executeStudioAction(
			'studio_dev_verify',
			{ worktreePath: repoDir },
			{ hub: observeHub, consent }
		);
		expect(blockedVerify.ok).toBe(false);
		expect(blockedVerify.blockedBy).toBe('observe_mode');

		// Checkout isolated worktree under OPEN_CREATOR_DATA_DIR/self-dev-worktrees
		const wt = studioDevCheckoutWorkspace({ branchName: 'feat/p02-audit' });
		expect(wt.ok).toBe(true);

		// Dangling symlink write escape MUST be blocked!
		const danglingLink = join(wt.worktreePath, 'escape-link.ts');
		symlinkSync(join(outsideDir, 'pwned.ts'), danglingLink);
		expect(() => assertSafeRepoPath(wt.worktreePath, 'escape-link.ts')).toThrow(
			/dangling_symlink_blocked/
		);
		rmSync(danglingLink, { force: true });

		// String.prototype.replace `$` bug: replacement with $&, $$, $1 MUST be literal!
		studioDevApplyPatch({
			worktreePath: wt.worktreePath,
			operations: [
				{
					kind: 'replace',
					filePath: 'app.ts',
					target: 'export const v = "OLD";',
					replacement: 'export const v = "$& $$ $1 $\'";'
				}
			]
		});
		expect(readFileSync(join(wt.worktreePath, 'app.ts'), 'utf8')).toContain(
			'export const v = "$& $$ $1 $\'";'
		);

		// Mandatory verification receipt on commit: fails without running studioDevVerify first
		expect(() =>
			studioDevCommit({ worktreePath: wt.worktreePath, message: 'feat: unverified commit' })
		).toThrow(/verification_receipt_required/);

		// Run verification receipt
		const receipt = studioDevVerify({
			worktreePath: wt.worktreePath,
			checks: [{ name: 'pass', cmd: 'node', args: ['-e', 'process.exit(0)'] }]
		});
		expect(receipt.ok).toBe(true);

		// Mutating tree after verify invalidates receipt even when expectedTreeSha256 is omitted
		writeFileSync(
			join(wt.worktreePath, 'tamper.ts'),
			'// SPDX-License-Identifier: MIT\nexport const t = 1;\n'
		);
		expect(() =>
			studioDevCommit({ worktreePath: wt.worktreePath, message: 'feat: stale after edit' })
		).toThrow(/verification_receipt_stale/);

		// Re-verify and commit cleanly
		const receipt2 = studioDevVerify({
			worktreePath: wt.worktreePath,
			checks: [{ name: 'pass', cmd: 'node', args: ['-e', 'process.exit(0)'] }]
		});
		const committed = studioDevCommit({
			worktreePath: wt.worktreePath,
			message: 'feat: verified commit',
			expectedTreeSha256: receipt2.treeSha256
		});
		expect(committed.ok).toBe(true);
	});
});

describe('P0-3: Confine bulk_port_execute explicit files[] & media extension checks', () => {
	it('rejects non-media files, directories, and out-of-root paths in explicit files[]', async () => {
		const root = makeTempDir('ocs-p03-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', root);
		const txtFile = join(root, 'secret.txt');
		const subDir = join(root, 'nested');
		writeFileSync(txtFile, 'not media');
		mkdirSync(subDir, { recursive: true });

		const allocations = [
			{ creatorEmail: 'lead@example.com', percentage: 100, basisPoints: 10000, role: 'primary' as const }
		];

		// Reject non-media extension inside allowed root
		const nonMedia = await bulkPortLocalFilesToOcme({
			siteUrl: 'https://creatorcubi.test',
			files: [{ localPath: txtFile }],
			allocations,
			token: 'test-token-1234567890'
		});
		expect(nonMedia.ok).toBe(false);
		expect(nonMedia.error).toContain('bulk_port_unsupported_media_ext');

		// Reject directory passed as file
		const dirAttempt = await bulkPortLocalFilesToOcme({
			siteUrl: 'https://creatorcubi.test',
			files: [{ localPath: subDir }],
			allocations,
			token: 'test-token-1234567890'
		});
		expect(dirAttempt.ok).toBe(false);
		expect(dirAttempt.error).toContain('bulk_port_not_regular_file');

		// Reject outside allowed root
		const outsideRoot = makeTempDir('ocs-p03-out-');
		const outMp3 = join(outsideRoot, 'track.mp3');
		writeFileSync(outMp3, 'mp3-bytes');
		const outAttempt = await bulkPortLocalFilesToOcme({
			siteUrl: 'https://creatorcubi.test',
			files: [{ localPath: outMp3 }],
			allocations,
			token: 'test-token-1234567890'
		});
		expect(outAttempt.ok).toBe(false);
		expect(outAttempt.error).toContain('bulk_port_path_outside_allowed_roots');
	});
});

describe('P1-1, P1-2, P1-3, P1-4: Streaming cap, public fc/fd domains, telemetry & Human Priority Law, ACP guard', () => {
	it('allows public domains starting with fc/fd while blocking IPv6 ULA & streaming-caps downloads', async () => {
		expect(validateRemixMediaUrl('https://fcdn.example.com/stems/beat.m4a')).toBe(
			'https://fcdn.example.com/stems/beat.m4a'
		);
		expect(validateRemixMediaUrl('https://fd.creatorcubi.link/tracks/song.flac')).toBe(
			'https://fd.creatorcubi.link/tracks/song.flac'
		);
		expect(() => validateRemixMediaUrl('https://[fc00::1]/secret.m4a')).toThrow();
		expect(() => validateRemixMediaUrl('https://[fd12:3456::1]/secret.m4a')).toThrow();
		expect(() => validateRemixMediaUrl('https://[fe80::1]/secret.m4a')).toThrow();

		// Streaming byte cap aborts without Content-Length header
		const root = makeTempDir('ocs-stream-cap-');
		setEnv('OPEN_CREATOR_MEDIA_ROOT', root);
		const store = createIsolatedStudioStore(join(root, 'studio.db'));

		let pulledChunks = 0;
		const oversizedStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulledChunks += 1;
				controller.enqueue(new Uint8Array(64));
				if (pulledChunks >= 20) controller.close();
			}
		});

		const item: OcmeRemixCatalogItem = {
			contentDid: 'did:webvh:ocmeregistry.com:content:big-stream',
			fileHash: 'a'.repeat(64),
			shortCode: null,
			title: 'Oversized Stream',
			description: null,
			genre: null,
			keywords: [],
			mediaType: 'audio',
			durationSeconds: 10,
			shareScale: 10000,
			c2paStatus: 'none',
			creator: { name: 'Stream Creator', email: 'stream@example.com', did: null },
			sourceSite: { slug: null, title: 'CDN', origin: 'https://fcdn.example.com', showcaseUrl: null },
			audioMetadata: null,
			media: {
				fileName: 'big.m4a',
				mimeType: 'audio/mp4',
				fileSize: null,
				sha256: null,
				streamUrl: 'https://fcdn.example.com/big.m4a',
				downloadUrl: 'https://fcdn.example.com/big.m4a',
				peaksUrl: null,
				posterUrl: null,
				hasArchivalMaster: false,
				trustedMediaAccessPath: null
			},
			licenseRule: {
				contentDid: 'did:webvh:ocmeregistry.com:content:big-stream',
				policyVersion: 'ocme-license-v1',
				governanceFramework: 'ocme-revenue-splits-v1',
				remixEnabled: true,
				allowDjSetDerivative: true,
				allowMusicVideoSync: true,
				allowOcmeBroadcast: true,
				allowLosslessDownload: true,
				allowAiTraining: false,
				revShareMode: 'pro_rata_audible',
				minAudioPoolBps: 3000,
				minVisualPoolBps: 2000,
				territoryScope: 'global',
				attributionRequired: true,
				attributionTemplate: null,
				licenseRuleId: 'lic-big',
				consentReceiptSha256: 'c'.repeat(64)
			}
		};

		const res = await importOcmeRemixAsset({
			projectId: 'proj-creator-launch',
			item,
			maxBytes: 100,
			store,
			fetchImpl: (async () => new Response(oversizedStream, { status: 200 })) as unknown as typeof fetch
		});
		expect(res.ok).toBe(false);
		expect(res.error).toBe('remix_asset_exceeds_max_size');
		// Must have aborted incrementally instead of draining all 20 chunks!
		expect(pulledChunks).toBeLessThan(10);
	});

	it('removes telemetry force bypass, preempts acting agent before consent check, and locks presence while wheel is held', async () => {
		const hub = getAgentOsHub();
		const consent = getAgentOsConsentStore();
		consent.setConsent('live_telemetry_spotlight', false, 'test');
		hub.resumeAgentDriving();
		hub.updatePresence({ status: 'acting', activeTool: 'studio_update_scene', message: 'Acting...' });

		// Even with force: true and consent denied, telemetry MUST NOT be recorded,
		// yet humanInterrupt: true MUST STILL preempt the acting agent!
		const req = new Request('http://127.0.0.1:5185/api/local/agent-os/telemetry', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				host: '127.0.0.1:5185',
				origin: 'http://127.0.0.1:5185'
			},
			body: JSON.stringify({
				force: true,
				humanInterrupt: true,
				station: 'publish',
				focusedTarget: 'secret-btn'
			})
		});
		const resp = await telemetryPost({ request: req } as never);
		const data = (await resp.json()) as { ignored?: boolean; wheelHeldByOperator?: boolean };
		expect(data.ignored).toBe(true);
		expect(data.wheelHeldByOperator).toBe(true);
		expect(hub.isWheelHeldByOperator()).toBe(true);
		expect(hub.getSnapshot().telemetry.focusedTarget).not.toBe('secret-btn');

		// P1-3: updatePresence({ status: 'idle' }) MUST NOT overwrite paused_for_human while wheel is held!
		const p = hub.updatePresence({ status: 'idle', activeTool: null, message: 'Co-Drive ready' });
		expect(p.status).toBe('paused_for_human');
		expect(p.message).toContain('Paused');

		// Clean up singleton hub state
		hub.resumeAgentDriving();
	});

	it('hardens ACP permission guard across path aliases and denies high-risk studio tools', () => {
		const ws = process.cwd();
		expect(evaluateAcpPermission('read_file', { AbsolutePath: '/etc/passwd' }, { workspaceRoot: ws }).allowed).toBe(
			false
		);
		expect(evaluateAcpPermission('read_file', { file_path: '.ssh/id_rsa' }, { workspaceRoot: ws }).allowed).toBe(
			false
		);
		expect(evaluateAcpPermission('read_file', { Path: '../outside.ts' }, { workspaceRoot: ws }).allowed).toBe(false);
		expect(evaluateAcpPermission('grep_search', { SearchPath: 'secrets.json' }, { workspaceRoot: ws }).allowed).toBe(
			false
		);
		expect(
			evaluateAcpPermission('read_file', { target_file: 'agent-os-consent.json' }, { workspaceRoot: ws }).allowed
		).toBe(false);

		// High-risk studio_* tools MUST be denied in ACP auto-allowlist
		for (const tool of [
			'studio_dev_apply_patch',
			'studio_dev_commit',
			'studio_install_connector',
			'studio_ocme_upload_publish',
			'studio_bulk_port_folder',
			'studio_publish_showrunner',
			'mcp__open-creator-studio__studio_dev_apply_patch'
		]) {
			expect(evaluateAcpPermission(tool).allowed).toBe(false);
		}

		// Read-only studio tools remain allowed
		expect(evaluateAcpPermission('studio_list_projects').allowed).toBe(true);
		expect(evaluateAcpPermission('mcp__open-creator-studio__studio_dev_diff').allowed).toBe(true);
	});
});

describe('P1-5, P1-6, P1-7 & P2: Splits, timeline path containment, approvalUrl/SSRF, collection append & missing-file guards', () => {
	it('honors licensed pool minimums >5000, fails closed when combined minimums >10000, preserves weight:0, and rejects 0-bps pct', () => {
		const baseItem: OcmeRemixCatalogItem = {
			contentDid: 'did:webvh:ocmeregistry.com:content:lic-7500',
			fileHash: 'a'.repeat(64),
			shortCode: null,
			title: 'High Pool Stem',
			description: null,
			genre: null,
			keywords: [],
			mediaType: 'audio',
			durationSeconds: 10,
			shareScale: 10000,
			c2paStatus: 'none',
			creator: { name: 'Licensor A', email: 'a@example.com', did: 'did:webvh:a' },
			sourceSite: { slug: null, title: 'Site', origin: 'https://creatorcubi.test', showcaseUrl: null },
			audioMetadata: null,
			media: {
				fileName: 'a.m4a',
				mimeType: 'audio/mp4',
				fileSize: 10,
				sha256: null,
				streamUrl: 'https://creatorcubi.test/a.m4a',
				downloadUrl: 'https://creatorcubi.test/a.m4a',
				peaksUrl: null,
				posterUrl: null,
				hasArchivalMaster: false,
				trustedMediaAccessPath: null
			},
			licenseRule: {
				contentDid: 'did:webvh:ocmeregistry.com:content:lic-7500',
				policyVersion: 'ocme-license-v1',
				governanceFramework: 'ocme-revenue-splits-v1',
				remixEnabled: true,
				allowDjSetDerivative: true,
				allowMusicVideoSync: true,
				allowOcmeBroadcast: true,
				allowLosslessDownload: false,
				allowAiTraining: false,
				revShareMode: 'fixed_pool_bps',
				minAudioPoolBps: 7500,
				minVisualPoolBps: 0,
				territoryScope: 'global',
				attributionRequired: true,
				attributionTemplate: null,
				licenseRuleId: 'lic-a',
				consentReceiptSha256: 'a'.repeat(64)
			}
		};

		const merged = mergeUpstreamCreatorIntoSplits(
			[
				{ id: 'lead', label: 'Lead', email: 'lead@example.com', role: 'Primary', weight: 10000 },
				{ id: 'zero', label: 'Inactive', email: 'zero@example.com', role: 'Collab', weight: 0 }
			],
			baseItem
		);
		expect(merged.ok).toBe(true);
		if (merged.ok) {
			const upstream = merged.splits.find((s) => s.email === 'a@example.com');
			const zeroRow = merged.splits.find((s) => s.id === 'zero');
			const leadRow = merged.splits.find((s) => s.id === 'lead');
			expect(upstream?.weight).toBe(7500);
			expect(zeroRow?.weight).toBe(0);
			expect(leadRow?.weight).toBe(2500);
		}

		// Second upstream item requiring 4000 bps on top of existing 7500 bps MUST fail closed (>10000)!
		const secondItem: OcmeRemixCatalogItem = {
			...baseItem,
			contentDid: 'did:webvh:ocmeregistry.com:content:lic-4000',
			creator: { name: 'Licensor B', email: 'b@example.com', did: 'did:webvh:b' },
			licenseRule: { ...baseItem.licenseRule, minAudioPoolBps: 4000 }
		};
		const overflow = mergeUpstreamCreatorIntoSplits(
			merged.ok ? merged.splits : [],
			secondItem,
			[
				{
					id: 'g1',
					projectId: 'p1',
					assetId: 'a1',
					contentDid: baseItem.contentDid,
					sourceSiteOrigin: 'https://creatorcubi.test',
					sourceSiteTitle: 'Site',
					creatorName: 'Licensor A',
					creatorEmail: 'a@example.com',
					creatorDid: 'did:webvh:a',
					licenseRuleId: 'lic-a',
					policyVersion: 'ocme-license-v1',
					consentReceiptSha256: 'a'.repeat(64),
					revShareMode: 'fixed_pool_bps',
					minAudioPoolBps: 7500,
					minVisualPoolBps: 0,
					allowDjSetDerivative: true,
					allowMusicVideoSync: true,
					allowOcmeBroadcast: true,
					allowAiTraining: false,
					attributionText: null,
					upstreamSplits: [],
					importedSha256: 'a'.repeat(64),
					createdAt: new Date().toISOString()
				}
			]
		);
		expect(overflow.ok).toBe(false);
		if (!overflow.ok) {
			expect(overflow.error).toContain('combined_upstream_license_minimums_exceed_10000_bps');
		}

		// Percentage allocation rounding to 0 bps MUST be rejected
		const tinyPct = validateExplicitOcmeAllocations([
			{ creatorEmail: 'a@example.com', percentage: 99.999 },
			{ creatorEmail: 'b@example.com', percentage: 0.001 }
		]);
		expect(tinyPct.ok).toBe(false);
	});

	it('blocks sibling-prefix and symlink escapes in timeline-render.ts', () => {
		const base = makeTempDir('ocs-tl-sec-');
		const mediaRoot = join(base, 'media');
		const siblingRoot = join(base, 'media-evil');
		const shadersDir = join(mediaRoot, 'shaders');
		mkdirSync(shadersDir, { recursive: true });
		mkdirSync(siblingRoot, { recursive: true });

		const goodMedia = join(mediaRoot, 'clip.mp4');
		const evilSibling = join(siblingRoot, 'evil.mp4');
		const evilShader = join(siblingRoot, 'evil.glsl');
		writeFileSync(goodMedia, 'mp4');
		writeFileSync(evilSibling, 'evil');
		writeFileSync(evilShader, 'void main(){}');

		const escapedShaderLink = join(shadersDir, 'link.glsl');
		symlinkSync(evilShader, escapedShaderLink);
		const escapedMediaLink = join(mediaRoot, 'link.mp4');
		symlinkSync(evilSibling, escapedMediaLink);

		expect(assertSafeMediaPath(goodMedia, mediaRoot)).toBe(realpathSync(goodMedia));
		expect(() => assertSafeMediaPath(evilSibling, mediaRoot)).toThrow(/media_path_not_allowed/);
		expect(() => assertSafeMediaPath(escapedMediaLink, mediaRoot)).toThrow(/media_path_not_allowed/);
		expect(buildLibplaceboShaderFilter(escapedShaderLink, mediaRoot)).toBeNull();
	});

	it('blocks unsafe approvalUrl protocols, private/credential Cubi origins, untrusted probe token leakage, preserves collection items, and guards missing files', async () => {
		expect(validateSafeApprovalUrl('javascript:alert(1)')).toBeNull();
		expect(validateSafeApprovalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
		expect(validateSafeApprovalUrl('https://creatorcubi.link/approve/1')).toBe(
			'https://creatorcubi.link/approve/1'
		);
		expect(validateSafeApprovalUrl('http://127.0.0.1:5173/approve/1')).toBe(
			'http://127.0.0.1:5173/approve/1'
		);

		expect(() => normalizeCubiOrigin('https://user:pass@creatorcubi.link')).toThrow(/Credentials/);
		expect(() => normalizeCubiOrigin('https://169.254.169.254')).toThrow(/Private or metadata/);
		expect(() => normalizeCubiOrigin('https://10.0.0.5')).toThrow(/Private or metadata/);
		expect(() => normalizeCubiOrigin('https://192.168.1.2')).toThrow(/Private or metadata/);
		expect(() => normalizeCubiOrigin('https://172.16.0.1')).toThrow(/Private or metadata/);

		// proposeShowrunnerPublish rejects javascript: approvalUrl
		const badProp = await proposeShowrunnerPublish(
			'https://creatorcubi.link',
			{
				contentDid: 'did:webvh:ocmeregistry.com:content:1',
				siteDid: 'did:webvh:ocmeregistry.com:showrunner:aimvc:site:main'
			},
			{
				token: 'test-token-1234567890',
				fetchImpl: (async () =>
					new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: 1,
							result: {
								content: [
									{
										type: 'text',
										text: JSON.stringify({
											proposalId: 'p1',
											approvalUrl: 'javascript:alert(1)'
										})
									}
								]
							}
						}),
						{ status: 200 }
					)) as unknown as typeof fetch
			}
		);
		expect(badProp.ok).toBe(false);
		expect(badProp.error).toBe('unsafe_approval_url');

		// probeCreatorCubiSite NEVER sends stored Sentinel token to untrusted third-party origin
		setEnv('CUBI_BEARER_TOKEN', 'secret-sentinel-jwt-do-not-leak-1234567890');
		const probeSentAuthHeaders: Array<string | null> = [];
		await probeCreatorCubiSite('https://untrusted-third-party.example', {
			fetchImpl: (async (_url, init) => {
				const h = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
				probeSentAuthHeaders.push(h);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}) as typeof fetch
		});
		expect(probeSentAuthHeaders.every((h) => h === null)).toBe(true);

		// P2-12: bindReleaseToCubiCollection preserves existing items when existingContentDids is omitted
		let reorderedItems: Array<{ contentDid: string; position: number }> = [];
		const colFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			const rpc = JSON.parse(String(init?.body)) as {
				params?: { name?: string; arguments?: Record<string, unknown> };
			};
			if (rpc.params?.name === 'cubi_list_collections') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: {
							content: [
								{
									type: 'text',
									text: JSON.stringify({
										data: {
											collections: [
												{
													id: 'col_existing',
													slug: 'my-album',
													items: [
														{ contentDid: 'did:webvh:existing-1' },
														{ contentDid: 'did:webvh:existing-2' }
													]
												}
											]
										}
									})
								}
							]
						}
					}),
					{ status: 200 }
				);
			}
			if (rpc.params?.name === 'cubi_reorder_collection_items') {
				reorderedItems = (rpc.params.arguments?.items as typeof reorderedItems) ?? [];
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: 1,
						result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
					}),
					{ status: 200 }
				);
			}
			return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
		});

		const bind = await bindReleaseToCubiCollection(
			'https://creatorcubi.link',
			'my-album',
			'did:webvh:new-3',
			{ token: 'test-token-1234567890', fetchImpl: colFetch as unknown as typeof fetch }
		);
		expect(bind.ok).toBe(true);
		expect(reorderedItems.map((i) => i.contentDid)).toEqual([
			'did:webvh:existing-1',
			'did:webvh:existing-2',
			'did:webvh:new-3'
		]);

		// P2-14: missing files return file_not_found cleanly instead of uncaught ENOENT
		const missingRend = await uploadRenditionToCreatorCubi({
			siteUrl: 'https://creatorcubi.link',
			localFilePath: '/nonexistent/path/audio.m4a',
			hint: 'audio_proxy',
			contentDid: 'did:webvh:1',
			token: 'test-token-1234567890'
		});
		expect(missingRend.ok).toBe(false);
		expect(missingRend.response.error).toBe('file_not_found');

		const missingPub = await uploadAndPublishToOcme({
			siteUrl: 'https://creatorcubi.link',
			localFilePath: '/nonexistent/path/master.mp4',
			title: 'Missing Master',
			allocations: [
				{ creatorEmail: 'lead@example.com', percentage: 100, basisPoints: 10000, role: 'primary' }
			],
			token: 'test-token-1234567890'
		});
		expect(missingPub.ok).toBe(false);
		expect(missingPub.error).toBe('file_not_found');
	});
});

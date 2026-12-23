// SPDX-License-Identifier: MIT
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { budget, setDailyCeilingUsd } from '$lib/server/media-budget';
import { changeFalConnection, falAccess, checkFalAccess } from '$lib/server/media-connections';
import {
	cloudClipOverview,
	quoteCloudClip,
	submitCloudClip,
	pollCloudJob,
	resolveCloudJob
} from '$lib/server/cloud-clip-service';
import { cloudAdapters, Declined } from '$lib/server/cloud-adapters';
import { studioJobRunner } from '$lib/server/job-runner';
import {
	getStudioStore,
	resetStudioStoreSingleton,
	resolveMediaRoot,
	resolveStudioDataDir
} from '$lib/server/studio-store';
import { mediaGenerations, mediaReviews } from '$lib/server/db/schema';
import { isPathInsideLinkedFolder } from '$lib/server/linked-folders';
import { cloudCatalog } from '@open-creator-studio/media-generation';
import * as files from '$lib/server/cloud-media-files';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import * as keyring from '$lib/server/keyring';
import * as netGuard from '$lib/server/net-guard';
import { executeStudioAction, isIndividualConfirmationForced } from '$lib/server/agent-os/studio-actions';

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

const draft = {
	modelId: 'fal-kling-o3-std',
	projectId: 'proj-creator-launch',
	prompt: 'private test prompt',
	startAssetId: 'image',
	durationSeconds: 5,
	aspect: 'source',
	resolution: 'default'
};
const secret = 'simulated-fal-credential';
const remote = { remoteId: 'remote-1', remotePath: '/fal-ai/test/requests/remote-1' };
function review() {
	const res = quoteCloudClip(draft);
	if (!res.ok) throw Error(res.error);
	return res.reviewId;
}
function due() {
	getStudioStore().drizzleDb.update(mediaGenerations).set({ nextPoll: 0 }).run();
}
describe('Cloud video admission, retrieval and linked-folder canonicalization', () => {
	beforeEach(() => {
		resetStudioStoreSingleton();
		vi.stubEnv('OPEN_CREATOR_DATA_DIR', makeTempDir('ocs-data-'));
		vi.stubEnv('OPEN_CREATOR_MEDIA_ROOT', makeTempDir('ocs-media-'));
		vi.stubEnv('FAL_KEY', secret);
		vi.stubEnv('MAX_DAILY_SPEND_USD', '1');
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('Unexpected live call')));
		changeFalConnection('use_env', 0);
		const outputPath = join(resolveMediaRoot(), 'frame.png');
		writeFileSync(outputPath, Buffer.from('89504e470d0a1a0a', 'hex'));
		getStudioStore().saveLocalAsset({
			id: 'image',
			meta: {},
			kind: 'image',
			projectId: draft.projectId,
			outputPath,
			sceneId: null,
			engine: 'test',
			prompt: '',
			hearted: false,
			createdAt: new Date().toISOString(),
			durationSeconds: 0,
			elapsedSeconds: 0,
			sha256: ''
		});
		vi.spyOn(cloudAdapters.fal!, 'submit').mockResolvedValue(remote);
	});
	afterEach(() => {
		resetStudioStoreSingleton();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		for (const dir of tempRoots.splice(0)) if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
	});
	it('refuses a retired preset before approval or spend', () => {
		expect(quoteCloudClip({ ...draft, modelId: 'fal-seedance-15-pro' })).toMatchObject({
			ok: false,
			code: 'model_unavailable'
		});
		expect(budget().reservedUsd).toBe(0);
		expect(fetch).not.toHaveBeenCalled();
	});
	it('checks fal pricing with a single fixed authenticated read and never sends media', async () => {
		vi.spyOn(netGuard, 'assertSafeOutboundUrl').mockImplementation(async (url) => new URL(url));
		const endpoint = 'fal-ai/kling-video/v3/pro/image-to-video';
		vi.mocked(fetch).mockResolvedValueOnce(
			Response.json({ prices: [{ endpoint_id: endpoint, unit_price: 0.14 }] })
		);
		const result = await checkFalAccess(falAccess().status.revision);
		expect(result.ok).toBe(true);
		expect(JSON.stringify(result)).not.toContain(secret);
		expect(fetch).toHaveBeenCalledOnce();
		const [url, init] = vi.mocked(fetch).mock.calls[0];
		expect(url).toBe('https://api.fal.ai/v1/models/pricing?endpoint_id=' + encodeURIComponent(endpoint));
		expect(init).toMatchObject({
			method: 'GET',
			redirect: 'error',
			credentials: 'omit',
			headers: { Authorization: 'Key ' + secret }
		});
		expect(init?.body).toBeUndefined();
		expect(budget().spentTodayUsd).toBe(0);
	});
	it('fails closed on fal permission errors, redirects, bad rates and changed access', async () => {
		const guard = vi.spyOn(netGuard, 'assertSafeOutboundUrl').mockImplementation(async (url) => new URL(url));
		const revision = falAccess().status.revision;
		for (const response of [
			new Response(secret, { status: 403 }),
			new Response(secret, { status: 302 }),
			Response.json({ prices: [] }),
			new Response(secret, { status: 429 })
		]) {
			vi.mocked(fetch).mockResolvedValueOnce(response);
			const result = await checkFalAccess(revision);
			expect(result.ok).toBe(false);
			expect(JSON.stringify(result)).not.toContain(secret);
		}
		guard.mockImplementationOnce(async (url) => {
			changeFalConnection('disable', revision);
			return new URL(url);
		});
		expect((await checkFalAccess(revision)).ok).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(4);
	});
	it('uses a five-minute individual MCP quote and binds approval to its exact arguments', async () => {
		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const consent = new AgentOsConsentStore();
		const context = { hub, consent, agentId: 'test-agent', approvalSource: 'mcp' as const };
		const name = 'studio_generate_cloud_clip';
		const request = await executeStudioAction(name, draft, context);
		expect(request.blockedBy).toBe('approval_required');
		expect(request.approvalPrompt?.summary).toContain('$0.7');
		expect(
			Date.parse(request.approvalPrompt!.expiresAt) - Date.parse(request.approvalPrompt!.createdAt)
		).toBe(300000);
		expect(cloudAdapters.fal!.submit).not.toHaveBeenCalled();
		const id = request.approvalPrompt!.id;
		hub.decideApproval(id, 'approved');
		const retry = request.approvalPrompt!.argsPreview!;
		const result = await executeStudioAction(name, retry, { ...context, approvalPromptId: id });
		expect(result.ok, result.error).toBe(true);
		expect(cloudAdapters.fal!.submit).toHaveBeenCalledOnce();
	});
	it('keeps the new vault pointer on cleanup failure and never silently enables a disabled key', () => {
		const vault = new Map<string, string>();
		vi.spyOn(keyring, 'getKeyringSecret').mockImplementation((_service, account, options) => ({
			store: 'macos-keychain',
			secret: options?.disableOsKeyring ? null : (vault.get(account) ?? null)
		}));
		vi.spyOn(keyring, 'setKeyringSecret').mockImplementation((_service, account, value) => {
			vault.set(account, value);
			return { ok: true, store: 'macos-keychain' };
		});
		const remove = vi
			.spyOn(keyring, 'deleteKeyringSecret')
			.mockImplementation((_service, account) => ({ ok: vault.delete(account) }));
		expect(changeFalConnection('save_key', 1, 'first-test-credential').ok).toBe(true);
		changeFalConnection('disable', 2);
		remove.mockReturnValueOnce({ ok: false });
		expect(changeFalConnection('save_key', 3, 'second-test-credential').ok).toBe(false);
		expect(falAccess().status).toMatchObject({ enabled: false, pendingCleanup: true });
		expect(changeFalConnection('cleanup', 4).ok).toBe(true);
		expect(vault.size).toBe(1);
		changeFalConnection('enable', 4);
		expect(falAccess().secret).toBe('second-test-credential');
		changeFalConnection('clear_key', 5);
		expect(falAccess().secret).toBeNull();
		expect(vault.size).toBe(0);
	});
	it('uses the real fal mapper with fake HTTP, imports a playable video and keeps authorization off CDN hops', async () => {
		vi.mocked(cloudAdapters.fal!.submit).mockRestore();
		vi.spyOn(netGuard, 'assertSafeOutboundUrl').mockImplementation(async (url) => new URL(url));
		const clip = join(resolveMediaRoot(), 'fixture.mp4');
		execFileSync('ffmpeg', [
			'-v',
			'error',
			'-f',
			'lavfi',
			'-i',
			'color=c=navy:s=160x90:d=1',
			'-c:v',
			'mpeg4',
			clip
		]);
		const path = 'https://queue.fal.run/fal-ai/test/requests/1';
		const transport = vi.mocked(fetch);
		transport
			.mockResolvedValueOnce(
				Response.json({ request_id: '1', status_url: path + '/status', response_url: path })
			)
			.mockResolvedValueOnce(Response.json({ status: 'COMPLETED' }))
			.mockResolvedValueOnce(Response.json({ video: { url: 'https://example.com/out.mp4' } }))
			.mockResolvedValueOnce(new Response(new Uint8Array(readFileSync(clip))));
		expect((await submitCloudClip(draft, review())).ok).toBe(true);
		due();
		await pollCloudJob();
		const job = cloudClipOverview(draft.projectId).jobs[0];
		expect(job.status, job.error ?? '').toBe('succeeded');
		expect(transport).toHaveBeenCalledTimes(4);
		expect(transport.mock.calls[3][1]?.headers).toBeUndefined();
		expect(JSON.stringify(transport.mock.calls[3])).not.toContain(secret);
		const asset = getStudioStore().getLocalAsset(job.assetId!)!;
		expect(asset.durationSeconds).toBeGreaterThan(0);
		execFileSync('ffmpeg', ['-v', 'error', '-i', asset.outputPath, '-f', 'null', '-']);
	}, 15000);
	it('reserves before awaiting the provider, enforces the ceiling, and consumes a review once', async () => {
		const a = review(),
			b = review();
		const first = submitCloudClip(draft, a);
		expect(budget().reservedUsd).toBe(0.7);
		const second = submitCloudClip(draft, b);
		expect(await second).toMatchObject({ ok: false, code: 'spend_ceiling_exceeded' });
		const result = await first;
		expect(result).toMatchObject({ ok: true, estimatedUsd: 0.7 });
		expect(await submitCloudClip(draft, a)).toEqual(result);
		expect(cloudAdapters.fal!.submit).toHaveBeenCalledTimes(1);
		expect(budget()).toMatchObject({ spentTodayUsd: 0.7, reservedUsd: 0 });
	});
	it('rejects stale approval, changed frame, mismatched settings and unpriced endpoints', async () => {
		const id = review();
		expect((await submitCloudClip({ ...draft, prompt: 'edited' }, id)).ok).toBe(false);
		writeFileSync(join(resolveMediaRoot(), 'frame.png'), Buffer.from('89504e470d0a1a0a00', 'hex'));
		expect((await submitCloudClip(draft, id)).ok).toBe(false);
		const stale = review();
		expect(setDailyCeilingUsd(5, 0).ok).toBe(true);
		expect((await submitCloudClip(draft, stale)).ok).toBe(false);
		const expired = review();
		getStudioStore().drizzleDb.update(mediaReviews).set({ expiresAt: 0 }).run();
		expect((await submitCloudClip(draft, expired)).ok).toBe(false);
		for (const invalid of [
			{ startAssetId: '' },
			{ sceneId: 'other' },
			{ modelId: 'fal-custom' },
			{ durationSeconds: -5 },
			{ durationSeconds: NaN },
			{ resolution: '8k' },
			{ modelId: 'vivix/w1.2/text-to-video' }
		]) {
			expect(quoteCloudClip({ ...draft, ...invalid }).ok).toBe(false);
		}
		expect(cloudAdapters.fal!.submit).not.toHaveBeenCalled();
		expect(isIndividualConfirmationForced('studio_generate_cloud_clip', {})).toBe(true);
		expect(cloudCatalog.find((m) => m.provider === 'vivix')?.blocked).toBeTruthy();
	});
	it('keeps ambiguous errors private, persists holds and never automatically resubmits', async () => {
		vi.mocked(cloudAdapters.fal!.submit).mockRejectedValueOnce(Error('provider ' + secret));
		const result = await submitCloudClip(draft, review());
		expect(result).toMatchObject({ ok: false, code: 'submission_unknown' });
		resetStudioStoreSingleton();
		due();
		await pollCloudJob();
		const overview = cloudClipOverview(draft.projectId);
		expect(overview.reservedUsd).toBe(0.7);
		expect(JSON.stringify([overview, result, studioJobRunner.listJobs()])).not.toContain(secret);
		expect(JSON.stringify(studioJobRunner.listJobs())).not.toContain(draft.prompt);
		expect(cloudAdapters.fal!.submit).toHaveBeenCalledTimes(1);
		expect(resolveCloudJob(overview.jobs[0].id, 'count_estimate').ok).toBe(true);
		expect(budget()).toMatchObject({ reservedUsd: 0, spentTodayUsd: 0.7 });
	});
	it('releases a definitive rejection without recording an estimate', async () => {
		vi.mocked(cloudAdapters.fal!.submit).mockRejectedValueOnce(new Declined(secret));
		expect(await submitCloudClip(draft, review())).toMatchObject({ ok: false, code: 'declined' });
		expect(budget()).toMatchObject({ reservedUsd: 0, spentTodayUsd: 0 });
	});
	it('resumes an accepted job after restart and retries only retrieval, importing once', async () => {
		const result = await submitCloudClip(draft, review());
		if (!result.ok) throw Error(result.error);
		resetStudioStoreSingleton();
		expect(studioJobRunner.reconcileInterruptedJobs()).toBe(0);
		expect(studioJobRunner.cancel(result.job.id)).toBe(false);
		vi.spyOn(cloudAdapters.fal!, 'inspect').mockResolvedValue({
			stage: 'downloading',
			url: 'https://example.com/video'
		});
		vi.spyOn(files, 'importClip')
			.mockRejectedValueOnce(Error('offline'))
			.mockResolvedValue({
				publish: vi.fn(),
				discard: vi.fn(),
				outputPath: join(resolveMediaRoot(), 'clip.mp4'),
				sha256: 'fixture',
				durationSeconds: 5
			});
		due();
		await pollCloudJob();
		expect(resolveCloudJob(result.job.id, 'retrieve').ok).toBe(true);
		await Promise.all([pollCloudJob(), pollCloudJob()]);
		expect(
			getStudioStore()
				.listLocalAssets(draft.projectId)
				.filter((a) => a.kind === 'video')
		).toHaveLength(1);
		expect(studioJobRunner.getJob(result.job.id)?.status).toBe('completed');
		expect(cloudAdapters.fal!.submit).toHaveBeenCalledTimes(1);
		expect(budget().spentTodayUsd).toBe(0.7);
	});
	it('preserves repeated spend rows only once across restarts and blocks legacy changes', () => {
		const dir = join(resolveStudioDataDir(), 'cloud-clips');
		mkdirSync(dir);
		const line = JSON.stringify({ ts: new Date().toISOString(), modelId: 'fal-custom', usd: 0.125 });
		writeFileSync(join(dir, 'spend.jsonl'), line + '\n' + line);
		expect(budget().spentTodayUsd).toBe(0.25);
		resetStudioStoreSingleton();
		expect(budget().spentTodayUsd).toBe(0.25);
		writeFileSync(join(dir, 'spend.jsonl'), 'invalid');
		expect(() => budget()).toThrow('legacy_ledger_changed');
	});
	it('never writes plaintext when secure storage is offline and disable overrides environment', () => {
		expect(changeFalConnection('save_key', 1, secret).ok).toBe(false);
		expect(existsSync(join(resolveStudioDataDir(), 'secrets.json'))).toBe(false);
		expect(changeFalConnection('disable', 1).ok).toBe(true);
		expect(falAccess().secret).toBeNull();
		expect(changeFalConnection('enable', 0).ok).toBe(false);
		expect(quoteCloudClip(draft).ok).toBe(false);
	});
	it('requires explicit selection before charging an environment credential', () => {
		getStudioStore().sqlite.prepare('DELETE FROM media_connections').run();
		expect(falAccess().secret).toBeNull();
		expect(quoteCloudClip(draft).ok).toBe(false);
	});
	it('refuses publication after lease loss and discards staged files', async () => {
		await submitCloudClip(draft, review());
		vi.spyOn(cloudAdapters.fal!, 'inspect').mockResolvedValue({
			stage: 'downloading',
			url: 'https://example.com/video'
		});
		const publish = vi.fn(),
			discard = vi.fn();
		vi.spyOn(files, 'importClip').mockImplementation(async () => {
			getStudioStore()
				.drizzleDb.update(mediaGenerations)
				.set({ lease: 'different-worker', revision: 99 })
				.run();
			return { publish, discard, outputPath: 'ignored', sha256: 'fixture', durationSeconds: 5 };
		});
		due();
		await expect(pollCloudJob()).rejects.toThrow('stale_generation');
		expect(publish).not.toHaveBeenCalled();
		expect(discard).toHaveBeenCalledOnce();
	});
	it('canonicalizes linked folder checks against dot-dot, symlink/.., dangling symlinks, sibling prefixes, offline roots, and NUL bytes', () => {
		const workspace = realpathSync(makeTempDir('ocs-lf-'));
		const linkedDir = join(workspace, 'linked');
		const siblingDir = join(workspace, 'linked-evil');
		const outsideDir = join(workspace, 'outside');
		const offlineDir = join(workspace, 'offline-missing');
		const replacedDir = join(workspace, 'replaced-file');

		mkdirSync(join(linkedDir, 'nested'), { recursive: true });
		mkdirSync(siblingDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		const insideFile = join(linkedDir, 'nested', 'clip.mp4');
		const dotDotNamedFile = join(linkedDir, '..clip.mp4');
		const siblingFile = join(siblingDir, 'secret.mp4');
		const outsideFile = join(outsideDir, 'escape.mp4');
		writeFileSync(insideFile, 'ok');
		writeFileSync(dotDotNamedFile, 'ok');
		writeFileSync(siblingFile, 'no');
		writeFileSync(outsideFile, 'no');
		// Simulate a linked folder replaced by a symlink to an outside file (offline / non-dir).
		symlinkSync(outsideFile, replacedDir, 'file');

		const symlinkToOutsideFile = join(linkedDir, 'escape-link.mp4');
		const symlinkToOutsideDir = join(linkedDir, 'escape-dir');
		const danglingSymlink = join(linkedDir, 'dangling.mp4');
		symlinkSync(outsideFile, symlinkToOutsideFile, 'file');
		symlinkSync(outsideDir, symlinkToOutsideDir, process.platform === 'win32' ? 'junction' : 'dir');
		symlinkSync(join(outsideDir, 'nonexistent-target.mp4'), danglingSymlink, 'file');

		// Persist linked-folders.json directly in sandboxed dataDir (portable across Linux/macOS/Windows).
		writeFileSync(
			join(resolveStudioDataDir(), 'linked-folders.json'),
			JSON.stringify({
				version: 1,
				folders: [
					{
						id: 'lf-test',
						path: linkedDir,
						label: 'Test Linked',
						addedAt: new Date().toISOString()
					},
					{
						id: 'lf-offline',
						path: offlineDir,
						label: 'Offline Linked',
						addedAt: new Date().toISOString()
					},
					{
						id: 'lf-replaced',
						path: replacedDir,
						label: 'Replaced With File',
						addedAt: new Date().toISOString()
					}
				]
			}),
			'utf8'
		);

		expect(isPathInsideLinkedFolder(insideFile)?.id).toBe('lf-test');
		expect(isPathInsideLinkedFolder(dotDotNamedFile)?.id).toBe('lf-test');
		expect(isPathInsideLinkedFolder(join(linkedDir, 'nested', 'future.mp4'))?.id).toBe('lf-test');

		// All escape/invalid cases must fail closed (concat with sep so raw '..' reaches the resolver).
		expect(isPathInsideLinkedFolder(`${linkedDir}${sep}..${sep}outside${sep}escape.mp4`)).toBeNull();
		expect(
			isPathInsideLinkedFolder(`${symlinkToOutsideDir}${sep}..${sep}outside${sep}escape.mp4`)
		).toBeNull();
		expect(isPathInsideLinkedFolder(`${symlinkToOutsideDir}${sep}..${sep}nonexistent.mp4`)).toBeNull();
		expect(
			isPathInsideLinkedFolder(`${linkedDir}${sep}nonexistent${sep}..${sep}escape-dir${sep}secret.mp4`)
		).toBeNull();
		if (process.platform !== 'win32') {
			const backslashSymlink = join(linkedDir, 'a\\b');
			symlinkSync(outsideDir, backslashSymlink, 'dir');
			expect(isPathInsideLinkedFolder(`${linkedDir}${sep}a\\b${sep}escape.mp4`)).toBeNull();
		}
		expect(isPathInsideLinkedFolder(siblingFile)).toBeNull();
		expect(isPathInsideLinkedFolder(symlinkToOutsideFile)).toBeNull();
		expect(isPathInsideLinkedFolder(join(symlinkToOutsideDir, 'nonexistent.mp4'))).toBeNull();
		expect(isPathInsideLinkedFolder(danglingSymlink)).toBeNull();
		expect(isPathInsideLinkedFolder(join(offlineDir, 'clip.mp4'))).toBeNull();
		expect(isPathInsideLinkedFolder(outsideFile)).toBeNull();
		expect(isPathInsideLinkedFolder(join(linkedDir, 'clip\0.mp4'))).toBeNull();
		expect(isPathInsideLinkedFolder('')).toBeNull();
		expect(isPathInsideLinkedFolder('   ')).toBeNull();
	});
});

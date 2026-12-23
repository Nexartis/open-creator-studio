// SPDX-License-Identifier: MIT
import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import { executeStudioAction } from '$lib/server/agent-os/studio-actions';
import { vivixProtocol, changeVivixDemo, vivixFixture, VivixIssue, vivixStatus } from '$lib/server/vivix';
import { cloudSandbox, catalog } from '$lib/server/cloud-sandbox';
import {
	cloudClipOverview,
	quoteCloudClip,
	submitCloudClip,
	pollCloudJob,
	resolveCloudJob
} from '$lib/server/cloud-clip-service';
import { getStudioStore, resetStudioStoreSingleton } from '$lib/server/studio-store';
import { mediaGenerations } from '$lib/server/db/schema';
import { budget } from '$lib/server/media-budget';

const model = 'vivix-w1.2';
const draft = {
	projectId: 'proj-creator-launch',
	modelId: 'vivix/w1.2/text-to-video',
	durationSeconds: 5,
	aspect: '16:9',
	resolution: '720p',
	prompt: 'Sunset'
};
const input = {
	model,
	jobs: [{ duration: 5, aspect_ratio: draft.aspect, resolution: draft.resolution, prompt: draft.prompt }]
};
const handle = { remoteId: 'job_123', remotePath: '/v1/videos/jobs/job_123' };
const ok = (data: unknown) => Response.json({ code: 0, data });

describe('Vivix wire contract', () => {
	it('checks only models and W funding, retaining fractional available credits', async () => {
		const send = vi
			.fn()
			.mockResolvedValueOnce(ok({ models: [{ name: model }] }))
			.mockResolvedValueOnce(
				ok({
					balances: [
						{ scope: 'A', available: 500 },
						{ scope: 'W', available: 8.25 }
					]
				})
			);
		expect(await vivixProtocol(send).check()).toBe(8.25);
		expect(send.mock.calls.map((c) => c[0])).toEqual(['/v1/models', '/v1/balance']);
	});
	it.each([[], [{ name: model, tag: 'latest' }], [{ name: model + '-fast' }]])(
		'requires the bare model %#',
		async (...entries) => {
			const send = vi.fn().mockResolvedValue(ok({ models: entries }));
			await expect(vivixProtocol(send).check()).rejects.toMatchObject({ reason: 'model_unavailable' });
			expect(send).toHaveBeenCalledOnce();
		}
	);
	it('distinguishes a missing W ledger from zero spendable credits', async () => {
		for (const amount of [undefined, -5, 0]) {
			const protocol = vivixProtocol(async (path) =>
				path === '/v1/models'
					? ok({ models: [{ name: model }] })
					: ok({
							balances: [
								{ scope: 'A', available: 20 },
								...(amount === undefined ? [] : [{ scope: 'W', available: amount }])
							]
						})
			);
			if (amount === undefined)
				await expect(protocol.check()).rejects.toMatchObject({ reason: 'balance_unknown' });
			else expect(await protocol.check()).toBe(0);
		}
	});
	it.each([
		[401, 10001, 'invalid_key'],
		[200, 10009, 'denied'],
		[402, 10005, 'billing'],
		[200, 30001, 'moderation'],
		[403, 10012, 'denied'],
		[503, 10005, 'unavailable'],
		[200, 0, 'unknown_submission']
	])('maps HTTP %i and envelope %i without echoing input', async (status, code, reason) => {
		const sender = vi.fn(async () => Response.json({ code, message: 'canary', data: null }, { status }));
		await expect(vivixProtocol(sender).submit(input)).rejects.toMatchObject({
			reason,
			rejected: status !== 503 && code !== 0,
			message: reason
		});
		expect(sender).toHaveBeenCalledOnce();
	});
	it('respects throttling and does not repeat the submission', async () => {
		const start = Date.now();
		const send = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }));
		const issue = await vivixProtocol(send)
			.submit(input)
			.catch((err) => err);
		expect(issue.retryAt).toBeGreaterThanOrEqual(start + 120000);
		expect(send).toHaveBeenCalledOnce();
	});
	it('allows one validated prompt with no references, maps job states, and rejects mismatched handles', async () => {
		const send = vi
			.fn()
			.mockResolvedValueOnce(ok({ results: [{ job_id: handle.remoteId, status: 'queued' }] }));
		const api = vivixProtocol(send);
		for (const extra of [
			{ duration: 4 },
			{ aspect_ratio: 'auto' },
			{ resolution: '4k' },
			{ ref_images: [] }
		]) {
			await expect(api.submit({ ...input, jobs: [{ ...input.jobs[0], ...extra }] })).rejects.toMatchObject({
				reason: 'invalid_settings'
			});
		}
		expect(await api.submit(input)).toEqual(handle);
		expect(send.mock.calls).toEqual([['/v1/videos/jobs', input]]);
		await expect(api.inspect({ ...handle, remotePath: '/v1/balance' })).rejects.toMatchObject({
			reason: 'invalid_handle'
		});
		for (const [status, stage] of Object.entries({
			queued: 'queued',
			processing: 'running',
			failed: 'failed',
			succeeded: 'downloading'
		})) {
			send.mockResolvedValueOnce(
				ok({ job_id: handle.remoteId, status, video_url: 'https://sample.invalid/video.mp4' })
			);
			expect(await api.inspect(handle)).toMatchObject({ stage });
		}
		send.mockResolvedValueOnce(ok({ job_id: 'job_other', status: 'succeeded' }));
		await expect(api.inspect(handle)).rejects.toMatchObject({ reason: 'unexpected_response' });
	});
});

function quote() {
	const q = quoteCloudClip(draft);
	if (!q.ok) throw Error(q.error);
	return q;
}
function due() {
	getStudioStore().drizzleDb.update(mediaGenerations).set({ nextPoll: 0 }).run();
}

describe('isolated cloud media integration', () => {
	let root: string;
	beforeEach(() => {
		resetStudioStoreSingleton();
		root = mkdtempSync(join(tmpdir(), 'ocs-e2e-sandbox-'));
		mkdirSync(join(root, 'data'));
		mkdirSync(join(root, 'media'));
		vi.stubEnv('OPEN_CREATOR_CLOUD_SANDBOX', root);
		vi.stubEnv('OPEN_CREATOR_DISABLE_OS_KEYRING', '1');
		vi.stubEnv('OPEN_CREATOR_DATA_DIR', join(root, 'data'));
		vi.stubEnv('OPEN_CREATOR_MEDIA_ROOT', join(root, 'media'));
		vi.stubEnv('OPEN_CREATOR_MEDIA_ROOTS', '');
		vi.stubEnv('NEXARTIS_MEDIA_ROOTS', '');
		vi.stubEnv('FAL_KEY', 'isolated-test-credential');
		vi.stubEnv('MAX_DAILY_SPEND_USD', '25');
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('Unexpected provider traffic')));
	});
	afterEach(() => {
		resetStudioStoreSingleton();
		expect(fetch).not.toHaveBeenCalled();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		rmSync(root, { recursive: true, force: true });
	});
	it('rejects inherited media roots and refuses Vivix outside the sandbox even with a key in the environment', async () => {
		vi.stubEnv('OPEN_CREATOR_MEDIA_ROOTS', '/other');
		expect(cloudSandbox).toThrow('invalid_cloud_sandbox');
		vi.stubEnv('OPEN_CREATOR_CLOUD_SANDBOX', undefined);
		vi.stubEnv('VIVIX_API_KEY', 'test-canary');
		expect((await changeVivixDemo('check_vivix_demo', 0)).ok).toBe(false);
		expect(quoteCloudClip(draft)).toMatchObject({ code: 'model_unavailable' });
		await expect(vivixFixture.check()).rejects.toMatchObject({ reason: 'offline' });
	});
	it('checks access, prices by resolution, rejects images and expires access before admission', async () => {
		expect(quoteCloudClip(draft)).toMatchObject({ code: 'key_missing' });
		expect((await changeVivixDemo('check_vivix_demo', 0)).ok).toBe(true);
		expect(quoteCloudClip({ ...draft, startAssetId: 'image' })).toMatchObject({ code: 'unexpected_frame' });
		expect(quoteCloudClip({ ...draft, resolution: '1440p', durationSeconds: 15 })).toMatchObject({
			estimatedUsd: 0.225
		});
		expect(cloudClipOverview().models).toEqual(catalog());
		const proposal = quote();
		expect(proposal).toMatchObject({ estimatedUsd: 0.025, source: 'simulation' });
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now + 300001);
		expect(quoteCloudClip(draft)).toMatchObject({ code: 'access_required' });
		expect((await submitCloudClip(draft, proposal.reviewId)).ok).toBe(false);
		expect(budget().spentTodayUsd).toBe(0);
	});
	it('checks fractional W funds again after another approved job and a refresh never restores consumed demo credits', async () => {
		vi.spyOn(vivixFixture, 'check').mockResolvedValue(10.5);
		await changeVivixDemo('check_vivix_demo', 0);
		const first = quote(),
			second = quote();
		expect(quoteCloudClip({ ...draft, resolution: '1080p' })).toMatchObject({ code: 'access_required' });
		await submitCloudClip(draft, first.reviewId);
		expect(await submitCloudClip(draft, second.reviewId)).toMatchObject({ code: 'access_required' });
		await changeVivixDemo('check_vivix_demo', 1);
		expect(vivixStatus()).toMatchObject({ exhausted: true, availableMicros: 6500 });
		expect(quoteCloudClip(draft)).toMatchObject({ code: 'access_required' });
	});
	it('uses one MCP approval and resumes after restart, disabled access and interrupted import without another POST', async () => {
		await changeVivixDemo('check_vivix_demo', 0);
		const submit = vi.spyOn(vivixFixture, 'submit');
		const hub = new AgentOsSessionHub({ initialMode: 'autopilot' });
		const context = {
			hub,
			consent: new AgentOsConsentStore(),
			agentId: 'test-agent',
			approvalSource: 'mcp' as const
		};
		const discovery = await executeStudioAction('studio_list_models', {}, context);
		expect(discovery.data).toEqual({ models: cloudClipOverview().models });
		const name = 'studio_generate_cloud_clip';
		const proposal = await executeStudioAction(name, draft, context);
		expect(proposal.blockedBy).toBe('approval_required');
		expect(proposal.approvalPrompt?.summary).toContain('8.333 demo W');
		expect(submit).not.toHaveBeenCalled();
		const approval = proposal.approvalPrompt!;
		hub.decideApproval(approval.id, 'approved');
		const result = await executeStudioAction(name, approval.argsPreview!, {
			...context,
			approvalPromptId: approval.id
		});
		expect(result.ok, result.error).toBe(true);
		expect(submit).toHaveBeenCalledWith(input);
		resetStudioStoreSingleton();
		const job = () => cloudClipOverview(draft.projectId).jobs[0];
		await changeVivixDemo('disable_vivix_demo', 1);
		due();
		await pollCloudJob();
		expect(job().status).toBe('paused');
		await changeVivixDemo('check_vivix_demo', 2);
		expect(resolveCloudJob(job().id, 'retrieve').ok).toBe(true);
		vi.spyOn(vivixFixture, 'inspect').mockResolvedValueOnce({
			stage: 'downloading',
			url: 'https://unexpected.invalid/canary'
		});
		await pollCloudJob();
		expect(job()).toMatchObject({
			status: 'paused',
			error: expect.stringContaining('Retrieval interrupted')
		});
		resetStudioStoreSingleton();
		expect(resolveCloudJob(job().id, 'retrieve').ok).toBe(true);
		await Promise.all([pollCloudJob(), pollCloudJob()]);
		expect(job().status).toBe('succeeded');
		const assets = getStudioStore().listLocalAssets(draft.projectId);
		expect(assets).toHaveLength(1);
		expect(assets[0]).toMatchObject({
			id: job().assetId,
			kind: 'video',
			meta: { source: 'cloud-demo', provider: 'vivix' }
		});
		expect(existsSync(assets[0].outputPath)).toBe(true);
		expect(submit).toHaveBeenCalledOnce();
		expect(budget().spentTodayUsd).toBe(0.025);
	});
	it('does not reuse authority after a connection refresh or replay an uncertain POST', async () => {
		await changeVivixDemo('check_vivix_demo', 0);
		const previous = quote();
		await changeVivixDemo('check_vivix_demo', 1);
		const submit = vi
			.spyOn(vivixFixture, 'submit')
			.mockRejectedValueOnce(new VivixIssue('unknown_submission'));
		expect(await submitCloudClip(draft, previous.reviewId)).toMatchObject({ code: 'review_required' });
		expect(submit).not.toHaveBeenCalled();
		const approval = quote();
		expect(await submitCloudClip(draft, approval.reviewId)).toMatchObject({ code: 'submission_unknown' });
		resetStudioStoreSingleton();
		await pollCloudJob();
		expect(await submitCloudClip(draft, approval.reviewId)).toMatchObject({
			job: { status: 'submission_unknown' }
		});
		expect(submit).toHaveBeenCalledOnce();
		expect(budget().reservedUsd).toBe(0.025);
	});
	it('keeps the provider retry time across pause, manual resume and restart', async () => {
		await changeVivixDemo('check_vivix_demo', 0);
		const admission = await submitCloudClip(draft, quote().reviewId);
		if (!admission.ok) throw Error(admission.error);
		const until = Date.now() + 3600000;
		const inspect = vi
			.spyOn(vivixFixture, 'inspect')
			.mockRejectedValueOnce(new VivixIssue('rate_limited', false, until));
		due();
		await pollCloudJob();
		expect(resolveCloudJob(admission.job.id, 'retrieve').ok).toBe(true);
		resetStudioStoreSingleton();
		await pollCloudJob();
		expect(inspect).toHaveBeenCalledOnce();
		expect(getStudioStore().drizzleDb.select().from(mediaGenerations).get()?.nextPoll).toBe(until);
	});
	it('pauses missing jobs, retains spend and stops automatic polling', async () => {
		await changeVivixDemo('check_vivix_demo', 0);
		await submitCloudClip(draft, quote().reviewId);
		const inspect = vi.spyOn(vivixFixture, 'inspect').mockRejectedValue(new VivixIssue('missing_job'));
		due();
		await pollCloudJob();
		await pollCloudJob();
		expect(inspect).toHaveBeenCalledOnce();
		expect(cloudClipOverview(draft.projectId).jobs[0].status).toBe('paused');
		expect(budget().spentTodayUsd).toBe(0.025);
	});
});

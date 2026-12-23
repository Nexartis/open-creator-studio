// SPDX-License-Identifier: MIT
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, lt, lte } from 'drizzle-orm';
import { catalog, operations, cloudSandbox, sampleVideo, microsPerDemoCredit } from './cloud-sandbox';
import { vivixStatus, VivixIssue } from './vivix';
import { z } from 'zod';
import { getStudioStore } from './studio-store';
import { falAccess } from './media-connections';
import { isEnospcError, MaxBytesExceededError } from './stream-media-fs';
import { budget, micros } from './media-budget';
import { cloudAdapters, Declined, type GenerationDraft } from './cloud-adapters';
import { readFrame, importClip } from './cloud-media-files';
import {
	mediaGenerations as generations,
	mediaBudgetEntries as entries,
	studioJobs,
	mediaReviews as reviews,
	mediaOutputs as outputs
} from './db/schema';

export { fetchWithSafeRedirects } from './cloud-media-files';

export const draftSchema = z.strictObject({
	projectId: z.string().min(1),
	sceneId: z.string().min(1).nullable().optional(),
	modelId: z.string().min(1),
	prompt: z.string().trim().min(1).max(2000),
	startAssetId: z.string().min(1).optional(),
	durationSeconds: z.number().int(),
	aspect: z.string(),
	resolution: z.string()
});
type Row = typeof generations.$inferSelect;
type Stage =
	| 'submitting'
	| 'submission_unknown'
	| 'queued'
	| 'running'
	| 'downloading'
	| 'paused'
	| 'failed'
	| 'succeeded';
const failure = (code: string, error: string) => ({ ok: false as const, code, error });
const binding = (secret: string, id: string) => createHmac('sha256', secret).update(id).digest('hex');
const active = ['queued', 'running', 'downloading', 'submitting'];

function publicJob(row: Row) {
	return {
		id: row.jobId,
		provider: row.provider,
		projectId: row.projectId,
		sceneId: row.sceneId,
		modelId: row.modelId,
		modelLabel: catalog().find((m) => m.id === row.modelId)?.label ?? row.modelId,
		durationSeconds: row.duration,
		status: row.stage,
		estimatedUsd: row.estimateMicros / micros,
		createdAt: row.createdAt,
		error: row.error,
		assetId: row.stage === 'succeeded' ? 'asset-' + row.jobId : undefined
	};
}
export function cloudClipOverview(projectId?: string) {
	const db = getStudioStore().drizzleDb;
	const jobs = projectId
		? db
				.select()
				.from(generations)
				.where(eq(generations.projectId, projectId))
				.orderBy(desc(generations.createdAt))
				.limit(50)
				.all()
				.map(publicJob)
		: [];
	const key = falAccess().status;
	const cloudCatalog = catalog();
	const vivix = vivixStatus();
	const connections = Object.fromEntries(
		[...new Set(cloudCatalog.map((m) => m.provider))].map((provider) => {
			const adapter = cloudAdapters[provider];
			const enabled = cloudCatalog.some((m) => m.provider === provider && !m.blocked);
			return [
				provider,
				{
					configured:
						enabled && !!adapter && (provider === 'fal' ? key.configured : !!adapter.access().secret)
				}
			];
		})
	);
	return {
		sandbox: cloudSandbox(),
		vivix: vivix && { ...vivix, microsPerCredit: microsPerDemoCredit },
		key,
		connections,
		...budget(),
		models: cloudCatalog,
		jobs
	};
}

function prepare(input: GenerationDraft, reviewId: string) {
	const parsed = draftSchema.safeParse(input);
	if (!parsed.success) return failure('invalid_input', 'Review the prompt and generation settings.');
	const draft = parsed.data;
	const model = operations().find((m) => m.id === draft.modelId);
	if (!model || model.blocked) return failure('model_unavailable', 'This operation is not enabled.');
	const adapter = cloudAdapters[model.provider];
	if (
		!adapter ||
		!model.durations.includes(draft.durationSeconds) ||
		!model.aspects.includes(draft.aspect) ||
		!model.resolutions.includes(draft.resolution)
	)
		return failure('invalid_settings', 'Choose settings supported by this model.');
	const store = getStudioStore();
	const project = store.getProject(draft.projectId);
	if (!project || (draft.sceneId && !project.scenes.some((s) => s.id === draft.sceneId)))
		return failure('invalid_project', 'Choose a valid project and scene.');
	let frame: (ReturnType<typeof readFrame> & { file?: string }) | undefined;
	if (model.operation === 'image-to-video') {
		const asset = draft.startAssetId ? store.getLocalAsset(draft.startAssetId) : null;
		if (!asset || asset.projectId !== project.id || asset.kind !== 'image')
			return failure('start_image_required', 'Choose a project image to send.');
		try {
			frame = { ...readFrame(asset.outputPath), file: asset.outputPath.split(/[\\/]/).pop() };
		} catch {
			return failure(
				'invalid_image',
				'Choose a local PNG, JPEG or WebP up to 10 MB inside your media roots.'
			);
		}
	} else if (draft.startAssetId !== undefined)
		return failure('unexpected_frame', 'This operation accepts text only.');
	const { secret, status } = adapter.access();
	if (!secret) return failure('key_missing', 'Enable the selected provider first.');
	const estimateMicros = adapter.estimateMicros(model, draft);
	if (!Number.isSafeInteger(estimateMicros) || estimateMicros <= 0)
		return failure('unpriced', 'No reviewed estimate is available.');
	const policy = budget();
	const digest = createHash('sha256')
		.update(
			JSON.stringify([
				draft,
				project.title,
				frame?.sha256,
				model,
				estimateMicros,
				policy.policyRevision,
				policy.dailyCeilingUsd,
				status.revision,
				binding(secret, reviewId)
			])
		)
		.digest('hex');
	return {
		ok: true as const,
		model,
		digest,
		estimateMicros,
		draft,
		adapter,
		connectionRevision: status.revision,
		secret,
		frame: frame?.uri,
		policy,
		summary: {
			reviewId,
			estimatedUsd: estimateMicros / micros,
			remainingUsd: (policy.remainingMicros - estimateMicros) / micros,
			project: project.title,
			file: frame?.file,
			provider: model.provider,
			source: cloudSandbox() ? 'simulation' : status.source,
			estimatedW:
				cloudSandbox() && model.provider === 'vivix' ? estimateMicros / microsPerDemoCredit : undefined,
			model: model.label
		}
	};
}

export function quoteCloudClip(input: GenerationDraft) {
	const id = randomUUID();
	const proposal = prepare(input, id);
	if (!proposal.ok) return proposal;
	const issue = proposal.adapter.preflight?.(proposal.estimateMicros);
	if (issue) return failure('access_required', issue);
	if (proposal.estimateMicros > proposal.policy.remainingMicros)
		return failure('spend_ceiling_exceeded', 'This estimate exceeds the remaining daily limit.');
	const db = getStudioStore().drizzleDb;
	db.delete(reviews).where(lt(reviews.expiresAt, Date.now())).run();
	db.insert(reviews)
		.values({ id, digest: proposal.digest, expiresAt: Date.now() + 300000 })
		.run();
	return { ok: true as const, ...proposal.summary };
}

// One opaque review authorizes one admission. The transaction finishes before network I/O.
export async function submitCloudClip(input: GenerationDraft, reviewId: string) {
	const store = getStudioStore();
	const db = store.drizzleDb;
	const prepared = prepare(input, reviewId);
	if (!prepared.ok) return prepared;
	const { digest, draft, model, secret, estimateMicros, adapter, frame } = prepared;
	const admitted = store.runTransaction(() => {
		const previous = db.select().from(generations).where(eq(generations.reviewId, reviewId)).get();
		if (previous?.digest === digest) return { ok: true as const, replay: true, row: previous };
		const review = db.select().from(reviews).where(eq(reviews.id, reviewId)).get();
		const policy = budget();
		const access = adapter.access();
		if (
			!review ||
			review.digest !== digest ||
			review.expiresAt <= Date.now() ||
			policy.policyRevision !== prepared.policy.policyRevision ||
			access.secret !== secret ||
			access.status.revision !== prepared.connectionRevision
		)
			return failure('review_required', 'Request changed or expired. Review again.');
		const issue = adapter.preflight?.(estimateMicros);
		if (issue) return failure('access_required', issue);
		if (estimateMicros > policy.remainingMicros)
			return failure('spend_ceiling_exceeded', 'Daily estimate limit exceeded.');
		const busy = db
			.select()
			.from(generations)
			.where(
				and(
					eq(generations.provider, model.provider),
					inArray(generations.stage, [...active, 'submission_unknown'])
				)
			)
			.get();
		if (busy)
			return failure(
				'provider_busy',
				'Finish or reconcile the existing provider task before sending another.'
			);
		const jobId = 'clip-' + randomUUID();
		const createdAt = new Date().toISOString();
		db.delete(reviews).where(eq(reviews.id, reviewId)).run();
		db.insert(studioJobs)
			.values({
				id: jobId,
				kind: 'cloud_generation',
				projectId: draft.projectId,
				status: 'running',
				payloadJson: JSON.stringify({ stage: 'submitting', label: model.label }),
				createdAt,
				updatedAt: createdAt
			})
			.run();
		const row = db
			.insert(generations)
			.values({
				jobId,
				reviewId,
				digest,
				modelId: model.id,
				provider: model.provider,
				credentialBinding: binding(secret, jobId),
				projectId: draft.projectId,
				sceneId: draft.sceneId,
				prompt: draft.prompt,
				startAssetId: draft.startAssetId,
				duration: draft.durationSeconds,
				estimateMicros,
				stage: 'submitting',
				nextPoll: Date.now() + 120000,
				deadline: Date.now() + 1200000,
				createdAt
			})
			.returning()
			.get();
		db.insert(entries)
			.values({
				id: jobId,
				jobId,
				provider: model.provider,
				day: policy.day,
				estimateMicros,
				state: 'reserved'
			})
			.run();
		return { ok: true as const, replay: false, row };
	});
	if (!admitted.ok) return admitted;
	startCloudWorker();
	const row = admitted.row;
	if (admitted.replay)
		return { ok: true as const, job: publicJob(row), estimatedUsd: estimateMicros / micros };
	try {
		const remote = await adapter.submit(model, draft, frame, secret);
		const saved = transition(row, 'queued', { ...remote, nextPoll: Date.now() + 5000 }, 'estimated');
		return { ok: true as const, job: publicJob(saved), estimatedUsd: estimateMicros / micros };
	} catch (err) {
		const declined = err instanceof Declined || (err instanceof VivixIssue && err.rejected);
		const message =
			err instanceof VivixIssue && err.reason === 'moderation' && declined
				? 'Provider rejected this prompt. Revise it before reviewing again.'
				: declined
					? 'Provider declined this request. Check your account and settings.'
					: 'Submission uncertain. Check provider activity before spending again.';
		transition(
			row,
			declined ? 'failed' : 'submission_unknown',
			{ error: message },
			declined ? 'released' : undefined
		);
		return failure(declined ? 'declined' : 'submission_unknown', message);
	}
}

function transition(row: Row, stage: Stage, patch: Partial<Row> = {}, allocation?: 'estimated' | 'released') {
	const store = getStudioStore();
	return store.runTransaction(() => {
		const db = store.drizzleDb;
		const done = stage === 'succeeded' || stage === 'failed';
		const next = db
			.update(generations)
			.set({
				lease: null,
				error: null,
				...(stage === 'paused' ? { nextPoll: 0 } : {}),
				...patch,
				stage,
				revision: row.revision + 1,
				...(done ? { prompt: '' } : {})
			})
			.where(and(eq(generations.jobId, row.jobId), eq(generations.revision, row.revision)))
			.returning()
			.get();
		if (!next) throw Error('stale_generation');
		if (allocation) db.update(entries).set({ state: allocation }).where(eq(entries.jobId, row.jobId)).run();
		db.update(studioJobs)
			.set({
				status:
					stage === 'succeeded'
						? 'completed'
						: stage === 'failed'
							? 'failed'
							: stage === 'queued'
								? 'queued'
								: 'running',
				payloadJson: JSON.stringify({ stage, label: publicJob(row).modelLabel }),
				resultJson: stage === 'succeeded' ? JSON.stringify({ assetId: publicJob(next).assetId }) : null,
				error: next.error,
				updatedAt: new Date().toISOString()
			})
			.where(eq(studioJobs.id, row.jobId))
			.run();
		return next;
	});
}

export function resolveCloudJob(id: string, action: 'retrieve' | 'count_estimate') {
	const store = getStudioStore();
	return store.runTransaction(() => {
		const row = store.drizzleDb.select().from(generations).where(eq(generations.jobId, id)).get();
		if (row?.stage === 'submission_unknown' && action === 'count_estimate') {
			transition(row, 'failed', { error: 'Unknown submission closed. Estimate counted.' }, 'estimated');
		} else if (row?.stage === 'paused' && action === 'retrieve' && row.remoteId) {
			const nextPoll = Math.max(row.nextPoll, Date.now());
			transition(row, 'queued', { nextPoll, deadline: nextPoll + 1200000 });
		} else return failure('invalid_state', 'This task cannot be changed.');
		return { ok: true };
	});
}

// One bounded read/retrieval pass. A crashed worker's claim expires. Never re-POST.
export async function pollCloudJob() {
	const store = getStudioStore();
	const db = store.drizzleDb;
	const row = store.runTransaction(() => {
		const next = db
			.select()
			.from(generations)
			.where(and(inArray(generations.stage, active), lte(generations.nextPoll, Date.now())))
			.orderBy(asc(generations.nextPoll))
			.get();
		if (!next) return;
		if (next.stage === 'submitting') {
			transition(next, 'submission_unknown', { error: 'Interrupted submission. Check provider activity.' });
			return;
		}
		return transition(next, 'running', { lease: randomUUID(), nextPoll: Date.now() + 240000 });
	});
	if (!row) return;
	let current = row;
	try {
		const adapter = cloudAdapters[row.provider as keyof typeof cloudAdapters];
		const secret = adapter?.access().secret;
		if (
			!adapter ||
			!secret ||
			binding(secret, row.jobId) !== row.credentialBinding ||
			!row.remotePath ||
			!row.remoteId
		) {
			transition(row, 'paused', { error: 'Reconnect the original account to retrieve this clip.' });
			return;
		}
		const result = await adapter.inspect({ remoteId: row.remoteId, remotePath: row.remotePath }, secret);
		if (result.stage === 'failed') {
			transition(row, 'failed', {
				error:
					result.reason === 'moderation'
						? 'Provider rejected this prompt. Review the content.'
						: 'Generation failed. Check provider billing.'
			});
			return;
		}
		if (result.stage !== 'downloading') {
			if (Date.now() > row.deadline)
				transition(row, 'paused', { error: 'Still waiting. Resume tracking to check again.' });
			else transition(row, result.stage, { nextPoll: Date.now() + 5000 });
			return;
		}
		const project = store.getProject(row.projectId);
		if (
			!project ||
			(row.sceneId && !project.scenes.some((s) => s.id === row.sceneId)) ||
			adapter.access().secret !== secret
		) {
			transition(row, 'paused', { error: 'Restore the original project, scene and connection.' });
			return;
		}
		current = transition(row, 'downloading', { nextPoll: Date.now() + 240000, lease: row.lease });
		const sample = cloudSandbox();
		if (row.provider === 'vivix' && !sample) throw Error('live_retrieval_disabled');
		const source = sample ? await sampleVideo(result.url, row.duration) : result.url;
		const { publish, discard, ...media } = await importClip(source, project.slug, row.jobId);
		try {
			store.runTransaction(() => {
				const destination = store.getProject(row.projectId);
				if (
					adapter.access().secret !== secret ||
					!destination ||
					destination.slug !== project.slug ||
					(row.sceneId && !destination.scenes.some((s) => s.id === row.sceneId))
				)
					throw Error('destination_changed');
				const owner = db.select().from(generations).where(eq(generations.jobId, row.jobId)).get();
				if (
					!owner ||
					owner.revision !== current.revision ||
					owner.lease !== current.lease ||
					owner.nextPoll <= Date.now()
				)
					throw Error('lease_lost');
				publish();
				const assetId = 'asset-' + row.jobId;
				db.insert(outputs).values({ jobId: row.jobId, outputIndex: 0, assetId, sha256: media.sha256 }).run();
				store.saveLocalAsset({
					...media,
					id: assetId,
					projectId: row.projectId,
					sceneId: row.sceneId,
					engine: (sample ? 'demo:' : '') + row.provider + ':' + row.modelId,
					kind: 'video',
					prompt: row.prompt,
					elapsedSeconds: Math.round((Date.now() - Date.parse(row.createdAt)) / 1000),
					hearted: false,
					meta: {
						source: sample ? 'cloud-demo' : 'cloud-clip',
						provider: row.provider,
						modelId: row.modelId,
						startAssetId: row.startAssetId,
						generationId: row.jobId
					},
					createdAt: new Date().toISOString()
				});
				transition(current, 'succeeded');
			});
		} finally {
			discard();
		}
	} catch (err) {
		if (err instanceof VivixIssue && !['unavailable', 'rate_limited'].includes(err.reason)) {
			const error =
				err.reason === 'missing_job'
					? 'Vivix could not find this job. Check the original account.'
					: ['invalid_key', 'denied'].includes(err.reason)
						? 'Vivix access denied. Reconnect the original account.'
						: 'Vivix returned an unexpected result. Check the job before retrieving again.';
			transition(current, 'paused', { error });
		} else if (err instanceof VivixIssue && err.retryAt >= row.deadline) {
			transition(current, 'paused', {
				error: 'Vivix is busy. Resume retrieval after ' + new Date(err.retryAt).toISOString(),
				nextPoll: err.retryAt
			});
		} else if (current.stage === 'downloading' || Date.now() > row.deadline)
			transition(current, 'paused', {
				error: isEnospcError(err)
					? 'Free disk space, then retrieve again without another generation.'
					: err instanceof MaxBytesExceededError
						? 'The clip exceeds the 500 MB download limit.'
						: 'Retrieval interrupted. Try again without another generation.'
			});
		else
			transition(current, 'running', {
				nextPoll: Math.max(Date.now() + 15000, err instanceof VivixIssue ? err.retryAt : 0)
			});
	}
}

let worker: ReturnType<typeof setInterval> | undefined;
export function startCloudWorker() {
	if (worker || process.env.VITEST === 'true') return;
	const tick = () =>
		void pollCloudJob().catch(() => {
			/* A later pass can reclaim an interrupted lease. */
		});
	worker = setInterval(tick, 4000);
	worker.unref();
	tick();
}

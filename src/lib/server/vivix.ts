// SPDX-License-Identifier: MIT
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { VivixModelAccess } from '$lib/studio/dto';
import type { CloudAdapter, Inspection, RemoteJob } from './cloud-adapters';
import { cloudSandbox, minimumVivixMicros, microsPerDemoCredit, sampleUrl } from './cloud-sandbox';
import { getStudioStore } from './studio-store';
import { mediaBudgetEntries as entries } from './db/schema';

const model = 'vivix-w1.2';
const jobs = '/v1/videos/jobs';
const jobId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const envelope = z.object({ code: z.number().int(), data: z.unknown() });
const payload = z.strictObject({
	model: z.literal(model),
	jobs: z.tuple([
		z.strictObject({
			prompt: z.string().trim().min(1).max(2000),
			duration: z.number().int().min(5).max(15),
			aspect_ratio: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4']),
			resolution: z.enum(['720p', '1080p', '1440p'])
		})
	])
});
type Transport = (path: string, body?: z.infer<typeof payload>) => Promise<Response>;

export class VivixIssue extends Error {
	constructor(
		public readonly reason: string,
		public readonly rejected = false,
		public readonly retryAt = 0
	) {
		super(reason);
	}
}

// Never surface provider messages, request bodies, signed links or raw validation exceptions.
async function request(send: () => Promise<Response>) {
	let res: Response;
	try {
		res = await send();
	} catch (err) {
		if (err instanceof VivixIssue) throw err;
		throw new VivixIssue('unavailable');
	}
	const parsed = envelope.safeParse(await res.json().catch(() => null));
	const code = parsed.data?.code;
	if (res.ok && code === 0) return parsed.data?.data;
	if (res.status >= 500 || res.status === 408) throw new VivixIssue('unavailable');
	const rejected = res.ok || [400, 401, 402, 403, 404, 415, 422, 429].includes(res.status);
	if (res.status === 429 || [10008, 30006, 30008].includes(code ?? -1)) {
		const header = res.headers.get('retry-after') ?? '';
		const until = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
		throw new VivixIssue(
			'rate_limited',
			rejected,
			Number.isSafeInteger(until) && until <= 8640000000000000 && until > Date.now()
				? until
				: Date.now() + 60000
		);
	}
	if (code === 10001 || code === 10003 || res.status === 401) throw new VivixIssue('invalid_key', rejected);
	if (code === 10010 || code === 20019) throw new VivixIssue('model_unavailable', rejected);
	if (code === 10004 || code === 10005 || res.status === 402) throw new VivixIssue('billing', rejected);
	if (code === 30001 || code === 30009) throw new VivixIssue('moderation', rejected);
	if (code === 20005) throw new VivixIssue('missing_job');
	if (code === 10009 || code === 10012 || res.status === 403) throw new VivixIssue('denied', rejected);
	if (code === 20004) throw new VivixIssue('invalid_settings', rejected);
	throw new VivixIssue('unexpected_response');
}

// Live discovery receives a read-only callback. It never gets a job transport.
export type VivixReadPath = '/v1/models' | '/v1/balance';
type Read = (path: VivixReadPath) => Promise<Response>;
export async function readVivixModel(read: Read): Promise<VivixModelAccess> {
	const access = z
		.object({ models: z.array(z.object({ name: z.string().min(1), tag: z.string().min(1).optional() })) })
		.safeParse(await request(() => read('/v1/models')));
	if (!access.success) throw new VivixIssue('unexpected_response');
	const models = access.data.models;
	if (!models.length) return 'empty';
	if (models.some((m) => m.name === model && m.tag === undefined)) return 'base';
	return models.some((m) => m.name === model) ? 'tagged' : 'missing';
}

export async function readVivixBalance(read: Read) {
	const funding = z
		.object({ balances: z.array(z.object({ scope: z.string(), available: z.number() })) })
		.safeParse(await request(() => read('/v1/balance')));
	const w = funding.data?.balances.filter((b) => b.scope === 'W');
	if (w?.length !== 1) throw new VivixIssue('balance_unknown');
	return Math.max(0, w[0].available);
}

export function vivixProtocol(send: Transport) {
	return {
		async check() {
			if ((await readVivixModel(send)) !== 'base') throw new VivixIssue('model_unavailable');
			return readVivixBalance(send);
		},
		async submit(input: unknown): Promise<RemoteJob> {
			const body = payload.safeParse(input);
			if (!body.success) throw new VivixIssue('invalid_settings', true);
			const received = z
				.object({ results: z.tuple([z.object({ job_id: jobId, status: z.literal('queued') })]) })
				.safeParse(await request(() => send(jobs, body.data)));
			if (!received.success) throw new VivixIssue('unknown_submission');
			const remoteId = received.data.results[0].job_id;
			return { remoteId, remotePath: jobs + '/' + remoteId };
		},
		async inspect({ remotePath, remoteId }: RemoteJob): Promise<Inspection> {
			if (!jobId.safeParse(remoteId).success || remotePath !== jobs + '/' + remoteId)
				throw new VivixIssue('invalid_handle');
			const received = z
				.object({
					job_id: z.literal(remoteId),
					status: z.enum(['queued', 'processing', 'succeeded', 'failed']),
					video_url: z.string().nullable().optional(),
					error: z.object({ code: z.string() }).nullable().optional()
				})
				.safeParse(await request(() => send(remotePath)));
			if (!received.success) throw new VivixIssue('unexpected_response');
			const { status, video_url, error } = received.data;
			if (status === 'failed')
				return {
					stage: 'failed',
					reason: error?.code === 'moderation_failed' ? 'moderation' : 'generation_failed'
				};
			if (status === 'queued' || status === 'processing')
				return { stage: status === 'queued' ? 'queued' : 'running' };
			if (!video_url || error || !z.url({ protocol: /^https$/ }).safeParse(video_url).success)
				throw new VivixIssue('invalid_output');
			return { stage: 'downloading', url: video_url };
		}
	};
}

// The sole generation transport has no network client, API key, or live switch.
export const vivixFixture = vivixProtocol(async (path, body) => {
	if (!cloudSandbox()) throw new VivixIssue('offline');
	const ok = (data: unknown) => Response.json({ code: 0, data });
	if (path === '/v1/models') return ok({ models: [{ name: model }] });
	if (path === '/v1/balance')
		return ok({
			balances: [
				{ scope: 'A', available: 1000 },
				{ scope: 'W', available: 100 }
			]
		});
	if (path === jobs && body) return ok({ results: [{ job_id: 'job_' + randomUUID(), status: 'queued' }] });
	if (!body && path.startsWith(jobs + '/'))
		return ok({ job_id: path.slice(jobs.length + 1), status: 'succeeded', video_url: sampleUrl });
	throw new VivixIssue('unsupported_request');
});

const stateKey = 'vivix_demo_access_v1';
const connection = z.object({
	revision: z.number().int(),
	checkedAt: z.number(),
	credits: z.number(),
	enabled: z.boolean()
});
function snapshot() {
	const raw = getStudioStore().getMeta(stateKey);
	return raw ? connection.parse(JSON.parse(raw)) : { revision: 0, checkedAt: 0, credits: 0, enabled: false };
}
export function vivixStatus() {
	if (!cloudSandbox()) return null;
	const state = snapshot();
	const expiresAt = state.checkedAt + 300000;
	const fresh = state.enabled && state.checkedAt <= Date.now() && expiresAt > Date.now();
	const used = getStudioStore()
		.drizzleDb.select({ total: sql<number>`coalesce(sum(${entries.estimateMicros}),0)` })
		.from(entries)
		.where(and(eq(entries.provider, 'vivix'), ne(entries.state, 'released')))
		.get()!.total;
	const availableMicros = Math.max(0, Math.floor(state.credits * microsPerDemoCredit) - used);
	return {
		...state,
		expiresAt,
		fresh,
		availableMicros,
		exhausted: availableMicros < minimumVivixMicros
	};
}
export async function changeVivixDemo(action: 'check_vivix_demo' | 'disable_vivix_demo', revision: number) {
	if (!cloudSandbox()) return { ok: false, error: 'Vivix live access is disabled.' };
	const store = getStudioStore();
	const enabled = action === 'check_vivix_demo';
	const credits = enabled ? await vivixFixture.check() : 0;
	return store.runTransaction(() => {
		if (revision !== snapshot().revision)
			return { ok: false, error: 'Settings changed. Refresh and try again.' };
		store.setMeta(
			stateKey,
			JSON.stringify({ enabled, credits, checkedAt: enabled ? Date.now() : 0, revision: revision + 1 })
		);
		return { ok: true };
	});
}

export const vivixDemo: CloudAdapter = {
	access() {
		const state = vivixStatus();
		return {
			secret: state?.enabled ? 'vivix-offline-demo' : null,
			status: { source: 'simulation', revision: state?.revision ?? 0 }
		};
	},
	estimateMicros(op, draft) {
		return Math.round((op.ratesByResolution?.[draft.resolution] ?? 0) * 1e6) * draft.durationSeconds;
	},
	preflight(estimate) {
		const status = vivixStatus();
		if (!status?.fresh) return 'Check Vivix demo access again in Media providers.';
		if (status.exhausted)
			return 'Too few W credits for any clip. Restart the disposable demo to reset credits and discard sample work.';
		if (estimate > status.availableMicros)
			return 'Insufficient demo W credits. Shorten the clip or lower the resolution.';
	},
	async submit(op, draft, frame, secret) {
		if (frame !== undefined || secret !== this.access().secret)
			throw new VivixIssue('invalid_settings', true);
		return vivixFixture.submit({
			model: op.endpoint,
			jobs: [
				{
					prompt: draft.prompt,
					duration: draft.durationSeconds,
					aspect_ratio: draft.aspect,
					resolution: draft.resolution
				}
			]
		});
	},
	async inspect(handle, secret) {
		if (secret !== this.access().secret) throw new VivixIssue('offline');
		return vivixFixture.inspect(handle);
	}
};

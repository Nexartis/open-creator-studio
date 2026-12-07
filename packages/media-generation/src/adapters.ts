// SPDX-License-Identifier: MIT
// Injectable provider adapters (fal, Comfy Cloud X-API-Key, Seedance) and
// spend-ceiling submission chokepoint (absorbed from ClipSmith).

import { getClipModel } from './catalog.ts';
import { buildProviderInput, type FalJobFields } from './fal-mapping.ts';
import { estimateCost } from './router.ts';
import type { SpendLedger } from './spend.ts';

export class AdapterError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly httpStatus = 400
	) {
		super(message);
		this.name = 'AdapterError';
	}
}

export interface ProviderSubmission {
	providerJobId?: string;
	statusUrl?: string;
	responseUrl?: string;
}

export interface PollResult {
	status: 'queued' | 'running' | 'succeeded' | 'failed';
	outputUrl?: string;
	error?: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export async function falSubmit(
	providerModelId: string,
	input: Record<string, unknown>,
	opts?: { apiKey?: string; queueUrl?: string; fetchImpl?: FetchLike }
): Promise<ProviderSubmission> {
	const key = opts?.apiKey ?? process.env.FAL_KEY;
	if (!key) throw new AdapterError('fal_key_missing', 'FAL_KEY is not configured.', 412);
	const queueUrl = opts?.queueUrl ?? process.env.FAL_QUEUE_URL ?? 'https://queue.fal.run';
	const fetchImpl = opts?.fetchImpl ?? fetch;
	const res = await fetchImpl(`${queueUrl}/${providerModelId}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Key ${key}` },
		body: JSON.stringify(input)
	});
	if (!res.ok) {
		throw new AdapterError('fal_submit_failed', `fal submit ${res.status}`, 502);
	}
	const body = (await res.json()) as Record<string, unknown>;
	return {
		providerJobId: (body.request_id ?? body.id) as string | undefined,
		statusUrl: body.status_url as string | undefined,
		responseUrl: body.response_url as string | undefined
	};
}

export async function comfySubmit(
	input: Record<string, unknown>,
	opts?: { url?: string; apiKey?: string; submitPath?: string; fetchImpl?: FetchLike }
): Promise<ProviderSubmission> {
	const url = opts?.url ?? process.env.COMFY_URL;
	const key = opts?.apiKey ?? process.env.COMFY_API_KEY;
	if (!url || !key) {
		throw new AdapterError('comfy_not_configured', 'Comfy is not configured', 412);
	}
	const fetchImpl = opts?.fetchImpl ?? fetch;
	const submitPath = opts?.submitPath ?? process.env.COMFY_SUBMIT_PATH ?? '';
	const res = await fetchImpl(`${url}${submitPath}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
		body: JSON.stringify(input)
	});
	if (!res.ok) {
		throw new AdapterError('comfy_submit_failed', `comfy submit ${res.status}`, 502);
	}
	const body = (await res.json()) as Record<string, unknown>;
	return {
		providerJobId: (body.prompt_id ?? body.id) as string | undefined,
		statusUrl: body.status_url as string | undefined,
		responseUrl: body.response_url as string | undefined
	};
}

export async function seedanceSubmit(
	input: Record<string, unknown>,
	opts?: { baseUrl?: string; apiKey?: string; modelId?: string; fetchImpl?: FetchLike }
): Promise<ProviderSubmission> {
	const base = opts?.baseUrl ?? process.env.SEEDANCE_API_BASE_URL;
	const key = opts?.apiKey ?? process.env.SEEDANCE_API_KEY;
	const modelId = opts?.modelId ?? process.env.SEEDANCE_MODEL_ID;
	if (!base || !key || !modelId) {
		throw new AdapterError('seedance_not_configured', 'Seedance is not configured', 412);
	}
	const fetchImpl = opts?.fetchImpl ?? fetch;
	const res = await fetchImpl(`${base}/contents/generations/tasks`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
		body: JSON.stringify({ model: modelId, ...input })
	});
	if (!res.ok) {
		throw new AdapterError('seedance_submit_failed', `seedance submit ${res.status}`, 502);
	}
	const body = (await res.json()) as Record<string, unknown>;
	return { providerJobId: (body.id ?? body.task_id) as string | undefined };
}

function extractOutputUrl(result: unknown): string | undefined {
	if (!result || typeof result !== 'object') return undefined;
	const r = result as Record<string, unknown>;
	const video = r.video;
	if (video && typeof video === 'object') {
		const vurl = (video as Record<string, unknown>).url;
		if (typeof vurl === 'string') return vurl;
	}
	if (typeof r.url === 'string') return r.url;
	if (Array.isArray(r.output)) {
		const first = r.output[0];
		if (typeof first === 'string') return first;
		if (first && typeof first === 'object') {
			const u = (first as Record<string, unknown>).url;
			if (typeof u === 'string') return u;
		}
	}
	return undefined;
}

export async function pollGeneric(
	statusUrl: string,
	responseUrl: string | undefined,
	token: string,
	fetchImpl: FetchLike = fetch
): Promise<PollResult> {
	const st = await fetchImpl(statusUrl, { headers: { Authorization: `Bearer ${token}` } });
	if (!st.ok) return { status: 'failed', error: `status ${st.status}` };
	const body = (await st.json()) as Record<string, unknown>;
	const raw = String(body.status ?? body.state ?? '').toUpperCase();

	if (raw === 'QUEUED' || raw === 'PENDING') return { status: 'queued' };
	if (raw === 'RUNNING' || raw === 'PROCESSING') return { status: 'running' };
	if (raw === 'FAILED' || raw === 'ERROR') {
		return { status: 'failed', error: typeof body.error === 'string' ? body.error : 'provider_failed' };
	}
	if (raw === 'SUCCEEDED' || raw === 'COMPLETED') {
		if (!responseUrl) return { status: 'failed', error: 'no_response_url' };
		const rr = await fetchImpl(responseUrl, { headers: { Authorization: `Bearer ${token}` } });
		if (!rr.ok) return { status: 'failed', error: `result ${rr.status}` };
		const result = (await rr.json()) as unknown;
		const outputUrl = extractOutputUrl(result);
		if (!outputUrl) return { status: 'failed', error: 'no_video_url_in_result' };
		return { status: 'succeeded', outputUrl };
	}
	return { status: 'running' };
}

export async function submitWithSpendGuard(args: {
	modelId: string;
	job: FalJobFields;
	spendLedger: SpendLedger;
	submitter: (modelId: string, providerInput: Record<string, unknown>) => Promise<ProviderSubmission>;
	now?: Date;
}): Promise<{ submission: ProviderSubmission; estimatedUsd: number }> {
	const model = getClipModel(args.modelId);
	if (!model) {
		throw new AdapterError('model_unknown', `Unknown model: ${args.modelId}`, 404);
	}
	const est = estimateCost(args.modelId, args.job.duration ?? 5);
	args.spendLedger.assertUnderCeiling(est.usd, args.now);
	const providerInput = buildProviderInput(args.job, args.modelId);
	const submission = await args.submitter(args.modelId, providerInput);
	args.spendLedger.recordSpend({ modelId: args.modelId, usd: est.usd });
	return { submission, estimatedUsd: est.usd };
}

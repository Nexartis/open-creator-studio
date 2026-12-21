// SPDX-License-Identifier: MIT
import {
	buildProviderInput,
	falSubmit,
	getClipModel,
	type CloudOperation
} from '@open-creator-studio/media-generation';
import { cloudSandbox, falFixture } from './cloud-sandbox';
import { vivixDemo } from './vivix';
import { falAccess } from './media-connections';
import { assertSafeOutboundUrl } from './net-guard';

export interface GenerationDraft {
	projectId: string;
	sceneId?: string | null;
	modelId: string;
	prompt: string;
	startAssetId?: string;
	durationSeconds: number;
	aspect: string;
	resolution: string;
}

export type RemoteJob = { remoteId: string; remotePath: string };
export type Inspection =
	| { stage: 'queued' | 'running' }
	| { stage: 'failed'; reason?: string }
	| { stage: 'downloading'; url: string };
export interface CloudAdapter {
	access(): { secret: string | null; status: { source: string; revision: number } };
	preflight?(estimateMicros: number): string | undefined;
	estimateMicros(model: CloudOperation, draft: GenerationDraft): number;
	submit(
		model: CloudOperation,
		draft: GenerationDraft,
		image: string | undefined,
		secret: string
	): Promise<RemoteJob>;
	inspect(handle: RemoteJob, secret: string): Promise<Inspection>;
}

const queue = 'https://queue.fal.run';
function safePath(url: string) {
	const parsed = new URL(url);
	if (
		parsed.origin !== queue ||
		parsed.username ||
		parsed.password ||
		parsed.search ||
		parsed.hash ||
		!/^\/[a-z0-9_./-]+$/i.test(parsed.pathname)
	)
		throw Error('unexpected_path');
	return parsed.pathname;
}

export class Declined extends Error {}
async function transport(url: string, init?: RequestInit) {
	safePath(url);
	if (cloudSandbox()) return falFixture(url, init);
	await assertSafeOutboundUrl(url, { resolveDns: true });
	const key = falAccess().secret;
	if (!key || new Headers(init?.headers).get('Authorization') !== 'Key ' + key) {
		if (init?.method === 'POST') throw new Declined();
		throw Error('access_changed');
	}
	const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30000) });
	if (!response.ok) {
		if (init?.method === 'POST' && [400, 401, 402, 403, 404, 422, 429].includes(response.status))
			throw new Declined();
		throw Error('provider_unreachable');
	}
	return response;
}
const fal: CloudAdapter = {
	access: falAccess,
	estimateMicros: (model, draft) => Math.round(model.usdPerSecondHint * 1_000_000) * draft.durationSeconds,
	async submit(model, draft, image, secret) {
		if (!image) throw Error('missing_frame');
		const payload = buildProviderInput(
			{
				prompt: draft.prompt,
				startImage: image,
				duration: draft.durationSeconds,
				aspect: draft.aspect,
				resolution: draft.resolution
			},
			model.id
		);
		if (!getClipModel(model.id)) payload.duration = String(draft.durationSeconds);
		const { statusUrl, responseUrl } = await falSubmit(model.endpoint, payload, {
			apiKey: secret,
			queueUrl: queue,
			fetchImpl: transport
		});
		const remotePath = safePath(responseUrl ?? '');
		const remoteId = remotePath.match(/\/requests\/([\w-]+)$/)?.[1];
		if (!remoteId || safePath(statusUrl ?? '') !== remotePath + '/status') throw Error('unexpected_handle');
		return { remotePath, remoteId };
	},
	async inspect({ remotePath }, secret) {
		const read = async (path: string) =>
			(await transport(queue + path, { headers: { Authorization: 'Key ' + secret } })).json();
		const status = (await read(remotePath + '/status')).status;
		if (status === 'IN_QUEUE') return { stage: 'queued' };
		if (status === 'IN_PROGRESS') return { stage: 'running' };
		if (['FAILED', 'CANCELLED', 'ERROR'].includes(status)) return { stage: 'failed' };
		if (status !== 'COMPLETED') throw Error('unknown_status');
		const result = await read(remotePath);
		const url = result.video?.url ?? result.url;
		if (typeof url !== 'string') throw Error('missing_result');
		return { stage: 'downloading', url };
	}
};
export const cloudAdapters: Partial<Record<CloudOperation['provider'], CloudAdapter>> = {
	fal,
	vivix: vivixDemo
};

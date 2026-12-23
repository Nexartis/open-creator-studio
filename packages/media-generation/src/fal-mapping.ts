// SPDX-License-Identifier: MIT
// Per-model fal input key mapper.

import { getClipModel } from './catalog.ts';

export interface FalJobFields {
	prompt: string;
	negative?: string;
	startImage?: string;
	endImage?: string;
	refs?: string[];
	audioUrl?: string;
	duration?: number;
	resolution?: string;
	aspect?: string;
	seed?: number;
}

function put(input: Record<string, unknown>, key: string, value: unknown): void {
	if (value === undefined) return;
	if (Array.isArray(value) && value.length === 0) return;
	input[key] = value;
}

function commonInput(job: FalJobFields): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	put(input, 'prompt', job.prompt);
	put(input, 'negative_prompt', job.negative);

	put(input, 'reference_images', job.refs);
	put(input, 'audio_url', job.audioUrl);
	put(input, 'seed', job.seed);
	return input;
}

export function falInputFor(modelId: string, job: FalJobFields): Record<string, unknown> {
	const input = commonInput(job);

	const startFrame = ['kling-3-pro', 'wan-3', 'fal-kling-26-pro'].includes(modelId);
	put(input, startFrame ? 'start_image_url' : 'image_url', job.startImage);
	if (['kling-3-pro', 'wan-3', 'ltx-2-3-pro'].includes(modelId)) put(input, 'end_image_url', job.endImage);
	if (job.aspect !== 'source' && modelId !== 'kling-3-pro') put(input, 'aspect_ratio', job.aspect);
	if (job.resolution !== 'default' && modelId !== 'kling-3-pro') put(input, 'resolution', job.resolution);
	// Some endpoints have a fixed clip length. Omit duration entirely for those.
	if (
		job.duration !== undefined &&
		!['fal-wan-22-a14b', 'fal-minimax-live', 'fal-ovi-i2v'].includes(modelId)
	) {
		if (modelId === 'veo-3-1-fast') input.duration = job.duration + 's';
		else if (['wan-3', 'ltx-2-3-pro', 'fal-pixverse-v6'].includes(modelId)) input.duration = job.duration;
		else input.duration = String(job.duration);
	}

	return input;
}

export function intersectsLiveModel(id: string): boolean {
	return getClipModel(id)?.status === 'live';
}

export function buildProviderInput(job: FalJobFields, modelId?: string): Record<string, unknown> {
	if (modelId && (intersectsLiveModel(modelId) || modelId.startsWith('fal-')))
		return falInputFor(modelId, job);
	const input = commonInput(job);
	put(input, 'image_url', job.startImage);
	if (job.endImage) {
		input.end_image_url = job.endImage;
		input.tail_image_url = job.endImage;
	}
	put(input, 'duration', job.duration);
	put(input, 'resolution', job.resolution);
	put(input, 'aspect_ratio', job.aspect);
	return input;
}

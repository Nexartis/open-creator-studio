// SPDX-License-Identifier: MIT
// Per-model fal input key mapper (absorbed from ClipSmith).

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
	put(input, 'image_url', job.startImage);
	put(input, 'reference_images', job.refs);
	put(input, 'audio_url', job.audioUrl);
	put(input, 'seed', job.seed);
	return input;
}

export function falInputFor(modelId: string, job: FalJobFields): Record<string, unknown> {
	const input = commonInput(job);

	switch (modelId) {
		case 'kling-3-pro':
			put(input, 'tail_image_url', job.endImage);
			put(input, 'duration', job.duration);
			put(input, 'aspect_ratio', job.aspect);
			break;
		case 'veo-3-1-fast':
			put(input, 'last_frame_url', job.endImage);
			put(input, 'aspect_ratio', job.aspect);
			put(input, 'duration', job.duration);
			break;
		case 'wan-3':
			put(input, 'end_image_url', job.endImage);
			put(input, 'aspect_ratio', job.aspect);
			put(input, 'resolution', job.resolution);
			put(input, 'duration', job.duration);
			break;
		case 'ltx-2-3-pro':
			put(input, 'end_image_url', job.endImage);
			put(input, 'duration', job.duration);
			put(input, 'resolution', job.resolution);
			put(input, 'aspect_ratio', job.aspect);
			break;
		default:
			break;
	}

	return input;
}

export function intersectsLiveModel(id: string): boolean {
	return getClipModel(id)?.status === 'live';
}

export function buildProviderInput(job: FalJobFields, modelId?: string): Record<string, unknown> {
	if (modelId && intersectsLiveModel(modelId)) return falInputFor(modelId, job);
	const input = commonInput(job);
	if (job.endImage) {
		input.end_image_url = job.endImage;
		input.tail_image_url = job.endImage;
	}
	put(input, 'duration', job.duration);
	put(input, 'resolution', job.resolution);
	put(input, 'aspect_ratio', job.aspect);
	return input;
}

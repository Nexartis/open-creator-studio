// SPDX-License-Identifier: MIT
// Loopback-guarded REST API for running multimodal media intelligence analysis on archive sources.

import { z } from 'zod';
import type { RequestHandler } from './$types';
import { analyzeArchiveSource } from '$lib/server/archive-service';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import { studioJobRunner } from '$lib/server/job-runner';
import { guardOperatorControlRequest } from '$lib/server/loopback-guard';
import { getStudioStore } from '$lib/server/studio-store';

const AnalyzeArchiveSchema = z.object({
	sourceId: z.string().trim().min(1).max(160),
	force: z.boolean().optional().default(false),
	enableWhisper: z.boolean().optional().default(true),
	enableNeuralEmbeddings: z.boolean().optional().default(true),
	maxWhisperDurationSec: z.coerce.number().int().min(10).max(7200).optional(),
	async: z.boolean().optional().default(false)
});

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event, { pathname: '/api/archive/analyze' });
	if (blocked) return blocked;

	try {
		const body = await parseJsonBody(event.request, AnalyzeArchiveSchema);
		const store = event.locals?.store ?? getStudioStore();

		if (body.async) {
			const { job } = studioJobRunner.enqueue({
				kind: 'archive_analyze',
				lane: 'ffmpeg',
				store,
				payload: { sourceId: body.sourceId, force: body.force },
				run: async ({ setProgress }) => {
					setProgress(10);
					const res = await analyzeArchiveSource(store, body.sourceId, {
						force: body.force,
						enableWhisper: body.enableWhisper,
						enableNeuralEmbeddings: body.enableNeuralEmbeddings,
						maxWhisperDurationSec: body.maxWhisperDurationSec
					});
					setProgress(100);
					return {
						sourceId: res.source.id,
						status: res.source.status,
						segmentsCount: res.segments.length,
						embeddingsCount: res.embeddingsCount
					};
				}
			});
			return apiOk({ queued: true, job }, { status: 202, requestId: event.locals?.requestId });
		}

		const result = await analyzeArchiveSource(store, body.sourceId, {
			force: body.force,
			enableWhisper: body.enableWhisper,
			enableNeuralEmbeddings: body.enableNeuralEmbeddings,
			maxWhisperDurationSec: body.maxWhisperDurationSec
		});

		return apiOk(
			{
				source: result.source,
				segmentsCount: result.segments.length,
				embeddingsCount: result.embeddingsCount
			},
			{ requestId: event.locals?.requestId }
		);
	} catch (err) {
		return apiError(err, event.locals?.requestId);
	}
};

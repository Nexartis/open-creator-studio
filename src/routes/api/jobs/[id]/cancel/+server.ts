// SPDX-License-Identifier: MIT
import type { RequestHandler } from './$types';
import { apiError, apiOk, notFound } from '$lib/server/http/api';
import { studioJobRunner } from '$lib/server/job-runner';

export const POST: RequestHandler = async ({ params, locals }) => {
	const cancelled = studioJobRunner.cancel(params.id, locals?.store);
	if (!cancelled) {
		return apiError(notFound('job_not_found', `Job not found: ${params.id}`), locals?.requestId);
	}
	return apiOk({ cancelled: true, jobId: params.id }, { requestId: locals?.requestId });
};

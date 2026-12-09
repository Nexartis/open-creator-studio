// SPDX-License-Identifier: MIT
import type { RequestHandler } from './$types';
import { apiOk } from '$lib/server/http/api';
import { studioJobRunner } from '$lib/server/job-runner';

export const GET: RequestHandler = async ({ url, locals }) => {
	const projectId = url.searchParams.get('projectId')?.trim() || undefined;
	const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 50) || 50));
	const jobs = studioJobRunner.listJobs(projectId, limit, locals?.store);
	return apiOk({ jobs }, { requestId: locals?.requestId });
};

// SPDX-License-Identifier: MIT
import { z } from 'zod';
import type { RequestHandler } from './$types';
import {
	allocateHamiltonBasisPoints,
	SplitSheetError,
	TOTAL_BASIS_POINTS
} from '@open-creator-studio/platform-ports';
import { apiError, apiOk, AppError, parseJsonBody } from '$lib/server/http/api';

const AllocateSplitsSchema = z.object({
	participants: z
		.array(
			z.object({
				id: z.string().min(1).max(120),
				label: z.string().max(160).optional(),
				did: z.string().max(240).optional(),
				weight: z.coerce.number().finite().min(0)
			})
		)
		.min(1)
		.max(100)
});

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, AllocateSplitsSchema);
		const allocations = allocateHamiltonBasisPoints(body.participants);
		return apiOk(
			{
				totalBasisPoints: TOTAL_BASIS_POINTS,
				allocations
			},
			{ requestId: locals?.requestId }
		);
	} catch (err) {
		if (err instanceof SplitSheetError) {
			return apiError(new AppError(err.code, err.message, 400), locals?.requestId);
		}
		return apiError(err, locals?.requestId);
	}
};

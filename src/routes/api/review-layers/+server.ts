// SPDX-License-Identifier: MIT
// Packet-exact MP4/MOV layered diff API (`POST /api/review-layers`).

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { LayerReviewError, runLayerReview } from '$lib/server/layer-review-service';

export const POST: RequestHandler = async ({ request }) => {
	try {
		const body = await request.json();
		const review = await runLayerReview(body);
		return json({ ok: true, review });
	} catch (err) {
		if (err instanceof LayerReviewError) {
			return json({ ok: false, code: err.code, error: err.message }, { status: err.httpStatus });
		}
		return json(
			{ ok: false, code: 'review_failed', error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

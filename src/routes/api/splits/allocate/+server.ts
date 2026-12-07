// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	allocateHamiltonBasisPoints,
	SplitSheetError,
	TOTAL_BASIS_POINTS,
	type SplitParticipantWeight
} from '@open-creator-studio/platform-ports';

export const POST: RequestHandler = async ({ request }) => {
	let body: { participants?: SplitParticipantWeight[] };
	try {
		body = (await request.json()) as { participants?: SplitParticipantWeight[] };
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}
	if (!Array.isArray(body.participants)) {
		return json({ ok: false, error: 'participants_array_required' }, { status: 400 });
	}
	try {
		const allocations = allocateHamiltonBasisPoints(body.participants);
		return json({
			ok: true,
			totalBasisPoints: TOTAL_BASIS_POINTS,
			allocations
		});
	} catch (err) {
		if (err instanceof SplitSheetError) {
			return json({ ok: false, code: err.code, error: err.message }, { status: 400 });
		}
		return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
	}
};

// SPDX-License-Identifier: MIT
// Exact Hamilton (largest-remainder) integer basis-point split-sheet allocator.
// Guarantees total === 10_000 bps (100.00%) with deterministic tie-breaking.

export const TOTAL_BASIS_POINTS = 10_000;

export interface SplitParticipantWeight {
	id: string;
	weight: number;
	label?: string;
	did?: string;
}

export interface SplitAllocationRow {
	id: string;
	basisPoints: number;
	percentage: number;
	weight: number;
	label?: string;
	did?: string;
}

export class SplitSheetError extends Error {
	constructor(
		readonly code: 'split_weights_empty' | 'split_weight_invalid' | 'split_integer_total_unbalanced',
		message: string
	) {
		super(message);
		this.name = 'SplitSheetError';
	}
}

export function allocateHamiltonBasisPoints(
	participants: ReadonlyArray<SplitParticipantWeight>
): SplitAllocationRow[] {
	if (participants.length === 0) {
		throw new SplitSheetError('split_weights_empty', 'At least one participant is required.');
	}

	let totalWeight = 0;
	for (const p of participants) {
		if (!p.id || !Number.isFinite(p.weight) || p.weight < 0) {
			throw new SplitSheetError(
				'split_weight_invalid',
				`Invalid participant weight for ${p.id || '(missing id)'}`
			);
		}
		totalWeight += p.weight;
	}

	if (totalWeight <= 0) {
		throw new SplitSheetError('split_weights_empty', 'Total participant weight must be positive.');
	}

	const staged = participants.map((p) => {
		const exact = (p.weight / totalWeight) * TOTAL_BASIS_POINTS;
		const floor = Math.floor(exact);
		return {
			participant: p,
			floor,
			remainder: exact - floor
		};
	});

	let allocated = staged.reduce((sum, row) => sum + row.floor, 0);
	const remaining = TOTAL_BASIS_POINTS - allocated;

	const order = staged
		.map((row, index) => ({ index, remainder: row.remainder, id: row.participant.id }))
		.sort((a, b) => {
			if (b.remainder !== a.remainder) return b.remainder - a.remainder;
			return a.id.localeCompare(b.id);
		});

	const bonus = new Array<number>(staged.length).fill(0);
	for (let i = 0; i < remaining; i++) {
		const target = order[i % order.length];
		bonus[target.index] += 1;
		allocated += 1;
	}

	if (allocated !== TOTAL_BASIS_POINTS) {
		throw new SplitSheetError(
			'split_integer_total_unbalanced',
			`Allocated ${allocated} bps instead of ${TOTAL_BASIS_POINTS}.`
		);
	}

	return staged.map((row, idx) => {
		const basisPoints = row.floor + bonus[idx];
		return {
			id: row.participant.id,
			basisPoints,
			percentage: Number((basisPoints / 100).toFixed(2)),
			weight: row.participant.weight,
			...(row.participant.label !== undefined ? { label: row.participant.label } : {}),
			...(row.participant.did !== undefined ? { did: row.participant.did } : {})
		};
	});
}

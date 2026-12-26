// SPDX-License-Identifier: MIT
// Fail-closed OCME split-sheet validation, preset scaling, and allocation resolution.
// Enforces exact 10,000-bps Hamilton totals and prevents silent multi-party split wiping.

import {
	allocateHamiltonBasisPoints,
	SplitSheetError,
	TOTAL_BASIS_POINTS
} from '@open-creator-studio/platform-ports/split-sheet';
import type { OcmeSplitRole, SplitCollaborator } from './types';

export const OCME_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const OCME_DID_RE = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/i;

export function isValidOcmeEmail(email: string | undefined | null): boolean {
	if (typeof email !== 'string') return false;
	return OCME_EMAIL_RE.test(email.trim().toLowerCase());
}

export function isValidOcmeDid(did: string | undefined | null): boolean {
	if (typeof did !== 'string') return false;
	return OCME_DID_RE.test(did.trim());
}

/**
 * Canonical 10,000-bps split presets (every preset sums to exactly 10,000 basis points = 100.00%).
 */
export const SPLIT_PRESETS = {
	solo: [10_000] as const,
	even_50_50: [5_000, 5_000] as const,
	lead_70_30: [7_000, 3_000] as const,
	trio_60_25_15: [6_000, 2_500, 1_500] as const
};

/**
 * Apply a split preset to collaborator drafts, strictly normalizing resulting weights
 * so their Hamilton basis-point allocation sums to exactly 10,000 bps (100.00%).
 * Rows beyond the preset length receive 0 bps (instead of an arbitrary non-zero fallback).
 */
export function applySplitPreset(
	drafts: ReadonlyArray<SplitCollaborator>,
	presetWeights: ReadonlyArray<number>
): SplitCollaborator[] {
	if (drafts.length === 0 || presetWeights.length === 0) {
		return drafts.map((d) => ({ ...d }));
	}
	const weighted = drafts.map((row, idx) => {
		const raw = presetWeights[idx];
		const safeWeight = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
		return {
			id: row.id,
			label: row.label,
			did: row.did,
			weight: safeWeight
		};
	});
	const allocated = allocateHamiltonBasisPoints(weighted);
	const byId = new Map(allocated.map((a) => [a.id, a.basisPoints]));
	return drafts.map((row) => ({
		...row,
		weight: byId.get(row.id) ?? 0
	}));
}

/**
 * Distribute 10,000 bps evenly across all collaborator rows using exact Hamilton rounding.
 */
export function splitDraftsEvenly(drafts: ReadonlyArray<SplitCollaborator>): SplitCollaborator[] {
	if (drafts.length === 0) return [];
	const allocated = allocateHamiltonBasisPoints(
		drafts.map((row) => ({
			id: row.id,
			label: row.label,
			did: row.did,
			weight: 1
		}))
	);
	const byId = new Map(allocated.map((a) => [a.id, a.basisPoints]));
	return drafts.map((row) => ({
		...row,
		weight: byId.get(row.id) ?? 0
	}));
}

export interface OcmePublishAllocation {
	creatorEmail: string;
	creatorName?: string;
	creatorDid?: string;
	percentage: number;
	basisPoints: number;
	shares: number;
	role: OcmeSplitRole;
}

export interface InvalidSplitCollaborator {
	id: string;
	label: string;
	email: string;
	basisPoints: number;
	reason: 'missing_email' | 'invalid_email' | 'duplicate_email' | 'duplicate_did';
}

export type OcmeSplitResolutionResult =
	| {
			ok: true;
			allocations: OcmePublishAllocation[];
			totalBasisPoints: number;
			usedSoloFallback: boolean;
	  }
	| {
			ok: false;
			error: string;
			invalidCollaborators: InvalidSplitCollaborator[];
	  };

/**
 * Resolve & validate OCME publish allocations from a project's split sheet.
 *
 * FAIL-CLOSED INVARIANT (R2-P0-2):
 * - When a multi-party split sheet has active collaborators (basisPoints > 0), EVERY active
 *   collaborator must have a valid, unique email address. Missing or malformed emails NEVER
 *   fall back to a 100% solo split; publish is blocked with the exact collaborator(s) listed.
 * - Solo fallback (`fallbackEmail` -> 10,000 bps) is ONLY used when no split-sheet rows exist.
 */
export function resolveOcmePublishAllocations(options: {
	splitDrafts: ReadonlyArray<SplitCollaborator>;
	fallbackEmail?: string | null;
	primaryLabel?: string | null;
}): OcmeSplitResolutionResult {
	const normalizedFallback = (options.fallbackEmail ?? '').trim().toLowerCase();
	const drafts = options.splitDrafts ?? [];

	// Case 1: No split-sheet rows configured at all -> allow explicit solo fallback
	if (drafts.length === 0) {
		if (!isValidOcmeEmail(normalizedFallback)) {
			return {
				ok: false,
				error:
					'Enter a valid OCME creator email below or configure collaborators in Station 4 (Splits) before publishing.',
				invalidCollaborators: []
			};
		}
		const name = options.primaryLabel?.trim() || normalizedFallback.split('@')[0];
		return {
			ok: true,
			usedSoloFallback: true,
			totalBasisPoints: TOTAL_BASIS_POINTS,
			allocations: [
				{
					creatorEmail: normalizedFallback,
					creatorName: name,
					percentage: 100,
					basisPoints: TOTAL_BASIS_POINTS,
					shares: TOTAL_BASIS_POINTS,
					role: 'primary'
				}
			]
		};
	}

	// Case 2: Split-sheet rows exist -> compute exact 10,000-bps Hamilton shares
	let computed: ReturnType<typeof allocateHamiltonBasisPoints>;
	try {
		computed = allocateHamiltonBasisPoints(
			drafts.map((row) => ({
				id: row.id,
				label: row.label,
				did: row.did,
				weight: Number.isFinite(Number(row.weight)) ? Number(row.weight) : -1
			}))
		);
	} catch (err) {
		const message =
			err instanceof SplitSheetError
				? err.message
				: err instanceof Error
					? err.message
					: 'Invalid split-sheet weights.';
		return {
			ok: false,
			error: `Split sheet is invalid: ${message}`,
			invalidCollaborators: []
		};
	}

	const byId = new Map(computed.map((a) => [a.id, a]));
	const activePairs = drafts
		.map((row, idx) => ({ row, idx, alloc: byId.get(row.id) }))
		.filter((entry): entry is { row: SplitCollaborator; idx: number; alloc: NonNullable<typeof entry.alloc> } =>
			Boolean(entry.alloc && entry.alloc.basisPoints > 0)
		);

	const totalBasisPoints = activePairs.reduce((sum, entry) => sum + entry.alloc.basisPoints, 0);
	if (activePairs.length === 0 || totalBasisPoints !== TOTAL_BASIS_POINTS) {
		return {
			ok: false,
			error: `Split sheet must allocate exactly ${TOTAL_BASIS_POINTS} bps (currently ${totalBasisPoints} bps).`,
			invalidCollaborators: []
		};
	}

	const invalidCollaborators: InvalidSplitCollaborator[] = [];
	const seenEmails = new Set<string>();
	const seenDids = new Set<string>();
	const allocations: OcmePublishAllocation[] = [];

	for (const { row, idx, alloc } of activePairs) {
		const rawRowEmail = (row.email ?? '').trim().toLowerCase();
		const resolvedDid = (row.did ?? '').trim();
		// Row 0 may inherit the primary fallback email if row.email is blank;
		// additional collaborators must specify either their own valid email OR a verified OCME DID
		// (e.g. federated remix collaborators whose email is redacted by Creator Cubi v2).
		const resolvedEmail = rawRowEmail || (idx === 0 ? normalizedFallback : '');
		const displayLabel = row.label?.trim() || `Collaborator #${idx + 1}`;

		if (!resolvedEmail) {
			if (isValidOcmeDid(resolvedDid)) {
				const didKey = resolvedDid.toLowerCase();
				if (seenDids.has(didKey)) {
					invalidCollaborators.push({
						id: row.id,
						label: displayLabel,
						email: resolvedDid,
						basisPoints: alloc.basisPoints,
						reason: 'duplicate_did'
					});
					continue;
				}
				seenDids.add(didKey);
				allocations.push({
					creatorEmail: '',
					creatorName: displayLabel,
					creatorDid: resolvedDid,
					percentage: alloc.percentage,
					basisPoints: alloc.basisPoints,
					shares: alloc.basisPoints,
					role: (row.ocmeRole ?? (idx === 0 ? 'primary' : 'collaborator')) as OcmeSplitRole
				});
				continue;
			}
			invalidCollaborators.push({
				id: row.id,
				label: displayLabel,
				email: '',
				basisPoints: alloc.basisPoints,
				reason: 'missing_email'
			});
			continue;
		}
		if (!isValidOcmeEmail(resolvedEmail)) {
			invalidCollaborators.push({
				id: row.id,
				label: displayLabel,
				email: resolvedEmail,
				basisPoints: alloc.basisPoints,
				reason: 'invalid_email'
			});
			continue;
		}
		if (seenEmails.has(resolvedEmail)) {
			invalidCollaborators.push({
				id: row.id,
				label: displayLabel,
				email: resolvedEmail,
				basisPoints: alloc.basisPoints,
				reason: 'duplicate_email'
			});
			continue;
		}
		seenEmails.add(resolvedEmail);
		if (isValidOcmeDid(resolvedDid)) {
			seenDids.add(resolvedDid.toLowerCase());
		}

		allocations.push({
			creatorEmail: resolvedEmail,
			creatorName: row.label?.trim() || resolvedEmail.split('@')[0],
			...(resolvedDid ? { creatorDid: resolvedDid } : {}),
			percentage: alloc.percentage,
			basisPoints: alloc.basisPoints,
			shares: alloc.basisPoints,
			role: (row.ocmeRole ?? (idx === 0 ? 'primary' : 'collaborator')) as OcmeSplitRole
		});
	}

	if (invalidCollaborators.length > 0) {
		const details = invalidCollaborators
			.map((c) => {
				const sharePct = (c.basisPoints / 100).toFixed(2);
				if (c.reason === 'missing_email') return `${c.label} (${sharePct}% — missing email or DID)`;
				if (c.reason === 'duplicate_email') return `${c.label} (${sharePct}% — duplicate email "${c.email}")`;
				if (c.reason === 'duplicate_did') return `${c.label} (${sharePct}% — duplicate DID "${c.email}")`;
				return `${c.label} (${sharePct}% — invalid email "${c.email}")`;
			})
			.join(', ');
		return {
			ok: false,
			error: `Publish blocked — fix split-sheet collaborator email(s) in Station 4 before publishing: ${details}.`,
			invalidCollaborators
		};
	}

	return {
		ok: true,
		usedSoloFallback: false,
		totalBasisPoints,
		allocations
	};
}

export interface RawExplicitOcmeAllocation {
	creatorEmail?: string;
	email?: string;
	creatorName?: string;
	label?: string;
	creatorDid?: string;
	role?: OcmeSplitRole;
	basisPoints?: number;
	shares?: number;
	percentage?: number;
}

/**
 * Validate explicit caller-provided OCME split allocations (e.g., from MCP tool or API request).
 * Supports exact 10,000-bps `basisPoints`/`shares` or `percentage` summing to 100.00%, failing closed
 * on malformed emails, duplicates, non-positive shares, or unbalanced totals.
 */
export function validateExplicitOcmeAllocations(
	rawAllocations: ReadonlyArray<RawExplicitOcmeAllocation>
): OcmeSplitResolutionResult {
	if (!Array.isArray(rawAllocations) || rawAllocations.length === 0) {
		return {
			ok: false,
			error: 'At least one split allocation is required.',
			invalidCollaborators: []
		};
	}

	const invalidCollaborators: InvalidSplitCollaborator[] = [];
	const seenEmails = new Set<string>();

	const anyHasBps = rawAllocations.some(
		(a) => a.basisPoints !== undefined || a.shares !== undefined
	);
	const allHaveBps = rawAllocations.every((a) => {
		const bps = a.shares ?? a.basisPoints;
		return typeof bps === 'number' && Number.isInteger(bps) && bps > 0;
	});

	if (anyHasBps && !allHaveBps) {
		return {
			ok: false,
			error:
				'All split allocations must specify positive integer basisPoints/shares when basis-point mode is used.',
			invalidCollaborators: []
		};
	}

	if (allHaveBps) {
		const totalBps = rawAllocations.reduce((sum, a) => sum + (a.shares ?? a.basisPoints ?? 0), 0);
		if (totalBps !== TOTAL_BASIS_POINTS) {
			return {
				ok: false,
				error: `Split allocations must sum to exactly ${TOTAL_BASIS_POINTS} basis points (received ${totalBps}).`,
				invalidCollaborators: []
			};
		}
	} else {
		const allHavePct = rawAllocations.every(
			(a) => typeof a.percentage === 'number' && Number.isFinite(a.percentage) && a.percentage > 0
		);
		if (!allHavePct) {
			return {
				ok: false,
				error:
					'Each split allocation must provide positive integer basisPoints/shares (summing to 10,000) or positive percentage (summing to 100).',
				invalidCollaborators: []
			};
		}
		const sumPct = rawAllocations.reduce((sum, a) => sum + (a.percentage ?? 0), 0);
		if (Math.abs(sumPct - 100) > 0.05) {
			return {
				ok: false,
				error: `Split percentages must sum to 100% (received ${sumPct.toFixed(2)}%).`,
				invalidCollaborators: []
			};
		}
	}

	const hamiltonFromPct = allHaveBps
		? null
		: allocateHamiltonBasisPoints(
				rawAllocations.map((a, idx) => ({
					id: `alloc-${idx}`,
					weight: a.percentage ?? 0
				}))
			);

	const normalized: OcmePublishAllocation[] = [];
	const seenDids = new Set<string>();
	for (let idx = 0; idx < rawAllocations.length; idx++) {
		const row = rawAllocations[idx];
		const email = (row.creatorEmail ?? row.email ?? '').trim().toLowerCase();
		const resolvedDid = (row.creatorDid ?? '').trim();
		const bps = allHaveBps
			? (row.shares ?? row.basisPoints ?? 0)
			: (hamiltonFromPct?.[idx]?.basisPoints ?? 0);
		const label = row.creatorName?.trim() || row.label?.trim() || `Allocation #${idx + 1}`;

		if (bps <= 0) {
			return {
				ok: false,
				error: `Split allocation for ${label} resolved to 0 basis points; increase percentage or specify integer basisPoints >= 1.`,
				invalidCollaborators: []
			};
		}

		if (!email) {
			if (isValidOcmeDid(resolvedDid)) {
				const didKey = resolvedDid.toLowerCase();
				if (seenDids.has(didKey)) {
					invalidCollaborators.push({
						id: `alloc-${idx}`,
						label,
						email: resolvedDid,
						basisPoints: bps,
						reason: 'duplicate_did'
					});
					continue;
				}
				seenDids.add(didKey);
				normalized.push({
					creatorEmail: '',
					creatorName: label,
					creatorDid: resolvedDid,
					percentage: Number((bps / 100).toFixed(2)),
					basisPoints: bps,
					shares: bps,
					role: row.role ?? (idx === 0 ? 'primary' : 'collaborator')
				});
				continue;
			}
			invalidCollaborators.push({
				id: `alloc-${idx}`,
				label,
				email: '',
				basisPoints: bps,
				reason: 'missing_email'
			});
			continue;
		}
		if (!isValidOcmeEmail(email)) {
			invalidCollaborators.push({
				id: `alloc-${idx}`,
				label,
				email,
				basisPoints: bps,
				reason: 'invalid_email'
			});
			continue;
		}
		if (seenEmails.has(email)) {
			invalidCollaborators.push({
				id: `alloc-${idx}`,
				label,
				email,
				basisPoints: bps,
				reason: 'duplicate_email'
			});
			continue;
		}
		seenEmails.add(email);
		if (isValidOcmeDid(resolvedDid)) {
			seenDids.add(resolvedDid.toLowerCase());
		}

		normalized.push({
			creatorEmail: email,
			creatorName: row.creatorName?.trim() || email.split('@')[0],
			...(resolvedDid ? { creatorDid: resolvedDid } : {}),
			percentage: Number((bps / 100).toFixed(2)),
			basisPoints: bps,
			shares: bps,
			role: (row.role ?? (idx === 0 ? 'primary' : 'collaborator')) as OcmeSplitRole
		});
	}

	if (invalidCollaborators.length > 0) {
		const details = invalidCollaborators
			.map((c) => `${c.label} (${c.reason.replace('_', ' ')}${c.email ? `: ${c.email}` : ''})`)
			.join(', ');
		return {
			ok: false,
			error: `Invalid split allocation email(s): ${details}.`,
			invalidCollaborators
		};
	}

	return {
		ok: true,
		usedSoloFallback: false,
		totalBasisPoints: TOTAL_BASIS_POINTS,
		allocations: normalized
	};
}

// SPDX-License-Identifier: MIT
// Bit-exact encoded assembly contract & validator + deterministic provenance digest helper.

import { createHash } from 'node:crypto';

const SHA256_RE = /^[a-f0-9]{64}$/u;
const MAX_ASSEMBLY_FRAMES = 432_000;

export interface EncodedFileBinding {
	filePath: string;
	sha256: string;
}

export interface EncodedAssemblyPart extends EncodedFileBinding {
	id: string;
	startFrame: number;
	endFrame: number;
}

export interface EncodedAssemblyPlan {
	schema: 'aimvs-dj-mix-encoded-assembly/v1';
	parentRevision: {
		projectId: string;
		revision: number;
		sha256: string;
	};
	soundtrack: EncodedFileBinding;
	parts: EncodedAssemblyPart[];
	frameCount: number;
	fps: number;
	title: string;
	expectedSha256?: string;
}

export interface EncodedAssemblyValidation {
	ok: boolean;
	code?: string;
	message?: string;
	planSha256?: string;
}

function isSafePath(p: string): boolean {
	return Boolean(p) && p.length <= 4096 && !p.includes('\0') && !/[\r\n]/u.test(p);
}

/**
 * Validates contiguous, non-overlapping frame-clock coverage across encoded GOP
 * parts and computes a deterministic SHA-256 plan digest for bit-exact replay.
 */
export function validateEncodedAssemblyPlan(plan: EncodedAssemblyPlan): EncodedAssemblyValidation {
	if (plan.schema !== 'aimvs-dj-mix-encoded-assembly/v1') {
		return { ok: false, code: 'assembly_schema_invalid', message: 'Unsupported assembly schema.' };
	}
	if (
		!plan.parentRevision?.projectId?.trim() ||
		!Number.isInteger(plan.parentRevision.revision) ||
		plan.parentRevision.revision <= 0 ||
		!SHA256_RE.test(plan.parentRevision.sha256)
	) {
		return { ok: false, code: 'assembly_revision_invalid', message: 'Valid parent revision & SHA-256 required.' };
	}
	if (!isSafePath(plan.soundtrack?.filePath) || !SHA256_RE.test(plan.soundtrack?.sha256)) {
		return { ok: false, code: 'assembly_soundtrack_invalid', message: 'Verified soundtrack file & SHA-256 required.' };
	}
	if (!Number.isInteger(plan.fps) || plan.fps < 1 || plan.fps > 60) {
		return { ok: false, code: 'assembly_fps_invalid', message: 'FPS must be an integer between 1 and 60.' };
	}
	if (!Number.isInteger(plan.frameCount) || plan.frameCount <= 0 || plan.frameCount > MAX_ASSEMBLY_FRAMES) {
		return { ok: false, code: 'assembly_frame_count_invalid', message: 'Frame count out of valid range.' };
	}
	if (!Array.isArray(plan.parts) || plan.parts.length < 2 || plan.parts.length > 1000) {
		return { ok: false, code: 'assembly_parts_count_invalid', message: 'Encoded assembly requires 2..1000 parts.' };
	}

	const seenIds = new Set<string>();
	let cursor = 0;
	for (const part of plan.parts) {
		if (!part.id?.trim() || seenIds.has(part.id)) {
			return { ok: false, code: 'assembly_part_duplicate_id', message: `Duplicate or empty part id: ${part.id}` };
		}
		if (!isSafePath(part.filePath) || !SHA256_RE.test(part.sha256)) {
			return { ok: false, code: 'assembly_part_binding_invalid', message: `Invalid path or SHA-256 on part ${part.id}` };
		}
		if (
			!Number.isInteger(part.startFrame) ||
			!Number.isInteger(part.endFrame) ||
			part.startFrame !== cursor ||
			part.endFrame <= part.startFrame
		) {
			return {
				ok: false,
				code: 'assembly_frame_gap_or_overlap',
				message: `Part ${part.id} [${part.startFrame}, ${part.endFrame}) breaks contiguous frame clock at ${cursor}.`
			};
		}
		seenIds.add(part.id);
		cursor = part.endFrame;
	}

	if (cursor !== plan.frameCount) {
		return {
			ok: false,
			code: 'assembly_incomplete_coverage',
			message: `Parts end at frame ${cursor}, expected complete coverage of ${plan.frameCount}.`
		};
	}

	const planSha256 = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
	return { ok: true, planSha256 };
}

export interface ProvenanceReceiptInput {
	kind: 'generation' | 'frame-extraction' | 'editorial-motion' | 'encoded-assembly';
	outputPath: string;
	outputSha256: string;
	byteLength: number;
	projectId: string;
	projectRevision: number;
	engine: string;
	inputs: Array<{ label: string; sha256: string }>;
	createdAt?: string;
}

export interface ProvenanceReceipt extends ProvenanceReceiptInput {
	id: string;
	provenanceSha256: string;
	createdAt: string;
}

export function buildProvenanceReceipt(input: ProvenanceReceiptInput): ProvenanceReceipt {
	const createdAt = input.createdAt ?? new Date().toISOString();
	const body = { ...input, createdAt };
	const provenanceSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
	return {
		...body,
		id: `prov-${provenanceSha256}`,
		provenanceSha256
	};
}

// SPDX-License-Identifier: MIT
// Finishing contracts:
// - Reusable ComfyUI RIFE 4.26 Heavy exact 1-frame hold repair API graph
// - Cut / confirmed-cue / title-overlay protection mask (sliding-master)
// - Authority-ordered repair admission (RIFE exact -> SeedVR2 UHD -> LTX first/last-frame)
// - Separated music / speech / environment stem finishing plan

export type FinishingRepairMethod =
	| 'comfy-rife-exact-repair'
	| 'comfy-seedvr2-uhd'
	| 'ltx-first-last-bridge';

export interface ProtectedFrameSpan {
	kind: 'authored-cut' | 'confirmed-cue' | 'title-overlay' | 'intro-handle' | 'outro-handle';
	startFrame: number;
	endFrame: number;
	label: string;
}

export interface FinishingRepairCandidate {
	id: string;
	method: FinishingRepairMethod;
	startFrame: number;
	endFrame: number;
	leftAnchorFrame: number;
	rightAnchorFrame: number;
	workingRaster?: 'hd' | 'uhd';
	endpointMotionScore?: number;
	prompt?: string;
}

export interface FinishingAdmissionResult {
	ok: boolean;
	code?:
		| 'finishing_repair_bounds_invalid'
		| 'finishing_repair_hits_protected_span'
		| 'finishing_repair_overlap'
		| 'finishing_rife_single_frame_only'
		| 'finishing_seedvr2_requires_uhd'
		| 'finishing_ltx_requires_prompt_and_anchors';
	message?: string;
	hitSpan?: ProtectedFrameSpan;
}

export interface SeparatedStemFinishPlan {
	programmeId: string;
	musicStemPath: string;
	musicStemSha256: string;
	speechStemPath?: string;
	speechStemSha256?: string;
	environmentStemPath?: string;
	environmentStemSha256?: string;
	targetLufs: number;
	maxTruePeakDbtp: number;
	/** Always true: speech and environment remain isolated until final conform mix. */
	stemsIsolated: true;
}

/**
 * Generates a ComfyUI API graph using RIFE 4.26 Heavy (multiplier=2)
 * so only the exact missing midpoint is recovered while both anchors stay intact.
 */
export function buildComfyRifeExactRepairGraph(input: {
	inputVideoFile: string;
	outputPrefix?: string;
	fps?: number;
	crf?: number;
}): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
	return {
		'1': {
			class_type: 'LoadVideo',
			inputs: { file: input.inputVideoFile }
		},
		'2': {
			class_type: 'GetVideoComponents',
			inputs: { video: ['1', 0] }
		},
		'3': {
			class_type: 'FrameInterpolationModelLoader',
			inputs: { model_name: 'rife_v4.26_heavy.safetensors' }
		},
		'4': {
			class_type: 'FrameInterpolate',
			inputs: { interp_model: ['3', 0], images: ['2', 0], multiplier: 2 }
		},
		'14': {
			class_type: 'SaveWEBM',
			inputs: {
				images: ['4', 0],
				filename_prefix: input.outputPrefix ?? 'OpenCreatorStudio/Mastering/ExactRepair',
				codec: 'vp9',
				fps: input.fps ?? 30,
				crf: input.crf ?? 12
			}
		}
	};
}

/**
 * Builds half-open protected frame spans from authored cuts, confirmed musical
 * cues, title/lyric/workflow overlays, and optional intro/outro handles.
 */
export function buildProtectedSpans(input: {
	totalFrames: number;
	fps?: number;
	handleFrames?: number;
	authoredCutFrames?: ReadonlyArray<number>;
	confirmedCueFrames?: ReadonlyArray<number>;
	titleOverlays?: ReadonlyArray<{ startFrame: number; endFrame: number; label: string }>;
	introProtectSeconds?: number;
	outroProtectSeconds?: number;
}): ProtectedFrameSpan[] {
	const total = Math.max(0, Math.floor(input.totalFrames));
	const fps = input.fps ?? 30;
	const handle = Math.max(0, Math.floor(input.handleFrames ?? 12));
	const spans: ProtectedFrameSpan[] = [];

	const clamp = (f: number) => Math.max(0, Math.min(total, Math.round(f)));

	if ((input.introProtectSeconds ?? 0) > 0) {
		spans.push({
			kind: 'intro-handle',
			startFrame: 0,
			endFrame: clamp((input.introProtectSeconds ?? 0) * fps),
			label: 'intro-protection'
		});
	}
	if ((input.outroProtectSeconds ?? 0) > 0) {
		const len = Math.round((input.outroProtectSeconds ?? 0) * fps);
		spans.push({
			kind: 'outro-handle',
			startFrame: clamp(total - len),
			endFrame: total,
			label: 'outro-protection'
		});
	}
	for (const cut of input.authoredCutFrames ?? []) {
		spans.push({
			kind: 'authored-cut',
			startFrame: clamp(cut - handle),
			endFrame: clamp(cut + handle + 1),
			label: `cut@${cut}`
		});
	}
	for (const cue of input.confirmedCueFrames ?? []) {
		spans.push({
			kind: 'confirmed-cue',
			startFrame: clamp(cue - handle),
			endFrame: clamp(cue + handle + 1),
			label: `cue@${cue}`
		});
	}
	for (const overlay of input.titleOverlays ?? []) {
		spans.push({
			kind: 'title-overlay',
			startFrame: clamp(overlay.startFrame - handle),
			endFrame: clamp(overlay.endFrame + handle),
			label: overlay.label
		});
	}
	return spans.filter((s) => s.endFrame > s.startFrame);
}

/**
 * Admits a finishing repair in strict order of authority while guaranteeing:
 * - Protected authored cuts, confirmed musical cues, and title overlays stay untouched
 * - Repairs never overlap previously admitted intervals
 * - RIFE exact repair applies strictly to 1-frame holds with clean adjacent anchors
 * - SeedVR2 restoration runs on UHD working raster (4K -> single 1080p resize)
 * - LTX bridges require valid first/last anchors and an explicit story prompt
 */
export function admitFinishingRepair(input: {
	candidate: FinishingRepairCandidate;
	totalFrames: number;
	protectedSpans: ReadonlyArray<ProtectedFrameSpan>;
	existingRepairs?: ReadonlyArray<Pick<FinishingRepairCandidate, 'id' | 'startFrame' | 'endFrame'>>;
}): FinishingAdmissionResult {
	const { candidate, totalFrames, protectedSpans, existingRepairs = [] } = input;
	if (
		!Number.isInteger(candidate.startFrame) ||
		!Number.isInteger(candidate.endFrame) ||
		candidate.startFrame < 1 ||
		candidate.endFrame >= totalFrames ||
		candidate.endFrame <= candidate.startFrame
	) {
		return {
			ok: false,
			code: 'finishing_repair_bounds_invalid',
			message: 'Repair frame range must lie strictly inside the programme with clean surrounding anchors.'
		};
	}

	for (const span of protectedSpans) {
		if (candidate.startFrame < span.endFrame && candidate.endFrame > span.startFrame) {
			return {
				ok: false,
				code: 'finishing_repair_hits_protected_span',
				message: `Repair [${candidate.startFrame}, ${candidate.endFrame}) intersects protected ${span.kind} (${span.label}).`,
				hitSpan: span
			};
		}
	}

	for (const existing of existingRepairs) {
		if (candidate.startFrame < existing.endFrame && candidate.endFrame > existing.startFrame) {
			return {
				ok: false,
				code: 'finishing_repair_overlap',
				message: `Repair [${candidate.startFrame}, ${candidate.endFrame}) overlaps admitted repair ${existing.id}.`
			};
		}
	}

	if (candidate.method === 'comfy-rife-exact-repair') {
		if (
			candidate.endFrame - candidate.startFrame !== 1 ||
			candidate.leftAnchorFrame !== candidate.startFrame - 1 ||
			candidate.rightAnchorFrame !== candidate.endFrame
		) {
			return {
				ok: false,
				code: 'finishing_rife_single_frame_only',
				message: 'RIFE exact repair is restricted to a 1-frame hold bounded by immediate adjacent anchors.'
			};
		}
	}

	if (candidate.method === 'comfy-seedvr2-uhd' && candidate.workingRaster !== 'uhd') {
		return {
			ok: false,
			code: 'finishing_seedvr2_requires_uhd',
			message: 'SeedVR2 restoration requires workingRaster="uhd" (3840x2160 -> single 1080p delivery resize).'
		};
	}

	if (candidate.method === 'ltx-first-last-bridge') {
		if (
			!candidate.prompt?.trim() ||
			candidate.leftAnchorFrame >= candidate.startFrame ||
			candidate.rightAnchorFrame < candidate.endFrame
		) {
			return {
				ok: false,
				code: 'finishing_ltx_requires_prompt_and_anchors',
				message: 'LTX bridge requires clean neighboring first/last anchors and an explicit story prompt.'
			};
		}
	}

	return { ok: true };
}

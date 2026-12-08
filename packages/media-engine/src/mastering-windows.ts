// SPDX-License-Identifier: MIT
// Timeline-aware mastering contracts, sliding-window frame-owner planner,
// and cross-platform Linux VA-API / macOS VideoToolbox encoder selection.

const SHA256_RE = /^[a-f0-9]{64}$/u;
const MAX_FRAME = 1_000_000;

export type MasteringContentKind = 'picture' | 'transition' | 'graphics';
export type MasteringRaster = 'hd' | 'uhd';
export type MasteringColorPolicy = 'preserve' | 'bt709-limited';
export type SeedVr2ColorMatch = 'wavelet' | 'lab' | 'none';
export type MasteringAction = 'proof' | 'master' | 'comfy-package' | 'comfy-submit';

export interface MasteringMediaRef {
	filePath: string;
	sha256: string;
}

export interface MasteringStemRef extends MasteringMediaRef {
	name: string;
	programmeStartFrame: number;
	amount: number;
}

export interface MasteringWindow {
	startFrame: number;
	endFrame: number;
	content: MasteringContentKind;
	stabilize: boolean;
	stem?: MasteringStemRef;
	direction: string;
}

export interface SeedVr2Config {
	strength: number;
	overlap: number;
	colorMatch: SeedVr2ColorMatch;
}

export interface MasteringPlanInput {
	projectId: string;
	expectedRevision: number;
	expectedSha256: string;
	source: MasteringMediaRef;
	raster: MasteringRaster;
	color: MasteringColorPolicy;
	window: MasteringWindow;
	restored?: MasteringMediaRef & { sourcePlanSha256: string };
	seedVr2?: SeedVr2Config;
}

export interface MasteringWindowValidationResult {
	ok: boolean;
	code?:
		| 'mastering_request_invalid'
		| 'mastering_window_invalid'
		| 'mastering_window_protected'
		| 'mastering_stem_alignment'
		| 'mastering_restored_window_unsupported';
	message?: string;
}

/**
 * Validates mastering window invariants against the programme clock:
 * - Exact half-open frame window up to maxWindowSeconds (default 20s) within programme bounds
 * - Graphics and transitions are protected from stabilization and stem-driven lighting
 * - Aligned stem cannot begin after the selected window
 * - SeedVR2 restoration requires UHD raster on picture or transition material (never graphics)
 */
export function validateMasteringWindow(
	input: MasteringPlanInput,
	programme: { fps: number; totalFrames: number; maxWindowSeconds?: number }
): MasteringWindowValidationResult {
	if (
		!input.projectId.trim() ||
		!Number.isInteger(input.expectedRevision) ||
		input.expectedRevision <= 0 ||
		!SHA256_RE.test(input.expectedSha256) ||
		!input.source.filePath.trim() ||
		!SHA256_RE.test(input.source.sha256)
	) {
		return {
			ok: false,
			code: 'mastering_request_invalid',
			message: 'Choose a valid project, positive revision, and verified source SHA-256.'
		};
	}

	const { startFrame, endFrame, content, stabilize, stem } = input.window;
	const maxFrames = Math.round((programme.maxWindowSeconds ?? 20) * programme.fps);
	if (
		!Number.isInteger(startFrame) ||
		!Number.isInteger(endFrame) ||
		startFrame < 0 ||
		endFrame > MAX_FRAME ||
		!(startFrame < endFrame && endFrame <= programme.totalFrames && endFrame - startFrame <= maxFrames)
	) {
		return {
			ok: false,
			code: 'mastering_window_invalid',
			message: `Choose an exact frame window of up to ${programme.maxWindowSeconds ?? 20}s within the programme.`
		};
	}

	if (content !== 'picture' && (stem || stabilize)) {
		return {
			ok: false,
			code: 'mastering_window_protected',
			message:
				'Graphics and transitions are protected; choose picture-only material for stabilization or stem-driven lighting.'
		};
	}

	if (stem && stem.programmeStartFrame > startFrame) {
		return {
			ok: false,
			code: 'mastering_stem_alignment',
			message: 'The aligned stem starts after the selected mastering window.'
		};
	}

	if (input.restored && (input.raster !== 'uhd' || content === 'graphics')) {
		return {
			ok: false,
			code: 'mastering_restored_window_unsupported',
			message: 'A SeedVR2 restored clip requires a UHD picture or transition window.'
		};
	}

	return { ok: true };
}

export interface SlidingMasterWindow {
	index: number;
	/** Exclusive output ownership range [coreStartFrame, coreEndFrame). */
	coreStartFrame: number;
	coreEndFrame: number;
	/** Expanded analysis/processing span [contextStartFrame, contextEndFrame). */
	contextStartFrame: number;
	contextEndFrame: number;
	protectedCuts: number[];
}

/**
 * Generates half-open sliding-window tiles over a single programme frame clock
 * (default 20s output core + 12 frames context on each side) guaranteeing every
 * frame in `[0, totalFrames)` has exactly ONE output owner while recording any
 * authored cuts that fall inside each window so repairs never cross a cut.
 */
export function planSlidingWindows(input: {
	totalFrames: number;
	fps?: number;
	coreSeconds?: number;
	overlapFrames?: number;
	authoredCutFrames?: ReadonlyArray<number>;
}): SlidingMasterWindow[] {
	const totalFrames = Math.max(0, Math.floor(input.totalFrames));
	if (totalFrames === 0) return [];

	const fps = input.fps ?? 30;
	const coreFrames = Math.max(1, Math.round((input.coreSeconds ?? 20) * fps));
	const overlapFrames = Math.max(0, Math.floor(input.overlapFrames ?? 12));
	const cuts = [...(input.authoredCutFrames ?? [])]
		.filter((c) => Number.isInteger(c) && c >= 0 && c < totalFrames)
		.sort((a, b) => a - b);

	const windows: SlidingMasterWindow[] = [];
	let index = 0;
	for (let coreStart = 0; coreStart < totalFrames; coreStart += coreFrames) {
		const coreEnd = Math.min(totalFrames, coreStart + coreFrames);
		const contextStart = Math.max(0, coreStart - overlapFrames);
		const contextEnd = Math.min(totalFrames, coreEnd + overlapFrames);
		const protectedCuts = cuts.filter((c) => c >= contextStart && c < contextEnd);
		windows.push({
			index,
			coreStartFrame: coreStart,
			coreEndFrame: coreEnd,
			contextStartFrame: contextStart,
			contextEndFrame: contextEnd,
			protectedCuts
		});
		index += 1;
	}
	return windows;
}

export interface HardwareEncoderSelection {
	backend: 'vaapi' | 'v4l2m2m' | 'videotoolbox' | 'software';
	encoder: 'h264_vaapi' | 'hevc_vaapi' | 'h264_v4l2m2m' | 'h264_videotoolbox' | 'libx264';
	hardwareAccelerated: boolean;
}

export function selectHardwareEncoderProfile(input: {
	platform: NodeJS.Platform;
	availableEncoders: ReadonlyArray<string>;
	preferHevc?: boolean;
	vaapiDeviceAvailable?: boolean;
}): HardwareEncoderSelection {
	const available = new Set(input.availableEncoders);

	if (input.platform === 'darwin' && available.has('h264_videotoolbox')) {
		return {
			backend: 'videotoolbox',
			encoder: 'h264_videotoolbox',
			hardwareAccelerated: true
		};
	}

	if (input.platform === 'linux') {
		if (input.vaapiDeviceAvailable !== false) {
			if (input.preferHevc && available.has('hevc_vaapi')) {
				return { backend: 'vaapi', encoder: 'hevc_vaapi', hardwareAccelerated: true };
			}
			if (available.has('h264_vaapi')) {
				return { backend: 'vaapi', encoder: 'h264_vaapi', hardwareAccelerated: true };
			}
		}
		if (available.has('h264_v4l2m2m')) {
			return { backend: 'v4l2m2m', encoder: 'h264_v4l2m2m', hardwareAccelerated: true };
		}
	}

	return {
		backend: 'software',
		encoder: 'libx264',
		hardwareAccelerated: false
	};
}

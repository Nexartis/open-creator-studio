// SPDX-License-Identifier: MIT
// Shared render-core and broadcast QC contracts uniting App 1 (AIMVS Media Studio)
// and App 2 (DJ Set & Video Production Studio) behind one deterministic engine seam.

import type { LoudnessComplianceResult, LoudnessProfile } from './loudness.ts';

export type RenderTargetKind = 'broadcast-tv' | 'web-release' | 'preview-proxy';

export interface ChunkedRenderSegment {
	index: number;
	sourcePath: string;
	startSeconds: number;
	durationSeconds: number;
	sha256?: string;
}

export interface ChunkedRenderPlan {
	jobId: string;
	targetKind: RenderTargetKind;
	profile: LoudnessProfile;
	outputPath: string;
	segments: ChunkedRenderSegment[];
	totalDurationSeconds: number;
}

export interface BroadcastQcVerdict {
	ok: boolean;
	outputPath: string;
	outputSha256: string;
	durationSeconds: number;
	videoCodec: string;
	colorPrimaries?: string;
	loudness: LoudnessComplianceResult;
	issues: string[];
}

export interface MediaCompilationRenderPort {
	planRender(input: {
		jobId: string;
		targetKind: RenderTargetKind;
		outputPath: string;
		segments: ChunkedRenderSegment[];
	}): ChunkedRenderPlan;
	executeRender(plan: ChunkedRenderPlan): Promise<BroadcastQcVerdict>;
}

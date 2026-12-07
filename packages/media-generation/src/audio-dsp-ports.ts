// SPDX-License-Identifier: MIT
// Typed audio & DSP worker ports bridging App 2 (DJ Set & Video Production Studio)
// to local MIR analysis, mastering chains, and audio synthesis plugins.

export interface AudioMirResult {
	sourcePath: string;
	sha256: string;
	bpm: number;
	musicalKey: string;
	durationSeconds: number;
	beatGridOffsetsSeconds: number[];
	integratedLufs?: number;
	truePeakDbtp?: number;
}

export interface AudioMirAnalysisPort {
	analyzeTrack(sourcePath: string): Promise<AudioMirResult>;
}

export interface MasteringJobRequest {
	trackId: string;
	sourcePath: string;
	outputPath: string;
	targetLufs: number;
	maxTruePeakDbtp: number;
	pluginChain: 'ozone-12' | 'x42-dpl' | 'squircle-drive';
}

export interface MasteringJobVerdict {
	ok: boolean;
	outputPath: string;
	outputSha256: string;
	integratedLufs: number;
	truePeakDbtp: number;
	receiptPath?: string;
}

export interface ArdourMasteringPort {
	runMasteringJob(req: MasteringJobRequest): Promise<MasteringJobVerdict>;
}

export interface SynthAuditionPort {
	renderAudition(input: {
		presetId: string;
		noteMidi: number;
		durationSeconds: number;
		outputPath: string;
	}): Promise<{ outputPath: string; sha256: string; durationSeconds: number }>;
}

// SPDX-License-Identifier: MIT
// Shared loudness mastering profiles and two-pass loudnorm helpers powering
// both AIMVS broadcast TV (-23 LUFS) and web/DJ set (-14 LUFS) delivery.

export type ColorRange = 'tv' | 'pc';

export interface LoudnessProfile {
	id: 'broadcast-tv' | 'web-release';
	label: string;
	targetLufs: number;
	toleranceLu: number;
	maxTruePeakDbtp: number;
	targetLraLu: number;
	videoCodec: 'h264';
	colorPrimaries: 'bt709';
	colorTransfer: 'bt709';
	colorSpace: 'bt709';
	colorRange: ColorRange;
}

export const BROADCAST_TV_PROFILE: LoudnessProfile = Object.freeze({
	id: 'broadcast-tv',
	label: 'Broadcast TV (EBU R128 / ITU-R BS.1770)',
	targetLufs: -23.0,
	toleranceLu: 1.0,
	maxTruePeakDbtp: -2.0,
	targetLraLu: 7.0,
	videoCodec: 'h264',
	colorPrimaries: 'bt709',
	colorTransfer: 'bt709',
	colorSpace: 'bt709',
	colorRange: 'tv'
});

export const WEB_RELEASE_PROFILE: LoudnessProfile = Object.freeze({
	id: 'web-release',
	label: 'Web / Streaming Release',
	targetLufs: -14.0,
	toleranceLu: 1.0,
	maxTruePeakDbtp: -1.0,
	targetLraLu: 11.0,
	videoCodec: 'h264',
	colorPrimaries: 'bt709',
	colorTransfer: 'bt709',
	colorSpace: 'bt709',
	colorRange: 'tv'
});

export interface LoudnessMeasurement {
	integratedLufs: number;
	truePeakDbtp: number;
	lraLu: number;
	thresholdLufs?: number;
	targetOffset?: number;
}

export interface LoudnessComplianceResult {
	pass: boolean;
	profileId: LoudnessProfile['id'];
	integratedDeltaLu: number;
	truePeakMarginDb: number;
	reasons: string[];
}

export function evaluateLoudnessCompliance(
	measured: LoudnessMeasurement,
	profile: LoudnessProfile = BROADCAST_TV_PROFILE
): LoudnessComplianceResult {
	const reasons: string[] = [];
	const integratedDeltaLu = Number((measured.integratedLufs - profile.targetLufs).toFixed(3));
	const truePeakMarginDb = Number((profile.maxTruePeakDbtp - measured.truePeakDbtp).toFixed(3));

	if (!Number.isFinite(measured.integratedLufs) || !Number.isFinite(measured.truePeakDbtp)) {
		reasons.push('loudness_measurement_invalid');
	} else {
		if (Math.abs(integratedDeltaLu) > profile.toleranceLu) {
			reasons.push(
				`integrated_lufs_out_of_tolerance:${measured.integratedLufs.toFixed(2)} vs ${profile.targetLufs.toFixed(1)}±${profile.toleranceLu.toFixed(1)}`
			);
		}
		if (measured.truePeakDbtp > profile.maxTruePeakDbtp) {
			reasons.push(
				`true_peak_exceeded:${measured.truePeakDbtp.toFixed(2)} > ${profile.maxTruePeakDbtp.toFixed(1)}`
			);
		}
	}

	return {
		pass: reasons.length === 0,
		profileId: profile.id,
		integratedDeltaLu,
		truePeakMarginDb,
		reasons
	};
}

export function buildTwoPassLoudnormArgs(
	profile: LoudnessProfile,
	measured?: LoudnessMeasurement
): string {
	const base = `I=${profile.targetLufs}:TP=${profile.maxTruePeakDbtp}:LRA=${profile.targetLraLu}`;
	if (!measured) {
		return `loudnorm=${base}:print_format=json`;
	}
	const parts = [
		`loudnorm=${base}`,
		`measured_I=${measured.integratedLufs.toFixed(2)}`,
		`measured_TP=${measured.truePeakDbtp.toFixed(2)}`,
		`measured_LRA=${measured.lraLu.toFixed(2)}`
	];
	if (typeof measured.thresholdLufs === 'number' && Number.isFinite(measured.thresholdLufs)) {
		parts.push(`measured_thresh=${measured.thresholdLufs.toFixed(2)}`);
	}
	if (typeof measured.targetOffset === 'number' && Number.isFinite(measured.targetOffset)) {
		parts.push(`offset=${measured.targetOffset.toFixed(2)}`);
	}
	parts.push('linear=true', 'print_format=summary');
	return parts.join(':');
}

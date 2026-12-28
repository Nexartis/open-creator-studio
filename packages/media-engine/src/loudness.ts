// SPDX-License-Identifier: MIT
// Canonical Open Creator Studio loudness mastering profiles and two-pass loudnorm helpers.
// Single source of truth shared by UI presets, Audio Mastering Service, Timeline Renderer, and Broadcast QC.

export type ColorRange = 'tv' | 'pc';

export type MasteringProfileId =
	| 'club-dj'
	| 'social-punch'
	| 'web-release'
	| 'broadcast-tv'
	| 'spoken-edu';

export interface LoudnessProfile {
	id: MasteringProfileId;
	label: string;
	shortLabel: string;
	targetLufs: number;
	toleranceLu: number;
	maxTruePeakDbtp: number;
	targetLraLu: number;
	hint: string;
	aliases?: readonly string[];
	videoCodec: 'h264';
	colorPrimaries: 'bt709';
	colorTransfer: 'bt709';
	colorSpace: 'bt709';
	colorRange: ColorRange;
}

export const CLUB_DJ_PROFILE: LoudnessProfile = Object.freeze({
	id: 'club-dj',
	label: 'Club / DJ Set (-9.0 LUFS)',
	shortLabel: 'Club DJ -9 LUFS',
	targetLufs: -9.0,
	toleranceLu: 1.0,
	maxTruePeakDbtp: -1.0,
	targetLraLu: 6.0,
	hint: 'High-impact club & Rekordbox USB headroom',
	aliases: ['club'],
	videoCodec: 'h264',
	colorPrimaries: 'bt709',
	colorTransfer: 'bt709',
	colorSpace: 'bt709',
	colorRange: 'tv'
});

export const SOCIAL_PUNCH_PROFILE: LoudnessProfile = Object.freeze({
	id: 'social-punch',
	label: 'Social Punch (-12.0 LUFS)',
	shortLabel: 'Social -12 LUFS',
	targetLufs: -12.0,
	toleranceLu: 1.0,
	maxTruePeakDbtp: -1.0,
	targetLraLu: 7.0,
	hint: 'Punchy short-form, action sports & X/social video',
	aliases: ['social-x-punch'],
	videoCodec: 'h264',
	colorPrimaries: 'bt709',
	colorTransfer: 'bt709',
	colorSpace: 'bt709',
	colorRange: 'tv'
});

export const WEB_RELEASE_PROFILE: LoudnessProfile = Object.freeze({
	id: 'web-release',
	label: 'Web / Streaming (-14.0 LUFS)',
	shortLabel: 'Web -14 LUFS',
	targetLufs: -14.0,
	toleranceLu: 1.0,
	maxTruePeakDbtp: -1.0,
	targetLraLu: 11.0,
	hint: 'Creator Cubi v2 streaming & lossless audio storefronts',
	aliases: ['social-x', 'streaming'],
	videoCodec: 'h264',
	colorPrimaries: 'bt709',
	colorTransfer: 'bt709',
	colorSpace: 'bt709',
	colorRange: 'tv'
});

export const BROADCAST_TV_PROFILE: LoudnessProfile = Object.freeze({
	id: 'broadcast-tv',
	label: 'Broadcast TV (-23.0 LUFS)',
	shortLabel: 'Broadcast -23 LUFS',
	targetLufs: -23.0,
	toleranceLu: 1.0,
	maxTruePeakDbtp: -2.0,
	targetLraLu: 7.0,
	hint: 'EBU R128 linear delivery for Broadcaster Cubi v2',
	aliases: ['ebu-r128', 'broadcast'],
	videoCodec: 'h264',
	colorPrimaries: 'bt709',
	colorTransfer: 'bt709',
	colorSpace: 'bt709',
	colorRange: 'tv'
});

export const SPOKEN_EDU_PROFILE: LoudnessProfile = Object.freeze({
	id: 'spoken-edu',
	label: 'Spoken / Educational (-16.0 LUFS)',
	shortLabel: 'Spoken Edu -16 LUFS',
	targetLufs: -16.0,
	toleranceLu: 1.0,
	maxTruePeakDbtp: -1.5,
	targetLraLu: 7.0,
	hint: 'Long-form spoken-word lectures, podcasts & educational episodes',
	aliases: ['spoken', 'educational', 'podcast', 'edu'],
	videoCodec: 'h264',
	colorPrimaries: 'bt709',
	colorTransfer: 'bt709',
	colorSpace: 'bt709',
	colorRange: 'tv'
});

export const CANONICAL_MASTERING_PROFILES: readonly LoudnessProfile[] = Object.freeze([
	CLUB_DJ_PROFILE,
	SOCIAL_PUNCH_PROFILE,
	WEB_RELEASE_PROFILE,
	BROADCAST_TV_PROFILE,
	SPOKEN_EDU_PROFILE
]);

export function resolveCanonicalMasteringProfile(
	idOrAlias?: string | null,
	fallbackLufs?: number
): LoudnessProfile {
	const clean = idOrAlias?.trim().toLowerCase();
	if (clean) {
		const match = CANONICAL_MASTERING_PROFILES.find(
			(p) => p.id === clean || p.aliases?.includes(clean)
		);
		if (match) return match;
	}
	if (typeof fallbackLufs === 'number' && Number.isFinite(fallbackLufs)) {
		const exact = CANONICAL_MASTERING_PROFILES.find((profile) => profile.targetLufs === fallbackLufs);
		if (exact) return exact;
		// Older cuts may carry a numeric target without an associated preset.
		return {
			...WEB_RELEASE_PROFILE,
			label: `Custom (${fallbackLufs} LUFS)`,
			shortLabel: `Custom ${fallbackLufs} LUFS`,
			targetLufs: fallbackLufs
		};
	}
	return WEB_RELEASE_PROFILE;
}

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

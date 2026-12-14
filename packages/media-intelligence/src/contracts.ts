// SPDX-License-Identifier: MIT
// Canonical contracts and Zod schemas for @open-creator-studio/media-intelligence.

import { z } from 'zod';

export const CONTEXTUAL_INTELLIGENCE_SCHEMA = 'aimvs-media-intelligence/v1' as const;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export type EnergyBand = 'chill' | 'mid' | 'upbeat' | 'high';
export type OpeningCadence = 'cold_open' | 'ambient_build' | 'fade_in';
export type EndingCadence = 'hard_stop' | 'soft_fade' | 'dramatic_tail' | 'ambient_hold';
export type BroadcastTransitionTemplateId =
	| 'standard_broadcast'
	| 'tight_bumper'
	| 'natural_tail'
	| 'dramatic_breath';

export type VisualPacing = 'contemplative' | 'measured' | 'kinetic' | 'frenetic';
export type VisualTone = 'noir_dark' | 'moody_twilight' | 'balanced_cinema' | 'vivid_bright';
export type ColorSaturation = 'monochrome' | 'muted' | 'rich' | 'neon_vivid';
export type DominantPalette =
	| 'noir_slate'
	| 'warm_amber'
	| 'cool_cyan'
	| 'neon_magenta'
	| 'golden_earth'
	| 'balanced';
export type SpeechVsMusicHint = 'spoken_narrative' | 'balanced_vocal' | 'dense_electronic';

export type ArchiveLicenseStatus = 'approved' | 'unverified' | 'quarantined';
export type DossierTier = 'none' | 'deterministic_v2' | 'vision_llm_v3';
export type ExplicitFlag = 'clean' | 'mild' | 'viewer_discretion';
export type IdealShowSlot =
	| 'cold_opener'
	| 'energy_spike'
	| 'midshow_breather'
	| 'story_centerpiece'
	| 'late_night_closer'
	| 'holiday_special'
	| 'premiere_showcase'
	| 'station_ident';

export interface TimeInterval {
	startSeconds: number;
	endSeconds: number;
	durationSeconds: number;
}

export interface VisualCinematographyProfile {
	sampleCount: number;
	averageLuminance: number;
	averageSaturation: number;
	averageMotionDelta: number;
	sceneCutCount: number;
	cutsPerMinute: number;
	visualPacing: VisualPacing;
	visualTone: VisualTone;
	colorSaturation: ColorSaturation;
	dominantPalette: DominantPalette;
}

export const mediaIntelligenceRecordSchema = z.object({
	schema: z.literal(CONTEXTUAL_INTELLIGENCE_SCHEMA),
	sha256: z.string().regex(SHA256_PATTERN),
	analyzedAt: z.string(),
	durationSeconds: z.number().finite().nonnegative(),
	integratedLufs: z.number().finite().nullable(),
	truePeakDbtp: z.number().finite().nullable(),
	loudnessRangeLu: z.number().finite().nullable(),
	bpm: z.number().finite().nullable(),
	bpmConfidence: z.number().finite().min(0).max(1),
	energy: z.number().finite().min(0).max(1),
	energyBand: z.enum(['chill', 'mid', 'upbeat', 'high']),
	introRmsDb: z.number().finite().nullable(),
	bodyRmsDb: z.number().finite().nullable(),
	tailRmsDb: z.number().finite().nullable(),
	tailDecayDb: z.number().finite().nullable(),
	headSilenceSeconds: z.number().finite().nonnegative(),
	tailSilenceSeconds: z.number().finite().nonnegative(),
	headBlackSeconds: z.number().finite().nonnegative(),
	tailBlackSeconds: z.number().finite().nonnegative(),
	blackSegmentCount: z.number().int().nonnegative(),
	openingCadence: z.enum(['cold_open', 'ambient_build', 'fade_in']),
	endingCadence: z.enum(['hard_stop', 'soft_fade', 'dramatic_tail', 'ambient_hold']),
	recommendedExitTemplate: z.enum([
		'standard_broadcast',
		'tight_bumper',
		'natural_tail',
		'dramatic_breath'
	]),
	moods: z.array(z.string()),
	themes: z.array(z.string()),
	seasons: z.array(z.string()),
	visualAnalysisVersion: z.number().int().optional(),
	sceneCutCount: z.number().int().nullable().optional(),
	cutsPerMinute: z.number().finite().nullable().optional(),
	averageLuminance: z.number().finite().nullable().optional(),
	averageSaturation: z.number().finite().nullable().optional(),
	averageMotionDelta: z.number().finite().nullable().optional(),
	visualPacing: z.enum(['contemplative', 'measured', 'kinetic', 'frenetic']).nullable().optional(),
	visualTone: z.enum(['noir_dark', 'moody_twilight', 'balanced_cinema', 'vivid_bright']).nullable().optional(),
	colorSaturation: z.enum(['monochrome', 'muted', 'rich', 'neon_vivid']).nullable().optional(),
	dominantPalette: z
		.enum(['noir_slate', 'warm_amber', 'cool_cyan', 'neon_magenta', 'golden_earth', 'balanced'])
		.nullable()
		.optional(),
	speechVsMusicHint: z.enum(['spoken_narrative', 'balanced_vocal', 'dense_electronic']).nullable().optional()
});

export type MediaIntelligenceRecord = z.infer<typeof mediaIntelligenceRecordSchema>;

export interface TranscriptSegment {
	startSec: number;
	endSec: number;
	text: string;
	language?: string | null;
}

export interface ContextualIntelligenceV2 {
	schema: typeof CONTEXTUAL_INTELLIGENCE_SCHEMA;
	intelligence: MediaIntelligenceRecord;
	transcript: {
		text: string;
		language: string | null;
		wordCount: number;
		model: string;
		segments: TranscriptSegment[];
	} | null;
	contactSheetPath: string | null;
}

export interface DirectorDossier {
	tier: DossierTier;
	provider: string;
	artStyle: string;
	oneLinePitch: string;
	emotionalArc: string;
	explicitFlag: ExplicitFlag;
	explicitReasons: string[];
	idealShowSlots: IdealShowSlot[];
	recommendedTransitionsIn: string[];
	recommendedTransitionsOut: string[];
	visualMotifs: string[];
	lyricalThemes: string[];
	hookQuote: string | null;
	bestTrailerWindow: { startSec: number; endSec: number; reason: string } | null;
	language: string | null;
	notes: string[];
}

export interface HybridSearchScores {
	final: number;
	rrf: number;
	lexicalRank: number | null;
	textCosine: number;
	visualCosine: number;
	dspCosine: number;
	reranker: number | null;
}

export interface HybridSearchResult<T = Record<string, unknown>> {
	id: string;
	item: T;
	scores: HybridSearchScores;
	matchReasons: string[];
}

export interface MediaAnalysisPaths {
	artifactRoot: string;
	intelligenceJsonPath: string;
	contactSheetPath: string;
}

export interface MediaStreamProbe {
	durationSeconds: number | null;
	width: number | null;
	height: number | null;
	fps: number | null;
	videoCodec: string | null;
	audioCodec: string | null;
	hasAudio: boolean;
}

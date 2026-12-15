// SPDX-License-Identifier: MIT
// Director's Dossier synthesizer (deterministic v2 + optional vision_llm_v3 callback hook).

import type {
	DirectorDossier,
	ExplicitFlag,
	IdealShowSlot,
	MediaIntelligenceRecord,
	TranscriptSegment
} from './contracts.ts';

const STRONG_EXPLICIT_PATTERNS = [
	{ re: /\b(?:fuck(?:ing|ed|er|s)?|motherfuck(?:er|ing)?)\b/iu, label: 'strong_profanity' },
	{ re: /\b(?:shit(?:ting|ty)?|bitch(?:es)?|cunt)\b/iu, label: 'explicit_language' }
];
const MILD_EXPLICIT_PATTERNS = [
	{ re: /\b(?:damn|hell|asshole|bastard|blood|kill|murder)\b/iu, label: 'mature_themes' }
];

function detectExplicitContent(text: string): { flag: ExplicitFlag; reasons: string[] } {
	const reasons: string[] = [];
	for (const p of STRONG_EXPLICIT_PATTERNS) {
		if (p.re.test(text)) reasons.push(p.label);
	}
	if (reasons.length > 0) return { flag: 'viewer_discretion', reasons };
	for (const p of MILD_EXPLICIT_PATTERNS) {
		if (p.re.test(text)) reasons.push(p.label);
	}
	if (reasons.length > 0) return { flag: 'mild', reasons };
	return { flag: 'clean', reasons: [] };
}

function inferArtStyle(haystack: string, intel: MediaIntelligenceRecord | null): string {
	const h = haystack.toLowerCase();
	if (/\b(newsreel|archival|documentary|16mm|35mm|vintage|historical)\b/u.test(h)) {
		return 'archival_documentary_film';
	}
	if (/\b(claymation|stop[\s-]?motion)\b/u.test(h)) return 'vintage_stop_motion';
	if (/\b(anime|manga|cel[\s-]?shaded)\b/u.test(h)) return 'stylized_animation';
	if (/\b(cyberpunk|neon|synthwave|matrix|glitch|hologram|sci[\s-]?fi|digital)\b/u.test(h)) {
		return 'cyberpunk_neon_scifi';
	}
	if (/\b(noir|monochrome|shadow|gothic)\b/u.test(h)) return 'dark_noir_cinema';
	if (intel?.colorSaturation === 'monochrome') return 'monochrome_archival';
	if (intel?.visualTone === 'vivid_bright') return 'vivid_educational_visuals';
	if (intel?.visualTone === 'noir_dark') return 'moody_dark_cinema';
	if (intel?.visualTone === 'moody_twilight') return 'atmospheric_twilight';
	return 'documentary_editorial_footage';
}

function extractVisualMotifs(haystack: string): string[] {
	const motifMap: Array<[RegExp, string]> = [
		[/\b(space|cosmos|planet|galaxy|orbit|moon|apollo|rocket|satellite|astronaut)\b/iu, 'cosmic_space'],
		[/\b(ocean|wave|rain|water|storm|wind|sea|marine|coral|reef)\b/iu, 'elemental_water_storm'],
		[/\b(city|street|avenue|concrete|highway|road|bridge|rail|transit)\b/iu, 'urban_infrastructure'],
		[/\b(neon|cyber|laser|hologram|circuit|code|digital|computer)\b/iu, 'neon_cybernetics'],
		[/\b(fire|flame|inferno|ash|ember|burn|volcano)\b/iu, 'fire_and_embers'],
		[/\b(science|laboratory|microscope|telescope|engineering|experiment)\b/iu, 'science_laboratory'],
		[/\b(forest|tree|mountain|earth|wildlife|ecology|desert)\b/iu, 'natural_landscape'],
		[/\b(robot|ai|machine|synthetic|signal|broadcast|screen|archive)\b/iu, 'machine_broadcast']
	];
	const motifs: string[] = [];
	for (const [re, tag] of motifMap) {
		if (re.test(haystack)) motifs.push(tag);
	}
	return motifs;
}

function pickHookQuote(segments: readonly TranscriptSegment[]): string | null {
	const candidates = segments.filter(
		(s) => s.text.length >= 18 && s.text.length <= 120 && s.startSec >= 3
	);
	if (candidates.length === 0) return segments[0]?.text.slice(0, 110) ?? null;
	const mid = candidates[Math.floor(candidates.length * 0.35)] ?? candidates[0];
	return mid.text.slice(0, 120);
}

export interface DossierSynthesisInput {
	title: string;
	creatorName?: string;
	description?: string;
	kind?: 'clip' | 'bumper';
	durationSeconds?: number | null;
	tags?: readonly string[];
	moods?: readonly string[];
	themes?: readonly string[];
	seasons?: readonly string[];
	intelligence: MediaIntelligenceRecord | null;
	transcript: {
		text: string;
		language: string | null;
		wordCount: number;
		model: string;
		segments: TranscriptSegment[];
	} | null;
	contactSheetPath?: string | null;
}

export type VisionLlmDossierHook = (
	input: DossierSynthesisInput,
	deterministicDraft: DirectorDossier
) => Promise<Partial<DirectorDossier> | null>;

export async function synthesizeDirectorDossier(
	input: DossierSynthesisInput,
	options?: { visionLlmHook?: VisionLlmDossierHook }
): Promise<DirectorDossier> {
	const { intelligence: intel, transcript } = input;
	const creator = input.creatorName?.trim() || 'Archive Source';
	const fullText = [
		input.title,
		creator,
		input.description ?? '',
		transcript?.text ?? '',
		...(input.tags ?? []),
		...(input.moods ?? []),
		...(input.themes ?? []),
		...(input.seasons ?? [])
	]
		.filter(Boolean)
		.join(' ');

	const artStyle = inferArtStyle(fullText, intel);
	const visualMotifs = extractVisualMotifs(fullText);
	const explicit = detectExplicitContent(`${input.title} ${input.description ?? ''} ${transcript?.text ?? ''}`);
	const lyricalThemes = extractVisualMotifs(transcript?.text ?? '');
	const hookQuote = transcript ? pickHookQuote(transcript.segments) : null;

	const idealShowSlots: IdealShowSlot[] = [];
	const dur = intel?.durationSeconds ?? input.durationSeconds ?? 180;
	if (input.kind === 'bumper' || dur <= 45) {
		idealShowSlots.push('station_ident');
	} else {
		if (
			(input.seasons ?? []).some((s) => /christmas|holiday|winter/iu.test(s)) ||
			/\b(christmas|holiday|santa|winter)\b/iu.test(fullText)
		) {
			idealShowSlots.push('holiday_special');
		}
		if (
			intel?.openingCadence === 'cold_open' &&
			(intel.energyBand === 'high' || intel.energyBand === 'upbeat')
		) {
			idealShowSlots.push('cold_opener');
		}
		if (intel?.energyBand === 'high' || (intel?.bpm ?? 0) >= 125) {
			idealShowSlots.push('energy_spike');
		}
		if (
			intel?.energyBand === 'chill' ||
			intel?.endingCadence === 'dramatic_tail' ||
			(intel?.bpm ?? 110) <= 85
		) {
			idealShowSlots.push('midshow_breather');
			idealShowSlots.push('late_night_closer');
		}
		if (dur >= 300 || (transcript?.wordCount ?? 0) >= 160) {
			idealShowSlots.push('story_centerpiece');
		}
		if (idealShowSlots.length === 0) {
			idealShowSlots.push('story_centerpiece');
		}
	}

	const recommendedTransitionsIn: string[] = [];
	const recommendedTransitionsOut: string[] = [];
	if (artStyle === 'cyberpunk_neon_scifi') {
		recommendedTransitionsIn.push('pixelize', 'hblur', 'radial');
		recommendedTransitionsOut.push('hblur', 'fadewhite', 'pixelize');
	} else if (intel?.energyBand === 'high' || intel?.visualPacing === 'frenetic') {
		recommendedTransitionsIn.push('slideleft', 'wipeleft', 'fadewhite');
		recommendedTransitionsOut.push('slideright', 'wiperight', 'hblur');
	} else if (intel?.energyBand === 'chill' || intel?.endingCadence === 'dramatic_tail') {
		recommendedTransitionsIn.push('dissolve', 'fade', 'circleopen');
		recommendedTransitionsOut.push('fadeblack', 'dissolve', 'distance');
	} else {
		recommendedTransitionsIn.push('smoothleft', 'circleopen', 'fade');
		recommendedTransitionsOut.push('smoothright', 'dissolve', 'fadeblack');
	}

	const openLabel =
		intel?.openingCadence === 'cold_open'
			? 'instant impact'
			: intel?.openingCadence === 'ambient_build'
				? 'slow atmospheric rise'
				: 'measured fade-in';
	const peakLabel =
		intel?.energyBand === 'high'
			? 'high-voltage peak'
			: intel?.energyBand === 'upbeat'
				? 'driving rhythmic groove'
				: intel?.energyBand === 'chill'
					? 'intimate meditative glow'
					: 'balanced cinematic flow';
	const closeLabel =
		intel?.endingCadence === 'dramatic_tail'
			? 'resonant emotional tail'
			: intel?.endingCadence === 'hard_stop'
				? 'abrupt punchy stop'
				: 'clean natural fade';
	const emotionalArc = `${openLabel} -> ${peakLabel} -> ${closeLabel}`;

	const trailerStart = Math.round(dur * 0.35);
	const trailerEnd = Math.min(Math.round(dur), trailerStart + 15);
	const bestTrailerWindow =
		dur >= 20
			? {
					startSec: trailerStart,
					endSec: trailerEnd,
					reason: `Core body peak (${intel?.energyBand ?? 'mid'} energy, ${intel?.visualPacing ?? 'measured'} visual pacing)`
				}
			: null;

	const toneText = intel?.visualTone ? intel.visualTone.replace(/_/gu, ' ') : 'cinematic';
	const bpmText = intel?.bpm ? `${intel.bpm} BPM ` : '';
	const langText = transcript?.language ? ` (${transcript.language.toUpperCase()})` : '';
	const oneLinePitch = `${bpmText}${toneText} ${input.kind === 'bumper' ? 'station bumper' : artStyle.replace(/_/gu, ' ')} by ${creator}${langText} — ${emotionalArc}.`;

	const notes: string[] = [];
	if (intel?.cutsPerMinute !== null && intel?.cutsPerMinute !== undefined) {
		notes.push(
			`Visual cut cadence: ${intel.cutsPerMinute.toFixed(1)} cuts/min (${intel.visualPacing ?? 'measured'}).`
		);
	}
	if (intel?.dominantPalette) {
		notes.push(
			`Palette: ${intel.dominantPalette.replace(/_/gu, ' ')} (${intel.colorSaturation ?? 'rich'}).`
		);
	}
	if (transcript && transcript.wordCount > 0) {
		notes.push(
			`Whisper ${transcript.model}: ${transcript.wordCount} words (${transcript.language ?? 'auto'}).`
		);
	}
	if (explicit.flag !== 'clean') {
		notes.push(`Advisory: ${explicit.flag} (${explicit.reasons.join(', ')}).`);
	}

	const deterministicDossier: DirectorDossier = {
		tier: 'deterministic_v2',
		provider: transcript ? `ffmpeg-v2+${transcript.model}` : 'ffmpeg-v2-dsp',
		artStyle,
		oneLinePitch,
		emotionalArc,
		explicitFlag: explicit.flag,
		explicitReasons: explicit.reasons,
		idealShowSlots,
		recommendedTransitionsIn,
		recommendedTransitionsOut,
		visualMotifs,
		lyricalThemes,
		hookQuote,
		bestTrailerWindow,
		language: transcript?.language ?? null,
		notes
	};

	if (options?.visionLlmHook) {
		try {
			const override = await options.visionLlmHook(input, deterministicDossier);
			if (override && typeof override === 'object') {
				return {
					...deterministicDossier,
					...override,
					tier: 'vision_llm_v3'
				};
			}
		} catch {
			// Fall back cleanly to deterministic_v2 when optional Vision LLM hook fails
		}
	}

	return deterministicDossier;
}

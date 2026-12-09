// SPDX-License-Identifier: MIT
// Declarative 10-Style Multi-Genre Video Director Preset Registry (Sprint A3).
//
// Bundles shader preset, V5 kinetic HUD theme, mastering target, pacing, and
// recommended open-weight AI engines so creators & agents can produce 10 distinct
// cinema/music/editorial/broadcast aesthetics with one declarative preset ID.

import type { MasteringPresetId } from '$lib/server/timeline-render';

export type DirectorStyleThemeId =
	| 'goldcel'
	| 'noir'
	| 'swiss'
	| 'cyber'
	| 'vhs'
	| 'miniature'
	| 'monochrome'
	| 'imax'
	| 'beatgrid'
	| 'brutalist';

export interface DirectorPreset {
	id: DirectorStyleThemeId;
	label: string;
	tagline: string;
	defaultShader: string;
	defaultMasteringPreset: MasteringPresetId;
	targetLufs: number;
	fps: number;
	hudAccent: string;
	hudSecondary: string;
	recommendedMusicEngine: string;
	recommendedVoiceEngine: string;
	recommendedFx: string;
}

export const DIRECTOR_PRESETS: readonly DirectorPreset[] = [
	{
		id: 'cyber',
		label: 'Cyber Underground Boiler Room',
		tagline: 'Kick-reactive neon strobe, 60fps optical flow, and club-punch -9 LUFS mastering.',
		defaultShader: 'boiler-cyber-v3',
		defaultMasteringPreset: 'club-dj',
		targetLufs: -9.0,
		fps: 60,
		hudAccent: '#00F6FF',
		hudSecondary: '#FF2D95',
		recommendedMusicEngine: 'acestep-1-5-xl',
		recommendedVoiceEngine: 'qwen3-tts-1-7b',
		recommendedFx: 'cyber-strobe'
	},
	{
		id: 'noir',
		label: '35mm Midnight Neo-Noir',
		tagline: 'Tungsten anamorphic halation, warm 35mm grain, rain foley, and cinema voiceover.',
		defaultShader: 'noir-warmth-35mm',
		defaultMasteringPreset: 'web-release',
		targetLufs: -14.0,
		fps: 30,
		hudAccent: '#F5C451',
		hudSecondary: '#FF3D6E',
		recommendedMusicEngine: 'sa3-suite',
		recommendedVoiceEngine: 'kokoro-82m',
		recommendedFx: 'clean'
	},
	{
		id: 'vhs',
		label: 'VX1000 / 16mm Skate & Street Tape',
		tagline: 'Horizontal analog tape jitter, Hi8 chroma bleed, gritty breakbeats, and hype MC vocals.',
		defaultShader: 'vhs-16mm-skate',
		defaultMasteringPreset: 'social-punch',
		targetLufs: -12.0,
		fps: 60,
		hudAccent: '#FF6B2B',
		hudSecondary: '#FFE66D',
		recommendedMusicEngine: 'acestep-1-5-xl',
		recommendedVoiceEngine: 'qwen3-tts-1-7b',
		recommendedFx: 'glitch-rgb'
	},
	{
		id: 'monochrome',
		label: 'Silver-Gelatin Editorial Fashion',
		tagline: 'Orthochromatic black-and-white contrast with selective crimson/gold spot color.',
		defaultShader: 'monochrome-spot',
		defaultMasteringPreset: 'web-release',
		targetLufs: -14.0,
		fps: 60,
		hudAccent: '#E11D48',
		hudSecondary: '#F8FAFC',
		recommendedMusicEngine: 'sa3-suite',
		recommendedVoiceEngine: 'qwen3-tts-1-7b',
		recommendedFx: 'clean'
	},
	{
		id: 'goldcel',
		label: 'Celestial Storybook Lore',
		tagline: 'Luminous celestial gold bloom, lapis shadows, 3D/painted keyframes, and mythic narration.',
		defaultShader: 'gold-cel',
		defaultMasteringPreset: 'web-release',
		targetLufs: -14.0,
		fps: 30,
		hudAccent: '#D8A94B',
		hudSecondary: '#3C78F2',
		recommendedMusicEngine: 'sa3-suite',
		recommendedVoiceEngine: 'kokoro-82m',
		recommendedFx: 'clean'
	},
	{
		id: 'swiss',
		label: 'Swiss Typographic Launch Keynote',
		tagline: 'Crisp International Typographic Style grid, tactile keycap HUD, and studio voice design.',
		defaultShader: 'lunar-v5',
		defaultMasteringPreset: 'social-punch',
		targetLufs: -12.0,
		fps: 60,
		hudAccent: '#F8FAFC',
		hudSecondary: '#22C55E',
		recommendedMusicEngine: 'sa3-suite',
		recommendedVoiceEngine: 'qwen3-tts-1-7b',
		recommendedFx: 'clean'
	},
	{
		id: 'brutalist',
		label: 'Brutalist Kinetic Lyric Cut',
		tagline: 'High-impact inverted Swiss/brutalist typography locked to 60fps separated vocal stems.',
		defaultShader: 'lunar-v5',
		defaultMasteringPreset: 'social-punch',
		targetLufs: -11.0,
		fps: 60,
		hudAccent: '#FF3B2F',
		hudSecondary: '#D9FF00',
		recommendedMusicEngine: 'acestep-1-5-xl',
		recommendedVoiceEngine: 'roformer-htdemucs',
		recommendedFx: 'beat-zoom'
	},
	{
		id: 'miniature',
		label: 'Miniature Tilt-Shift Documentary',
		tagline: 'Warm architectural diorama photography, editorial Ken Burns speed ramps, and cozy narration.',
		defaultShader: 'noir-warmth-35mm',
		defaultMasteringPreset: 'web-release',
		targetLufs: -14.0,
		fps: 30,
		hudAccent: '#F59E0B',
		hudSecondary: '#38BDF8',
		recommendedMusicEngine: 'sa3-suite',
		recommendedVoiceEngine: 'kokoro-82m',
		recommendedFx: 'clean'
	},
	{
		id: 'imax',
		label: 'IMAX Sci-Fi Odyssey Trailer',
		tagline: 'Widescreen letterbox grandeur, sub-bass foley booms, 60fps RIFE vistas, and LAION-CLAP take QA.',
		defaultShader: 'lunar-v5',
		defaultMasteringPreset: 'web-release',
		targetLufs: -14.0,
		fps: 60,
		hudAccent: '#38BDF8',
		hudSecondary: '#FACC15',
		recommendedMusicEngine: 'sa3-suite',
		recommendedVoiceEngine: 'qwen3-tts-1-7b',
		recommendedFx: 'clean'
	},
	{
		id: 'beatgrid',
		label: 'Beatgrid Broadcast & AI Showrunner',
		tagline: 'Multi-speaker dialogue studio, live 4-band reactive waveform HUD, and packet-exact finishing.',
		defaultShader: 'boiler-cyber-v3',
		defaultMasteringPreset: 'social-punch',
		targetLufs: -14.0,
		fps: 30,
		hudAccent: '#22C55E',
		hudSecondary: '#38BDF8',
		recommendedMusicEngine: 'sa3-suite',
		recommendedVoiceEngine: 'dia-1-6b',
		recommendedFx: 'clean'
	}
];

export function getDirectorPreset(id: string): DirectorPreset | undefined {
	return DIRECTOR_PRESETS.find((p) => p.id === id);
}

export function listDirectorPresets(): readonly DirectorPreset[] {
	return DIRECTOR_PRESETS;
}

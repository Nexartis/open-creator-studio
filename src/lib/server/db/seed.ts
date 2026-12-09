// SPDX-License-Identifier: MIT
// Default starter session seed for new Open Creator Studio installations.

import { resolveDefaultCubiSiteUrl } from '$lib/studio/config';
import type { CreatorProject } from '$lib/studio/types';

export const STARTER_PROJECT_ID = 'proj-creator-launch';

export function buildStarterProject(): CreatorProject {
	return {
		id: STARTER_PROJECT_ID,
		slug: 'creator-v2-launch-session',
		title: 'Creator v2 Launch Session',
		subtitle:
			'Cross-platform starter session for AI music videos, action sports highlights, lossless audio releases, and live channel promos',
		revision: 1,
		bpmRange: '118 → 128 BPM',
		targetLufs: -14,
		cubiSiteUrl: resolveDefaultCubiSiteUrl(),
		splits: [
			{ id: 'creator-lead', label: 'Lead Creator', role: 'Producer / Visual Director', weight: 70 },
			{ id: 'audio-collab', label: 'Featured Vocalist / Sound', role: 'Audio & Mix', weight: 30 }
		],
		updatedAt: '2026-12-07T04:00:00.000Z',
		scenes: [
			{
				id: 'sc-01-music-video',
				index: 0,
				title: 'AI Music Video Opener',
				category: 'music-video',
				genre: 'Organic Electronic',
				bpm: 118,
				musicalKey: 'Dm',
				durationSeconds: 180,
				paletteId: 'obsidian-gold',
				paletteAnchors: ['#09090B', '#1C1917', '#C9973B', '#F59E0B'],
				captionCue: 'Own your catalog. Broadcast everywhere.',
				productionNotes:
					'Warm analog sub pulse, generous negative space, crisp 4/4 kick locked to frame cuts.',
				audioPrompt:
					'Minimalist organic house opener, 118 BPM, D minor. Warm analog bassline, tactile percussion, atmospheric pads, wide stereo mastering clarity.',
				audioPath: null,
				audioProxyPath: null,
				peaksPath: null,
				renderedVisualPath: null
			},
			{
				id: 'sc-02-action-sports',
				index: 1,
				title: 'Action Sports Reel',
				category: 'action-sports',
				genre: 'Breakbeat / Kinetic',
				bpm: 128,
				musicalKey: 'Em',
				durationSeconds: 150,
				paletteId: 'action-cobalt',
				paletteAnchors: ['#071324', '#102A43', '#38BDF8', '#0EA5E9'],
				captionCue: 'Live motion. Zero middlemen.',
				productionNotes: 'High-contrast cobalt motion graphics synchronized to punchy 128 BPM transients.',
				audioPrompt:
					'Energetic kinetic electronic breakbeat, 128 BPM, E minor. Crisp snare pocket, driving bass synth, bright coastal pads for action sports edit.',
				audioPath: null,
				audioProxyPath: null,
				peaksPath: null,
				renderedVisualPath: null
			},
			{
				id: 'sc-03-audio-release',
				index: 2,
				title: 'Lossless Audio Single',
				category: 'audio-release',
				genre: 'Deep House',
				bpm: 122,
				musicalKey: 'Am',
				durationSeconds: 210,
				paletteId: 'emerald-signal',
				paletteAnchors: ['#061A17', '#0F2E28', '#10B981', '#34D399'],
				captionCue: 'Mastered at -14 LUFS web & -23 LUFS broadcast.',
				productionNotes:
					'Generates stream.m4a proxy + normalized peaks.json waveform ready for Creator Cubi v2 audio player.',
				audioPrompt:
					'Spacious deep house single, 122 BPM, A minor. Rolling sub bass, warm electric piano chords, subtle dub delay texture.',
				audioPath: null,
				audioProxyPath: null,
				peaksPath: null,
				renderedVisualPath: null
			},
			{
				id: 'sc-04-channel-promo',
				index: 3,
				title: 'Channel Two Live Promo',
				category: 'channel-promo',
				genre: 'Melodic Techno',
				bpm: 124,
				musicalKey: 'Cm',
				durationSeconds: 90,
				paletteId: 'ember-pulse',
				paletteAnchors: ['#12090B', '#2A1215', '#FB7185', '#F97316'],
				captionCue: 'Creator + Showrunner + Broadcaster v2.',
				productionNotes:
					'30-to-90s channel bumper with exact 10,000-bps split attribution and Stripe commerce link.',
				audioPrompt:
					'Driving melodic techno bumper, 124 BPM, C minor. Clean sub punch, uplifting harmonic swell, crisp broadcast outro tail.',
				audioPath: null,
				audioProxyPath: null,
				peaksPath: null,
				renderedVisualPath: null
			}
		]
	};
}

// SPDX-License-Identifier: MIT
export interface PalettePreset {
	id: string;
	name: string;
	mood: string;
	anchors: [string, string, string, string];
}

export const PALETTE_PRESETS: PalettePreset[] = [
	{
		id: 'obsidian-gold',
		name: 'Obsidian Gold',
		mood: 'Broadcast studio & warm analog mastery',
		anchors: ['#09090B', '#1C1917', '#C9973B', '#F59E0B']
	},
	{
		id: 'action-cobalt',
		name: 'Action Cobalt',
		mood: 'High-energy action sports & coastal light',
		anchors: ['#071324', '#102A43', '#38BDF8', '#0EA5E9']
	},
	{
		id: 'emerald-signal',
		name: 'Emerald Signal',
		mood: 'Open-source cybernetics & crisp studio glow',
		anchors: ['#061A17', '#0F2E28', '#10B981', '#34D399']
	},
	{
		id: 'ember-pulse',
		name: 'Ember Pulse',
		mood: 'Late-night music video & kinetic stage energy',
		anchors: ['#12090B', '#2A1215', '#FB7185', '#F97316']
	},
	{
		id: 'violet-stage',
		name: 'Violet Stage',
		mood: 'Synthwave club & spatial audio atmosphere',
		anchors: ['#0F0B1A', '#1E1635', '#A78BFA', '#38BDF8']
	}
];

export interface SplitCollaborator {
	id: string;
	label: string;
	role: string;
	did?: string;
	weight: number;
}

export interface StudioScene {
	id: string;
	index: number;
	title: string;
	category: 'music-video' | 'action-sports' | 'audio-release' | 'channel-promo';
	genre: string;
	bpm: number;
	musicalKey: string;
	durationSeconds: number;
	paletteId: string;
	paletteAnchors: string[];
	captionCue: string;
	productionNotes: string;
	audioPrompt: string;
	audioPath: string | null;
	audioProxyPath: string | null;
	peaksPath: string | null;
	renderedVisualPath: string | null;
}

export interface CreatorProject {
	id: string;
	slug: string;
	title: string;
	subtitle: string;
	revision: number;
	bpmRange: string;
	targetLufs: number;
	cubiSiteUrl: string;
	splits: SplitCollaborator[];
	scenes: StudioScene[];
	updatedAt: string;
}

export interface RenderReceipt {
	id: string;
	projectId: string;
	sceneId: string | null;
	kind: 'video-proof' | 'audio-proxy' | 'peaks-json';
	status: 'completed' | 'failed';
	outputPath: string;
	audioProxyPath: string | null;
	peaksPath: string | null;
	sha256: string;
	durationSeconds: number;
	encoder: string;
	colorMeta: string;
	elapsedSeconds: number;
	createdAt: string;
}

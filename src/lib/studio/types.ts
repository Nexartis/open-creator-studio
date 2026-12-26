// SPDX-License-Identifier: MIT
export type StudioSkinId = 'midnight-console' | 'analog-tape' | 'cobalt-broadcast';

export type BuiltInStationId = 'lab' | 'editor' | 'audio' | 'splits' | 'publish';
export type StationId = BuiltInStationId | (string & {});

export interface StationMeta {
	id: StationId;
	label: string;
	shortLabel: string;
	key: string;
	hint: string;
	source?: 'builtin' | 'plugin';
	pluginId?: string;
	componentKey?: string;
	badge?: string;
}

export const STATIONS: StationMeta[] = [
	{
		id: 'lab',
		label: 'Open Model Lab',
		shortLabel: 'Model Lab',
		key: 'Alt+1',
		hint: 'Local open-source AI models, still-to-motion, & take bin'
	},
	{
		id: 'editor',
		label: 'Timeline & Visuals',
		shortLabel: 'Timeline',
		key: 'Alt+2',
		hint: 'Beat-grid visualizer, multitrack timeline & BT.709 render'
	},
	{
		id: 'audio',
		label: 'Audio & Loudness',
		shortLabel: 'Audio',
		key: 'Alt+3',
		hint: 'EBU R128 loudness, AAC proxy & peaks.json waveform'
	},
	{
		id: 'splits',
		label: 'Splits & Rights',
		shortLabel: 'Splits',
		key: 'Alt+4',
		hint: 'Exact 10,000-bps Hamilton split-sheet allocator'
	},
	{
		id: 'publish',
		label: 'OCME & Cubi Cloud',
		shortLabel: 'OCME Cloud',
		key: 'Alt+5',
		hint: 'Native OCME upload, CubiCube MCP & cloud collection manager'
	}
];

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

export type OcmeSplitRole = 'primary' | 'collaborator' | 'featured';

export interface SplitCollaborator {
	id: string;
	label: string;
	email?: string;
	role: string;
	ocmeRole?: OcmeSplitRole;
	did?: string;
	registered?: boolean;
	weight: number;
}

export type ProjectCategory =
	| 'music-video'
	| 'dj-set'
	| 'short-film'
	| 'action-sports'
	| 'audio-release'
	| 'channel-promo';

import {
	CANONICAL_MASTERING_PROFILES,
	type LoudnessProfile,
	type MasteringProfileId
} from '@open-creator-studio/media-engine/loudness';
import type { TimelineCaptionCue, TimelineChapter } from '@open-creator-studio/media-timeline';

export type { MasteringProfileId, TimelineCaptionCue, TimelineChapter };
export type MasteringProfilePreset = LoudnessProfile;
export const MASTERING_PROFILES: readonly MasteringProfilePreset[] = CANONICAL_MASTERING_PROFILES;

export interface UsbExportTrackBinding {
	id: string;
	title: string;
	sourcePath: string;
	sha256: string;
	byteLength: number;
}

export interface UsbExportPlanRecord {
	id: string;
	planSha256: string;
	projectId: string;
	volumeId: string;
	volumeName: string;
	mountPath: string;
	expectedPdbSha256: string | null;
	tracks: UsbExportTrackBinding[];
	status: 'planned' | 'applying' | 'applied' | 'rolled_back';
	error?: string;
	rollbackManifest?: Record<string, unknown>;
	createdAt: string;
	updatedAt: string;
}

export interface StudioScene {
	id: string;
	index: number;
	title: string;
	category: ProjectCategory;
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

export type LocalAssetKind = 'video' | 'image' | 'audio' | 'voice';

export interface LocalAssetRecord {
	id: string;
	projectId: string;
	sceneId: string | null;
	engine: string;
	kind: LocalAssetKind;
	prompt: string;
	outputPath: string;
	sha256: string;
	durationSeconds: number;
	elapsedSeconds: number;
	hearted: boolean;
	meta: Record<string, unknown>;
	createdAt: string;
}

export type VideoFxPreset = 'clean' | 'beat-zoom' | 'neon-grade' | 'glitch-rgb';
export type VideoTransition = 'cut' | 'fade' | 'flash' | 'xfade' | 'dissolve';
export type CaptionStyle = 'none' | 'impact' | 'hud' | 'lyric';

export interface TimelineVideoClip {
	id: string;
	label: string;
	sourcePath: string;
	kind: 'video' | 'image';
	startSeconds: number;
	durationSeconds: number;
	trimStartSeconds?: number;
	speed?: number;
	fx?: VideoFxPreset;
	transitionIn: VideoTransition;
	caption: string;
	subcaption?: string;
	captionStyle?: CaptionStyle;
}

export interface TimelineAudioClip {
	id: string;
	bus: 'music' | 'voice' | 'sfx';
	label: string;
	sourcePath: string;
	startSeconds: number;
	durationSeconds: number;
	trimStartSeconds?: number;
	gainDb: number;
	fadeInSeconds?: number;
	fadeOutSeconds?: number;
	muted: boolean;
}

export interface StudioTimeline {
	id: string;
	projectId: string;
	revision?: number;
	bpm: number;
	fps: number;
	width: number;
	height: number;
	targetLufs: number;
	shaderPreset?: string | null;
	videoClips: TimelineVideoClip[];
	audioClips: TimelineAudioClip[];
	chapters?: TimelineChapter[];
	captionCues?: TimelineCaptionCue[];
	lastMasterPath: string | null;
	updatedAt: string;
}

export type SourceCheck = 'local' | 'matched' | 'changed' | 'unavailable' | 'conflict' | 'generated';

/** Local editorial review only. These rows confer no license or publishing authority. */
export interface RenderCue {
	lane: 'video' | 'image' | 'music' | 'voice' | 'sfx' | 'generated';
	index: number;
	startMs: number;
	endMs: number;
	sourceStartMs: number | null;
	sourceEndMs: number | null;
	record: 'none' | 'single' | 'multiple' | 'generated';
	sourceCheck: SourceCheck;
	rangeConflict: boolean;
}

export interface RenderCueSheet {
	projectId: string;
	inputRevision: number;
	sha256: string;
	plannedMs: number;
	videoMs: number | null;
	audioMs: number | null;
	// Available only in the local render response. No file paths or permission data.
	measurement?: import('./sponsor-measurement').SponsorMeasurement;
	cues: RenderCue[];
}

export interface RenderReceipt {
	id: string;
	projectId: string;
	sceneId: string | null;
	kind: 'video-proof' | 'timeline-master' | 'audio-proxy' | 'peaks-json';
	status: 'completed' | 'failed';
	outputPath: string;
	audioProxyPath: string | null;
	peaksPath: string | null;
	sha256: string;
	durationSeconds: number;
	encoder: string;
	colorMeta: string;
	elapsedSeconds: number;
	vttPath?: string | null;
	srtPath?: string | null;
	chaptersPath?: string | null;
	c2paClaimSha256?: string | null;
	c2paClaimPath?: string | null;
	assemblyPlanSha256?: string | null;
	createdAt: string;
}

export interface OpenToolCapability {
	serviceState?: string | null;
	id: string;
	name: string;
	category: 'video' | 'image' | 'audio' | 'voice' | 'llm' | 'enhance';
	license: string;
	ready: boolean;
	binaryReady: boolean;
	modelsReady: boolean;
	backend: string;
	notes: string;
	installHint: string;
}

export interface CuratedModelSummary {
	id: string;
	name: string;
	modality: string;
	runtime: string;
	license: string;
	vramFootprintGb: number;
	gpuExclusive: boolean;
	capabilities: string[];
	notes: string;
	ready: boolean;
	binaryReady: boolean;
	modelsReady: boolean;
	mcpTool?: string;
	apiAction?: string;
	installHint?: string;
	parameterHints?: Record<string, string>;
}

export interface DeclarativeEngineSummary {
	manifest: {
		id: string;
		displayName: string;
		description?: string;
		category: string;
		capabilities: string[];
		transport: { type: string };
		parameters: Array<{ id: string; label?: string; kind: string; defaultValue?: unknown }>;
	};
	sourcePath: string;
	ready: boolean;
	resolvedProgram: string | null;
	missingModels: string[];
}

export interface ModelRegistryReportDto {
	toolboxRoots: string[];
	modelsRoots: string[];
	engineManifestDirs: string[];
	lowVramHost: boolean;
	totalCurated: number;
	readyCurated: number;
	curated: CuratedModelSummary[];
	declarativeEngines: DeclarativeEngineSummary[];
}

export interface OpenToolboxStatus {
	toolboxRoot: string;
	modelsRoot: string;
	readyCount: number;
	totalCount: number;
	capabilities: OpenToolCapability[];
	modelRegistry?: ModelRegistryReportDto;
	checkedAt: string;
}

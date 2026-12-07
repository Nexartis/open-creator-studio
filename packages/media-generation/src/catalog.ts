// SPDX-License-Identifier: MIT
// Unified Clip Generation model catalog (absorbed from ClipSmith).
// One row per selectable model with an explicit capability matrix so UI and MCP
// only offer controls the model understands.

export type ClipProviderId = 'fal' | 'comfy' | 'seedance' | 'kling' | 'runway' | 'other';
export type ModelStatus = 'live' | 'planned';

export interface Capability {
	t2v: boolean;
	i2v: boolean;
	firstLast: boolean;
	refs: boolean;
	refVideos: boolean;
	audioOut: boolean;
	audioIn: boolean;
	extend: boolean;
	retake: boolean;
	realtime: boolean;
}

export interface ClipModel {
	id: string;
	label: string;
	provider: ClipProviderId;
	providerModelId?: string;
	status: ModelStatus;
	caps: Capability;
	durations: number[];
	resolutions: string[];
	aspects: string[];
	notes?: string;
	docsUrl: string;
}

const C = (p: Partial<Capability>): Capability => ({
	t2v: false,
	i2v: false,
	firstLast: false,
	refs: false,
	refVideos: false,
	audioOut: false,
	audioIn: false,
	extend: false,
	retake: false,
	realtime: false,
	...p
});

const R = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);

const LIVE: ClipModel[] = [
	{
		id: 'kling-3-pro',
		label: 'Kling 3 Pro',
		provider: 'fal',
		providerModelId: 'fal-ai/kling-video/v3/pro/image-to-video',
		status: 'live',
		caps: C({ t2v: true, i2v: true, firstLast: true, refs: true, audioOut: true }),
		durations: R(3, 15),
		resolutions: ['720p', '1080p'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: 'Strong motion; native audio on 3.0. Start/end frame supported.',
		docsUrl: 'https://fal.ai/models/fal-ai/kling-video/v3/pro/image-to-video/api'
	},
	{
		id: 'veo-3-1-fast',
		label: 'Veo 3.1 Fast',
		provider: 'fal',
		providerModelId: 'fal-ai/veo3.1/fast/image-to-video',
		status: 'live',
		caps: C({ t2v: true, i2v: true, firstLast: true, refs: true, audioOut: true, extend: true }),
		durations: [4, 6, 8],
		resolutions: ['720p'],
		aspects: ['16:9', '9:16'],
		notes: 'Native dialogue/SFX/music. Reference images for scene/character.',
		docsUrl: 'https://fal.ai/models/fal-ai/veo3.1/fast/image-to-video/api'
	},
	{
		id: 'wan-3',
		label: 'Wan 3',
		provider: 'fal',
		providerModelId: 'alibaba/wan-3.0/image-to-video',
		status: 'live',
		caps: C({
			t2v: true,
			i2v: true,
			firstLast: true,
			refs: true,
			refVideos: true,
			audioOut: true,
			audioIn: true
		}),
		durations: R(2, 30),
		resolutions: ['480p', '720p', '1080p'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: 'Character/prop lock: many image + video + audio refs. Best identity keeper.',
		docsUrl: 'https://fal.ai/models/alibaba/wan-3.0/image-to-video/api'
	},
	{
		id: 'ltx-2-3-pro',
		label: 'LTX 2.3 Pro',
		provider: 'fal',
		providerModelId: 'fal-ai/ltx-2.3/image-to-video',
		status: 'live',
		caps: C({ t2v: true, i2v: true, firstLast: true, audioOut: true, extend: true }),
		durations: [6, 8, 10],
		resolutions: ['1080p', '1440p', '2160p'],
		aspects: ['16:9', '9:16'],
		notes: 'Native audio, start/end frame, camera motion.',
		docsUrl: 'https://fal.ai/models/fal-ai/ltx-2.3/image-to-video/api'
	}
];

const PLANNED: ClipModel[] = [
	{
		id: 'ltx-2-5-pro',
		label: 'LTX 2.5 Pro',
		provider: 'fal',
		status: 'planned',
		caps: C({
			t2v: true,
			i2v: true,
			firstLast: true,
			refs: true,
			audioOut: true,
			audioIn: true,
			extend: true,
			retake: true
		}),
		durations: R(2, 20),
		resolutions: ['1080p', '1440p', '2160p', '4K'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: 'Primary target: native audio, start/end, audio-to-video, Retake, multi-keyframe, 3D camera.',
		docsUrl: 'https://docs.ltx.video'
	},
	{
		id: 'ltx-2-5-fast',
		label: 'LTX 2.5 Fast',
		provider: 'fal',
		status: 'planned',
		caps: C({ t2v: true, i2v: true, firstLast: true, audioOut: true }),
		resolutions: ['720p', '1080p', '4K'],
		durations: R(2, 20),
		aspects: ['16:9', '9:16'],
		notes: 'Speed-optimized iteration tier (near real-time).',
		docsUrl: 'https://docs.ltx.video'
	},
	{
		id: 'seedance-2-5',
		label: 'Seedance 2.5',
		provider: 'seedance',
		status: 'planned',
		caps: C({
			t2v: true,
			i2v: true,
			firstLast: true,
			refs: true,
			refVideos: true,
			audioOut: true,
			audioIn: true
		}),
		durations: R(2, 30),
		resolutions: ['720p', '1080p'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: 'Long shots (30s), tagged image/video/audio refs, region edit, frame animation.',
		docsUrl: 'https://seed.bytedance.com'
	},
	{
		id: 'wan-3-prime',
		label: 'Wan 3.0 Prime',
		provider: 'fal',
		status: 'planned',
		caps: C({
			t2v: true,
			i2v: true,
			firstLast: true,
			refs: true,
			refVideos: true,
			audioOut: true,
			audioIn: true
		}),
		durations: R(2, 30),
		resolutions: ['480p', '720p', '1080p'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: '10 image + 5 video + 5 audio refs; multi-shot.',
		docsUrl: 'https://wan.video'
	},
	{
		id: 'minimax-h3-max',
		label: 'MiniMax H3 Max',
		provider: 'fal',
		status: 'planned',
		caps: C({
			t2v: true,
			i2v: true,
			firstLast: true,
			refs: true,
			refVideos: true,
			audioOut: true,
			audioIn: true
		}),
		durations: R(2, 15),
		resolutions: ['480p', '768p', '1080p'],
		aspects: ['16:9', '9:16'],
		notes: '2K upscale path; tagged image/video/audio refs.',
		docsUrl: 'https://www.minimax.io'
	},
	{
		id: 'kling-4',
		label: 'Kling 4',
		provider: 'kling',
		status: 'planned',
		caps: C({ t2v: true, i2v: true, firstLast: true, refs: true, audioOut: true }),
		durations: R(3, 15),
		resolutions: ['720p', '1080p', '4K'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: 'Camera/crowd continuity comparator.',
		docsUrl: 'https://kling.ai'
	},
	{
		id: 'flux-3-video',
		label: 'FLUX 3 Video',
		provider: 'fal',
		status: 'planned',
		caps: C({ t2v: true, i2v: true, firstLast: true, refs: true, audioOut: true }),
		durations: R(2, 20),
		resolutions: ['720p', '1080p'],
		aspects: ['16:9', '9:16'],
		notes: 'Multilingual speech + multi-scene across cuts.',
		docsUrl: 'https://bfl.ai'
	},
	{
		id: 'luma-ray3-14',
		label: 'Luma Ray3.14',
		provider: 'other',
		status: 'planned',
		caps: C({ t2v: true, i2v: true, firstLast: true, refs: true, retake: true }),
		durations: R(2, 10),
		resolutions: ['1080p', '4K'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: 'Character Reference + Modify (start/end) + HDR/EXR + Draft Mode.',
		docsUrl: 'https://lumalabs.ai/ray3'
	},
	{
		id: 'runway-gen-4-5',
		label: 'Runway Gen-4.5',
		provider: 'runway',
		status: 'planned',
		caps: C({ t2v: true, i2v: true, firstLast: true, refs: true }),
		durations: R(2, 10),
		resolutions: ['720p'],
		aspects: ['16:9', '9:16', '1:1'],
		notes: 'Frontier fidelity; character refs.',
		docsUrl: 'https://docs.dev.runwayml.com/api/'
	},
	{
		id: 'vidu-s1',
		label: 'Vidu S1 (real-time)',
		provider: 'other',
		status: 'planned',
		caps: C({ i2v: true, realtime: true, refs: true }),
		durations: [0],
		resolutions: ['540p'],
		aspects: ['16:9', '9:16'],
		notes: 'Real-time interactive, voice control, infinite length (streaming).',
		docsUrl: 'https://vidu.com/vidu-stream'
	}
];

export const CLIP_MODELS: ReadonlyArray<ClipModel> = [...LIVE, ...PLANNED];

export function getClipModel(id: string): ClipModel | undefined {
	return CLIP_MODELS.find((m) => m.id === id);
}

export function listLiveClipModels(): ReadonlyArray<ClipModel> {
	return CLIP_MODELS.filter((m) => m.status === 'live');
}

export function modelsSupportingCapability(cap: keyof Capability): ReadonlyArray<ClipModel> {
	return CLIP_MODELS.filter((m) => m.caps[cap]);
}

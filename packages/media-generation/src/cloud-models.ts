// SPDX-License-Identifier: MIT
import { CLIP_MODELS } from './catalog.ts';
import { USD_PER_SECOND } from './router.ts';

// Keep old identifiers for history, but refuse quotes against unavailable endpoints.
const unavailable = new Set([
	'fal-sora-2',
	'fal-sora-2-pro',
	'fal-seedance-15-pro',
	'fal-luma-ray2',
	'fal-luma-ray2-flash',
	'fal-wan-pro',
	'fal-pixverse-v35-fast'
]);
interface ExtendedFalPreset {
	id: string;
	endpoint: string;
	label: string;
	notes: string;
	durations: number[];
	resolutions: string[];
	audioOut: boolean;
	usdPerSecondHint: number;
}

const EXTENDED_FAL_I2V_PRESETS: ExtendedFalPreset[] = [
	{
		id: 'fal-kling-o3-std',
		endpoint: 'fal-ai/kling-video/o3/standard/image-to-video',
		label: 'Kling O3 Standard',
		notes: 'Fast, smooth Kling O3 image-to-video via fal.ai.',
		durations: [5, 10],
		resolutions: ['default'],
		audioOut: true,
		usdPerSecondHint: 0.14
	},
	{
		id: 'fal-kling-26-pro',
		endpoint: 'fal-ai/kling-video/v2.6/pro/image-to-video',
		label: 'Kling 2.6 Pro',
		notes: 'High-fidelity Kling 2.6 Pro with native audio support.',
		durations: [5, 10],
		resolutions: ['default'],
		audioOut: true,
		usdPerSecondHint: 0.14
	},
	{
		id: 'fal-kling-25-turbo',
		endpoint: 'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
		label: 'Kling 2.5 Turbo Pro',
		notes: 'Rapid cinema motion generation at lower cost.',
		durations: [5, 10],
		resolutions: ['default'],
		audioOut: false,
		usdPerSecondHint: 0.07
	},
	{
		id: 'fal-kling-21-master',
		endpoint: 'fal-ai/kling-video/v2.1/master/image-to-video',
		label: 'Kling 2.1 Master',
		notes: 'Cinematic physics and fluid camera motion.',
		durations: [5, 10],
		resolutions: ['default'],
		audioOut: false,
		usdPerSecondHint: 0.28
	},
	{
		id: 'fal-kling-16-pro',
		endpoint: 'fal-ai/kling-video/v1.6/pro/image-to-video',
		label: 'Kling 1.6 Pro',
		notes: 'Classic reliable Kling 1.6 Pro image-to-video.',
		durations: [5, 10],
		resolutions: ['default'],
		audioOut: false,
		usdPerSecondHint: 0.098
	},
	{
		id: 'fal-sora-2',
		endpoint: 'fal-ai/sora-2/image-to-video',
		label: 'Sora 2',
		notes: 'OpenAI Sora 2 image-to-video via fal.ai.',
		durations: [4, 8, 12],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.1
	},
	{
		id: 'fal-sora-2-pro',
		endpoint: 'fal-ai/sora-2/image-to-video/pro',
		label: 'Sora 2 Pro',
		notes: 'OpenAI Sora 2 Pro flagship image-to-video.',
		durations: [4, 8, 12],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.3
	},
	{
		id: 'fal-seedance-15-pro',
		endpoint: 'fal-ai/bytedance/seedance/v1.5/pro/image-to-video',
		label: 'Seedance 1.5 Pro',
		notes: 'ByteDance Seedance 1.5 Pro — expressive character & music motion.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.12
	},
	{
		id: 'fal-seedance-1-pro',
		endpoint: 'fal-ai/bytedance/seedance/v1/pro/image-to-video',
		label: 'Seedance 1.0 Pro',
		notes: 'ByteDance Seedance 1.0 Pro image-to-video.',
		durations: [5, 10],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.12
	},
	{
		id: 'fal-hailuo-23',
		endpoint: 'fal-ai/minimax/hailuo-2.3/standard/image-to-video',
		label: 'MiniMax Hailuo 2.3',
		notes: 'Latest MiniMax Hailuo 2.3 cinematic image-to-video.',
		durations: [6, 10],
		resolutions: ['default'],
		audioOut: false,
		usdPerSecondHint: 0.05
	},
	{
		id: 'fal-hailuo-02',
		endpoint: 'fal-ai/minimax/hailuo-02/standard/image-to-video',
		label: 'MiniMax Hailuo 02',
		notes: 'Smooth camera dynamics and character fidelity.',
		durations: [6, 10],
		resolutions: ['768P'],
		audioOut: false,
		usdPerSecondHint: 0.045
	},
	{
		id: 'fal-minimax-live',
		endpoint: 'fal-ai/minimax/video-01-live/image-to-video',
		label: 'MiniMax Video-01 Live',
		notes: 'Stylized animation & illustration-friendly motion.',
		durations: [6],
		resolutions: ['default'],
		audioOut: false,
		usdPerSecondHint: 0.08
	},
	{
		id: 'fal-luma-ray2',
		endpoint: 'fal-ai/luma-dream-machine/ray-2/image-to-video',
		label: 'Luma Ray 2',
		notes: 'Luma Dream Machine Ray 2 realistic lighting & motion.',
		durations: [5, 9],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.1
	},
	{
		id: 'fal-luma-ray2-flash',
		endpoint: 'fal-ai/luma-dream-machine/ray-2-flash/image-to-video',
		label: 'Luma Ray 2 Flash',
		notes: 'Fast, budget-friendly Luma Ray 2 Flash.',
		durations: [5, 9],
		resolutions: ['720p', '1080p'],
		audioOut: false,
		usdPerSecondHint: 0.04
	},
	{
		id: 'fal-wan-22-a14b',
		endpoint: 'fal-ai/wan/v2.2-a14b/image-to-video',
		label: 'Wan 2.2 A14B',
		notes: 'Open-weights Wan 2.2 MoE image-to-video on fal.ai.',
		durations: [5],
		resolutions: ['480p', '720p'],
		audioOut: false,
		usdPerSecondHint: 0.05
	},
	{
		id: 'fal-wan-25-preview',
		endpoint: 'fal-ai/wan-25-preview/image-to-video',
		label: 'Wan 2.5 Preview',
		notes: 'Wan 2.5 image-to-video with native audio.',
		durations: [5, 10],
		resolutions: ['480p', '720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.08
	},
	{
		id: 'fal-wan-pro',
		endpoint: 'fal-ai/wan-pro/image-to-video',
		label: 'Wan Pro (1080p)',
		notes: 'High-resolution 1080p Wan Pro image-to-video.',
		durations: [6],
		resolutions: ['1080p'],
		audioOut: false,
		usdPerSecondHint: 0.13
	},
	{
		id: 'fal-pixverse-v6',
		endpoint: 'fal-ai/pixverse/v6/image-to-video',
		label: 'PixVerse v6',
		notes: 'PixVerse v6 dynamic camera & stylized motion.',
		durations: [5, 8],
		resolutions: ['720p', '1080p'],
		audioOut: true,
		usdPerSecondHint: 0.08
	},
	{
		id: 'fal-pixverse-v35-fast',
		endpoint: 'fal-ai/pixverse/v3.5-fast/image-to-video',
		label: 'PixVerse v3.5 Fast',
		notes: 'Fast PixVerse image-to-video for rapid iteration.',
		durations: [5, 8],
		resolutions: ['540p', '720p'],
		audioOut: false,
		usdPerSecondHint: 0.04
	},
	{
		id: 'fal-ovi-i2v',
		endpoint: 'fal-ai/ovi/image-to-video',
		label: 'Ovi Image-to-Video',
		notes: 'Synchronized audio + video generation from a still frame.',
		durations: [5],
		resolutions: ['default'],
		audioOut: true,
		usdPerSecondHint: 0.06
	}
];

export interface CloudOperation extends ExtendedFalPreset {
	provider: 'fal' | 'vivix';
	operation: 'image-to-video' | 'text-to-video';
	aspects: string[];
	blocked?: string;
	ratesByResolution?: Record<string, number>;
}

const falModels: CloudOperation[] = CLIP_MODELS.filter(
	(m) =>
		m.provider === 'fal' && m.status === 'live' && m.providerModelId && Object.hasOwn(USD_PER_SECOND, m.id)
).map((m) => ({
	id: m.id,
	provider: 'fal',
	operation: 'image-to-video',
	endpoint: m.providerModelId!,
	label: m.label,
	notes: m.notes ?? '',
	aspects: m.id === 'kling-3-pro' ? ['source'] : m.aspects,
	durations: m.durations,
	resolutions: m.id === 'kling-3-pro' ? ['default'] : m.resolutions,
	audioOut: m.caps.audioOut,
	usdPerSecondHint: USD_PER_SECOND[m.id]
}));

export const cloudOperations: readonly CloudOperation[] = [
	...falModels,
	...EXTENDED_FAL_I2V_PRESETS.map(
		(p): CloudOperation => ({
			...p,
			provider: 'fal',
			operation: 'image-to-video',
			aspects:
				p.id === 'fal-seedance-1-pro'
					? ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
					: ['fal-kling-16-pro', 'fal-wan-22-a14b'].includes(p.id)
						? ['16:9', '9:16', '1:1']
						: ['source'],
			...(unavailable.has(p.id) ? { blocked: 'This fal endpoint is unavailable. Choose another model.' } : {})
		})
	),
	{
		id: 'fal-custom',
		provider: 'fal',
		operation: 'image-to-video',
		label: 'Custom fal endpoint',
		notes: '',
		endpoint: '',
		aspects: [],
		durations: [],
		resolutions: [],
		audioOut: false,
		usdPerSecondHint: 0,
		blocked: 'Requires a reviewed input mapping and price.'
	},
	{
		id: 'vivix/w1.2/text-to-video',
		provider: 'vivix',
		operation: 'text-to-video',
		label: 'Vivix W1.2',
		endpoint: 'vivix-w1.2',
		notes: 'Prompt only',
		durations: Array.from({ length: 11 }, (_, i) => 5 + i),
		aspects: ['16:9', '9:16', '1:1', '4:3', '3:4'],
		resolutions: ['720p', '1080p', '1440p'],
		audioOut: false,
		usdPerSecondHint: 0,
		blocked: 'Read-only access in Media providers. Generation is disabled.'
	}
];

// Transport paths and credentials are server-only.
export const cloudCatalog = cloudOperations.map(({ endpoint: _endpoint, ...m }) => ({
	...m,
	status: m.blocked ? 'planned' : 'live',
	usdPerSecondHint: m.blocked ? null : m.usdPerSecondHint
}));

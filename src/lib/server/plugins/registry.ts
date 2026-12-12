// SPDX-License-Identifier: MIT
// Unified Studio Plugin & Capability Registries.
// Seeds all 7 open extension registries (Engines, Shaders, Video FX, Mastering Profiles,
// Export Targets, Skins, Stations) and discovers user/community extensions in `<mediaRoot>`.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { z } from 'zod';
import { CANONICAL_MASTERING_PROFILES } from '@open-creator-studio/media-engine/loudness';
import {
	createStudioRegistries,
	discoverPluginManifests,
	type EnginePlugin,
	type ExportTargetPlugin,
	type MasteringProfilePlugin,
	type PluginDiscoveryReport,
	type ShaderPlugin,
	type SkinPlugin,
	type StationPlugin,
	type StudioRegistries,
	type VideoFxPlugin
} from '@open-creator-studio/plugin-sdk';
import { HOT_STUDIO_SKINS } from '$lib/skins/registry';
import { STATIONS } from '$lib/studio/types';
import { listAvailableShaders } from '$lib/server/shaders';
import { resolveMediaRoot } from '$lib/server/studio-store';

const CustomSkinJsonSchema = z.object({
	id: z.string().min(2).max(64).regex(/^[a-z0-9-]+$/),
	name: z.string().min(2).max(80),
	tagline: z.string().max(200).default('Custom studio skin'),
	accentHex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
	surfacePreview: z.tuple([
		z.string().regex(/^#[0-9a-fA-F]{6}$/),
		z.string().regex(/^#[0-9a-fA-F]{6}$/),
		z.string().regex(/^#[0-9a-fA-F]{6}$/)
	]),
	defaultShader: z.string().nullable().default(null),
	cssVars: z.record(z.string().regex(/^--[a-z0-9-]+$/), z.string().min(1).max(200))
});

const BUILTIN_VIDEO_FX: readonly VideoFxPlugin[] = [
	{
		id: 'clean',
		label: 'Clean Pass',
		description: 'Neutral color and framing pass with zero stylistic transform.',
		source: 'builtin',
		buildFilters: () => []
	},
	{
		id: 'neon-grade',
		label: 'Neon Grade',
		description: 'Elevated contrast and neon saturation boost for club & live sets.',
		source: 'builtin',
		buildFilters: () => ['eq=contrast=1.14:saturation=1.32:brightness=0.02']
	},
	{
		id: 'glitch-rgb',
		label: 'Glitch RGB Split',
		description: 'Chromatic RGB channel separation with crisp contrast.',
		source: 'builtin',
		buildFilters: () => ['rgbashift=rh=5:bh=-5:rv=1:bv=-1,eq=contrast=1.12']
	},
	{
		id: 'beat-zoom',
		label: 'Beat Zoom Pulse',
		description: 'Subtle BPM-locked horizontal sway & punch crop.',
		source: 'builtin',
		buildFilters: ({ width, height, bpm }) => {
			const beatPeriod = (60 / Math.max(60, Math.min(220, bpm))).toFixed(4);
			return [
				`scale=iw*1.06:ih*1.06,crop=${width}:${height}:x='(iw-ow)/2+4*sin(2*PI*t/${beatPeriod})':y='(ih-oh)/2'`
			];
		}
	},
	{
		id: 'stage3d',
		label: 'Stage 3D Depth',
		description: '3D stage depth tilt, gentle beat camera sway, and cinema vignette.',
		source: 'builtin',
		buildFilters: ({ width, height, bpm }) => {
			const beatPeriod = (60 / Math.max(60, Math.min(220, bpm))).toFixed(4);
			return [
				`scale=iw*1.08:ih*1.08,crop=${width}:${height}:x='(iw-ow)/2+6*sin(2*PI*t/${beatPeriod})':y='(ih-oh)/2+3*cos(PI*t/${beatPeriod})'`,
				'vignette=angle=PI/5,eq=contrast=1.08:saturation=1.12'
			];
		}
	},
	{
		id: 'cyber-strobe',
		label: 'Cyber Strobe Pulse',
		description: 'Beat-synced high-contrast cyan/magenta club strobe lift with sharp rhythmic punch.',
		source: 'builtin',
		buildFilters: ({ bpm }) => {
			const beatHz = (Math.max(60, Math.min(220, bpm)) / 60).toFixed(4);
			return [
				`eq=contrast=1.14:saturation=1.24:brightness='0.06*pow(max(0,sin(PI*t*${beatHz})),8)'`,
				'rgbashift=rh=3:bv=-3'
			];
		}
	}
];

const BUILTIN_EXPORT_TARGETS: readonly ExportTargetPlugin[] = [
	{
		id: 'bt709-master',
		label: 'BT.709 H.264 Local Master',
		description: 'Two-pass EBU R128 + BT.709 H.264 MP4 + AAC proxy + peaks.json bundle.',
		kind: 'file',
		source: 'builtin',
		supportsDryRun: false,
		supportsRollback: false
	},
	{
		id: 'rekordbox-usb',
		label: 'Pioneer Rekordbox USB Packager',
		description: 'Stages beat-gridded audio + rekordbox.xml with dry-run plan and full rollback.',
		kind: 'usb',
		source: 'builtin',
		supportsDryRun: true,
		supportsRollback: true
	},
	{
		id: 'ocme-cubi-cloud',
		label: 'OCME / CubiCube Cloud Publish',
		description: 'Publishes mastered media + exact 10,000-bps split sheet & lineage to Creator Cubi.',
		kind: 'cloud',
		source: 'builtin',
		supportsDryRun: false,
		supportsRollback: false
	},
	{
		id: 'otio-interchange',
		label: 'OpenTimelineIO (.otio) Interchange',
		description: 'Exports and imports OpenTimelineIO JSON timelines for DaVinci Resolve, Premiere, and NLEs.',
		kind: 'file',
		source: 'builtin',
		supportsDryRun: false,
		supportsRollback: false
	}
];

const BUILTIN_ENGINES: readonly EnginePlugin[] = [
	{
		id: 'ffmpeg-builtin',
		name: 'FFmpeg Hardware Renderer',
		category: 'video',
		license: 'LGPL / GPL',
		backend: 'VideoToolbox / VA-API / NVENC / libx264',
		notes: 'Zero-cost local multitrack video assembly, 2-pass EBU R128 mastering, and waveform peaks.',
		installHint: 'brew install ffmpeg / pacman -S ffmpeg / winget install Gyan.FFmpeg',
		source: 'builtin'
	},
	{
		id: 'sd-cpp',
		name: 'stable-diffusion.cpp',
		category: 'image',
		license: 'MIT',
		backend: 'Metal / Vulkan / CPU',
		notes: 'Local GGUF diffusion keyframe generator.',
		installHint: 'Install sd-cli into OPEN_CREATOR_TOOLBOX_ROOT or PATH.',
		source: 'builtin'
	},
	{
		id: 'acestep',
		name: 'ACE-Step 1.5 Local Music',
		category: 'audio',
		license: 'Apache-2.0',
		backend: 'Local HTTP / PyTorch / MPS / CUDA',
		notes: 'Local full-song neural audio generation.',
		installHint: 'Run local ACE-Step server on loopback.',
		source: 'builtin'
	},
	{
		id: 'acemusic-flash',
		name: 'ACE-Music V1 Flash',
		category: 'audio',
		license: 'Apache-2.0 / ACE Music Community',
		backend: 'Loopback HTTP (127.0.0.1:23765) / acemusic CLI',
		notes: 'Local looped Qwen3.5 2B + 2B DiT 48 kHz full-song generation with optional ABC score.',
		installHint: 'Run `acemusic service start` or install `acemusic` CLI and weights.',
		source: 'builtin'
	},
	{
		id: 'kokoro-tts',
		name: 'Kokoro 82M Voice TTS',
		category: 'voice',
		license: 'Apache-2.0',
		backend: 'ONNX / Python',
		notes: 'Local zero-cost voice cue and narrator synthesis.',
		installHint: 'Install kokoro-onnx into local Python environment.',
		source: 'builtin'
	},
	{
		id: 'ollama',
		name: 'Ollama Local LLM',
		category: 'llm',
		license: 'MIT',
		backend: 'Loopback HTTP (127.0.0.1:11434)',
		notes: 'Local prompt refinement and Agent OS BYOK inference.',
		installHint: 'https://ollama.com',
		source: 'builtin'
	}
];

function createSeededRegistries(): StudioRegistries {
	const registries = createStudioRegistries();

	for (const engine of BUILTIN_ENGINES) {
		registries.engines.register(engine);
	}
	for (const shader of listAvailableShaders()) {
		registries.shaders.register({
			id: shader.id,
			label: shader.label,
			fileName: shader.fileName,
			filePath: shader.path,
			description: shader.description,
			source: 'builtin',
			available: shader.available
		});
	}
	for (const fx of BUILTIN_VIDEO_FX) {
		registries.videoFx.register(fx);
	}
	for (const profile of CANONICAL_MASTERING_PROFILES) {
		const entry: MasteringProfilePlugin = {
			id: profile.id,
			label: profile.label,
			shortLabel: profile.shortLabel,
			targetLufs: profile.targetLufs,
			toleranceLu: profile.toleranceLu,
			maxTruePeakDbtp: profile.maxTruePeakDbtp,
			targetLraLu: profile.targetLraLu,
			hint: profile.hint,
			aliases: profile.aliases ? [...profile.aliases] : undefined,
			source: 'builtin'
		};
		registries.masteringProfiles.register(entry);
	}
	for (const target of BUILTIN_EXPORT_TARGETS) {
		registries.exportTargets.register(target);
	}
	for (const skin of HOT_STUDIO_SKINS) {
		const entry: SkinPlugin = {
			...skin,
			source: 'builtin'
		};
		registries.skins.register(entry);
	}
	STATIONS.forEach((st, idx) => {
		const entry: StationPlugin = {
			...st,
			order: idx,
			source: 'builtin'
		};
		registries.stations.register(entry);
	});

	return registries;
}

export const studioRegistries: StudioRegistries = createSeededRegistries();

export function discoverCustomSkins(mediaRoot = resolveMediaRoot()): {
	skins: SkinPlugin[];
	errors: Array<{ fileName: string; error: string }>;
} {
	const skinsDir = join(mediaRoot, 'skins');
	const skins: SkinPlugin[] = [];
	const errors: Array<{ fileName: string; error: string }> = [];
	if (!existsSync(skinsDir)) return { skins, errors };

	const rootReal = realpathSync(skinsDir);
	for (const entry of readdirSync(rootReal, { withFileTypes: true })) {
		if (!entry.name.toLowerCase().endsWith('.json')) continue;
		const full = join(rootReal, entry.name);
		try {
			const lstat = lstatSync(full);
			if (lstat.isSymbolicLink()) {
				const real = realpathSync(full);
				if (!real.startsWith(rootReal + sep)) {
					errors.push({ fileName: entry.name, error: 'symlink_escapes_skins_root' });
					continue;
				}
			}
			const raw = readFileSync(full, 'utf8');
			if (raw.length > 128 * 1024) {
				errors.push({ fileName: entry.name, error: 'skin_exceeds_128kb' });
				continue;
			}
			const parsed = CustomSkinJsonSchema.safeParse(JSON.parse(raw));
			if (!parsed.success) {
				errors.push({
					fileName: entry.name,
					error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
				});
				continue;
			}
			skins.push({
				...parsed.data,
				source: 'custom'
			});
		} catch (err) {
			errors.push({
				fileName: entry.name,
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	return { skins, errors };
}

export function listAllSkins(mediaRoot = resolveMediaRoot()): {
	skins: SkinPlugin[];
	errors: Array<{ fileName: string; error: string }>;
} {
	const merged = new Map<string, SkinPlugin>();
	for (const skin of studioRegistries.skins.list()) {
		merged.set(skin.id, skin);
	}
	const custom = discoverCustomSkins(mediaRoot);
	for (const skin of custom.skins) {
		merged.set(skin.id, skin);
	}
	return { skins: Array.from(merged.values()), errors: custom.errors };
}

export function discoverInstalledPlugins(mediaRoot = resolveMediaRoot()): PluginDiscoveryReport {
	return discoverPluginManifests(join(mediaRoot, 'plugins'));
}

export function listUnifiedShaders(
	customShaders: Array<{
		id: string;
		name: string;
		fileName: string;
		filePath: string;
		author?: string;
		description?: string;
	}> = []
): ShaderPlugin[] {
	const merged = new Map<string, ShaderPlugin>();
	for (const s of studioRegistries.shaders.list()) {
		merged.set(s.id, s);
	}
	for (const c of customShaders) {
		merged.set(c.id, {
			id: c.id,
			label: c.name,
			fileName: c.fileName,
			filePath: c.filePath,
			description: c.description || 'User custom GLSL shader',
			author: c.author,
			source: 'custom',
			available: true
		});
	}
	return Array.from(merged.values());
}

export function getStudioExtensionSummary(mediaRoot = resolveMediaRoot()) {
	const pluginReport = discoverInstalledPlugins(mediaRoot);
	const skinReport = listAllSkins(mediaRoot);
	return {
		apiVersion: '1.0',
		pluginsDir: pluginReport.pluginsDir,
		plugins: pluginReport.plugins.map((p) => ({
			...p.manifest,
			enabled: p.enabled
		})),
		pluginErrors: pluginReport.errors,
		registries: {
			engines: studioRegistries.engines.list().map(({ probe: _p, ...rest }) => rest),
			shaders: studioRegistries.shaders.list(),
			videoFx: studioRegistries.videoFx.list().map(({ buildFilters: _b, ...rest }) => rest),
			masteringProfiles: studioRegistries.masteringProfiles.list(),
			exportTargets: studioRegistries.exportTargets.list(),
			skins: skinReport.skins,
			stations: studioRegistries.stations.list().sort((a, b) => a.order - b.order),
			skills: studioRegistries.skills.list()
		},
		skinErrors: skinReport.errors
	};
}

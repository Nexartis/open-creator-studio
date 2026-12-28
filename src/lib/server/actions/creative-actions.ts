// SPDX-License-Identifier: MIT
// Creative, Media Generation, Timeline, Mastering, USB, Shaders & OCME Cloud Studio Actions.
// Shared single source of truth mounted by both Streamable HTTP `/api/mcp` and Stdio `mcp/server.ts`.

import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { assertPathWithinMediaRoots, resolveMediaRoots } from '@open-creator-studio/desktop-shell';
import { catalog } from '$lib/server/cloud-sandbox';
import { allocateHamiltonBasisPoints, TOTAL_BASIS_POINTS } from '@open-creator-studio/platform-ports';
import { z } from 'zod';
import { preflight, preflightInput } from '../cubi-toolchain';
import { generateSystemSpeech, systemSpeechSchema } from '$lib/server/system-speech';
import { generateAceMusicSong, probeAceMusic } from '$lib/server/acemusic-client';
import { getAethrStatus, quoteAethrCreation } from '$lib/server/aethr-client';
import {
	generateDiaDialogue,
	generateQwenTtsVoice,
	generateTangoFluxFoley,
	rankAudioTakesClap,
	separateAudioStems,
	upscaleAudioFlashSr
} from '$lib/server/audio-ai-suite';
import { draftSchema, submitCloudClip } from '$lib/server/cloud-clip-service';
import { getDirectorCutJob, renderDirectorCut, startDirectorCutJob } from '$lib/server/compositor-service';
import { studioJobRunner } from '$lib/server/job-runner';
import { runStudioOwnedMediaUpload } from '$lib/server/owned-media-upload';
import {
	bindReleaseToCubiCollection,
	bulkPortLocalFilesToOcme,
	callCubiMcpTool,
	fetchCubiCloudSnapshot,
	OCME_ATTRIBUTION_DETECTION_METHODS,
	OCME_DERIVATION_TYPES,
	probeCreatorCubiSite,
	proposeShowrunnerPublish,
	publishContentToOcmeShowrunnerTarget,
	resendOcmeCollabInvites,
	resolveCubiBearerToken,
	resolveTrustedCubiSiteOrigin,
	scanLocalFolderForBulkPort,
	searchOcmeCreators,
	setOcmeRemixLicense,
	syncCubiManifest,
	uploadAndPublishToOcme,
	validateOcmeDid
} from '$lib/server/creator-cubi-client';
import { checkCreatorConnect, creatorConnectCheckSchema } from '$lib/server/creator-connect-check';
import {
	creatorHomepageSchema,
	checkOwnedCreatorFork,
	creatorForkSchema,
	pairOwnedCreatorFork,
	pairCreatorSchema,
	pairOwnedCreatorSite,
	pairOwnedSite,
	pairOwnedSiteSchema,
	reservedSubdomainSchema,
	verifyCreatorHomepage,
	verifyReservedSubdomain
} from '$lib/server/creator-homepage';
import {
	cubiCodePreviewStatus,
	cubiCodePreviewTicket,
	cubiCodePromotePreview,
	cubiCodePull,
	cubiCodePushPreview,
	cubiCodeRollback,
	cubiCodeStatus,
	cubiCodeValidate
} from '$lib/server/cubicube-workspace-client';
import { listDirectorPresets } from '$lib/server/director-presets';
import { runLayerReview } from '$lib/server/layer-review-service';
import { verifyMasterPack } from '$lib/server/master-pack-qc';
import { auditAndGcMediaRoot } from '$lib/server/media-gc';
import { aceMusicRuntime, getStudioModelRegistryReport } from '$lib/server/model-registry';
import { ocmeReleaseVerificationSchema, verifyOcmeRelease } from '$lib/server/ocme-release-verification';
import {
	importOcmeRemixAsset,
	type OcmeRemixCatalogItem,
	type OcmeRemixPurpose,
	searchOcmeRemixCatalog
} from '$lib/server/ocme-remix-catalog';
import {
	animateStillToMotion,
	enhanceVideoVulkan,
	generateAceStepSong,
	generateLocalVoice,
	generateOpenAudioLoop,
	generateOpenImage,
	generateOpenVideo,
	probeOpenToolbox,
	scanProjectMediaAssets
} from '$lib/server/open-toolbox';
import { originAttributionSchema } from '$lib/server/origin-attribution';
import { runDeclarativeEnginePlugin } from '$lib/server/provider-runner';
import { listAvailableShaders } from '$lib/server/shaders';
import { checkMediaRootStatus, getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { renderProjectTimeline } from '$lib/server/timeline-render';
import { applyUsbExportPlan, discoverRemovableVolumes, planUsbExport } from '$lib/server/usb-export-service';
import { STUDIO_VERSION } from '$lib/server/version';
import { renderSceneProof } from '$lib/server/visual-engines';
import {
	type RawExplicitOcmeAllocation,
	validateExplicitOcmeAllocations
} from '$lib/studio/split-validation';
import { defineAction, type StudioActionDefinition } from './define-action';
import type { StudioTimeline } from '$lib/studio/types';
import { SYNC_STUDIO_ACTIONS } from './sync-actions';

// Keep the single-clip MCP tools on the same revision and history rules as batch edits.
function commitTimelineChange(previous: StudioTimeline, revision: number | undefined, next: StudioTimeline) {
	const store = getStudioStore();
	return store.runTransaction(() => {
		const saved = store.saveTimeline({ ...next, lastMasterPath: null }, {
			expectedRevision: revision ?? previous.revision
		});
		store.appendProjectEvent({
			projectId: saved.projectId,
			entityKind: 'timeline',
			action: 'update',
			revision: saved.revision!,
			payload: saved,
			inverse: previous
		});
		return saved;
	});
}

function ocmeDidSchema(fieldName: string) {
	return z
		.string()
		.min(1)
		.superRefine((val, ctx) => {
			const check = validateOcmeDid(val, fieldName);
			if (!check.ok) {
				ctx.addIssue({ code: 'custom', message: check.error });
			}
		});
}

const ocmeDerivationInputSchema = z
	.object({
		sourceContentDid: ocmeDidSchema('sourceContentDid').optional(),
		parentContentDid: ocmeDidSchema('parentContentDid').optional(),
		derivationType: z.enum(OCME_DERIVATION_TYPES).nullish(),
		sourceMediaDid: ocmeDidSchema('sourceMediaDid').nullish(),
		licenseRuleId: z.string().min(1).max(160).nullish(),
		trustedAccessAuditId: z.string().min(1).max(160).nullish(),
		attributionWeightBps: z.number().int().min(0).max(10000).nullish(),
		totalAudibleMs: z.number().int().min(0).nullish(),
		partnerDid: ocmeDidSchema('partnerDid').nullish(),
		metadata: z.record(z.string(), z.unknown()).nullish()
	})
	.superRefine((val, ctx) => {
		const did = (val.sourceContentDid ?? val.parentContentDid ?? '').trim();
		if (!did) {
			ctx.addIssue({ code: 'custom', message: 'sourceContentDid is required' });
		}
	});

const ocmeAttributionSegmentInputSchema = z
	.object({
		sourceContentDid: ocmeDidSchema('sourceContentDid').optional(),
		contentDid: ocmeDidSchema('contentDid').optional(),
		derivationType: z.enum(OCME_DERIVATION_TYPES).nullish(),
		sourceMediaDid: ocmeDidSchema('sourceMediaDid').nullish(),
		derivedStartMs: z.number().int().min(0).optional(),
		derivedEndMs: z.number().int().min(1).optional(),
		sourceStartMs: z.number().int().min(0).optional(),
		sourceEndMs: z.number().int().min(1).nullish(),
		audibleWeightBps: z.number().int().min(0).max(10000).nullish(),
		channelLayer: z.string().min(1).max(64).nullish(),
		detectionMethod: z.enum(OCME_ATTRIBUTION_DETECTION_METHODS).nullish(),
		confidence: z.number().min(0).max(1).nullish(),
		startSeconds: z.number().min(0).optional(),
		durationSeconds: z.number().positive().optional(),
		mediaType: z.enum(['audio', 'video']).optional()
	})
	.superRefine((val, ctx) => {
		const did = (val.sourceContentDid ?? val.contentDid ?? '').trim();
		if (!did) {
			ctx.addIssue({ code: 'custom', message: 'sourceContentDid is required' });
		}
		const resolvedStartMs =
			val.derivedStartMs !== undefined
				? val.derivedStartMs
				: val.startSeconds !== undefined
					? Math.round(val.startSeconds * 1000)
					: undefined;
		const resolvedEndMs =
			val.derivedEndMs !== undefined
				? val.derivedEndMs
				: resolvedStartMs !== undefined && val.durationSeconds !== undefined
					? resolvedStartMs + Math.max(1, Math.round(val.durationSeconds * 1000))
					: undefined;
		if (resolvedStartMs === undefined) {
			ctx.addIssue({ code: 'custom', message: 'derivedStartMs (or startSeconds) is required' });
		}
		if (resolvedEndMs === undefined) {
			ctx.addIssue({ code: 'custom', message: 'derivedEndMs (or durationSeconds) is required' });
		}
		if (resolvedStartMs !== undefined && resolvedEndMs !== undefined && resolvedEndMs <= resolvedStartMs) {
			ctx.addIssue({ code: 'custom', message: 'derivedEndMs must be greater than derivedStartMs' });
		}
		if (
			val.sourceEndMs !== undefined &&
			val.sourceEndMs !== null &&
			val.sourceEndMs <= (val.sourceStartMs ?? 0)
		) {
			ctx.addIssue({ code: 'custom', message: 'sourceEndMs must be greater than sourceStartMs' });
		}
	});

function resolveRenderRenditions(
	projectId: string,
	filePath: string,
	explicitAudioProxyPath?: string,
	explicitPeaksPath?: string
): { audioProxyPath?: string; peaksPath?: string; renderReceiptId?: string } {
	let audioProxyPath = explicitAudioProxyPath?.trim() || undefined;
	let peaksPath = explicitPeaksPath?.trim() || undefined;
	let renderReceiptId: string | undefined;

	try {
		const targetResolved = resolve(filePath);
		const receipts = getStudioStore().listRenderReceipts(projectId);
		const match = receipts.find((r) => {
			if (!r.outputPath) return false;
			if (r.outputPath === filePath) return true;
			try {
				return resolve(r.outputPath) === targetResolved;
			} catch {
				return false;
			}
		});
		if (match) {
			renderReceiptId = match.id;
			if (!audioProxyPath && match.audioProxyPath) audioProxyPath = match.audioProxyPath;
			if (!peaksPath && match.peaksPath) peaksPath = match.peaksPath;
		}
	} catch {
		// Best-effort lookup; explicit paths still apply
	}

	return { audioProxyPath, peaksPath, renderReceiptId };
}

const CUBI_COLLECTION_KINDS = [
	'album',
	'ep',
	'single',
	'mix',
	'podcast_show',
	'video_series',
	'gallery',
	'playlist'
] as const;

type CubiCollectionKind = (typeof CUBI_COLLECTION_KINDS)[number];

function slugifyCollectionTitle(raw: string): string {
	const slug = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 64);
	return slug || `collection-${Date.now()}`;
}

function normalizeCollectionKind(kind?: string, legacyType?: string): CubiCollectionKind {
	const candidate = (kind ?? legacyType ?? 'album').trim().toLowerCase();
	if ((CUBI_COLLECTION_KINDS as readonly string[]).includes(candidate)) {
		return candidate as CubiCollectionKind;
	}
	if (candidate === 'video' || candidate === 'series') return 'video_series';
	if (candidate === 'podcast') return 'podcast_show';
	return 'album';
}

const OCME_SEARCH_PURPOSE_ALIASES: Record<string, OcmeRemixPurpose> = {
	any: 'any',
	dj_set_derivative: 'dj_set_derivative',
	music_video_sync: 'music_video_sync',
	ocme_broadcast: 'ocme_broadcast',
	lossless_download: 'lossless_download',
	dj_set: 'dj_set_derivative',
	music_video: 'music_video_sync',
	broadcast: 'ocme_broadcast'
};

export const CREATIVE_STUDIO_ACTIONS: readonly StudioActionDefinition[] = [
	defineAction({
		name: 'studio_health',
		description:
			'Check Human Creativity Studio local runtime health, SQLite WAL status, media root, and Cubi auth.',
		category: 'project',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => {
			const store = getStudioStore();
			return {
				ok: true,
				service: 'open-creator-studio',
				version: STUDIO_VERSION,
				platform: process.platform,
				arch: process.arch,
				mediaRoot: checkMediaRootStatus(),
				dbPath: store.dbPath,
				cubiAuth: resolveCubiBearerToken().status
			};
		}
	}),
	defineAction({
		name: 'studio_toolbox_status',
		description:
			'Probe locally installed open-source AI models and media engines (sd.cpp, ACE-Step, SA3, Kokoro, Ollama, ComfyUI, Vulkan).',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: async () => probeOpenToolbox()
	}),
	defineAction({
		name: 'studio_list_models',
		description:
			'List cloud video operations, input modes, settings and status. Live operations may incur charges. Simulation runs locally. Planned operations are unavailable.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => ({ models: catalog() })
	}),
	defineAction({
		name: 'studio_list_shaders',
		description: 'List available built-in Vulkan / libplacebo GLSL cinema shaders.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => ({ shaders: listAvailableShaders() })
	}),
	defineAction({
		name: 'studio_create_project',
		description:
			'Create a new creator project (music-video, dj-set, short-film, action-sports, audio-release, channel-promo).',
		category: 'project',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			title: z.string().min(1).max(120),
			category: z
				.enum(['music-video', 'dj-set', 'short-film', 'action-sports', 'audio-release', 'channel-promo'])
				.optional(),
			bpm: z.number().min(60).max(200).optional(),
			genre: z.string().max(80).optional(),
			cubiSiteUrl: z.string().max(256).optional()
		}),
		run: (args) => ({ project: getStudioStore().createProject(args) })
	}),
	defineAction({
		name: 'studio_generate_image',
		description:
			'Generate a local 16:9 keyframe image into the project take bin ($0 built-in or local sd.cpp).',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			prompt: z.string().min(1),
			preferOpenModel: z.boolean().optional()
		}),
		run: async (args) => ({ asset: await generateOpenImage(args) })
	}),
	defineAction({
		name: 'studio_animate_still',
		description: 'Animate a local keyframe image inside mediaRoot into a BT.709 Ken Burns motion clip.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			imagePath: z.string().min(1),
			durationSeconds: z.number().min(2).max(12).optional(),
			zoomEnd: z.number().min(1.02).max(1.35).optional()
		}),
		run: async (args) => ({ asset: await animateStillToMotion(args) })
	}),
	defineAction({
		name: 'studio_generate_audio',
		description: 'Generate a beat-locked local stereo WAV loop via built-in FFmpeg synth or Stable Audio 3.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			prompt: z.string().min(1),
			bpm: z.number().min(60).max(200).default(120),
			durationSeconds: z.number().min(2).max(47).optional(),
			preferOpenModel: z.boolean().optional(),
			sa3Model: z.enum(['small-music', 'small-sfx', 'medium', 'foundation-1']).optional(),
			steps: z.number().int().min(8).max(50).optional(),
			seed: z.number().int().min(-1).max(2_147_483_647).optional()
		}),
		run: async (args) => ({ asset: await generateOpenAudioLoop(args) })
	}),
	defineAction({
		name: 'studio_generate_system_speech',
		description: 'Synthesize a local English voice cue or dialogue WAV on macOS. Use one plain text line per turn, up to 12 lines of 200 characters. Voices alternate when available. Add the returned voice asset to the timeline separately.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: systemSpeechSchema,
		run: async (args, ctx) => ({ asset: await generateSystemSpeech(args, ctx.signal) })
	}),
	defineAction({
		name: 'studio_generate_voice',
		description: 'Synthesize local voice narration WAV via Kokoro-82M ONNX.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			text: z.string().min(1),
			voice: z.string().optional(),
			speed: z.number().min(0.6).max(1.6).optional(),
			pitchSemitones: z.number().min(-12).max(12).optional()
		}),
		run: async (args) => ({ asset: await generateLocalVoice(args) })
	}),
	defineAction({
		name: 'studio_enhance_video',
		description:
			'Interpolate a local video clip to 60fps via rife-ncnn-vulkan (with optional 2x Real-ESRGAN upscale).',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			inputVideoPath: z.string().min(1),
			targetFps: z.number().min(24).max(120).optional(),
			upscale2x: z.boolean().optional()
		}),
		run: async (args) => ({ asset: await enhanceVideoVulkan(args) })
	}),
	defineAction({
		name: 'studio_scan_media_assets',
		description: 'Scan a project media folder on disk and register untracked local audio/video/image takes.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().optional()
		}),
		run: async (args) => scanProjectMediaAssets(args)
	}),
	defineAction({
		name: 'studio_generate_song_acestep',
		description: 'Synthesize a 48 kHz full song locally via ACE-Step 1.5 XL / Turbo GGUF.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			caption: z.string().trim().min(1).max(2000),
			lyrics: z.string().max(8000).optional(),
			bpm: z.number().min(60).max(200).optional(),
			durationSeconds: z.number().min(10).max(240).optional(),
			keyscale: z.string().max(64).optional(),
			vocalLanguage: z.string().max(32).optional(),
			variant: z.enum(['xl-turbo', 'xl-sft', 'xl-base', 'turbo', 'sft', 'base']).optional(),
			steps: z.number().int().min(4).max(50).optional(),
			seed: z.number().int().min(-1).max(2_147_483_647).optional()
		}),
		run: async (args, ctx) => ({ asset: await generateAceStepSong({ ...args, signal: ctx.signal }) })
	}),
	defineAction({
		name: 'studio_generate_song_acemusic',
		description:
			'Generate local 48 kHz stereo music with ACE-Music V1 Flash. Check studio_media_capabilities first. Supply project and scene IDs, caption, duration and optional lyrics. Omit lyrics for instrumental audio. Cover input requires CLI and local weights.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 600_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			caption: z.string().trim().min(1).max(2000),
			lyrics: z.string().max(8000).optional(),
			bpm: z.number().min(40).max(260).optional(),
			keyscale: z.string().max(64).optional(),
			durationSeconds: z.number().min(10).max(600).optional(),
			seed: z.number().int().min(-1).max(2_147_483_647).optional(),
			abc: z.boolean().optional(),
			wholeSong: z.boolean().optional(),
			coverAudioPath: z.string().trim().min(1).max(4096).optional()
		}),
		run: async (args, ctx) => {
			const project = getStudioStore().getProject(args.projectId);
			if (!project) throw new Error('project_not_found');
			if (!project.scenes.some((scene) => scene.id === args.sceneId)) throw new Error('scene_not_found');
			return { asset: await generateAceMusicSong({ ...args, signal: ctx.signal }) };
		}
	}),
	defineAction({
		name: 'studio_list_assets',
		description:
			'List local generated or imported assets in a project take bin (filterable by kind, engine, or hearted).',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			kind: z.enum(['video', 'image', 'audio', 'voice']).optional(),
			engine: z.string().optional(),
			heartedOnly: z.boolean().optional(),
			limit: z.number().int().min(1).max(500).optional()
		}),
		run: (args) => {
			let assets = getStudioStore().listLocalAssets(args.projectId);
			if (args.kind) assets = assets.filter((a) => a.kind === args.kind);
			if (args.engine) {
				const q = args.engine.toLowerCase();
				assets = assets.filter((a) => a.engine.toLowerCase().includes(q));
			}
			if (args.heartedOnly) assets = assets.filter((a) => a.hearted);
			const total = assets.length;
			const limited = args.limit ? assets.slice(0, args.limit) : assets;
			return { assets: limited, total };
		}
	}),
	defineAction({
		name: 'studio_add_timeline_clip',
		description:
			'Add a generated or imported asset (by assetId or media-root sourcePath) to the project multitrack timeline on video (V1) or audio (music/voice/sfx bus).',
		category: 'timeline',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			expectedRevision: z.number().int().positive().optional(),
			track: z.enum(['video', 'audio']),
			assetId: z.string().optional(),
			sourcePath: z.string().optional(),
			bus: z.enum(['music', 'voice', 'sfx']).optional(),
			label: z.string().max(160).optional(),
			startSeconds: z.number().min(0).max(86_400).optional(),
			durationSeconds: z.number().min(0.1).max(7200).optional(),
			transitionIn: z.enum(['cut', 'fade', 'flash', 'xfade', 'dissolve']).optional(),
			caption: z.string().max(240).optional(),
			gainDb: z.number().min(-60).max(24).optional(),
			muted: z.boolean().optional()
		}),
		run: (args) => {
			const store = getStudioStore();
			const project = store.getProject(args.projectId);
			if (!project) throw new Error(`project_not_found:${args.projectId}`);

			const asset = args.assetId
				? store.listLocalAssets(args.projectId).find((a) => a.id === args.assetId)
				: undefined;
			if (args.assetId && !asset) throw new Error(`asset_not_found:${args.assetId}`);

			const rawPath = asset?.outputPath ?? args.sourcePath?.trim();
			if (!rawPath) throw new Error('assetId_or_sourcePath_required');
			const safePath = assertPathWithinMediaRoots(
				rawPath,
				resolveMediaRoots(process.env, resolveMediaRoot())
			).realPath;

			const timeline = store.getTimeline(args.projectId);
			if (args.track === 'video') {
				if (asset && (asset.kind === 'audio' || asset.kind === 'voice')) {
					throw new Error(`cannot_place_${asset.kind}_asset_on_video_track`);
				}
				const kind: 'video' | 'image' = asset?.kind === 'image' ? 'image' : 'video';
				const nextStart =
					args.startSeconds ??
					timeline.videoClips.reduce((maxEnd, c) => Math.max(maxEnd, c.startSeconds + c.durationSeconds), 0);
				const dur =
					args.durationSeconds ??
					(asset && asset.durationSeconds > 0.5 ? Math.min(30, asset.durationSeconds) : 4);
				const clip = {
					id: `v-${randomUUID().slice(0, 8)}`,
					label: args.label?.trim() || asset?.prompt.slice(0, 32) || asset?.engine || 'Video Clip',
					sourcePath: safePath,
					kind,
					startSeconds: Number(nextStart.toFixed(3)),
					durationSeconds: Number(dur.toFixed(3)),
					transitionIn: args.transitionIn ?? (timeline.videoClips.length === 0 ? 'cut' : 'fade'),
					caption: args.caption ?? ''
				};
				const saved = commitTimelineChange(timeline, args.expectedRevision, {
					...timeline,
					videoClips: [...timeline.videoClips, clip]
				});
				return { clip, timeline: saved };
			}

			const inferredBus: 'music' | 'voice' | 'sfx' =
				args.bus ??
				(asset?.kind === 'voice' || /kokoro|qwen|dia|chatterbox/i.test(asset?.engine ?? '')
					? 'voice'
					: /tangoflux|sfx/i.test(asset?.engine ?? '')
						? 'sfx'
						: 'music');
			const busClips = timeline.audioClips.filter((c) => c.bus === inferredBus);
			const nextStart =
				args.startSeconds ??
				busClips.reduce((maxEnd, c) => Math.max(maxEnd, c.startSeconds + c.durationSeconds), 0);
			const dur = args.durationSeconds ?? Math.max(1, asset?.durationSeconds || 5);
			const clip = {
				id: `a-${randomUUID().slice(0, 8)}`,
				bus: inferredBus,
				label: args.label?.trim() || asset?.prompt.slice(0, 32) || asset?.engine || 'Audio Clip',
				sourcePath: safePath,
				startSeconds: Number(nextStart.toFixed(3)),
				durationSeconds: Number(dur.toFixed(3)),
				gainDb: args.gainDb ?? 0,
				muted: args.muted ?? false
			};
			const saved = commitTimelineChange(timeline, args.expectedRevision, {
				...timeline,
				audioClips: [...timeline.audioClips, clip]
			});
			return { clip, timeline: saved };
		}
	}),
	defineAction({
		name: 'studio_update_timeline_clip',
		description: 'Update timing, gain, mute, bus, transition, or caption on an existing video or audio clip.',
		category: 'timeline',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			expectedRevision: z.number().int().positive().optional(),
			clipId: z.string().min(1),
			label: z.string().max(160).optional(),
			startSeconds: z.number().min(0).max(86_400).optional(),
			durationSeconds: z.number().min(0.1).max(7200).optional(),
			bus: z.enum(['music', 'voice', 'sfx']).optional(),
			gainDb: z.number().min(-60).max(24).optional(),
			muted: z.boolean().optional(),
			transitionIn: z.enum(['cut', 'fade', 'flash', 'xfade', 'dissolve']).optional(),
			caption: z.string().max(240).optional()
		}),
		run: (args) => {
			const store = getStudioStore();
			if (!store.getProject(args.projectId)) throw new Error(`project_not_found:${args.projectId}`);
			const timeline = store.getTimeline(args.projectId);
			let updatedClip: Record<string, unknown> | null = null;
			const videoClips = timeline.videoClips.map((c) => {
				if (c.id !== args.clipId) return c;
				const next = {
					...c,
					...(args.label !== undefined ? { label: args.label } : {}),
					...(args.startSeconds !== undefined ? { startSeconds: args.startSeconds } : {}),
					...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
					...(args.transitionIn !== undefined ? { transitionIn: args.transitionIn } : {}),
					...(args.caption !== undefined ? { caption: args.caption } : {})
				};
				updatedClip = next;
				return next;
			});
			const audioClips = timeline.audioClips.map((c) => {
				if (c.id !== args.clipId) return c;
				const next = {
					...c,
					...(args.label !== undefined ? { label: args.label } : {}),
					...(args.startSeconds !== undefined ? { startSeconds: args.startSeconds } : {}),
					...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
					...(args.bus !== undefined ? { bus: args.bus } : {}),
					...(args.gainDb !== undefined ? { gainDb: args.gainDb } : {}),
					...(args.muted !== undefined ? { muted: args.muted } : {})
				};
				updatedClip = next;
				return next;
			});
			if (!updatedClip) throw new Error(`timeline_clip_not_found:${args.clipId}`);
			const saved = commitTimelineChange(timeline, args.expectedRevision, { ...timeline, videoClips, audioClips });
			return { clip: updatedClip, timeline: saved };
		}
	}),
	defineAction({
		name: 'studio_remove_timeline_clip',
		description: 'Remove a video or audio clip from the project multitrack timeline by clipId.',
		category: 'timeline',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			expectedRevision: z.number().int().positive().optional(),
			clipId: z.string().min(1)
		}),
		run: (args) => {
			const store = getStudioStore();
			if (!store.getProject(args.projectId)) throw new Error(`project_not_found:${args.projectId}`);
			const timeline = store.getTimeline(args.projectId);
			const nextVideo = timeline.videoClips.filter((c) => c.id !== args.clipId);
			const nextAudio = timeline.audioClips.filter((c) => c.id !== args.clipId);
			if (
				nextVideo.length === timeline.videoClips.length &&
				nextAudio.length === timeline.audioClips.length
			) {
				throw new Error(`timeline_clip_not_found:${args.clipId}`);
			}
			const saved = commitTimelineChange(timeline, args.expectedRevision, {
				...timeline,
				videoClips: nextVideo,
				audioClips: nextAudio
			});
			return { removed: true, clipId: args.clipId, timeline: saved };
		}
	}),
	defineAction({
		name: 'studio_set_timeline_settings',
		description: 'Configure multitrack timeline settings (shaderPreset, targetLufs, width/height/fps, bpm).',
		category: 'timeline',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			expectedRevision: z.number().int().positive().optional(),
			shaderPreset: z.string().max(120).nullable().optional(),
			targetLufs: z.number().min(-36).max(-3).optional(),
			width: z.number().int().min(320).max(3840).optional(),
			height: z.number().int().min(240).max(2160).optional(),
			fps: z.number().min(12).max(120).optional(),
			bpm: z.number().min(40).max(260).optional()
		}),
		run: (args) => {
			const store = getStudioStore();
			if (!store.getProject(args.projectId)) throw new Error(`project_not_found:${args.projectId}`);
			const timeline = store.getTimeline(args.projectId);
			const saved = commitTimelineChange(timeline, args.expectedRevision, {
				...timeline,
				...(args.shaderPreset !== undefined ? { shaderPreset: args.shaderPreset } : {}),
				...(args.targetLufs !== undefined ? { targetLufs: args.targetLufs } : {}),
				...(args.width !== undefined ? { width: args.width } : {}),
				...(args.height !== undefined ? { height: args.height } : {}),
				...(args.fps !== undefined ? { fps: args.fps } : {}),
				...(args.bpm !== undefined ? { bpm: args.bpm } : {})
			});
			return { timeline: saved };
		}
	}),
	defineAction({
		name: 'studio_render_proof',
		description: 'Render a 5s local BT.709 H.264 proof MP4 + 256k AAC .m4a proxy + real PCM RMS peaks.json.',
		category: 'timeline',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			sceneId: z.string().default('sc-01-music-video'),
			durationSeconds: z.number().min(1).max(30).optional()
		}),
		run: async (args) => ({ receipt: await renderSceneProof(args) })
	}),
	defineAction({
		name: 'studio_render_timeline',
		description:
			'Assemble and master the project multitrack timeline into a BT.709 H.264 MP4 + AAC proxy + peaks.json.',
		category: 'timeline',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			projectId: z.string().default('proj-creator-launch'),
			customShaderPath: z.string().optional(),
			masteringPreset: z
				.enum([
					'web-release',
					'social-punch',
					'club-dj',
					'broadcast-tv',
					'spoken-edu',
					'social-x',
					'social-x-punch'
				])
				.optional(),
			visualizerOverlay: z.boolean().optional(),
			runMasterQc: z.boolean().optional(),
			async: z.boolean().optional()
		}),
		run: async (args) => {
			if (args.async === true) {
				const { job } = studioJobRunner.enqueue({
					kind: 'timeline_render',
					lane: 'ffmpeg',
					projectId: args.projectId,
					payload: {
						projectId: args.projectId,
						masteringPreset: args.masteringPreset ?? null,
						visualizerOverlay: Boolean(args.visualizerOverlay),
						runMasterQc: args.runMasterQc !== false
					},
					run: () =>
						renderProjectTimeline(args.projectId, {
							customShaderPath: args.customShaderPath,
							masteringPreset: args.masteringPreset,
							visualizerOverlay: args.visualizerOverlay,
							runMasterQc: args.runMasterQc
						})
				});
				return { ok: true, async: true, job };
			}
			return renderProjectTimeline(args.projectId, {
				customShaderPath: args.customShaderPath,
				masteringPreset: args.masteringPreset,
				visualizerOverlay: args.visualizerOverlay,
				runMasterQc: args.runMasterQc
			});
		}
	}),
	defineAction({
		name: 'studio_review_layers',
		description:
			'Run packet-exact layer-by-layer video/audio diff review between a baseline and candidate render.',
		category: 'timeline',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			baselinePath: z.string().min(1),
			candidatePath: z.string().min(1),
			baselineSha256: z.string().optional(),
			candidateSha256: z.string().optional()
		}),
		run: async (args) => ({
			review: await runLayerReview({
				baseline: { filePath: args.baselinePath, sha256: args.baselineSha256 },
				candidate: { filePath: args.candidatePath, sha256: args.candidateSha256 }
			})
		})
	}),
	defineAction({
		name: 'studio_allocate_splits',
		description:
			'Compute exact 10,000 basis-point Hamilton split-sheet allocations with zero rounding drift.',
		category: 'splits',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			participants: z
				.array(
					z.object({
						id: z.string().min(1),
						label: z.string().optional(),
						did: z.string().optional(),
						weight: z.number().min(0)
					})
				)
				.min(1)
		}),
		run: (args) => ({
			totalBasisPoints: TOTAL_BASIS_POINTS,
			allocations: allocateHamiltonBasisPoints(args.participants)
		})
	}),
	defineAction({
		name: 'studio_usb_volumes',
		description:
			'Discover mounted removable Pioneer/Rekordbox USB volumes and list saved DJ USB export plans.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ projectId: z.string().optional() }),
		run: async (args) => ({
			volumes: await discoverRemovableVolumes(),
			plans: getStudioStore().listUsbExportPlans(args.projectId)
		})
	}),
	defineAction({
		name: 'studio_usb_plan',
		description: 'Create a volume-UUID and export.pdb SHA-256 bound Pioneer/Rekordbox USB export plan.',
		category: 'publish',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().min(1),
			volumeId: z.string().min(1),
			tracks: z
				.array(z.object({ id: z.string().min(1), title: z.string().min(1), sourcePath: z.string().min(1) }))
				.min(1)
		}),
		run: async (args) => ({ plan: await planUsbExport(args) })
	}),
	defineAction({
		name: 'studio_usb_apply',
		description: 'Atomically stage, verify SHA-256 readback, and apply a planned DJ USB export.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({ planId: z.string().min(1) }),
		run: async (args) => applyUsbExportPlan(args.planId)
	}),
	defineAction({
		name: 'studio_gc_media',
		description:
			'Audit project media root for missing files or unreferenced orphan artifacts (dryRun defaults to true).',
		category: 'media',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			dryRun: z.boolean().default(true),
			minAgeHours: z.number().min(0).max(8760).default(24)
		}),
		run: (args) => auditAndGcMediaRoot({ dryRun: args.dryRun, minAgeHours: args.minAgeHours })
	}),
	defineAction({
		name: 'studio_aethr_status',
		description: 'Check AethrMusik MCP connection status and personal Bearer key availability in OS keyring.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: async () => getAethrStatus()
	}),
	defineAction({
		name: 'studio_aethr_quote',
		description:
			'Request a price/credit quote from AethrMusik MCP before generating a full vocal or instrumental song.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			prompt: z.string().min(1),
			model: z.string().default('MusicGen v6'),
			instrumental: z.boolean().optional(),
			lyrics: z.string().optional()
		}),
		run: async (args) => quoteAethrCreation(args)
	}),
	defineAction({
		name: 'studio_cubi_probe',
		description: 'Probe a Creator Cubi v2 origin URL for Sentinel auth & MCP gateway readiness.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ siteUrl: z.string().optional() }),
		run: async (args) => probeCreatorCubiSite(args.siteUrl || getStudioStore().getLatestProjectCubiUrl())
	}),
	defineAction({
		name: 'studio_verify_ocme_release',
		description:
			'Compare public Creator v2 release metadata, stored provenance and bound splits with authenticated RIC owner records. Supply a trusted HTTPS siteUrl and optionally contentDid and expectedCreatorDid. Defaults to the first eligible public owner release among 200 recent works. Set includeTenantEvidence for aggregate counts from the authenticated owner list, site configuration readiness, recent provenance count and two read-only split validation examples. No media or cryptographic verification.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: ocmeReleaseVerificationSchema,
		run: (args, ctx) => verifyOcmeRelease(args, ctx.signal)
	}),
	defineAction({
		name: 'studio_cloud_snapshot',
		description: 'Fetch bi-directional Creator Cubi v2 cloud collections, releases, and catalog snapshot.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({ siteUrl: z.string().optional() }),
		run: async (args) => fetchCubiCloudSnapshot(args.siteUrl || getStudioStore().getLatestProjectCubiUrl())
	}),
	defineAction({
		name: 'studio_cloud_upsert_collection',
		description: 'Create or update a Creator Cubi v2 collection via authenticated MCP.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		alwaysConfirm: true,
		schema: z.object({
			siteUrl: z.string().optional(),
			title: z.string().min(1),
			slug: z.string().optional(),
			description: z.string().optional(),
			kind: z.enum(CUBI_COLLECTION_KINDS).optional(),
			collectionType: z.string().optional(),
			visibility: z.enum(['draft', 'scheduled', 'public', 'unlisted', 'fans_only']).optional()
		}),
		run: async (args) => {
			const slug = args.slug?.trim() ? slugifyCollectionTitle(args.slug) : slugifyCollectionTitle(args.title);
			const kind = normalizeCollectionKind(args.kind, args.collectionType);
			return callCubiMcpTool(
				args.siteUrl || getStudioStore().getLatestProjectCubiUrl(),
				'cubi_upsert_collection',
				{
					title: args.title,
					slug,
					kind,
					description: args.description,
					visibility: args.visibility
				}
			);
		}
	}),
	defineAction({
		name: 'studio_search_creators',
		description: 'Search registered OCME creators for split-sheet collaboration.',
		category: 'splits',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			siteUrl: z.string().optional(),
			query: z.string().min(1),
			limit: z.number().min(1).max(50).optional()
		}),
		run: async (args) =>
			searchOcmeCreators(args.siteUrl || getStudioStore().getLatestProjectCubiUrl(), args.query, args.limit)
	}),
	defineAction({
		name: 'studio_resend_collab_invites',
		description: 'Resend onboarding invite emails to unregistered OCME split-sheet collaborators.',
		category: 'splits',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		alwaysConfirm: true,
		schema: z.object({
			siteUrl: z.string().optional(),
			contentDid: z.string().min(1),
			emails: z.array(z.string().email()).optional()
		}),
		run: async (args) =>
			resendOcmeCollabInvites({
				siteUrl: args.siteUrl || getStudioStore().getLatestProjectCubiUrl(),
				contentDid: args.contentDid,
				emails: args.emails
			})
	}),
	defineAction({
		name: 'studio_search_ocme_catalog',
		description: 'Search federated OCME remix catalogs for remix-cleared stems, tracks, and clips.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			query: z.string().optional(),
			cubiSiteUrl: z.string().optional(),
			sites: z.array(z.string()).optional(),
			mediaType: z.enum(['all', 'audio', 'video']).optional(),
			purpose: z
				.enum([
					'any',
					'dj_set_derivative',
					'music_video_sync',
					'ocme_broadcast',
					'lossless_download',
					'dj_set',
					'music_video',
					'broadcast'
				])
				.optional(),
			genre: z.string().optional(),
			bpmMin: z.number().min(20).max(300).optional(),
			bpmMax: z.number().min(20).max(300).optional(),
			musicalKey: z.string().optional(),
			revShareMode: z
				.enum(['any', 'pro_rata_audible', 'fixed_pool_bps', 'equal_split', 'negotiated'])
				.optional(),
			limit: z.number().min(1).max(100).optional()
		}),
		run: async (args) =>
			searchOcmeRemixCatalog({
				query: args.query,
				cubiSiteUrl: args.cubiSiteUrl || getStudioStore().getLatestProjectCubiUrl(),
				sites: args.sites,
				mediaType: args.mediaType,
				purpose: args.purpose ? OCME_SEARCH_PURPOSE_ALIASES[args.purpose] : undefined,
				genre: args.genre,
				bpmMin: args.bpmMin,
				bpmMax: args.bpmMax,
				musicalKey: args.musicalKey,
				revShareMode: args.revShareMode,
				limit: args.limit
			})
	}),
	defineAction({
		name: 'studio_import_ocme_asset',
		description:
			'Download a remix-cleared OCME asset, persist its attribution grant, merge 10,000-bps splits, and optionally add to timeline.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().optional(),
			item: z.record(z.string(), z.unknown()),
			addToTimeline: z.boolean().optional(),
			targetBus: z.enum(['music', 'voice', 'sfx']).optional()
		}),
		run: async (args) =>
			importOcmeRemixAsset({
				projectId: args.projectId,
				sceneId: args.sceneId,
				item: args.item as unknown as OcmeRemixCatalogItem,
				addToTimeline: args.addToTimeline,
				targetBus: args.targetBus
			})
	}),
	defineAction({
		name: 'studio_upload_owned_media',
		description:
			'Upload an operator-approved local MP4 master to a paired Creator Cubi v2 private owned-media library using resumable 0o600 checkpoints, automatic 25 MiB chunks for >= 256 MiB files, and 202 SHA-256 verification.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		defaultTimeoutMs: 120_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			siteUrl: z.string().min(1),
			filePath: z.string().min(1),
			fileName: z.string().min(5).max(180).optional(),
			projectId: z.string().optional(),
			partSizeBytes: z.number().int().min(8 * 1024 * 1024).max(25 * 1024 * 1024).optional(),
			autoWaitOnRateLimit: z.boolean().optional(),
			async: z.boolean().optional()
		}),
		run: async (args) =>
			runStudioOwnedMediaUpload({
				siteUrl: args.siteUrl,
				localFilePath: args.filePath,
				fileName: args.fileName,
				projectId: args.projectId,
				partSizeBytes: args.partSizeBytes,
				autoWaitOnRateLimit: args.autoWaitOnRateLimit,
				async: args.async
			})
	}),
	defineAction({
		name: 'studio_ocme_upload_publish',
		description:
			'Upload a rendered master to OCME R2/RIC gateway, mint Content DID, and publish with split allocations.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			siteUrl: z.string().optional(),
			projectId: z.string().min(1),
			filePath: z.string().min(1),
			audioProxyPath: z.string().optional(),
			peaksPath: z.string().optional(),
			title: z.string().min(1),
			description: z.string().optional(),
			genre: z.string().optional(),
			collectionSlug: z.string().optional(),
			allocations: z
				.array(
					z
						.object({
							creatorEmail: z.string().optional(),
							email: z.string().optional(),
							creatorName: z.string().optional(),
							label: z.string().optional(),
							creatorDid: z.string().optional(),
							role: z.enum(['primary', 'collaborator', 'featured']).optional(),
							basisPoints: z.number().int().positive().optional(),
							shares: z.number().int().positive().optional(),
							percentage: z.number().positive().optional()
						})
						.passthrough()
				)
				.min(1),
			derivations: z.array(ocmeDerivationInputSchema).max(500).optional(),
			attributionSegments: z.array(ocmeAttributionSegmentInputSchema).max(500).optional(),
			originAttribution: originAttributionSchema.optional()
		}),
		run: async (args) => {
			const validatedSplits = validateExplicitOcmeAllocations(
				args.allocations as unknown as ReadonlyArray<RawExplicitOcmeAllocation>
			);
			if (!validatedSplits.ok) {
				throw new Error(validatedSplits.error || 'Invalid OCME 10,000-bps split allocations');
			}
			const renditions = resolveRenderRenditions(
				args.projectId,
				args.filePath,
				args.audioProxyPath,
				args.peaksPath
			);
			const result = await uploadAndPublishToOcme({
				siteUrl: args.siteUrl || getStudioStore().getLatestProjectCubiUrl(),
				projectId: args.projectId,
				renderReceiptId: renditions.renderReceiptId,
				localFilePath: args.filePath,
				allowedBaseRoot: dirname(resolve(args.filePath)),
				audioProxyPath: renditions.audioProxyPath,
				peaksPath: renditions.peaksPath,
				title: args.title,
				description: args.description,
				genre: args.genre,
				collectionSlug: args.collectionSlug,
				allocations: validatedSplits.allocations,
				derivations: args.derivations,
				attributionSegments: args.attributionSegments,
				originAttribution: args.originAttribution
			});
			if (!result.ok) {
				throw new Error(result.error || 'ocme_upload_publish_failed');
			}
			return result;
		}
	}),
	defineAction({
		name: 'studio_publish_release_pipeline',
		description:
			'1-intent end-to-end release pipeline: validate 10,000-bps splits, upload & mint OCME Content DID, attach proxy/peaks, sync Cubi manifest, safely append to collection, optionally enable remix licensing, and optionally stage one or more 2-phase Showrunner proposals — returning a linked OAEI ho-resumable/v1 receipt chain.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			siteUrl: z.string().optional(),
			projectId: z.string().min(1),
			filePath: z.string().min(1),
			audioProxyPath: z.string().optional(),
			peaksPath: z.string().optional(),
			title: z.string().min(1),
			description: z.string().optional(),
			genre: z.string().optional(),
			collectionSlug: z.string().optional(),
			collectionTitle: z.string().optional(),
			allocations: z.array(z.record(z.string(), z.unknown())).min(1),
			derivations: z.array(ocmeDerivationInputSchema).max(500).optional(),
			attributionSegments: z.array(ocmeAttributionSegmentInputSchema).max(500).optional(),
			originAttribution: originAttributionSchema.optional(),
			remixLicense: z
				.object({
					enabled: z.boolean().default(true),
					allowDjSetDerivative: z.boolean().default(true),
					allowMusicVideoSync: z.boolean().default(true),
					allowOcmeBroadcast: z.boolean().default(true),
					revShareMode: z
						.enum(['pro_rata_audible', 'fixed_pool_bps', 'equal_split', 'negotiated'])
						.default('pro_rata_audible'),
					minAudioPoolBps: z.number().int().min(0).max(10000).optional(),
					minVisualPoolBps: z.number().int().min(0).max(10000).optional()
				})
				.optional(),
			showrunnerTarget: z
				.object({
					siteDid: ocmeDidSchema('Showrunner siteDid'),
					showrunnerLabel: z.string().optional()
				})
				.optional(),
			showrunnerTargets: z
				.array(
					z.object({
						siteDid: ocmeDidSchema('Showrunner siteDid'),
						showrunnerLabel: z.string().optional()
					})
				)
				.optional()
		}),
		run: async (args) => {
			const store = getStudioStore();
			const originCheck = resolveTrustedCubiSiteOrigin(args.siteUrl, store);
			if (!originCheck.ok) {
				throw new Error(originCheck.error);
			}
			const siteUrl = originCheck.origin;
			const validatedSplits = validateExplicitOcmeAllocations(
				args.allocations as unknown as ReadonlyArray<RawExplicitOcmeAllocation>
			);
			if (!validatedSplits.ok) {
				throw new Error(validatedSplits.error || 'Invalid OCME 10,000-bps split allocations');
			}

			const renditions = resolveRenderRenditions(
				args.projectId,
				args.filePath,
				args.audioProxyPath,
				args.peaksPath
			);
			const publishRes = await uploadAndPublishToOcme({
				siteUrl,
				projectId: args.projectId,
				renderReceiptId: renditions.renderReceiptId,
				localFilePath: args.filePath,
				audioProxyPath: renditions.audioProxyPath,
				peaksPath: renditions.peaksPath,
				title: args.title,
				description: args.description,
				genre: args.genre,
				collectionSlug: args.collectionSlug,
				collectionTitle: args.collectionTitle,
				remixLicense: args.remixLicense
					? {
							...args.remixLicense,
							remixEnabled: args.remixLicense.enabled
						}
					: undefined,
				syncManifest: true,
				attachRenditions: true,
				allocations: validatedSplits.allocations,
				derivations: args.derivations,
				attributionSegments: args.attributionSegments,
				originAttribution: args.originAttribution,
				store
			});

			const tasks: Array<{
				step: string;
				state: 'verified' | 'awaiting-approval' | 'skipped' | 'failed';
				detail?: string;
			}> = [
				{
					step: 'split_sheet_10k_bps',
					state: 'verified',
					detail: `${validatedSplits.allocations.length} collaborator(s), 10000 bps`
				},
				{
					step: 'ric_upload_and_mint',
					state: publishRes.ok ? 'verified' : 'failed',
					detail: publishRes.contentDid || publishRes.error
				},
				{
					step: 'renditions_attach',
					state: publishRes.renditionsFailed?.length
						? 'failed'
						: publishRes.ok && publishRes.renditionsAttached?.length ? 'verified' : 'skipped',
					detail: publishRes.renditionsFailed?.length
						? `Failed to attach ${publishRes.renditionsFailed.join(', ')}`
						: publishRes.renditionsAttached?.join(', ') || undefined
				},
				{
					step: 'remix_license',
					state: args.remixLicense
						? publishRes.remixLicenseApplied
							? 'verified'
							: publishRes.ok
								? 'failed'
								: 'skipped'
						: 'skipped'
				},
				{
					step: 'cubi_manifest_sync',
					state: publishRes.manifestSynced ? 'verified' : 'skipped'
				},
				{
					step: 'collection_bind',
					state: args.collectionSlug ? (publishRes.collectionBound ? 'verified' : 'failed') : 'skipped',
					detail: args.collectionSlug
				},
				...(args.originAttribution || publishRes.originAttribution
					? [
							{
								step: 'origin_attribution_provenance',
								state: (publishRes.originAttributionRecorded ? 'verified' : 'failed') as
									| 'verified'
									| 'failed',
								detail: publishRes.originAttribution?.originSource ?? args.originAttribution?.originSource
							}
						]
					: [])
			];

			const showrunnerProposals: Array<{
				siteDid: string;
				showrunnerLabel?: string;
				ok: boolean;
				status: number;
				proposalId?: string;
				approvalUrl?: string;
				approvalPath?: string;
				pollTool?: string;
				data?: unknown;
				error?: string;
			}> = [];
			const nextActions: Array<{
				label: string;
				url?: string;
				tool?: string;
				target?: 'studio' | 'remote_cubi';
				note?: string;
			}> = [];

			if (publishRes.ok && publishRes.contentDid) {
				nextActions.push({
					label: 'View release in Creator Cubi workspace',
					url: `${siteUrl.replace(/\/+$/, '')}/workspace`
				});
			}

			const targetMap = new Map<string, { siteDid: string; showrunnerLabel?: string }>();
			for (const candidate of [
				...(args.showrunnerTarget ? [args.showrunnerTarget] : []),
				...(args.showrunnerTargets ?? [])
			]) {
				const didCheck = validateOcmeDid(candidate.siteDid, 'Showrunner siteDid');
				if (!didCheck.ok) {
					throw new Error(didCheck.error);
				}
				const siteDid = didCheck.did;
				const showrunnerLabel = candidate.showrunnerLabel?.trim();
				const existing = targetMap.get(siteDid);
				if (!existing) {
					targetMap.set(siteDid, {
						siteDid,
						...(showrunnerLabel ? { showrunnerLabel } : {})
					});
				} else if (!existing.showrunnerLabel && showrunnerLabel) {
					existing.showrunnerLabel = showrunnerLabel;
				}
			}
			const resolvedTargets = Array.from(targetMap.values());

			if (publishRes.ok && publishRes.contentDid && resolvedTargets.length > 0) {
				const contentDidCheck = validateOcmeDid(publishRes.contentDid, 'contentDid');
				if (!contentDidCheck.ok) {
					throw new Error(contentDidCheck.error);
				}
				const safeContentDid = contentDidCheck.did;
				for (const target of resolvedTargets) {
					const prop = await proposeShowrunnerPublish(siteUrl, {
						contentDid: safeContentDid,
						siteDid: target.siteDid,
						showrunnerLabel: target.showrunnerLabel
					});
					showrunnerProposals.push({
						siteDid: target.siteDid,
						...(target.showrunnerLabel ? { showrunnerLabel: target.showrunnerLabel } : {}),
						...prop
					});
					tasks.push({
						step: 'showrunner_proposal',
						state: prop.ok ? 'awaiting-approval' : 'failed',
						detail: prop.approvalUrl || prop.error
					});
					if (prop.ok && prop.approvalUrl) {
						const targetLabel = target.showrunnerLabel || target.siteDid;
						nextActions.push({
							label:
								resolvedTargets.length > 1
									? `Approve Showrunner distribution (${targetLabel}) in browser (poll status via paired Creator Cubi MCP)`
									: 'Approve Showrunner distribution in browser (poll status via paired Creator Cubi MCP)',
							url: prop.approvalUrl,
							tool: 'cubi_get_proposal_status',
							target: 'remote_cubi',
							note: 'Runs on the paired Creator Cubi MCP server rather than local Human Creativity Studio.'
						});
					}
				}
			}

			const showrunnerProposal = showrunnerProposals[0] ?? null;

			return {
				ok: publishRes.ok,
				schemaVersion: 'ho-resumable/v1',
				siteUrl,
				contentDid: publishRes.contentDid,
				publish: publishRes,
				showrunnerProposal,
				showrunnerProposals,
				tasks,
				next: nextActions
			};
		}
	}),
	defineAction({
		name: 'studio_publish_showrunner',
		description: 'Propose or publish an OCME release to a connected Showrunner channel.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		schema: z.object({
			siteUrl: z.string().optional(),
			contentDid: ocmeDidSchema('contentDid'),
			siteDid: ocmeDidSchema('Showrunner siteDid'),
			action: z.enum(['publish', 'unpublish']).default('publish'),
			showrunnerLabel: z.string().optional(),
			mode: z.enum(['propose', 'publish']).default('publish')
		}),
		run: async (args) => {
			const store = getStudioStore();
			const originCheck = resolveTrustedCubiSiteOrigin(args.siteUrl, store);
			if (!originCheck.ok) {
				throw new Error(originCheck.error);
			}
			const contentDidCheck = validateOcmeDid(args.contentDid, 'contentDid');
			if (!contentDidCheck.ok) {
				throw new Error(contentDidCheck.error);
			}
			const siteDidCheck = validateOcmeDid(args.siteDid, 'Showrunner siteDid');
			if (!siteDidCheck.ok) {
				throw new Error(siteDidCheck.error);
			}
			const origin = originCheck.origin;
			const contentDid = contentDidCheck.did;
			const siteDid = siteDidCheck.did;
			if (args.mode === 'propose') {
				return proposeShowrunnerPublish(origin, {
					contentDid,
					siteDid,
					showrunnerLabel: args.showrunnerLabel
				});
			}
			return publishContentToOcmeShowrunnerTarget({
				siteUrl: origin,
				contentDid,
				siteDid,
				action: args.action,
				publishedSites: store.getPublishedShowrunnerSites(contentDid),
				store
			});
		}
	}),
	defineAction({
		name: 'studio_batch_publish_showrunners',
		description:
			'Publish one or many OCME releases (e.g. an entire album, video series, or playlist) to one or multiple Showrunner channels without re-uploading media bytes.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		schema: z.object({
			siteUrl: z.string().optional(),
			contentDids: z.array(ocmeDidSchema('contentDid')).min(1),
			siteDids: z.array(ocmeDidSchema('Showrunner siteDid')).min(1),
			mode: z.enum(['propose', 'publish']).default('publish')
		}),
		run: async (args) => {
			const store = getStudioStore();
			const originCheck = resolveTrustedCubiSiteOrigin(args.siteUrl, store);
			if (!originCheck.ok) {
				throw new Error(originCheck.error);
			}
			const contentDids = Array.from(
				new Set(
					args.contentDids.map((raw) => {
						const check = validateOcmeDid(raw, 'contentDid');
						if (!check.ok) throw new Error(check.error);
						return check.did;
					})
				)
			);
			const siteDids = Array.from(
				new Set(
					args.siteDids.map((raw) => {
						const check = validateOcmeDid(raw, 'Showrunner siteDid');
						if (!check.ok) throw new Error(check.error);
						return check.did;
					})
				)
			);
			const origin = originCheck.origin;
			const results: Array<{
				contentDid: string;
				siteDid: string;
				ok: boolean;
				reviewPending?: boolean;
				approvalUrl?: string;
				error?: string;
			}> = [];
			let succeededCount = 0;
			for (const contentDid of contentDids) {
				// Seed with existing placements so we never drop Showrunners already published to.
				let publishedSites: string[] = store.getPublishedShowrunnerSites(contentDid);
				for (const siteDid of siteDids) {
					try {
						const res =
							args.mode === 'propose'
								? await proposeShowrunnerPublish(origin, { contentDid, siteDid })
								: await publishContentToOcmeShowrunnerTarget({
										siteUrl: origin,
										contentDid,
										siteDid,
										action: 'publish',
										publishedSites,
										store
									});
						if (res.ok) {
							succeededCount += 1;
							if (args.mode === 'publish' && 'publishedSites' in res && Array.isArray(res.publishedSites)) {
								publishedSites = res.publishedSites;
							}
						}
						results.push({
							contentDid,
							siteDid,
							ok: res.ok,
							...('reviewPending' in res && res.reviewPending ? { reviewPending: true } : {}),
							...('approvalUrl' in res && res.approvalUrl ? { approvalUrl: res.approvalUrl } : {}),
							...(res.error ? { error: res.error } : {})
						});
					} catch (err) {
						results.push({
							contentDid,
							siteDid,
							ok: false,
							error: err instanceof Error ? err.message : String(err)
						});
					}
				}
			}
			return {
				ok: succeededCount > 0,
				mode: args.mode,
				totalDispatches: results.length,
				succeededCount,
				failedCount: results.length - succeededCount,
				results
			};
		}
	}),
	defineAction({
		name: 'studio_set_remix_license',
		description: 'Update the ocme-license-v1 remix opt-in policy for a published Content DID.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		alwaysConfirm: true,
		schema: z.object({
			siteUrl: z.string().optional(),
			contentDid: z.string().min(1),
			allowRemix: z.boolean().default(true),
			minAudioPoolBps: z.number().min(0).max(10000).optional(),
			minVisualPoolBps: z.number().min(0).max(10000).optional()
		}),
		run: async (args) =>
			setOcmeRemixLicense(
				args.siteUrl || getStudioStore().getLatestProjectCubiUrl(),
				{
					contentDid: args.contentDid,
					remixEnabled: args.allowRemix,
					allowDjSetDerivative: args.allowRemix,
					allowMusicVideoSync: args.allowRemix,
					minAudioPoolBps: args.minAudioPoolBps,
					minVisualPoolBps: args.minVisualPoolBps
				},
				{ store: getStudioStore() }
			)
	}),
	defineAction({
		name: 'studio_sync_collection_release',
		description: 'Bind a published Content DID to a Creator Cubi v2 collection and sync the cloud manifest.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		alwaysConfirm: true,
		schema: z.object({
			siteUrl: z.string().optional(),
			contentDid: z.string().min(1),
			collectionSlug: z.string().min(1)
		}),
		run: async (args) => {
			const origin = args.siteUrl || getStudioStore().getLatestProjectCubiUrl();
			const bound = await bindReleaseToCubiCollection(origin, args.collectionSlug, args.contentDid);
			const synced = await syncCubiManifest(origin);
			return { bound, synced };
		}
	}),
	defineAction({
		name: 'studio_bulk_port_folder',
		description: 'Scan or bulk-port a local folder of cleared media files to OCME Cloud.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		defaultTimeoutMs: 600_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			siteUrl: z.string().optional(),
			folderPath: z.string().min(1),
			execute: z.boolean().default(false),
			collectionSlug: z.string().optional(),
			files: z
				.array(
					z.object({
						localPath: z.string().min(1),
						title: z.string().optional(),
						genre: z.string().optional()
					})
				)
				.optional(),
			allocations: z
				.array(
					z
						.object({
							creatorEmail: z.string().optional(),
							email: z.string().optional(),
							creatorName: z.string().optional(),
							label: z.string().optional(),
							creatorDid: z.string().optional(),
							role: z.enum(['primary', 'collaborator', 'featured']).optional(),
							basisPoints: z.number().int().positive().optional(),
							shares: z.number().int().positive().optional(),
							percentage: z.number().positive().optional()
						})
						.passthrough()
				)
				.optional(),
			originAttribution: originAttributionSchema.optional()
		}),
		run: async (args) => {
			if (!args.execute) {
				return scanLocalFolderForBulkPort(args.folderPath);
			}
			const validatedSplits = validateExplicitOcmeAllocations(
				(args.allocations ?? []) as unknown as ReadonlyArray<RawExplicitOcmeAllocation>
			);
			if (!validatedSplits.ok) {
				throw new Error(validatedSplits.error || 'Invalid OCME 10,000-bps split allocations');
			}
			const result = await bulkPortLocalFilesToOcme({
				siteUrl: args.siteUrl || getStudioStore().getLatestProjectCubiUrl(),
				folderPath: args.folderPath,
				files: args.files,
				collectionSlug: args.collectionSlug,
				allocations: validatedSplits.allocations,
				originAttribution: args.originAttribution
			});
			if (!result.ok) {
				throw new Error(result.error || 'bulk_port_failed');
			}
			return result;
		}
	}),
	defineAction({
		name: 'cubi_code_pull',
		defaultTimeoutMs: 120_000,
		description:
			'Pull verified editable source and the agent guide. Defaults to active_release. Use promoted_preview only for historical recovery of a universal app without a release. auto may return an unapproved preview or scaffold.',
		category: 'publish',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			domainId: z.string().min(1),
			agentToken: z.string().optional(),
			controlPlaneUrl: z.string().url().optional(),
			workspaceDir: z.string().optional(),
			mode: z.enum(['managed_core_cubi', 'universal_app']).optional(),
			preferSource: z
				.enum(['active_release', 'promoted_preview', 'auto', 'latest_manifest', 'github_branch'])
				.optional()
		}),
		run: (args) => cubiCodePull(args)
	}),
	defineAction({
		name: 'cubi_code_preflight',
		description:
			'Check an operator-selected local checkout for managed page source, a Core Cubi, a Cube (supply cubeSlug) or a universal app. Inspect only declared tooling, manifest presence and local launchers. No project code runs. No files are uploaded.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		alwaysConfirm: true,
		riskLevel: 'medium',
		schema: preflightInput,
		run: preflight
	}),
	defineAction({
		name: 'cubi_code_validate',
		description:
			'Validate a local CubiCube workspace against track boundaries (managed_core_cubi vs universal_app), case collisions, package.json supply-chain rules, and 25 MiB static asset ceilings.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			workspaceDir: z.string().min(1),
			mode: z.enum(['managed_core_cubi', 'universal_app']).optional()
		}),
		run: (args) => {
			const res = cubiCodeValidate(args);
			return {
				ok: res.ok,
				mode: res.mode,
				workspaceDir: res.workspaceDir,
				textFileCount: res.textFileCount,
				binaryAssetCount: res.binaryAssetCount,
				totalCodeBytes: res.totalCodeBytes,
				totalAssetBytes: res.totalAssetBytes,
				errors: res.errors
			};
		}
	}),
	defineAction({
		name: 'cubi_code_push_preview',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		description:
			'Upload deduplicated binary assets to R2 CAS and submit an isolated private preview build for a local CubiCube workspace.',
		category: 'publish',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			workspaceDir: z.string().min(1),
			domainId: z.string().optional(),
			agentToken: z.string().optional(),
			controlPlaneUrl: z.string().url().optional(),
			mode: z.enum(['managed_core_cubi', 'universal_app']).optional()
		}),
		run: (args, ctx) => cubiCodePushPreview({ ...args, signal: ctx.signal })
	}),
	defineAction({
		name: 'cubi_code_preview_status',
		description:
			'Poll CubiCube isolated preview build status, private previewUrl, verified artifactSha256, and structured build diagnostics for auto-repair.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			domainId: z.string().min(1),
			previewId: z.string().min(1),
			agentToken: z.string().optional(),
			controlPlaneUrl: z.string().url().optional()
		}),
		run: (args) => cubiCodePreviewStatus(args)
	}),
	defineAction({
		name: 'cubi_code_preview_ticket',
		description:
			'Mint a short-lived (5-minute) signed preview ticket URL (?__preview_ticket=...) to inspect or verify a private CubiCube isolated preview build.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			domainId: z
				.string()
				.trim()
				.min(1)
				.regex(/^[a-zA-Z0-9._-]+$/)
				.refine((v) => v !== '.' && v !== '..' && !v.includes('..'), { message: 'invalid_domain_id' }),
			previewId: z
				.string()
				.trim()
				.min(1)
				.regex(/^[a-zA-Z0-9._-]+$/)
				.refine((v) => v !== '.' && v !== '..' && !v.includes('..'), { message: 'invalid_preview_id' }),
			agentToken: z.string().optional(),
			controlPlaneUrl: z.string().url().optional()
		}),
		run: (args) => cubiCodePreviewTicket(args)
	}),
	defineAction({
		name: 'cubi_code_promote_preview',
		description:
			'Promote a cryptographically verified CubiCube preview build (matching exact 64-char artifactSha256) to live production when directed by the Operator.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			domainId: z.string().min(1),
			previewId: z.string().min(1),
			artifactSha256: z.string().regex(/^[a-f0-9]{64}$/i),
			agentToken: z.string().optional(),
			controlPlaneUrl: z.string().url().optional()
		}),
		run: (args) => cubiCodePromotePreview(args)
	}),
	defineAction({
		name: 'cubicube_verify_reserved_subdomain',
		description:
			'Request a production DNS and certificate validation refresh for one reserved, unused custom subdomain. This can activate the hostname. Requires individual approval. Does not deploy an app or modify DNS records.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 30_000,
		maxTimeoutMs: 30_000,
		schema: reservedSubdomainSchema,
		run: (args, ctx) => verifyReservedSubdomain(args, ctx.signal)
	}),
	defineAction({
		name: 'studio_check_creator_connect',
		description:
			'Refresh the current Connect health snapshot on a paired Creator v2 site using an owner GET. Returns only live broker evidence and summary status. Cannot change payment settings, link accounts or make purchases.',
		category: 'cubicubes',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 18000,
		maxTimeoutMs: 18000,
		schema: creatorConnectCheckSchema,
		run: (args, ctx) => checkCreatorConnect(args, ctx.signal)
	}),
	defineAction({
		name: 'studio_check_owned_creator_fork',
		description:
			'Check the first completed Creator v2 fork, parent and writeback before pairing. Leaves Studio trust unchanged.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		defaultTimeoutMs: 15000,
		maxTimeoutMs: 15000,
		schema: creatorForkSchema,
		run: (args, ctx) => checkOwnedCreatorFork(args, ctx.signal)
	}),
	defineAction({
		name: 'studio_pair_owned_creator_fork',
		description:
			'Remember only the verified production origin of a first Creator v2 fork for authenticated Studio requests. Confirms the owner, parent, completed Pegasus job and writeback. Trust persists across releases.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 15000,
		maxTimeoutMs: 15000,
		schema: creatorForkSchema,
		run: (args, ctx) => pairOwnedCreatorFork(args, ctx.signal)
	}),
	defineAction({
		name: 'studio_pair_owned_site',
		description:
			'Remember one exact HTTPS origin of any active owned CubiCube domain or custom-domain subdomain (Creator v2, Edge Omnicommerce, Showrunner v2, Broadcaster v2, or universal app) for future authenticated Studio requests. Verifies live control-plane ownership and requires non-bundleable individual operator approval.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 15_000,
		maxTimeoutMs: 15_000,
		schema: pairOwnedSiteSchema,
		run: (args, ctx) => pairOwnedSite(args, ctx.signal)
	}),
	defineAction({
		name: 'studio_pair_owned_creator_site',
		description:
			'Remember one exact HTTPS origin for future authenticated Studio requests. Requires individual operator approval, a matching active production Creator v2 deployment, and anonymous health and MCP discovery. Trust persists across releases.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 15_000,
		maxTimeoutMs: 15_000,
		schema: pairCreatorSchema,
		run: (args, ctx) => pairOwnedCreatorSite(args, ctx.signal)
	}),
	defineAction({
		name: 'cubi_code_verify_homepage',
		description:
			'Check up to six public UTF-8 literals in the HTML served at the exact homepage of an owned production Creator v2 deployment. No JavaScript runs. Returns match flags, byte count and HTML digest only.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		defaultTimeoutMs: 15_000,
		maxTimeoutMs: 15_000,
		schema: creatorHomepageSchema,
		run: (args, ctx) => verifyCreatorHomepage(args, ctx.signal)
	}),
	defineAction({
		name: 'cubi_code_status',
		description:
			'Inspect authoritative CubiCube workspace mode, Core Cubi provisioning lineage, active & rollbackable durable releases, and recent preview builds.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			domainId: z.string().min(1),
			agentToken: z.string().optional(),
			controlPlaneUrl: z.string().url().optional()
		}),
		run: (args, ctx) => cubiCodeStatus({ ...args, signal: ctx.signal })
	}),
	defineAction({
		name: 'cubi_code_rollback',
		description:
			'Roll back a live CubiCube production deployment to a verified prior durable release bundle (matching exact 64-char targetArtifactSha256) when directed by the Operator.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			domainId: z.string().min(1),
			targetArtifactSha256: z.string().regex(/^[a-f0-9]{64}$/i),
			targetReleaseId: z.string().min(1).optional(),
			reason: z.string().max(300).optional(),
			agentToken: z.string().optional(),
			controlPlaneUrl: z.string().url().optional()
		}),
		run: (args) => cubiCodeRollback(args)
	}),
	defineAction({
		name: 'studio_model_registry',
		description:
			'Inspect the live Declarative Model & Engine Registry (15 curated local Vulkan/ONNX/Python/HTTP models including ACE-Music V1 Flash + drop-in engines.d/*.json plugins) with parameter hints, MCP tool bindings, and readiness status.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: async () => {
			const aceMusic = await probeAceMusic().catch(() => null);
			return getStudioModelRegistryReport({ aceMusicCapability: aceMusicRuntime(aceMusic) });
		}
	}),
	defineAction({
		name: 'studio_generate_video',
		description:
			'Generate an open-weight local AI video clip (T2V or I2V via initImagePath) using Wan 2.2 TI2V 5B or Wan 2.1 1.3B via stable-diffusion.cpp (sd-cli), transcoded to broadcast BT.709 H.264 MP4.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 600_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().min(1),
			prompt: z.string().min(1),
			negativePrompt: z.string().optional(),
			initImagePath: z.string().optional(),
			width: z.number().int().min(416).max(1280).optional(),
			height: z.number().int().min(256).max(720).optional(),
			frames: z.number().int().min(17).max(65).optional(),
			steps: z.number().int().min(8).max(30).optional(),
			seed: z.number().int().optional(),
			preferWan21: z.boolean().optional()
		}),
		run: (args) => generateOpenVideo(args)
	}),
	defineAction({
		name: 'studio_generate_cloud_clip',
		description:
			'Propose one studio_list_models operation with status live (paid) or simulation (offline). Specify projectId, modelId, prompt, durationSeconds, aspect and resolution. Include the chosen startAssetId for image-to-video only. After individual approval retry with the exact retryWith payload.',
		category: 'media',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		schema: draftSchema.extend({ reviewId: z.uuid().optional() }),
		run: async ({ reviewId, ...args }) => {
			if (!reviewId) throw Error('review_required');
			const result = await submitCloudClip(args, reviewId);
			if (!result.ok) throw Error(result.error);
			return result;
		}
	}),
	defineAction({
		name: 'studio_generate_qwen_voice',
		description:
			'Synthesize directed local studio voice via Qwen3-TTS 1.7B Vulkan (VoiceDesign --instruct or CustomVoice) with automatic FlashSR 48 kHz 24-bit upscaling.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().min(1),
			text: z.string().min(1),
			mode: z.enum(['voicedesign', 'customvoice']).optional(),
			instruct: z.string().optional(),
			speaker: z.string().optional(),
			language: z.string().optional(),
			seed: z.number().int().optional(),
			upscale48k: z.boolean().optional()
		}),
		run: (args) => generateQwenTtsVoice(args)
	}),
	defineAction({
		name: 'studio_upscale_audio_48k',
		description: 'Upscale a 16/24 kHz voice or audio WAV to broadcast 48 kHz 24-bit PCM via FlashSR ONNX.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			inputAudioPath: z.string().min(1),
			outputPath: z.string().optional(),
			projectId: z.string().optional(),
			sceneId: z.string().optional()
		}),
		run: (args) => upscaleAudioFlashSr(args)
	}),
	defineAction({
		name: 'studio_separate_stems',
		description:
			'Separate vocals, 4-stem, 6-stem, or dereverb an audio track via Mel-Band RoFormer / HTDemucs.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().min(1),
			inputAudioPath: z.string().min(1),
			mode: z.enum(['vocals', '4stem', '6stem', 'dereverb']).optional()
		}),
		run: (args) => separateAudioStems(args)
	}),
	defineAction({
		name: 'studio_rank_audio_clap',
		description:
			'Rank candidate audio takes against a text prompt using LAION-CLAP 512-dim semantic cosine similarity.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			audioPaths: z.array(z.string().min(1)).min(1),
			prompt: z.string().min(1)
		}),
		run: (args) => rankAudioTakesClap(args)
	}),
	defineAction({
		name: 'studio_generate_foley_tangoflux',
		description: 'Generate cinematic acoustic foley & environmental SFX via TangoFlux 515M flow-matching.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().min(1),
			prompt: z.string().min(1),
			durationSeconds: z.number().min(2).max(30).optional(),
			steps: z.number().int().min(10).max(50).optional(),
			seed: z.number().int().optional()
		}),
		run: (args) => generateTangoFluxFoley(args)
	}),
	defineAction({
		name: 'studio_generate_dialogue_dia',
		description:
			'Generate natural two-speaker [S1]/[S2] studio banter via Dia 1.6B with optional FlashSR 48 kHz polish.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		schema: z.object({
			projectId: z.string().min(1),
			sceneId: z.string().min(1),
			script: z.string().min(1),
			maxTokens: z.number().int().min(256).max(3072).optional(),
			seed: z.number().int().optional(),
			upscale48k: z.boolean().optional()
		}),
		run: (args) => generateDiaDialogue(args)
	}),
	defineAction({
		name: 'studio_list_director_presets',
		description:
			'List all 10 multi-genre Video Director Presets (cyber, noir, vhs, monochrome, goldcel, swiss, brutalist, miniature, imax, beatgrid) with their shaders, HUD palettes, and mastering targets.',
		category: 'render',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({}),
		run: () => listDirectorPresets()
	}),
	defineAction({
		name: 'studio_render_director_cut',
		description:
			'Render a 1080p V5 Kinetic Typography, Keycap HUD & Vulkan GLSL Shader Director Cut with configurable fps (defaults to 15 fps fast preset; pass fps=30/60 or renderPreset="master" for full framerate), optional non-blocking async job mode, dual archival/social exports, 3x3 QA contact sheet, and Master QC.',
		category: 'render',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 600_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			projectId: z.string().min(1),
			styleTheme: z.enum([
				'goldcel',
				'noir',
				'swiss',
				'cyber',
				'vhs',
				'miniature',
				'monochrome',
				'imax',
				'beatgrid',
				'brutalist'
			]),
			title: z.string().optional(),
			bpm: z.number().min(50).max(220).optional(),
			durationSeconds: z.number().min(2).max(180),
			width: z.number().int().min(640).max(3840).optional(),
			height: z.number().int().min(360).max(2160).optional(),
			fps: z.number().int().min(15).max(60).optional(),
			overlayFps: z.number().int().min(15).max(60).optional(),
			renderPreset: z.enum(['fast', 'master']).optional(),
			async: z.boolean().optional(),
			timeoutMs: z.number().int().min(5_000).max(600_000).optional(),
			musicPath: z.string().min(1),
			musicGainDb: z.number().min(-24).max(12).optional(),
			cuts: z
				.array(
					z.object({
						file: z.string().min(1),
						duration: z.number().positive(),
						trimStart: z.number().min(0).optional(),
						mode: z.enum(['full', 'zoom', 'stage3d', 'stage3dR']).optional(),
						transition: z.enum(['cut', 'fade', 'dissolve', 'wipeleft', 'wiperight', 'slideright']).optional(),
						transitionDuration: z.number().min(0).max(3).optional()
					})
				)
				.min(1),
			voiceCues: z
				.array(z.object({ name: z.string(), file: z.string().min(1), start: z.number().min(0) }))
				.optional(),
			sfxCues: z
				.array(
					z.object({
						file: z.string().min(1),
						start: z.number().min(0),
						duration: z.number().positive().optional(),
						gainDb: z.number().min(-30).max(12).optional()
					})
				)
				.optional(),
			captions: z
				.array(
					z.object({
						start: z.number().min(0),
						end: z.number().positive(),
						text: z.string().min(1),
						subtext: z.string().optional(),
						style: z.enum(['massive', 'split', 'keycap', 'hud', 'invert', 'lyric']).optional()
					})
				)
				.optional(),
			shaderPreset: z.string().optional(),
			hudTopRight: z.string().optional(),
			hudBottomLeft: z.string().optional(),
			hudTopLeftLabel: z.string().optional(),
			outputSlug: z.string().optional(),
			runMasterQc: z.boolean().optional()
		}),
		run: (args, ctx) => {
			if (args.async) {
				const { job } = startDirectorCutJob(args);
				return { ok: true, async: true, job };
			}
			return renderDirectorCut(args, { signal: ctx.signal });
		}
	}),
	defineAction({
		name: 'studio_get_job',
		description:
			'Inspect status, progress percentage, and output of an async studio render/media job by jobId.',
		category: 'render',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			jobId: z.string().min(1)
		}),
		run: ({ jobId }) => {
			const job = getDirectorCutJob(jobId);
			if (!job) throw new Error(`job_not_found:${jobId}`);
			return { ok: true, job };
		}
	}),
	defineAction({
		name: 'studio_run_engine_plugin',
		description:
			'Execute any installed declarative engines.d/*.json plugin (ocs.engine.v1 / squircle.engine.v1) safely with GPU lock & memory cgroup caps.',
		category: 'media',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		schema: z.object({
			engineId: z.string().min(1),
			params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
			extraArgs: z.array(z.string()).optional(),
			timeoutMs: z.number().int().min(1000).max(600_000).optional()
		}),
		run: (args) => runDeclarativeEnginePlugin(args)
	}),
	defineAction({
		name: 'studio_verify_master_pack',
		description:
			'Run full broadcast Master QC (-xerror decode, BT.709 color, PTS/A-V sync, EBU R128 loudness) and emit a 3x3 visual contact sheet + SHA-256 provenance digest.',
		category: 'render',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		schema: z.object({
			videoPath: z.string().min(1),
			targetLufs: z.number().min(-30).max(-5).optional(),
			requireBt709: z.boolean().optional(),
			generateContactSheet: z.boolean().optional(),
			contactSheetPath: z.string().optional()
		}),
		run: (args) => verifyMasterPack(args)
	}),
	...SYNC_STUDIO_ACTIONS
];

#!/usr/bin/env tsx
// SPDX-License-Identifier: MIT
// Stdio MCP server for Open Creator Studio (`open-creator-studio`).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { CLIP_MODELS } from '@open-creator-studio/media-generation';
import { allocateHamiltonBasisPoints, TOTAL_BASIS_POINTS } from '@open-creator-studio/platform-ports';
import { checkMediaRootStatus, getStudioStore } from '../src/lib/server/studio-store.ts';
import { renderSceneProof } from '../src/lib/server/visual-engines.ts';
import {
	bindReleaseToCubiCollection,
	bulkPortLocalFilesToOcme,
	callCubiMcpTool,
	fetchCubiCloudSnapshot,
	probeCreatorCubiSite,
	proposeShowrunnerPublish,
	publishContentToOcmeShowrunnerTarget,
	resendOcmeCollabInvites,
	resolveCubiBearerToken,
	scanLocalFolderForBulkPort,
	searchOcmeCreators,
	setOcmeRemixLicense,
	syncCubiManifest,
	uploadAndPublishToOcme
} from '../src/lib/server/creator-cubi-client.ts';
import {
	importOcmeRemixAsset,
	searchOcmeRemixCatalog,
	type OcmeRemixCatalogItem
} from '../src/lib/server/ocme-remix-catalog.ts';
import {
	animateStillToMotion,
	enhanceVideoVulkan,
	generateAceStepSong,
	generateLocalVoice,
	generateOpenAudioLoop,
	generateOpenImage,
	probeOpenToolbox,
	scanProjectMediaAssets
} from '../src/lib/server/open-toolbox.ts';
import { runLayerReview } from '../src/lib/server/layer-review-service.ts';
import { discoverRemovableVolumes } from '../src/lib/server/usb-export-service.ts';
import { getAethrStatus, quoteAethrCreation } from '../src/lib/server/aethr-client.ts';
import { renderProjectTimeline } from '../src/lib/server/timeline-render.ts';
import { resolveDefaultCubiSiteUrl } from '../src/lib/studio/config.ts';
import {
	resolveOcmePublishAllocations,
	validateExplicitOcmeAllocations
} from '../src/lib/studio/split-validation.ts';

const server = new McpServer({
	name: 'open-creator-studio',
	version: '0.1.0'
});

server.tool('studio_health', 'Inspect Open Creator Studio runtime, media root, and Creator Cubi auth status', {}, async () => {
	return {
		content: [
			{
				type: 'text',
				text: JSON.stringify(
					{
						ok: true,
						service: 'open-creator-studio',
						license: 'MIT',
						platform: process.platform,
						arch: process.arch,
						mediaRoot: checkMediaRootStatus(),
						cubiAuth: resolveCubiBearerToken().status
					},
					null,
					2
				)
			}
		]
	};
});

server.tool('studio_toolbox_status', 'Probe local open-source AI & media tools (sd.cpp, Wan2.2, ACE-Step, SA3, Kokoro, ComfyUI, Ollama, FFmpeg)', {}, async () => {
	const status = await probeOpenToolbox();
	return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...status }, null, 2) }] };
});

server.tool('studio_list_projects', 'List local Creator Studio projects, scenes, splits, assets, and recent render receipts', {}, async () => {
	const store = getStudioStore();
	return {
		content: [
			{
				type: 'text',
				text: JSON.stringify(
					{
						ok: true,
						projects: store.listProjects(),
						assets: store.listLocalAssets(),
						receipts: store.listRenderReceipts()
					},
					null,
					2
				)
			}
		]
	};
});

server.tool(
	'studio_generate_image',
	'Generate a 16:9 keyframe locally ($0 studio keyframe or Z-Image-Turbo via sd.cpp when weights are present)',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().default('sc-01-music-video'),
		prompt: z.string().min(2),
		preferOpenModel: z.boolean().default(false)
	},
	async (input) => {
		const asset = await generateOpenImage(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, asset }, null, 2) }] };
	}
);

server.tool(
	'studio_animate_still',
	'Animate any local studio keyframe PNG into a smooth BT.709 Ken Burns MP4 clip ($0 local FFmpeg)',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().default('sc-01-music-video'),
		imagePath: z.string().min(1),
		durationSeconds: z.number().min(2).max(12).default(4)
	},
	async (input) => {
		const asset = await animateStillToMotion(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, asset }, null, 2) }] };
	}
);

server.tool(
	'studio_generate_audio',
	'Generate a local beat-locked stereo WAV loop ($0 FFmpeg synth or Stable Audio 3 when installed)',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().default('sc-01-music-video'),
		prompt: z.string().min(2),
		bpm: z.number().min(60).max(200).default(120),
		durationSeconds: z.number().min(2).max(20).default(6),
		preferOpenModel: z.boolean().default(false)
	},
	async (input) => {
		const asset = await generateOpenAudioLoop(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, asset }, null, 2) }] };
	}
);

server.tool(
	'studio_update_scene',
	'Update a project scene (title, bpm, caption, palette) with optimistic revision fencing',
	{
		projectId: z.string(),
		sceneId: z.string(),
		expectedRevision: z.number().int(),
		title: z.string().optional(),
		bpm: z.number().int().min(60).max(200).optional(),
		captionCue: z.string().optional(),
		paletteId: z.string().optional()
	},
	async ({ projectId, sceneId, expectedRevision, title, bpm, captionCue, paletteId }) => {
		const patch: Record<string, unknown> = {};
		if (title !== undefined) patch.title = title;
		if (bpm !== undefined) patch.bpm = bpm;
		if (captionCue !== undefined) patch.captionCue = captionCue;
		if (paletteId !== undefined) patch.paletteId = paletteId;
		const res = getStudioStore().updateScene(projectId, sceneId, expectedRevision, patch);
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_allocate_splits',
	'Calculate exact 10,000-bps Hamilton integer basis-point split sheets with zero rounding drift',
	{
		participants: z.array(
			z.object({
				id: z.string().min(1),
				weight: z.number().positive(),
				label: z.string().optional(),
				did: z.string().optional()
			})
		)
	},
	async ({ participants }) => {
		const allocations = allocateHamiltonBasisPoints(participants);
		return {
			content: [
				{
					type: 'text',
					text: JSON.stringify({ ok: true, totalBasisPoints: TOTAL_BASIS_POINTS, allocations }, null, 2)
				}
			]
		};
	}
);

server.tool(
	'studio_render_proof',
	'Render a $0 local beat-locked BT.709 H.264 MP4 proof + companion .m4a audio proxy + peaks.json waveform',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().default('sc-01-music-video'),
		durationSeconds: z.number().min(2).max(12).default(5)
	},
	async ({ projectId, sceneId, durationSeconds }) => {
		const receipt = await renderSceneProof({ projectId, sceneId, durationSeconds });
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, receipt }, null, 2) }] };
	}
);

server.tool(
	'studio_render_timeline',
	'Assemble & EBU R128 master the project multitrack timeline into BT.709 MP4 + .m4a + peaks.json',
	{ projectId: z.string().default('proj-creator-launch') },
	async ({ projectId }) => {
		const res = await renderProjectTimeline(projectId);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...res }, null, 2) }] };
	}
);

server.tool(
	'studio_cubi_probe',
	'Probe a Creator Cubi v2 instance (/.well-known/mcp.json, /api/health, and authenticated MCP tools/list)',
	{ siteUrl: z.string().url() },
	async ({ siteUrl }) => {
		const result = await probeCreatorCubiSite(siteUrl);
		return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
	}
);

server.tool(
	'studio_cloud_snapshot',
	'Fetch connected CubiCube cloud collections, OCME releases, and active Showrunners (uses saved project cubiSiteUrl by default)',
	{ siteUrl: z.string().url().optional() },
	async ({ siteUrl }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const snapshot = await fetchCubiCloudSnapshot(target);
		return { content: [{ type: 'text', text: JSON.stringify(snapshot, null, 2) }] };
	}
);

server.tool(
	'studio_cloud_upsert_collection',
	'Create or update a cloud collection (album, video_series, single, mix, playlist) on your connected Creator CubiCube via MCP',
	{
		siteUrl: z.string().url().optional(),
		slug: z.string().min(1),
		title: z.string().min(1),
		kind: z.enum(['video_series', 'album', 'single', 'mix', 'playlist']).default('video_series'),
		visibility: z.enum(['draft', 'public', 'unlisted', 'fans_only']).default('public')
	},
	async ({ siteUrl, slug, title, kind, visibility }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const res = await callCubiMcpTool(target, 'cubi_upsert_collection', { slug, title, kind, visibility });
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_ocme_upload_publish',
	'Upload a local rendered master natively to OCME (direct-to-R2 multipart), mint Content & Split Sheet DIDs (using explicit allocations or saved project splits; fails closed if invalid), and attach .m4a + peaks.json to your CubiCube',
	{
		siteUrl: z.string().url().optional(),
		projectId: z.string().optional(),
		localFilePath: z.string().min(1),
		title: z.string().min(1),
		creatorEmail: z.string().email().optional(),
		allocations: z
			.array(
				z.object({
					creatorEmail: z.string().email(),
					creatorName: z.string().optional(),
					creatorDid: z.string().optional(),
					role: z.enum(['primary', 'collaborator', 'featured']).optional(),
					basisPoints: z.number().int().positive().optional(),
					shares: z.number().int().positive().optional(),
					percentage: z.number().positive().optional()
				})
			)
			.min(1)
			.optional(),
		genre: z.string().default('music_video'),
		description: z.string().optional(),
		audioProxyPath: z.string().optional(),
		peaksPath: z.string().optional()
	},
	async ({
		siteUrl,
		projectId,
		localFilePath,
		title,
		creatorEmail,
		allocations: rawAllocations,
		genre,
		description,
		audioProxyPath,
		peaksPath
	}) => {
		const store = getStudioStore();
		const project = projectId ? store.getProject(projectId) : store.listProjects()[0] ?? null;
		if (projectId && !project) {
			return {
				content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `project_not_found:${projectId}` }, null, 2) }]
			};
		}

		const resolvedSplits = rawAllocations
			? validateExplicitOcmeAllocations(rawAllocations)
			: resolveOcmePublishAllocations({
					splitDrafts: project?.splits ?? [],
					fallbackEmail: creatorEmail,
					primaryLabel: project?.splits[0]?.label
				});

		if (!resolvedSplits.ok) {
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{
								ok: false,
								error: resolvedSplits.error,
								invalidCollaborators: resolvedSplits.invalidCollaborators
							},
							null,
							2
						)
					}
				]
			};
		}

		const target = siteUrl || project?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const res = await uploadAndPublishToOcme({
			siteUrl: target,
			projectId: project?.id,
			localFilePath,
			title,
			genre,
			description,
			audioProxyPath,
			peaksPath,
			allocations: resolvedSplits.allocations,
			attachRenditions: true
		});
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_search_creators',
	'Search registered OCME creators by name or email for verified split-sheet collaborators',
	{
		query: z.string().min(2),
		siteUrl: z.string().url().optional(),
		limit: z.number().int().min(1).max(20).default(8)
	},
	async ({ query, siteUrl, limit }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const res = await searchOcmeCreators(target, query, limit);
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_resend_collab_invites',
	'Resend OCME collaborator onboarding invitation emails for any split-sheet members still awaiting claim',
	{
		contentDid: z.string().min(1),
		siteUrl: z.string().url().optional(),
		emails: z.array(z.string().email()).optional()
	},
	async ({ contentDid, siteUrl, emails }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const res = await resendOcmeCollabInvites({ siteUrl: target, contentDid, emails });
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_create_project',
	'Create a new music video, DJ set, short film, audio release, action sports edit, or channel promo project with seeded scenes & timeline',
	{
		title: z.string().min(2),
		category: z
			.enum(['music-video', 'dj-set', 'short-film', 'action-sports', 'audio-release', 'channel-promo'])
			.default('music-video'),
		bpm: z.number().int().min(60).max(200).default(120),
		genre: z.string().optional()
	},
	async (input) => {
		const project = getStudioStore().createProject(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, project }, null, 2) }] };
	}
);

server.tool(
	'studio_aethr_status',
	'Check AethrMusik MCP connection status, keyring state, and live credit balance (https://aethrmusik.com/mcp)',
	{},
	async () => {
		const status = await getAethrStatus();
		return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
	}
);

server.tool(
	'studio_aethr_quote',
	'Request a zero-cost credit quote from AethrMusik MCP before generating a full song, vocal track, or cover art',
	{
		model: z.string().default('MusicGen v6'),
		prompt: z.string().min(2),
		lyrics: z.string().optional(),
		instrumental: z.boolean().default(false)
	},
	async (input) => {
		const res = await quoteAethrCreation(input);
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_generate_song_acestep',
	'Synthesize a local 48 kHz full song with lyrics and BPM via open-source ACE-Step 1.5 (acestep.cpp)',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().default('sc-01-music-video'),
		caption: z.string().min(2),
		lyrics: z.string().optional(),
		bpm: z.number().int().min(60).max(200).default(120),
		durationSeconds: z.number().min(10).max(240).default(45)
	},
	async (input) => {
		const asset = await generateAceStepSong(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, asset }, null, 2) }] };
	}
);

server.tool('studio_list_models', 'List media generation model profiles from @open-creator-studio/media-generation', {}, async () => {
	return { content: [{ type: 'text', text: JSON.stringify({ ok: true, models: CLIP_MODELS }, null, 2) }] };
});

server.tool(
	'studio_search_ocme_catalog',
	'Federated search across Creator Cubi v2 ocme-remix-catalog-v1 sites for remix-cleared audio & video works with ocme-license-v1 terms',
	{
		query: z.string().optional(),
		sites: z.array(z.string().url()).optional(),
		mediaType: z.enum(['all', 'audio', 'video']).default('all'),
		purpose: z
			.enum(['any', 'dj_set_derivative', 'music_video_sync', 'ocme_broadcast', 'lossless_download'])
			.default('any'),
		genre: z.string().optional(),
		bpmMin: z.number().optional(),
		bpmMax: z.number().optional(),
		musicalKey: z.string().optional(),
		revShareMode: z
			.enum(['any', 'pro_rata_audible', 'fixed_pool_bps', 'equal_split', 'negotiated'])
			.optional(),
		limit: z.number().int().min(1).max(100).default(25)
	},
	async (input) => {
		const cubiSiteUrl = getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const res = await searchOcmeRemixCatalog({
			...input,
			cubiSiteUrl
		});
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_import_ocme_asset',
	'Download a remix-cleared OCME catalog item with SSRF protection, record attribution_grants in SQLite, merge upstream creator into 10,000-bps splits, and optionally append to timeline',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().optional(),
		item: z.record(z.string(), z.unknown()),
		addToTimeline: z.boolean().default(false),
		targetBus: z.enum(['music', 'voice', 'sfx']).default('music')
	},
	async ({ projectId, sceneId, item, addToTimeline, targetBus }) => {
		const res = await importOcmeRemixAsset({
			projectId,
			sceneId: sceneId ?? null,
			item: item as unknown as OcmeRemixCatalogItem,
			addToTimeline,
			targetBus
		});
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_publish_showrunner',
	'Distribute an OCME Content DID to a concrete Showrunner siteDid via direct publish-target or 2-phase HITL proposal (returns approvalUrl)',
	{
		siteUrl: z.string().url().optional(),
		contentDid: z.string().min(1),
		siteDid: z.string().min(1),
		mode: z.enum(['direct', 'propose']).default('propose'),
		action: z.enum(['publish', 'unpublish']).default('publish'),
		showrunnerLabel: z.string().optional(),
		publishedSites: z.array(z.string()).optional(),
		reason: z.string().optional()
	},
	async ({ siteUrl, contentDid, siteDid, mode, action, showrunnerLabel, publishedSites, reason }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		if (mode === 'propose') {
			const res = await proposeShowrunnerPublish(target, {
				contentDid,
				siteDid,
				showrunnerLabel
			});
			return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
		}
		const res = await publishContentToOcmeShowrunnerTarget({
			siteUrl: target,
			contentDid,
			siteDid,
			action,
			publishedSites,
			reason
		});
		if (res.ok) {
			getStudioStore().updatePublishedReleaseShowrunners(contentDid, res.publishedSites);
		}
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_set_remix_license',
	'Configure ocme-license-v1 remix opt-in terms (revShareMode, minAudioPoolBps, minVisualPoolBps, allowed purposes) on a published OCME Content DID via Creator Cubi v2 MCP',
	{
		siteUrl: z.string().url().optional(),
		contentDid: z.string().min(1),
		remixEnabled: z.boolean().default(true),
		revShareMode: z
			.enum(['pro_rata_audible', 'fixed_pool_bps', 'equal_split', 'negotiated'])
			.default('pro_rata_audible'),
		minAudioPoolBps: z.number().int().min(0).max(10000).default(5000),
		minVisualPoolBps: z.number().int().min(0).max(10000).default(2500),
		allowDjSetDerivative: z.boolean().default(true),
		allowMusicVideoSync: z.boolean().default(true),
		allowOcmeBroadcast: z.boolean().default(true),
		allowLosslessDownload: z.boolean().default(false),
		allowAiTraining: z.boolean().default(false),
		territoryScope: z.string().default('global'),
		attributionTemplate: z.string().optional()
	},
	async ({ siteUrl, ...payload }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const res = await setOcmeRemixLicense(target, payload, { store: getStudioStore() });
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_sync_collection_release',
	'Bind an OCME Content DID into a Creator Cubi v2 collection slug (creating collection if needed) and sync the remote CubiCube content manifest',
	{
		siteUrl: z.string().url().optional(),
		collectionSlug: z.string().min(1),
		contentDid: z.string().min(1),
		title: z.string().optional(),
		kind: z.enum(['video_series', 'album', 'ep', 'single', 'mix', 'playlist']).default('video_series'),
		visibility: z.enum(['draft', 'public', 'unlisted', 'fans_only']).default('public'),
		existingContentDids: z.array(z.string()).optional(),
		syncManifest: z.boolean().default(true)
	},
	async ({ siteUrl, collectionSlug, contentDid, title, kind, visibility, existingContentDids, syncManifest }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const bind = await bindReleaseToCubiCollection(target, collectionSlug, contentDid, {
			title,
			kind,
			visibility,
			existingContentDids
		});
		let manifestSynced = false;
		if (bind.ok && syncManifest) {
			const sync = await syncCubiManifest(target);
			manifestSynced = sync.ok;
		}
		return {
			content: [{ type: 'text', text: JSON.stringify({ ...bind, manifestSynced }, null, 2) }]
		};
	}
);

server.tool(
	'studio_bulk_port_folder',
	'Scan a confined local media folder (dryRun=true) or batch-upload & register all audio/video files to OCME + bind into a CubiCube collection with 10,000-bps splits',
	{
		folderPath: z.string().min(1),
		dryRun: z.boolean().default(true),
		siteUrl: z.string().url().optional(),
		projectId: z.string().optional(),
		collectionSlug: z.string().optional(),
		collectionTitle: z.string().optional(),
		collectionKind: z.enum(['album', 'ep', 'single', 'mix', 'video_series', 'playlist']).default('album'),
		genre: z.string().default('audio_release'),
		remixEnabled: z.boolean().default(false),
		creatorEmail: z.string().email().optional(),
		allocations: z
			.array(
				z.object({
					creatorEmail: z.string().email(),
					creatorName: z.string().optional(),
					creatorDid: z.string().optional(),
					role: z.enum(['primary', 'collaborator', 'featured']).optional(),
					basisPoints: z.number().int().positive().optional(),
					shares: z.number().int().positive().optional(),
					percentage: z.number().positive().optional()
				})
			)
			.min(1)
			.optional()
	},
	async ({
		folderPath,
		dryRun,
		siteUrl,
		projectId,
		collectionSlug,
		collectionTitle,
		collectionKind,
		genre,
		remixEnabled,
		creatorEmail,
		allocations: rawAllocations
	}) => {
		if (dryRun) {
			const scan = scanLocalFolderForBulkPort(folderPath);
			return { content: [{ type: 'text', text: JSON.stringify(scan, null, 2) }] };
		}
		const store = getStudioStore();
		const project = projectId ? store.getProject(projectId) : store.listProjects()[0] ?? null;
		if (projectId && !project) {
			return {
				content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `project_not_found:${projectId}` }, null, 2) }]
			};
		}
		const resolvedSplits = rawAllocations
			? validateExplicitOcmeAllocations(rawAllocations)
			: resolveOcmePublishAllocations({
					splitDrafts: project?.splits ?? [],
					fallbackEmail: creatorEmail,
					primaryLabel: project?.splits[0]?.label
				});
		if (!resolvedSplits.ok) {
			return {
				content: [{ type: 'text', text: JSON.stringify({ ok: false, error: resolvedSplits.error }, null, 2) }]
			};
		}
		const target = siteUrl || project?.cubiSiteUrl || resolveDefaultCubiSiteUrl();
		const res = await bulkPortLocalFilesToOcme({
			siteUrl: target,
			folderPath,
			allocations: resolvedSplits.allocations,
			collectionSlug,
			collectionTitle,
			collectionKind,
			genre,
			projectId: project?.id,
			remixLicense: remixEnabled ? { remixEnabled: true } : undefined,
			store
		});
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_generate_voice',
	'Synthesize a local spoken narration or voiceover cue via Kokoro-82M ONNX ($0 local cost)',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().default('sc-01-music-video'),
		text: z.string().min(2),
		voice: z.string().optional(),
		speed: z.number().min(0.6).max(1.6).default(1.08),
		pitchSemitones: z.number().min(-6).max(6).optional()
	},
	async (input) => {
		const asset = await generateLocalVoice(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, asset }, null, 2) }] };
	}
);

server.tool(
	'studio_enhance_video',
	'Interpolate a local project video clip to silky 60fps via rife-ncnn-vulkan with optional 2x Real-ESRGAN super-resolution ($0 local cost)',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().default('sc-01-music-video'),
		inputVideoPath: z.string().min(1),
		targetFps: z.number().int().min(24).max(120).default(60),
		upscale2x: z.boolean().default(false)
	},
	async (input) => {
		const asset = await enhanceVideoVulkan(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, asset }, null, 2) }] };
	}
);

server.tool(
	'studio_scan_media_assets',
	'Scan a project media directory on disk and register any untracked local audio, voice, image, or video files into the Studio library',
	{
		projectId: z.string().default('proj-creator-launch'),
		sceneId: z.string().optional()
	},
	async (input) => {
		const res = await scanProjectMediaAssets(input);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...res }, null, 2) }] };
	}
);

server.tool(
	'studio_review_layers',
	'Packet-exact ffprobe layered review comparing baseline vs candidate MP4/MOV renders with SHA-256 verification and changed-window isolation',
	{
		baselinePath: z.string().min(1),
		candidatePath: z.string().min(1),
		baselineSha256: z.string().optional(),
		candidateSha256: z.string().optional()
	},
	async ({ baselinePath, candidatePath, baselineSha256, candidateSha256 }) => {
		const review = await runLayerReview({
			baseline: { filePath: baselinePath, sha256: baselineSha256 },
			candidate: { filePath: candidatePath, sha256: candidateSha256 }
		});
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, review }, null, 2) }] };
	}
);

server.tool(
	'studio_usb_volumes',
	'Discover mounted removable Pioneer/Rekordbox USB volumes and list saved DJ USB export plans',
	{
		projectId: z.string().optional()
	},
	async ({ projectId }) => {
		const volumes = await discoverRemovableVolumes();
		const plans = getStudioStore().listUsbExportPlans(projectId);
		return { content: [{ type: 'text', text: JSON.stringify({ ok: true, volumes, plans }, null, 2) }] };
	}
);

export const STUDIO_MCP_SERVER = server;
export const STUDIO_MCP_TOOL_NAMES = [
	'studio_health',
	'studio_toolbox_status',
	'studio_list_projects',
	'studio_generate_image',
	'studio_animate_still',
	'studio_generate_audio',
	'studio_generate_voice',
	'studio_enhance_video',
	'studio_scan_media_assets',
	'studio_review_layers',
	'studio_usb_volumes',
	'studio_update_scene',
	'studio_allocate_splits',
	'studio_render_proof',
	'studio_render_timeline',
	'studio_cubi_probe',
	'studio_cloud_snapshot',
	'studio_cloud_upsert_collection',
	'studio_ocme_upload_publish',
	'studio_search_creators',
	'studio_resend_collab_invites',
	'studio_create_project',
	'studio_aethr_status',
	'studio_aethr_quote',
	'studio_generate_song_acestep',
	'studio_list_models',
	'studio_search_ocme_catalog',
	'studio_import_ocme_asset',
	'studio_publish_showrunner',
	'studio_set_remix_license',
	'studio_sync_collection_release',
	'studio_bulk_port_folder'
] as const;

const isDirectEntry =
	typeof process !== 'undefined' &&
	process.env.VITEST !== 'true' &&
	Boolean(process.argv[1]) &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

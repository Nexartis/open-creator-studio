#!/usr/bin/env tsx
// SPDX-License-Identifier: MIT
// Stdio MCP server for Open Creator Studio (`open-creator-studio`).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CLIP_MODELS } from '@open-creator-studio/media-generation';
import { allocateHamiltonBasisPoints, TOTAL_BASIS_POINTS } from '@open-creator-studio/platform-ports';
import { checkMediaRootStatus, getStudioStore } from '../src/lib/server/studio-store.ts';
import { renderSceneProof } from '../src/lib/server/visual-engines.ts';
import {
	callCubiMcpTool,
	fetchCubiCloudSnapshot,
	probeCreatorCubiSite,
	resendOcmeCollabInvites,
	resolveCubiBearerToken,
	searchOcmeCreators,
	uploadAndPublishToOcme
} from '../src/lib/server/creator-cubi-client.ts';
import {
	animateStillToMotion,
	generateAceStepSong,
	generateOpenAudioLoop,
	generateOpenImage,
	probeOpenToolbox
} from '../src/lib/server/open-toolbox.ts';
import { getAethrStatus, quoteAethrCreation } from '../src/lib/server/aethr-client.ts';
import { renderProjectTimeline } from '../src/lib/server/timeline-render.ts';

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
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || 'https://dev.creatorcubi.link';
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
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || 'https://dev.creatorcubi.link';
		const res = await callCubiMcpTool(target, 'cubi_upsert_collection', { slug, title, kind, visibility });
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_ocme_upload_publish',
	'Upload a local rendered master natively to OCME (direct-to-R2 multipart), mint Content & Split Sheet DIDs, and attach .m4a + peaks.json to your CubiCube',
	{
		siteUrl: z.string().url().optional(),
		localFilePath: z.string().min(1),
		title: z.string().min(1),
		creatorEmail: z.string().email(),
		genre: z.string().default('music_video'),
		description: z.string().optional(),
		audioProxyPath: z.string().optional(),
		peaksPath: z.string().optional()
	},
	async ({ siteUrl, localFilePath, title, creatorEmail, genre, description, audioProxyPath, peaksPath }) => {
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || 'https://dev.creatorcubi.link';
		const res = await uploadAndPublishToOcme({
			siteUrl: target,
			localFilePath,
			title,
			genre,
			description,
			audioProxyPath,
			peaksPath,
			allocations: [{ creatorEmail, percentage: 100, role: 'primary' }],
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
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || 'https://dev.creatorcubi.link';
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
		const target = siteUrl || getStudioStore().listProjects()[0]?.cubiSiteUrl || 'https://dev.creatorcubi.link';
		const res = await resendOcmeCollabInvites({ siteUrl: target, contentDid, emails });
		return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
	}
);

server.tool(
	'studio_create_project',
	'Create a new music video, audio release, action sports edit, or channel promo project with seeded scenes & timeline',
	{
		title: z.string().min(2),
		category: z.enum(['music-video', 'action-sports', 'audio-release', 'channel-promo']).default('music-video'),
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

const transport = new StdioServerTransport();
await server.connect(transport);

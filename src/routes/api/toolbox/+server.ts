// SPDX-License-Identifier: MIT
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import {
	animateStillToMotion,
	enhanceVideoVulkan,
	generateAceStepSong,
	generateLocalVoice,
	generateOpenAudioLoop,
	generateOpenImage,
	probeOpenToolbox,
	refinePromptWithOllama,
	scanProjectMediaAssets
} from '$lib/server/open-toolbox';

const ToolboxActionSchema = z.discriminatedUnion('action', [
	z.object({
		action: z.literal('generate_image'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		prompt: z.string().max(2000).default('Obsidian broadcast studio keyframe'),
		preferOpenModel: z.boolean().optional().default(false)
	}),
	z.object({
		action: z.literal('animate_still'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		imagePath: z.string().trim().min(1),
		durationSeconds: z.coerce.number().finite().min(1).max(30).default(4),
		zoomEnd: z.coerce.number().finite().min(1).max(2).default(1.14)
	}),
	z.object({
		action: z.literal('acestep'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		caption: z.string().max(2000).optional(),
		prompt: z.string().max(2000).optional(),
		lyrics: z.string().max(8000).optional(),
		bpm: z.coerce.number().finite().min(40).max(260).default(120),
		durationSeconds: z.coerce.number().finite().min(10).max(240).default(45)
	}),
	z.object({
		action: z.literal('generate_audio'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		prompt: z.string().max(2000).default('Minimalist organic house beat loop'),
		bpm: z.coerce.number().finite().min(40).max(260).default(120),
		durationSeconds: z.coerce.number().finite().min(1).max(60).default(6),
		preferOpenModel: z.boolean().optional().default(false)
	}),
	z.object({
		action: z.literal('generate_voice'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		text: z.string().max(4000).optional(),
		prompt: z.string().max(4000).optional(),
		voice: z.string().max(120).optional(),
		speed: z.coerce.number().finite().min(0.5).max(2).optional(),
		pitchSemitones: z.coerce.number().finite().min(-12).max(12).optional()
	}),
	z.object({
		action: z.literal('enhance_video'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		inputVideoPath: z.string().trim().min(1),
		targetFps: z.coerce.number().finite().min(24).max(120).default(60),
		upscale2x: z.boolean().optional().default(false)
	}),
	z.object({
		action: z.literal('scan_assets'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).optional()
	}),
	z.object({
		action: z.literal('refine_prompt'),
		prompt: z.string().max(4000).default(''),
		goal: z.enum(['video', 'music', 'caption']).default('video')
	})
]);

export const GET: RequestHandler = async ({ locals }) => {
	const status = await probeOpenToolbox();
	return apiOk({ ...status }, { requestId: locals?.requestId });
};

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, ToolboxActionSchema);
		switch (body.action) {
			case 'generate_image': {
				const asset = await generateOpenImage(body);
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'animate_still': {
				const asset = await animateStillToMotion(body);
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'acestep': {
				const asset = await generateAceStepSong({
					projectId: body.projectId,
					sceneId: body.sceneId,
					caption: body.caption ?? body.prompt ?? 'Minimalist organic house anthem',
					lyrics: body.lyrics,
					bpm: body.bpm,
					durationSeconds: body.durationSeconds
				});
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'generate_audio': {
				const asset = await generateOpenAudioLoop(body);
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'generate_voice': {
				const asset = await generateLocalVoice({
					projectId: body.projectId,
					sceneId: body.sceneId,
					text: body.text ?? body.prompt ?? '',
					voice: body.voice,
					speed: body.speed,
					pitchSemitones: body.pitchSemitones
				});
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'enhance_video': {
				const asset = await enhanceVideoVulkan(body);
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'scan_assets': {
				const res = await scanProjectMediaAssets(body);
				return apiOk({ ...res }, { requestId: locals?.requestId });
			}
			case 'refine_prompt': {
				const res = await refinePromptWithOllama(body);
				return res.ok
					? apiOk({ refined: res.refined, model: res.model }, { requestId: locals?.requestId })
					: new Response(JSON.stringify(res), {
							status: 503,
							headers: { 'content-type': 'application/json' }
						});
			}
		}
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

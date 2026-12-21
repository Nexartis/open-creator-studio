// SPDX-License-Identifier: MIT
import { z } from 'zod';
import { generateSystemSpeech, systemSpeechSchema } from '$lib/server/system-speech';
import type { RequestHandler } from './$types';
import { generateAceMusicSong } from '$lib/server/acemusic-client';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import {
	animateStillToMotion,
	enhanceVideoVulkan,
	generateAceStepSong,
	generateLocalVoice,
	generateOpenAudioLoop,
	generateOpenImage,
	generateOpenVideo,
	probeOpenToolbox,
	refinePromptWithOllama,
	scanProjectMediaAssets
} from '$lib/server/open-toolbox';
import {
	generateQwenTtsVoice,
	rankAudioTakesClap,
	separateAudioStems
} from '$lib/server/audio-ai-suite';
import { listDirectorPresets } from '$lib/server/director-presets';
import { getStudioModelRegistryReport } from '$lib/server/model-registry';

const ToolboxActionSchema = z.discriminatedUnion('action', [
	systemSpeechSchema.extend({ action: z.literal('generate_system_speech') }),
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
		durationSeconds: z.coerce.number().finite().min(10).max(240).default(45),
		keyscale: z.string().max(64).optional(),
		vocalLanguage: z.string().max(32).optional(),
		variant: z.enum(['xl-turbo', 'xl-sft', 'xl-base', 'turbo', 'sft', 'base']).optional(),
		steps: z.coerce.number().int().min(4).max(50).optional(),
		seed: z.coerce.number().int().min(-1).max(2_147_483_647).optional()
	}),
	z.object({
		action: z.literal('acemusic'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		caption: z.string().max(2000).optional(),
		prompt: z.string().max(2000).optional(),
		lyrics: z.string().max(8000).optional(),
		bpm: z.coerce.number().finite().min(40).max(260).optional(),
		keyscale: z.string().max(64).optional(),
		durationSeconds: z.coerce.number().finite().min(10).max(600).default(60),
		seed: z.coerce.number().int().min(-1).max(2_147_483_647).optional(),
		abc: z.boolean().optional().default(false),
		wholeSong: z.boolean().optional().default(false),
		coverAudioPath: z.string().trim().optional()
	}),
	z.object({
		action: z.literal('generate_audio'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		prompt: z.string().max(2000).default('Minimalist organic house beat loop'),
		bpm: z.coerce.number().finite().min(40).max(260).default(120),
		durationSeconds: z.coerce.number().finite().min(1).max(60).default(6),
		preferOpenModel: z.boolean().optional().default(false),
		sa3Model: z.enum(['small-music', 'small-sfx', 'medium', 'foundation-1']).optional(),
		steps: z.coerce.number().int().min(8).max(50).optional(),
		seed: z.coerce.number().int().min(-1).max(2_147_483_647).optional()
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
	}),
	z.object({
		action: z.literal('generate_video'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		prompt: z.string().min(1).max(2000),
		negativePrompt: z.string().max(1000).optional(),
		initImagePath: z.string().trim().optional(),
		width: z.coerce.number().int().min(416).max(1280).optional(),
		height: z.coerce.number().int().min(256).max(720).optional(),
		frames: z.coerce.number().int().min(17).max(65).optional(),
		steps: z.coerce.number().int().min(8).max(30).optional(),
		seed: z.coerce.number().int().optional()
	}),
	z.object({
		action: z.literal('generate_qwen_voice'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		text: z.string().min(1).max(4000),
		mode: z.enum(['voicedesign', 'customvoice']).optional(),
		instruct: z.string().max(1000).optional(),
		speaker: z.string().max(120).optional(),
		upscale48k: z.boolean().optional()
	}),
	z.object({
		action: z.literal('separate_stems'),
		projectId: z.string().trim().min(1).default('proj-creator-launch'),
		sceneId: z.string().trim().min(1).default('sc-01-music-video'),
		inputAudioPath: z.string().trim().min(1),
		mode: z.enum(['vocals', '4stem', '6stem', 'dereverb']).optional()
	}),
	z.object({
		action: z.literal('rank_audio_clap'),
		audioPaths: z.array(z.string().trim().min(1)).min(1),
		prompt: z.string().min(1).max(1000)
	})
]);

export const GET: RequestHandler = async ({ locals }) => {
	const status = await probeOpenToolbox();
	const aceMusicCapability = status.capabilities.find((c) => c.id === 'acemusic-flash');
	return apiOk(
		{
			...status,
			modelRegistry: getStudioModelRegistryReport({ aceMusicCapability }),
			directorPresets: listDirectorPresets()
		},
		{ requestId: locals?.requestId }
	);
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
					signal: request.signal,
					projectId: body.projectId,
					sceneId: body.sceneId,
					caption: body.caption ?? body.prompt ?? 'Minimalist organic house anthem',
					lyrics: body.lyrics,
					bpm: body.bpm,
					durationSeconds: body.durationSeconds,
					keyscale: body.keyscale,
					vocalLanguage: body.vocalLanguage,
					variant: body.variant,
					steps: body.steps,
					seed: body.seed
				});
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'acemusic': {
				const asset = await generateAceMusicSong({
					projectId: body.projectId,
					sceneId: body.sceneId,
					caption: body.caption ?? body.prompt ?? 'Minimalist organic house anthem',
					lyrics: body.lyrics,
					bpm: body.bpm,
					keyscale: body.keyscale,
					durationSeconds: body.durationSeconds,
					seed: body.seed,
					abc: body.abc,
					wholeSong: body.wholeSong,
					coverAudioPath: body.coverAudioPath,
					signal: request.signal
				});
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'generate_audio': {
				const asset = await generateOpenAudioLoop(body);
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'generate_system_speech': {
				const { action: _action, ...script } = body;
				const asset = await generateSystemSpeech(script, request.signal);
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
				if (res.ok) {
					return apiOk({ refined: res.refined, model: res.model }, { requestId: locals?.requestId });
				}
				const safeError =
					typeof res.error === 'string' && /^[a-z0-9_]+$/u.test(res.error)
						? res.error
						: 'ollama_unavailable';
				return new Response(JSON.stringify({ ok: false, error: safeError }), {
					status: 503,
					headers: { 'content-type': 'application/json' }
				});
			}
			case 'generate_video': {
				const asset = await generateOpenVideo(body);
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'generate_qwen_voice': {
				const asset = await generateQwenTtsVoice(body);
				return apiOk({ asset }, { requestId: locals?.requestId });
			}
			case 'separate_stems': {
				const res = await separateAudioStems(body);
				return apiOk({ ...res }, { requestId: locals?.requestId });
			}
			case 'rank_audio_clap': {
				const res = await rankAudioTakesClap(body);
				return apiOk({ ...res }, { requestId: locals?.requestId });
			}
		}
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

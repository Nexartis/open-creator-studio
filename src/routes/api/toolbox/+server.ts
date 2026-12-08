// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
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

export const GET: RequestHandler = async () => {
	const status = await probeOpenToolbox();
	return json({ ok: true, ...status });
};

export const POST: RequestHandler = async ({ request }) => {
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}

	const action = String(body.action ?? '');
	try {
		if (action === 'generate_image') {
			const asset = await generateOpenImage({
				projectId: String(body.projectId ?? 'proj-creator-launch'),
				sceneId: String(body.sceneId ?? 'sc-01-music-video'),
				prompt: String(body.prompt ?? 'Obsidian broadcast studio keyframe'),
				preferOpenModel: Boolean(body.preferOpenModel)
			});
			return json({ ok: true, asset });
		}

		if (action === 'animate_still') {
			const asset = await animateStillToMotion({
				projectId: String(body.projectId ?? 'proj-creator-launch'),
				sceneId: String(body.sceneId ?? 'sc-01-music-video'),
				imagePath: String(body.imagePath ?? ''),
				durationSeconds: Number(body.durationSeconds ?? 4),
				zoomEnd: Number(body.zoomEnd ?? 1.14)
			});
			return json({ ok: true, asset });
		}

		if (action === 'acestep') {
			const asset = await generateAceStepSong({
				projectId: String(body.projectId ?? 'proj-creator-launch'),
				sceneId: String(body.sceneId ?? 'sc-01-music-video'),
				caption: String(body.caption ?? body.prompt ?? 'Minimalist organic house anthem'),
				lyrics: typeof body.lyrics === 'string' ? body.lyrics : undefined,
				bpm: Number(body.bpm ?? 120),
				durationSeconds: Number(body.durationSeconds ?? 45)
			});
			return json({ ok: true, asset });
		}

		if (action === 'generate_audio') {
			const asset = await generateOpenAudioLoop({
				projectId: String(body.projectId ?? 'proj-creator-launch'),
				sceneId: String(body.sceneId ?? 'sc-01-music-video'),
				prompt: String(body.prompt ?? 'Minimalist organic house beat loop'),
				bpm: Number(body.bpm ?? 120),
				durationSeconds: Number(body.durationSeconds ?? 6),
				preferOpenModel: Boolean(body.preferOpenModel)
			});
			return json({ ok: true, asset });
		}

		if (action === 'generate_voice') {
			const asset = await generateLocalVoice({
				projectId: String(body.projectId ?? 'proj-creator-launch'),
				sceneId: String(body.sceneId ?? 'sc-01-music-video'),
				text: String(body.text ?? body.prompt ?? ''),
				voice: typeof body.voice === 'string' ? body.voice : undefined,
				speed: body.speed !== undefined ? Number(body.speed) : undefined,
				pitchSemitones: body.pitchSemitones !== undefined ? Number(body.pitchSemitones) : undefined
			});
			return json({ ok: true, asset });
		}

		if (action === 'enhance_video') {
			const asset = await enhanceVideoVulkan({
				projectId: String(body.projectId ?? 'proj-creator-launch'),
				sceneId: String(body.sceneId ?? 'sc-01-music-video'),
				inputVideoPath: String(body.inputVideoPath ?? ''),
				targetFps: body.targetFps !== undefined ? Number(body.targetFps) : 60,
				upscale2x: Boolean(body.upscale2x)
			});
			return json({ ok: true, asset });
		}

		if (action === 'scan_assets') {
			const res = await scanProjectMediaAssets({
				projectId: String(body.projectId ?? 'proj-creator-launch'),
				sceneId: typeof body.sceneId === 'string' ? body.sceneId : undefined
			});
			return json({ ok: true, ...res });
		}

		if (action === 'refine_prompt') {
			const goal = (['video', 'music', 'caption'].includes(String(body.goal))
				? String(body.goal)
				: 'video') as 'video' | 'music' | 'caption';
			const res = await refinePromptWithOllama({
				prompt: String(body.prompt ?? ''),
				goal
			});
			return json(res, { status: res.ok ? 200 : 503 });
		}

		return json({ ok: false, error: `unsupported_action:${action}` }, { status: 400 });
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

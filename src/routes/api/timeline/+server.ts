// SPDX-License-Identifier: MIT
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import { renderProjectTimeline } from '$lib/server/timeline-render';
import type { StudioTimeline } from '$lib/studio/types';

const VideoClipSchema = z.object({
	id: z.string().min(1).max(80),
	label: z.string().max(160),
	sourcePath: z.string().min(1).max(1024),
	kind: z.enum(['image', 'video']),
	startSeconds: z.coerce.number().finite().min(0).max(86_400),
	durationSeconds: z.coerce.number().finite().min(0.1).max(7200),
	trimStartSeconds: z.coerce.number().finite().min(0).max(86_400).optional(),
	speed: z.coerce.number().finite().min(0.25).max(4).optional(),
	transitionIn: z.string().regex(/^[a-z0-9-]+$/i).max(40).default('cut'),
	fx: z.string().regex(/^[a-z0-9-]+$/i).max(60).optional(),
	caption: z.string().max(240).optional().default(''),
	subcaption: z.string().max(240).optional(),
	captionStyle: z.enum(['none', 'impact', 'hud', 'lyric']).optional()
});

const AudioClipSchema = z.object({
	id: z.string().min(1).max(80),
	bus: z.enum(['music', 'voice', 'sfx']),
	label: z.string().max(160),
	sourcePath: z.string().min(1).max(1024),
	startSeconds: z.coerce.number().finite().min(0).max(86_400),
	durationSeconds: z.coerce.number().finite().min(0.1).max(7200),
	trimStartSeconds: z.coerce.number().finite().min(0).max(86_400).optional(),
	gainDb: z.coerce.number().finite().min(-60).max(24).default(0),
	fadeInSeconds: z.coerce.number().finite().min(0).max(60).optional(),
	fadeOutSeconds: z.coerce.number().finite().min(0).max(60).optional(),
	muted: z.boolean().default(false)
});

const TimelineSchema = z.object({
	id: z.string().min(1).max(120),
	projectId: z.string().min(1).max(120),
	revision: z.coerce.number().int().min(1).optional(),
	bpm: z.coerce.number().finite().min(40).max(260).default(120),
	fps: z.coerce.number().finite().min(12).max(120).default(30),
	width: z.coerce.number().finite().min(320).max(3840).default(1280),
	height: z.coerce.number().finite().min(240).max(2160).default(720),
	targetLufs: z.coerce.number().finite().min(-36).max(-3).default(-14),
	shaderPreset: z.string().max(120).nullable().optional(),
	videoClips: z.array(VideoClipSchema).max(500),
	audioClips: z.array(AudioClipSchema).max(500),
	lastMasterPath: z.string().max(1024).nullable().optional().default(null),
	updatedAt: z.string().optional().default(() => new Date().toISOString())
});

const PutTimelineSchema = z.object({
	timeline: TimelineSchema,
	expectedRevision: z.coerce.number().int().min(1).optional()
});

const PostTimelineSchema = z.object({
	projectId: z.string().trim().min(1).optional(),
	timeline: TimelineSchema.optional(),
	customShaderPath: z.string().max(1024).optional(),
	visualizerOverlay: z.boolean().optional(),
	runMasterQc: z.boolean().optional()
});

export const GET: RequestHandler = async ({ url, locals }) => {
	const store = locals?.store ?? getStudioStore();
	const projectId = url.searchParams.get('projectId')?.trim() || 'proj-creator-launch';
	const timeline = store.getTimeline(projectId);
	return apiOk({ timeline }, { requestId: locals?.requestId });
};

export const PUT: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, PutTimelineSchema);
		const store = locals?.store ?? getStudioStore();
		const previous = store.getTimeline(body.timeline.projectId);
		const saved = store.saveTimeline(body.timeline as unknown as StudioTimeline, {
			expectedRevision: body.expectedRevision
		});
		store.appendProjectEvent({
			projectId: saved.projectId,
			entityKind: 'timeline',
			action: 'update',
			revision: saved.revision ?? 1,
			payload: saved,
			inverse: previous
		});
		return apiOk({ timeline: saved }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, PostTimelineSchema);
		const store = locals?.store ?? getStudioStore();
		if (body.timeline?.projectId) {
			store.saveTimeline(body.timeline as unknown as StudioTimeline);
		}
		const projectId = body.projectId || body.timeline?.projectId || 'proj-creator-launch';
		const result = await renderProjectTimeline(projectId, {
			customShaderPath: body.customShaderPath,
			visualizerOverlay: body.visualizerOverlay,
			runMasterQc: body.runMasterQc
		});
		return apiOk({ ...result }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

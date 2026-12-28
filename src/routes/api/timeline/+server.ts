// SPDX-License-Identifier: MIT
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { apiError, apiOk, badRequest, conflict, notFound, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import { renderProjectTimeline } from '$lib/server/timeline-render';
import type { StudioTimeline } from '$lib/studio/types';

// Keep declared edit bounds through saves, even when a trim needs human review.
// These are timeline values only. They carry no provenance or grant authority.
const sourceBounds = {
	sourceStartMs: z.number().int().nonnegative().optional(),
	sourceEndMs: z.number().int().positive().optional()
};
const VideoClipSchema = z.object({
	...sourceBounds,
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
	...sourceBounds,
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

const TimelineChapterSchema = z
	.object({
		title: z.string().trim().min(1).max(200),
		startMs: z.coerce.number().int().min(0).max(86_400_000),
		endMs: z.coerce.number().int().min(1).max(86_400_000),
		moduleType: z.string().max(64).optional(),
		language: z.string().max(16).optional()
	})
	.refine((ch) => ch.endMs > ch.startMs, 'chapter endMs must exceed startMs');

const TimelineCaptionCueSchema = z
	.object({
		startMs: z.coerce.number().int().min(0).max(86_400_000),
		endMs: z.coerce.number().int().min(1).max(86_400_000),
		text: z.string().trim().min(1).max(500),
		language: z.string().max(16).optional(),
		speaker: z.string().max(80).optional()
	})
	.refine((cue) => cue.endMs > cue.startMs, 'caption cue endMs must exceed startMs');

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
	keepClipAudio: z.boolean().optional(),
	chapters: z.array(TimelineChapterSchema).max(1000).optional(),
	captionCues: z.array(TimelineCaptionCueSchema).max(2000).optional(),
	lastMasterPath: z.string().max(1024).nullable().optional().default(null),
	updatedAt: z.string().optional().default(() => new Date().toISOString())
});

const PutTimelineSchema = z.object({
	timeline: TimelineSchema,
	expectedRevision: z.coerce.number().int().min(1).optional()
});

const PostTimelineSchema = z.object({
	expectedRevision: z.number().int().positive().optional(),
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
		const saved = store.runTransaction(() => {
			if (!store.getProject(body.timeline.projectId)) throw notFound('project_missing');
			const previous = store.getTimeline(body.timeline.projectId);
			const next = store.saveTimeline({ ...body.timeline, lastMasterPath: null } as StudioTimeline, {
				expectedRevision: body.expectedRevision ?? body.timeline.revision ?? previous.revision
			});
			store.appendProjectEvent({
				projectId: next.projectId,
				entityKind: 'timeline',
				action: 'update',
				revision: next.revision ?? 1,
				payload: next,
				inverse: previous
			});
			return next;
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
		const projectId = body.projectId || body.timeline?.projectId || 'proj-creator-launch';
		if (body.timeline && body.timeline.projectId !== projectId) throw badRequest('project_mismatch');
		if (!store.getProject(projectId)) throw notFound('project_missing');
		const revision = store.getTimeline(projectId, { initialize: false }).revision;
		if (body.expectedRevision !== undefined && body.expectedRevision !== revision) {
			throw conflict('revision_conflict', 'The timeline changed. Refresh before rendering.');
		}
		if (body.timeline) {
			store.saveTimeline({ ...body.timeline, lastMasterPath: null } as StudioTimeline, {
				expectedRevision: body.timeline.revision ?? revision
			});
		}
		const result = await renderProjectTimeline(projectId, {
			includeCueSheet: true,
			customShaderPath: body.customShaderPath,
			visualizerOverlay: body.visualizerOverlay,
			runMasterQc: body.runMasterQc
		});
		return apiOk({ ...result }, { requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

// SPDX-License-Identifier: MIT
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { CLIP_MODELS } from '@open-creator-studio/media-generation';
import { apiError, apiOk, parseJsonBody } from '$lib/server/http/api';
import { getStudioStore } from '$lib/server/studio-store';
import { PALETTE_PRESETS } from '$lib/studio/types';

const ProjectCategorySchema = z.enum([
	'music-video',
	'dj-set',
	'short-film',
	'action-sports',
	'audio-release',
	'channel-promo'
]);

const CreateProjectSchema = z.object({
	title: z.string().trim().min(1, 'title_required').max(120),
	category: ProjectCategorySchema.optional().default('music-video'),
	bpm: z.coerce.number().min(40).max(260).optional().default(120),
	genre: z.string().trim().max(80).optional().default('Electronic'),
	cubiSiteUrl: z.string().trim().max(256).optional()
});

const SplitCollaboratorSchema = z.object({
	id: z.string().min(1).max(80),
	label: z.string().min(1).max(120),
	role: z.string().max(120).optional().default('Collaborator'),
	email: z.string().max(200).optional(),
	did: z.string().max(200).optional(),
	ocmeRole: z.enum(['primary', 'collaborator', 'featured']).optional(),
	weight: z.coerce.number().finite().min(0).max(100_000),
	registered: z.boolean().optional(),
	creatorName: z.string().max(120).optional()
});

const ScenePatchSchema = z
	.object({
		title: z.string().trim().min(1).max(120).optional(),
		category: ProjectCategorySchema.optional(),
		genre: z.string().trim().max(80).optional(),
		bpm: z.coerce.number().finite().min(40).max(260).optional(),
		musicalKey: z.string().trim().max(16).optional(),
		durationSeconds: z.coerce.number().finite().min(1).max(7200).optional(),
		paletteId: z.string().trim().max(64).optional(),
		paletteAnchors: z.array(z.string().regex(/^#[0-9a-fA-F]{3,8}$/)).min(1).max(8).optional(),
		captionCue: z.string().max(240).optional(),
		productionNotes: z.string().max(1000).optional(),
		audioPrompt: z.string().max(2000).optional()
	})
	.strict();

const ProjectMetaPatchSchema = z
	.object({
		title: z.string().trim().min(1).max(120).optional(),
		subtitle: z.string().max(320).optional(),
		targetLufs: z.coerce.number().finite().min(-36).max(-3).optional(),
		cubiSiteUrl: z.string().trim().max(256).optional(),
		splits: z.array(SplitCollaboratorSchema).max(64).optional()
	})
	.strict();

const PatchRequestSchema = z.object({
	projectId: z.string().trim().min(1),
	sceneId: z.string().trim().min(1).optional(),
	expectedRevision: z.coerce.number().int().min(1),
	patch: z.record(z.string(), z.unknown())
});

export const GET: RequestHandler = async ({ locals, url }) => {
	const store = locals?.store ?? getStudioStore();
	const limit = Number(url.searchParams.get('limit') ?? 200);
	const offset = Number(url.searchParams.get('offset') ?? 0);
	return apiOk(
		{
			projects: store.listProjects({
				limit: Number.isFinite(limit) ? limit : 200,
				offset: Number.isFinite(offset) ? offset : 0
			}),
			receipts: store.listRenderReceipts(),
			palettes: PALETTE_PRESETS,
			generationModels: CLIP_MODELS.slice(0, 14)
		},
		{ requestId: locals?.requestId }
	);
};

export const POST: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, CreateProjectSchema);
		const store = locals?.store ?? getStudioStore();
		const project = store.createProject(body);
		return apiOk({ project }, { status: 201, requestId: locals?.requestId });
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

export const PATCH: RequestHandler = async ({ request, locals }) => {
	try {
		const body = await parseJsonBody(request, PatchRequestSchema);
		const store = locals?.store ?? getStudioStore();
		if (body.sceneId) {
			const scenePatch = ScenePatchSchema.parse(body.patch);
			const result = store.updateScene(body.projectId, body.sceneId, body.expectedRevision, scenePatch);
			return result.ok
				? apiOk({ project: result.project }, { requestId: locals?.requestId })
				: new Response(
						JSON.stringify({
							ok: false,
							code: result.error,
							error: result.error,
							...(result.currentRevision !== undefined ? { currentRevision: result.currentRevision } : {})
						}),
						{ status: result.status, headers: { 'content-type': 'application/json' } }
					);
		}
		const metaPatch = ProjectMetaPatchSchema.parse(body.patch);
		const result = store.updateProjectMeta(body.projectId, body.expectedRevision, metaPatch);
		return result.ok
			? apiOk({ project: result.project }, { requestId: locals?.requestId })
			: new Response(
					JSON.stringify({
						ok: false,
						code: result.error,
						error: result.error,
						...(result.currentRevision !== undefined ? { currentRevision: result.currentRevision } : {})
					}),
					{ status: result.status, headers: { 'content-type': 'application/json' } }
				);
	} catch (err) {
		return apiError(err, locals?.requestId);
	}
};

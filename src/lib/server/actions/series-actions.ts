// SPDX-License-Identifier: MIT
// MCP & Agent-OS Studio actions for modular educational series creation, archive assembly, and batch render/publish.

import { z } from 'zod';
import {
	assembleEpisodeFromArchive,
	createSeries,
	KOKORO_ALLOWED_VOICES,
	prepareSeriesBatchRenderPublish
} from '$lib/server/series-service';
import { getStudioStore } from '$lib/server/studio-store';
import {
	type OcmePublishAllocation,
	type RawExplicitOcmeAllocation,
	validateExplicitOcmeAllocations
} from '$lib/studio/split-validation';
import { defineAction, type StudioActionDefinition } from './define-action';

const episodeClipInputSchema = z.object({
	archiveSourceId: z.string().trim().min(1).max(160).optional(),
	archiveSegmentId: z.string().trim().min(1).max(200).optional(),
	sourceStartMs: z.number().int().min(0).optional(),
	sourceEndMs: z.number().int().min(1).optional(),
	timelineStartMs: z.number().int().min(0).optional(),
	timelineEndMs: z.number().int().min(1).optional(),
	caption: z.string().max(400).optional(),
	transitionIn: z.enum(['cut', 'fade', 'flash', 'xfade', 'dissolve']).optional()
});

const episodeModuleInputSchema = z.object({
	position: z.number().int().min(1).max(200).optional(),
	moduleType: z.string().trim().min(1).max(64),
	title: z.string().trim().min(1).max(200),
	startMs: z.number().int().min(0).optional(),
	endMs: z.number().int().min(1).optional(),
	durationSec: z.number().positive().max(1800).optional(),
	scriptText: z.string().max(20_000).optional(),
	voiceId: z.enum(KOKORO_ALLOWED_VOICES).optional(),
	language: z.string().trim().min(2).max(12).optional(),
	clips: z.array(episodeClipInputSchema).max(100).optional()
});

export const SERIES_STUDIO_ACTIONS: readonly StudioActionDefinition[] = [
	defineAction({
		name: 'studio_series_create',
		description:
			'Create a modular educational learning series record (e.g. 10m/15m episodes in EN/ES) with optional Cubi collection binding.',
		category: 'project',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		spotlightTarget: 'editor',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false
		},
		schema: z.object({
			title: z.string().trim().min(1).max(200),
			slug: z.string().trim().min(1).max(120).optional(),
			description: z.string().max(2000).optional(),
			language: z.string().trim().min(2).max(12).optional().default('en'),
			targetDurationSec: z.number().int().min(30).max(1800).optional().default(900),
			topicTags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
			difficultyLevel: z.string().trim().min(1).max(64).optional().default('introductory'),
			cubiCollectionId: z.string().trim().max(160).nullable().optional()
		}),
		run: (args) => {
			const store = getStudioStore();
			return createSeries(store, args);
		}
	}),
	defineAction({
		name: 'studio_episode_assemble_from_archive',
		description:
			'Assemble a modular 10m/15m+ educational episode from PR #53 commercial-safe approved archive sources/segments, preserving sourceStartMs/sourceEndMs, originAttribution, chapters[], and EN/ES Kokoro-82M voice slots.',
		category: 'timeline',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		spotlightTarget: 'editor',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false
		},
		schema: z.object({
			seriesId: z.string().trim().min(1).max(160),
			episodeId: z.string().trim().min(1).max(160).optional(),
			episodeNumber: z.number().int().min(1).max(9999).optional(),
			seasonNumber: z.number().int().min(1).max(999).optional(),
			title: z.string().trim().min(1).max(240),
			synopsis: z.string().max(4000).optional(),
			language: z.string().trim().min(2).max(12).optional(),
			targetDurationSec: z.number().int().min(30).max(1800).optional(),
			prerequisiteEpisodeId: z.string().trim().max(160).nullable().optional(),
			projectId: z.string().trim().max(160).optional(),
			voiceId: z.enum(KOKORO_ALLOWED_VOICES).optional(),
			modules: z.array(episodeModuleInputSchema).min(1).max(100),
			clips: z.array(episodeClipInputSchema).max(200).optional()
		}),
		run: (args) => {
			const store = getStudioStore();
			return assembleEpisodeFromArchive(store, args);
		}
	}),
	defineAction({
		name: 'studio_series_batch_render_publish',
		description:
			'Prepare (and optionally render with spoken-edu -16 LUFS + modular 3s GOP assembly + publish to OCME with multi-ingredient C2PA 2.4 claims) all or selected episodes in a learning series.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'high',
		alwaysConfirm: true,
		defaultTimeoutMs: 300_000,
		maxTimeoutMs: 600_000,
		requiredConsent: 'safe_local_writes',
		spotlightTarget: 'publish',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true
		},
		schema: z.object({
			seriesId: z.string().trim().min(1).max(160),
			episodeIds: z.array(z.string().trim().min(1).max(160)).max(100).optional(),
			masteringPreset: z
				.enum([
					'spoken-edu',
					'web-release',
					'social-punch',
					'club-dj',
					'broadcast-tv',
					'social-x',
					'social-x-punch'
				])
				.optional()
				.default('spoken-edu'),
			siteUrl: z.string().trim().max(512).optional(),
			collectionSlug: z.string().trim().max(160).optional(),
			allocations: z.array(z.record(z.string(), z.unknown())).min(1).optional(),
			executeRender: z.boolean().optional().default(false),
			executePublish: z.boolean().optional().default(false),
			runMasterQc: z.boolean().optional().default(false)
		}),
		run: async (args) => {
			const store = getStudioStore();
			let validatedAllocations: OcmePublishAllocation[] | undefined;
			if (args.allocations && args.allocations.length > 0) {
				const check = validateExplicitOcmeAllocations(
					args.allocations as unknown as ReadonlyArray<RawExplicitOcmeAllocation>
				);
				if (!check.ok) {
					throw new Error(check.error || 'Invalid OCME 10,000-bps split allocations');
				}
				validatedAllocations = check.allocations;
			}
			return prepareSeriesBatchRenderPublish(store, {
				seriesId: args.seriesId,
				episodeIds: args.episodeIds,
				masteringPreset: args.masteringPreset,
				siteUrl: args.siteUrl,
				collectionSlug: args.collectionSlug,
				allocations: validatedAllocations,
				executeRender: args.executeRender,
				executePublish: args.executePublish,
				runMasterQc: args.runMasterQc
			});
		}
	})
];

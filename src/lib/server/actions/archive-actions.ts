// SPDX-License-Identifier: MIT
// MCP & Agent-OS Studio actions for the local archive intelligence pipeline.

import { z } from 'zod';
import {
	analyzeArchiveSource,
	clipArchiveSegmentToTimeline,
	getArchiveSourceContext,
	scanLinkedArchiveFolder,
	searchArchive
} from '$lib/server/archive-service';
import { getStudioStore } from '$lib/server/studio-store';
import { defineAction, type StudioActionDefinition } from './define-action';

export const ARCHIVE_STUDIO_ACTIONS: readonly StudioActionDefinition[] = [
	defineAction({
		name: 'studio_archive_scan',
		description:
			'Scan a confined linked media folder into the archive database and enforce the PR #53 .origin.json commercial-safe license firewall at ingest time.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		spotlightTarget: 'archive',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false
		},
		schema: z.object({
			folderPath: z.string().trim().min(1).max(1024),
			defaultLanguage: z.string().trim().min(2).max(12).optional().default('en'),
			maxFiles: z.number().int().min(1).max(5000).optional()
		}),
		run: async (args) => {
			const store = getStudioStore();
			return scanLinkedArchiveFolder(store, args.folderPath, {
				defaultLanguage: args.defaultLanguage,
				maxFiles: args.maxFiles
			});
		}
	}),
	defineAction({
		name: 'studio_archive_analyze',
		description:
			'Run 4-pass FFmpeg contextual intelligence, 3x3 keyframe contact sheet, Whisper transcription, Director Dossier synthesis, and multimodal embeddings on an archive source.',
		category: 'media',
		mutates: true,
		authorityTier: 'codrive_safe',
		riskLevel: 'low',
		requiredConsent: 'safe_local_writes',
		defaultTimeoutMs: 180_000,
		maxTimeoutMs: 600_000,
		spotlightTarget: 'archive',
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false
		},
		schema: z.object({
			sourceId: z.string().trim().min(1).max(160),
			force: z.boolean().optional().default(false),
			enableWhisper: z.boolean().optional().default(true),
			enableNeuralEmbeddings: z.boolean().optional().default(true),
			maxWhisperDurationSec: z.number().int().min(10).max(7200).optional()
		}),
		run: async (args) => {
			const store = getStudioStore();
			return analyzeArchiveSource(store, args.sourceId, {
				force: args.force,
				enableWhisper: args.enableWhisper,
				enableNeuralEmbeddings: args.enableNeuralEmbeddings,
				maxWhisperDurationSec: args.maxWhisperDurationSec
			});
		}
	}),
	defineAction({
		name: 'studio_archive_search',
		description:
			'Hybrid search across analyzed archive segments using FTS5 BM25 + dense text/visual/DSP embeddings via Reciprocal Rank Fusion (k=60). Defaults to commercial-safe approved sources only.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'archive',
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false
		},
		schema: z.object({
			query: z.string().max(500).optional().default(''),
			limit: z.number().int().min(1).max(100).optional().default(20),
			language: z.string().trim().min(2).max(12).optional(),
			commercialSafeOnly: z.boolean().optional().default(true),
			minDurationMs: z.number().int().min(0).optional(),
			maxDurationMs: z.number().int().min(1).optional(),
			topic: z.string().trim().max(120).optional(),
			includeVisualSearch: z.boolean().optional().default(true),
			rerank: z.boolean().optional().default(false)
		}),
		run: async (args) => {
			const store = getStudioStore();
			return searchArchive(store, args);
		}
	}),
	defineAction({
		name: 'studio_archive_get_context',
		description:
			'Inspect full intelligence telemetry, Director Dossier, transcript segments, license verdict, and similarity edges for an archive source.',
		category: 'media',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		spotlightTarget: 'archive',
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false
		},
		schema: z.object({
			sourceId: z.string().trim().min(1).max(160)
		}),
		run: (args) => {
			const store = getStudioStore();
			return getArchiveSourceContext(store, args.sourceId);
		}
	}),
	defineAction({
		name: 'studio_archive_clip_to_timeline',
		description:
			'Attach a commercial-safe archive segment to a project timeline while preserving exact sourceStartMs, sourceEndMs, and validated originAttribution.',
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
			projectId: z.string().trim().min(1).max(160),
			segmentId: z.string().trim().min(1).max(200),
			sourceStartMs: z.number().int().min(0).optional(),
			sourceEndMs: z.number().int().min(1).optional(),
			timelineStartMs: z.number().int().min(0).optional(),
			label: z.string().trim().max(160).optional(),
			caption: z.string().max(240).optional(),
			transitionIn: z.enum(['cut', 'fade', 'flash', 'xfade', 'dissolve']).optional(),
			episodeId: z.string().trim().max(160).optional()
		}),
		run: (args) => {
			const store = getStudioStore();
			return clipArchiveSegmentToTimeline(store, args.projectId, args.segmentId, {
				sourceStartMs: args.sourceStartMs,
				sourceEndMs: args.sourceEndMs,
				timelineStartMs: args.timelineStartMs,
				label: args.label,
				caption: args.caption,
				transitionIn: args.transitionIn,
				episodeId: args.episodeId
			});
		}
	})
];

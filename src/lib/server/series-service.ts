// SPDX-License-Identifier: MIT
// Modular Learning Series Service:
// - Drizzle ORM CRUD over `series`, `episodes`, `episode_modules`, and `episode_clip_usages`
// - Commercial-safe PR #53 archive assembly into 10m/15m+ modular educational episodes
// - Kokoro-82M EN/ES voice slots, chapters, VTT/SRT cue derivation, and batch render/publish prep

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
	exportCaptionsToSrt,
	exportCaptionsToVtt,
	normalizeTimelineChapters,
	type TimelineCaptionCue,
	type TimelineChapter
} from '@open-creator-studio/media-timeline';
import {
	buildC2paIngredientKey,
	type C2paOriginAttribution,
	deduplicateC2paIngredients
} from '@open-creator-studio/platform-ports';
import { and, asc, desc, eq } from 'drizzle-orm';
import { resolveDefaultCubiSiteUrl } from '$lib/studio/config';
import type { OcmePublishAllocation } from '$lib/studio/split-validation';
import type { CreatorProject, StudioTimeline, TimelineVideoClip } from '$lib/studio/types';
import {
	resolveTrustedCubiSiteOrigin,
	uploadAndPublishToOcme
} from './creator-cubi-client';
import type { StudioDatabaseHandle, StudioDrizzleDb } from './db/connection';
import * as schema from './db/schema';
import {
	type CanonicalOriginAttribution,
	loadValidatedOriginSidecar,
	validateOriginAttribution
} from './origin-attribution';
import { streamSha256File } from './process-guard';
import { getStudioStore, type StudioStore } from './studio-store';
import { inspectDossierExplicitStatus } from './archive-service';
import {
	MAX_MODULAR_TIMELINE_DURATION_SEC,
	type MasteringPresetId,
	renderProjectTimeline
} from './timeline-render';

export type SeriesDbInput = StudioDatabaseHandle | StudioStore | null | undefined;

export const KOKORO_EN_VOICES = ['af_heart', 'am_michael'] as const;
export const KOKORO_ES_VOICES = ['ef_dora', 'em_alex', 'em_santa'] as const;
export const KOKORO_ALLOWED_VOICES = [...KOKORO_EN_VOICES, ...KOKORO_ES_VOICES] as const;
export type KokoroVoiceId = (typeof KOKORO_ALLOWED_VOICES)[number];

export function resolveKokoroVoiceSlot(
	language: string,
	requestedVoiceId?: string | null
): KokoroVoiceId {
	if (requestedVoiceId?.trim()) {
		const clean = requestedVoiceId.trim();
		if ((KOKORO_ALLOWED_VOICES as readonly string[]).includes(clean)) {
			return clean as KokoroVoiceId;
		}
		throw new Error(`unsupported_kokoro_voice_id:${clean}`);
	}
	const baseLang = (language || 'en').trim().toLowerCase().split(/[-_]/)[0];
	return baseLang === 'es' ? 'ef_dora' : 'af_heart';
}

function resolveSeriesDb(input?: SeriesDbInput): {
	sqlite: Database.Database;
	db: StudioDrizzleDb;
	store?: StudioStore;
} {
	if (!input) {
		const store = getStudioStore();
		return { sqlite: store.sqlite, db: store.drizzleDb, store };
	}
	if ('drizzleDb' in input) {
		return { sqlite: input.sqlite, db: input.drizzleDb, store: input };
	}
	return { sqlite: input.sqlite, db: input.db };
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function slugifySeriesSlug(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return cleaned.slice(0, 96) || `series-${randomUUID().slice(0, 8)}`;
}

function validateTargetDurationSec(raw: number | undefined, fallback = 900): number {
	const val = raw ?? fallback;
	if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0 || val > MAX_MODULAR_TIMELINE_DURATION_SEC) {
		throw new Error(
			`series_target_duration_out_of_bounds:${String(val)} (allowed: (0, ${MAX_MODULAR_TIMELINE_DURATION_SEC}]s)`
		);
	}
	return Math.round(val);
}

export interface SeriesRecord {
	id: string;
	slug: string;
	title: string;
	description: string;
	language: string;
	targetDurationSec: number;
	topicTags: string[];
	difficultyLevel: string;
	cubiCollectionId: string | null;
	metadata: Record<string, unknown>;
	createdAt: string;
	updatedAt: string;
}

export interface EpisodeRecord {
	id: string;
	seriesId: string;
	episodeNumber: number;
	seasonNumber: number;
	title: string;
	synopsis: string;
	language: string;
	targetDurationSec: number;
	prerequisiteEpisodeId: string | null;
	projectId: string | null;
	status: string;
	chapters: TimelineChapter[];
	publishedContentDid: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface EpisodeModuleRecord {
	id: string;
	episodeId: string;
	position: number;
	moduleType: string;
	title: string;
	startMs: number;
	endMs: number;
	scriptText: string;
	voiceId: string | null;
	createdAt: string;
}

export interface EpisodeClipUsageRecord {
	id: string;
	episodeId: string;
	archiveSourceId: string;
	archiveSegmentId: string | null;
	sourceStartMs: number;
	sourceEndMs: number;
	timelineStartMs: number;
	timelineEndMs: number;
	originAttribution: CanonicalOriginAttribution | null;
	createdAt: string;
}

function mapSeriesRow(row: typeof schema.series.$inferSelect): SeriesRecord {
	return {
		id: row.id,
		slug: row.slug,
		title: row.title,
		description: row.description,
		language: row.language,
		targetDurationSec: row.targetDurationSec,
		topicTags: safeJsonParse<string[]>(row.topicTagsJson, []),
		difficultyLevel: row.difficultyLevel,
		cubiCollectionId: row.cubiCollectionId ?? null,
		metadata: safeJsonParse<Record<string, unknown>>(row.metadataJson, {}),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt
	};
}

function mapEpisodeRow(row: typeof schema.episodes.$inferSelect): EpisodeRecord {
	return {
		id: row.id,
		seriesId: row.seriesId,
		episodeNumber: row.episodeNumber,
		seasonNumber: row.seasonNumber,
		title: row.title,
		synopsis: row.synopsis,
		language: row.language,
		targetDurationSec: row.targetDurationSec,
		prerequisiteEpisodeId: row.prerequisiteEpisodeId ?? null,
		projectId: row.projectId ?? null,
		status: row.status,
		chapters: normalizeTimelineChapters(safeJsonParse<TimelineChapter[]>(row.chaptersJson, [])),
		publishedContentDid: row.publishedContentDid ?? null,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt
	};
}

function mapModuleRow(row: typeof schema.episodeModules.$inferSelect): EpisodeModuleRecord {
	return {
		id: row.id,
		episodeId: row.episodeId,
		position: row.position,
		moduleType: row.moduleType,
		title: row.title,
		startMs: row.startMs,
		endMs: row.endMs,
		scriptText: row.scriptText,
		voiceId: row.voiceId ?? null,
		createdAt: row.createdAt
	};
}

function mapClipUsageRow(row: typeof schema.episodeClipUsages.$inferSelect): EpisodeClipUsageRecord {
	return {
		id: row.id,
		episodeId: row.episodeId,
		archiveSourceId: row.archiveSourceId,
		archiveSegmentId: row.archiveSegmentId ?? null,
		sourceStartMs: row.sourceStartMs,
		sourceEndMs: row.sourceEndMs,
		timelineStartMs: row.timelineStartMs,
		timelineEndMs: row.timelineEndMs,
		originAttribution: safeJsonParse<CanonicalOriginAttribution | null>(row.originAttributionJson, null),
		createdAt: row.createdAt
	};
}

export interface CreateSeriesInput {
	id?: string;
	slug?: string;
	title: string;
	description?: string;
	language?: string;
	targetDurationSec?: number;
	topicTags?: string[];
	difficultyLevel?: string;
	cubiCollectionId?: string | null;
	metadata?: Record<string, unknown>;
}

export function createSeries(dbInput: SeriesDbInput, input: CreateSeriesInput): SeriesRecord {
	const { db } = resolveSeriesDb(dbInput);
	const title = input.title?.trim();
	if (!title) throw new Error('series_title_required');
	const slug = slugifySeriesSlug(input.slug?.trim() || title);
	const existingBySlug = db.select().from(schema.series).where(eq(schema.series.slug, slug)).get();
	if (existingBySlug) {
		throw new Error(`series_slug_already_exists:${slug}`);
	}

	const id = input.id?.trim() || `ser_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
	const now = new Date().toISOString();
	const language = (input.language?.trim() || 'en').toLowerCase();
	const targetDurationSec = validateTargetDurationSec(input.targetDurationSec, 900);
	const topicTags = (input.topicTags ?? []).map((t) => t.trim()).filter(Boolean);

	db.insert(schema.series)
		.values({
			id,
			slug,
			title,
			description: input.description?.trim() ?? '',
			language,
			targetDurationSec,
			topicTagsJson: JSON.stringify(topicTags),
			difficultyLevel: input.difficultyLevel?.trim() || 'introductory',
			cubiCollectionId: input.cubiCollectionId?.trim() || null,
			metadataJson: JSON.stringify(input.metadata ?? {}),
			createdAt: now,
			updatedAt: now
		})
		.run();

	const created = db.select().from(schema.series).where(eq(schema.series.id, id)).get();
	if (!created) throw new Error('series_create_failed');
	return mapSeriesRow(created);
}

export function getSeries(
	dbInput: SeriesDbInput,
	idOrSlug: string
): { series: SeriesRecord; episodes: EpisodeRecord[] } | null {
	const { db } = resolveSeriesDb(dbInput);
	const clean = idOrSlug.trim();
	const row =
		db.select().from(schema.series).where(eq(schema.series.id, clean)).get() ??
		db.select().from(schema.series).where(eq(schema.series.slug, clean)).get();
	if (!row) return null;

	const episodeRows = db
		.select()
		.from(schema.episodes)
		.where(eq(schema.episodes.seriesId, row.id))
		.orderBy(asc(schema.episodes.seasonNumber), asc(schema.episodes.episodeNumber))
		.all();
	return {
		series: mapSeriesRow(row),
		episodes: episodeRows.map(mapEpisodeRow)
	};
}

export function listSeries(dbInput: SeriesDbInput, limit = 100): SeriesRecord[] {
	const { db } = resolveSeriesDb(dbInput);
	const rows = db
		.select()
		.from(schema.series)
		.orderBy(desc(schema.series.updatedAt))
		.limit(Math.max(1, Math.min(500, limit)))
		.all();
	return rows.map(mapSeriesRow);
}

export function updateSeries(
	dbInput: SeriesDbInput,
	seriesId: string,
	patch: Partial<Omit<CreateSeriesInput, 'id' | 'slug'>>
): SeriesRecord {
	const { db } = resolveSeriesDb(dbInput);
	const existing = db.select().from(schema.series).where(eq(schema.series.id, seriesId)).get();
	if (!existing) throw new Error(`series_not_found:${seriesId}`);

	const now = new Date().toISOString();
	const nextDuration =
		patch.targetDurationSec !== undefined
			? validateTargetDurationSec(patch.targetDurationSec, existing.targetDurationSec)
			: existing.targetDurationSec;

	db.update(schema.series)
		.set({
			...(patch.title !== undefined ? { title: patch.title.trim() || existing.title } : {}),
			...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
			...(patch.language !== undefined ? { language: patch.language.trim().toLowerCase() } : {}),
			targetDurationSec: nextDuration,
			...(patch.topicTags !== undefined
				? { topicTagsJson: JSON.stringify(patch.topicTags.map((t) => t.trim()).filter(Boolean)) }
				: {}),
			...(patch.difficultyLevel !== undefined
				? { difficultyLevel: patch.difficultyLevel.trim() || existing.difficultyLevel }
				: {}),
			...(patch.cubiCollectionId !== undefined ? { cubiCollectionId: patch.cubiCollectionId } : {}),
			...(patch.metadata !== undefined ? { metadataJson: JSON.stringify(patch.metadata) } : {}),
			updatedAt: now
		})
		.where(eq(schema.series.id, seriesId))
		.run();

	const updated = db.select().from(schema.series).where(eq(schema.series.id, seriesId)).get();
	if (!updated) throw new Error(`series_not_found:${seriesId}`);
	return mapSeriesRow(updated);
}

export function deleteSeries(dbInput: SeriesDbInput, seriesId: string): boolean {
	const { db } = resolveSeriesDb(dbInput);
	const res = db.delete(schema.series).where(eq(schema.series.id, seriesId)).run();
	return res.changes > 0;
}

export function getEpisode(
	dbInput: SeriesDbInput,
	episodeId: string
): {
	episode: EpisodeRecord;
	modules: EpisodeModuleRecord[];
	clipUsages: EpisodeClipUsageRecord[];
} | null {
	const { db } = resolveSeriesDb(dbInput);
	const row = db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId)).get();
	if (!row) return null;
	const modules = db
		.select()
		.from(schema.episodeModules)
		.where(eq(schema.episodeModules.episodeId, row.id))
		.orderBy(asc(schema.episodeModules.position))
		.all()
		.map(mapModuleRow);
	const clipUsages = db
		.select()
		.from(schema.episodeClipUsages)
		.where(eq(schema.episodeClipUsages.episodeId, row.id))
		.orderBy(asc(schema.episodeClipUsages.timelineStartMs))
		.all()
		.map(mapClipUsageRow);
	return {
		episode: mapEpisodeRow(row),
		modules,
		clipUsages
	};
}

export function listSeriesEpisodes(dbInput: SeriesDbInput, seriesId: string): EpisodeRecord[] {
	const { db } = resolveSeriesDb(dbInput);
	return db
		.select()
		.from(schema.episodes)
		.where(eq(schema.episodes.seriesId, seriesId))
		.orderBy(asc(schema.episodes.seasonNumber), asc(schema.episodes.episodeNumber))
		.all()
		.map(mapEpisodeRow);
}

export function updateEpisode(
	dbInput: SeriesDbInput,
	episodeId: string,
	patch: {
		title?: string;
		synopsis?: string;
		status?: string;
		chapters?: TimelineChapter[];
		publishedContentDid?: string | null;
	}
): EpisodeRecord {
	const { db } = resolveSeriesDb(dbInput);
	const existing = db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId)).get();
	if (!existing) throw new Error(`episode_not_found:${episodeId}`);

	const now = new Date().toISOString();
	db.update(schema.episodes)
		.set({
			...(patch.title !== undefined ? { title: patch.title.trim() || existing.title } : {}),
			...(patch.synopsis !== undefined ? { synopsis: patch.synopsis.trim() } : {}),
			...(patch.status !== undefined ? { status: patch.status.trim() } : {}),
			...(patch.chapters !== undefined
				? { chaptersJson: JSON.stringify(normalizeTimelineChapters(patch.chapters)) }
				: {}),
			...(patch.publishedContentDid !== undefined
				? { publishedContentDid: patch.publishedContentDid }
				: {}),
			updatedAt: now
		})
		.where(eq(schema.episodes.id, episodeId))
		.run();

	const updated = db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId)).get();
	if (!updated) throw new Error(`episode_not_found:${episodeId}`);
	return mapEpisodeRow(updated);
}

export function deleteEpisode(dbInput: SeriesDbInput, episodeId: string): boolean {
	const { db } = resolveSeriesDb(dbInput);
	const res = db.delete(schema.episodes).where(eq(schema.episodes.id, episodeId)).run();
	return res.changes > 0;
}

export interface EpisodeArchiveClipInput {
	archiveSourceId?: string;
	archiveSegmentId?: string;
	sourceStartMs?: number;
	sourceEndMs?: number;
	timelineStartMs?: number;
	timelineEndMs?: number;
	caption?: string;
	transitionIn?: TimelineVideoClip['transitionIn'];
}

export interface EpisodeModuleAssemblyInput {
	position?: number;
	moduleType: string;
	title: string;
	startMs?: number;
	endMs?: number;
	durationSec?: number;
	scriptText?: string;
	voiceId?: string;
	language?: string;
	clips?: EpisodeArchiveClipInput[];
}

export interface AssembleEpisodeFromArchiveInput {
	seriesId: string;
	episodeId?: string;
	episodeNumber?: number;
	seasonNumber?: number;
	title: string;
	synopsis?: string;
	language?: string;
	targetDurationSec?: number;
	prerequisiteEpisodeId?: string | null;
	projectId?: string;
	voiceId?: string;
	modules: EpisodeModuleAssemblyInput[];
	clips?: EpisodeArchiveClipInput[];
}

export interface AssembleEpisodeFromArchiveResult {
	series: SeriesRecord;
	episode: EpisodeRecord;
	modules: EpisodeModuleRecord[];
	clipUsages: EpisodeClipUsageRecord[];
	project: CreatorProject;
	timeline: StudioTimeline;
	chapters: TimelineChapter[];
	voiceSlots: Array<{ position: number; moduleType: string; language: string; voiceId: KokoroVoiceId }>;
	originAttributions: CanonicalOriginAttribution[];
}

interface ValidatedClipRef {
	archiveSource: typeof schema.archiveSources.$inferSelect;
	archiveSegment: typeof schema.archiveSegments.$inferSelect | null;
	originAttribution: CanonicalOriginAttribution;
	provenanceTier: string;
	sourceStartMs: number;
	sourceEndMs: number;
	timelineStartMs: number;
	timelineEndMs: number;
	caption: string;
	transitionIn: TimelineVideoClip['transitionIn'];
	moduleLanguage: string;
}

/**
 * Assemble a modular educational episode (10m/15m or requested modular duration <= 1800s)
 * from commercial-safe (`license_status === 'approved'`) archive sources & segments,
 * creating/updating `episodes`, `episode_modules`, `episode_clip_usages`, and the backing
 * `projects` + `timelines` rows with `chapters[]`, EN/ES captions, and Kokoro-82M voice slots.
 */
export function assembleEpisodeFromArchive(
	dbInput: SeriesDbInput,
	input: AssembleEpisodeFromArchiveInput
): AssembleEpisodeFromArchiveResult {
	const { sqlite, db, store } = resolveSeriesDb(dbInput);
	const seriesRow = db
		.select()
		.from(schema.series)
		.where(eq(schema.series.id, input.seriesId))
		.get();
	if (!seriesRow) {
		throw new Error(`series_not_found:${input.seriesId}`);
	}

	const title = input.title?.trim();
	if (!title) throw new Error('episode_title_required');
	if (!Array.isArray(input.modules) || input.modules.length === 0) {
		throw new Error('episode_modules_required');
	}

	const targetDurationSec = validateTargetDurationSec(
		input.targetDurationSec,
		seriesRow.targetDurationSec || 900
	);
	const episodeLang = (input.language?.trim() || seriesRow.language || 'en').toLowerCase();
	const seasonNumber = Math.max(1, Math.round(input.seasonNumber ?? 1));

	const existingEpisode = input.episodeId
		? db.select().from(schema.episodes).where(eq(schema.episodes.id, input.episodeId)).get()
		: undefined;

	let episodeNumber = input.episodeNumber;
	if (!episodeNumber) {
		if (existingEpisode) {
			episodeNumber = existingEpisode.episodeNumber;
		} else {
			const existingInSeries = db
				.select({ episodeNumber: schema.episodes.episodeNumber })
				.from(schema.episodes)
				.where(eq(schema.episodes.seriesId, seriesRow.id))
				.all();
			episodeNumber =
				existingInSeries.reduce((maxN, r) => Math.max(maxN, r.episodeNumber), 0) + 1;
		}
	}

	// Resolve & enforce PR #53 license firewall on every referenced archive clip BEFORE mutating DB
	const resolveAndValidateClip = (
		rawClip: EpisodeArchiveClipInput,
		defaultStartMs: number,
		moduleLang: string
	): ValidatedClipRef => {
		let segRow: typeof schema.archiveSegments.$inferSelect | null = null;
		if (rawClip.archiveSegmentId) {
			const foundSeg = db
				.select()
				.from(schema.archiveSegments)
				.where(eq(schema.archiveSegments.id, rawClip.archiveSegmentId))
				.get();
			if (!foundSeg) {
				throw new Error(`archive_segment_not_found:${rawClip.archiveSegmentId}`);
			}
			segRow = foundSeg;
		}

		const resolvedSourceId = rawClip.archiveSourceId?.trim() || segRow?.sourceId;
		if (!resolvedSourceId) {
			throw new Error('archive_source_or_segment_id_required');
		}
		if (segRow && rawClip.archiveSourceId && segRow.sourceId !== rawClip.archiveSourceId) {
			throw new Error(
				`archive_segment_source_mismatch:${rawClip.archiveSegmentId}:${rawClip.archiveSourceId}`
			);
		}

		const srcRow = db
			.select()
			.from(schema.archiveSources)
			.where(eq(schema.archiveSources.id, resolvedSourceId))
			.get();
		if (!srcRow) {
			throw new Error(`archive_source_not_found:${resolvedSourceId}`);
		}

		// PR #53 hard firewall: strictly reject quarantined or unverified archive sources
		if (srcRow.licenseStatus === 'quarantined') {
			throw new Error(
				`archive_license_quarantined:${srcRow.id}:${srcRow.originLicenseCode ?? 'unknown'}`
			);
		}
		if (srcRow.licenseStatus !== 'approved') {
			throw new Error(`archive_license_not_approved:${srcRow.id}:${srcRow.licenseStatus}`);
		}
		const explicitStatus = inspectDossierExplicitStatus(srcRow.dossierJson);
		const allowExplicit =
			(input as { allowViewerDiscretion?: boolean }).allowViewerDiscretion === true;
		if ((explicitStatus === 'viewer_discretion' && !allowExplicit) || explicitStatus === 'corrupted') {
			throw new Error(`archive_explicit_content_blocked:${srcRow.id}:${explicitStatus}`);
		}

		const parsedOrigin = safeJsonParse<unknown>(srcRow.originAttributionJson, null);
		if (!parsedOrigin) {
			throw new Error(`archive_origin_attribution_missing:${srcRow.id}`);
		}
		const originCheck = validateOriginAttribution(parsedOrigin);
		if (!originCheck.ok) {
			throw new Error(`archive_origin_attribution_invalid:${srcRow.id}:${originCheck.error}`);
		}

		const sourceStartMs = Math.max(
			0,
			Math.round(rawClip.sourceStartMs ?? segRow?.startMs ?? 0)
		);
		const fallbackEndMs =
			segRow?.endMs ??
			(srcRow.durationMs && srcRow.durationMs > sourceStartMs ? srcRow.durationMs : sourceStartMs + 60_000);
		const sourceEndMs = Math.round(rawClip.sourceEndMs ?? fallbackEndMs);
		if (!Number.isFinite(sourceEndMs) || sourceEndMs <= sourceStartMs) {
			throw new Error(
				`archive_clip_invalid_source_range:${srcRow.id}:${sourceStartMs}-${sourceEndMs}`
			);
		}
		if (srcRow.durationMs && srcRow.durationMs > 0 && sourceEndMs > srcRow.durationMs) {
			throw new Error(
				`archive_clip_source_end_exceeds_duration:${srcRow.id}:${sourceEndMs}:${srcRow.durationMs}`
			);
		}

		const clipDurationMs = sourceEndMs - sourceStartMs;
		const timelineStartMs = Math.max(0, Math.round(rawClip.timelineStartMs ?? defaultStartMs));
		const timelineEndMs = Math.round(rawClip.timelineEndMs ?? timelineStartMs + clipDurationMs);
		if (!Number.isFinite(timelineEndMs) || timelineEndMs <= timelineStartMs) {
			throw new Error(
				`archive_clip_invalid_timeline_range:${srcRow.id}:${timelineStartMs}-${timelineEndMs}`
			);
		}

		return {
			archiveSource: srcRow,
			archiveSegment: segRow,
			originAttribution: originCheck.originAttribution,
			provenanceTier: srcRow.provenanceTier || originCheck.originAttribution.custodianRole,
			sourceStartMs,
			sourceEndMs,
			timelineStartMs,
			timelineEndMs,
			caption: rawClip.caption?.trim() || segRow?.text?.trim().slice(0, 200) || '',
			transitionIn: rawClip.transitionIn ?? 'cut',
			moduleLanguage: moduleLang
		};
	};

	const totalTargetMs = targetDurationSec * 1000;
	const defaultModuleSpanMs = Math.max(1000, Math.floor(totalTargetMs / input.modules.length));

	const plannedModules: Array<{
		id: string;
		position: number;
		moduleType: string;
		title: string;
		startMs: number;
		endMs: number;
		scriptText: string;
		voiceId: KokoroVoiceId;
		language: string;
	}> = [];
	const validatedClips: ValidatedClipRef[] = [];

	let modCursorMs = 0;
	const sortedInputModules = [...input.modules].sort(
		(a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER)
	);

	for (let i = 0; i < sortedInputModules.length; i++) {
		const mod = sortedInputModules[i];
		const position = mod.position ?? i + 1;
		const modTitle = mod.title?.trim();
		if (!modTitle) throw new Error(`episode_module_title_required:${i}`);
		const moduleLang = (mod.language?.trim() || episodeLang).toLowerCase();
		const voiceId = resolveKokoroVoiceSlot(moduleLang, mod.voiceId ?? input.voiceId);

		const startMs =
			typeof mod.startMs === 'number' && Number.isFinite(mod.startMs)
				? Math.max(0, Math.round(mod.startMs))
				: modCursorMs;
		const explicitDurMs =
			typeof mod.durationSec === 'number' && Number.isFinite(mod.durationSec) && mod.durationSec > 0
				? Math.round(mod.durationSec * 1000)
				: undefined;
		const fallbackEndMs =
			i === sortedInputModules.length - 1
				? Math.max(startMs + 1000, totalTargetMs)
				: startMs + (explicitDurMs ?? defaultModuleSpanMs);
		const endMs =
			typeof mod.endMs === 'number' && Number.isFinite(mod.endMs)
				? Math.round(mod.endMs)
				: fallbackEndMs;
		if (endMs <= startMs) {
			throw new Error(`episode_module_invalid_range:${modTitle}:${startMs}-${endMs}`);
		}
		if (endMs > MAX_MODULAR_TIMELINE_DURATION_SEC * 1000) {
			throw new Error(`episode_module_exceeds_max_duration:${modTitle}:${endMs}`);
		}

		let clipCursorMs = startMs;
		for (const rawClip of mod.clips ?? []) {
			const validated = resolveAndValidateClip(rawClip, clipCursorMs, moduleLang);
			validatedClips.push(validated);
			clipCursorMs = validated.timelineEndMs;
		}

		plannedModules.push({
			id: `mod_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
			position,
			moduleType: mod.moduleType?.trim() || 'segment',
			title: modTitle,
			startMs,
			endMs,
			scriptText: mod.scriptText?.trim() ?? '',
			voiceId,
			language: moduleLang
		});
		modCursorMs = endMs;
	}

	// Process any flat episode-level clips as well
	let flatClipCursorMs =
		validatedClips.length > 0
			? validatedClips[validatedClips.length - 1].timelineEndMs
			: 0;
	for (const rawClip of input.clips ?? []) {
		const validated = resolveAndValidateClip(rawClip, flatClipCursorMs, episodeLang);
		validatedClips.push(validated);
		flatClipCursorMs = validated.timelineEndMs;
	}

	const chapters: TimelineChapter[] = normalizeTimelineChapters(
		plannedModules.map((m) => ({
			title: m.title,
			startMs: m.startMs,
			endMs: m.endMs,
			moduleType: m.moduleType,
			language: m.language
		}))
	);

	const captionCues: TimelineCaptionCue[] = [];
	for (const m of plannedModules) {
		if (m.scriptText) {
			captionCues.push({
				startMs: m.startMs,
				endMs: m.endMs,
				text: m.scriptText,
				language: m.language
			});
		}
	}
	if (captionCues.length === 0) {
		for (const vc of validatedClips) {
			if (vc.caption) {
				captionCues.push({
					startMs: vc.timelineStartMs,
					endMs: vc.timelineEndMs,
					text: vc.caption,
					language: vc.moduleLanguage
				});
			}
		}
	}

	const now = new Date().toISOString();
	const episodeId =
		existingEpisode?.id ??
		input.episodeId?.trim() ??
		`ep_${randomUUID().replace(/-/g, '').slice(0, 14)}`;

	const tx = sqlite.transaction(() => {
		// 1. Ensure backing CreatorProject exists
		const targetProjectId =
			input.projectId?.trim() ||
			existingEpisode?.projectId ||
			`proj-${seriesRow.slug}-s${seasonNumber}e${episodeNumber}-${episodeId.slice(-6)}`;

		const existingProjRow = db
			.select()
			.from(schema.projects)
			.where(eq(schema.projects.id, targetProjectId))
			.get();

		let project: CreatorProject;
		if (existingProjRow && !existingProjRow.deletedAt) {
			project = JSON.parse(existingProjRow.payloadJson) as CreatorProject;
		} else {
			const slug = slugifySeriesSlug(`${seriesRow.slug}-s${seasonNumber}e${episodeNumber}-${episodeId.slice(-6)}`);
			const sceneId = `sc-01-${episodeId.slice(-6)}`;
			project = {
				id: targetProjectId,
				slug,
				title,
				subtitle: input.synopsis?.trim() || `${seriesRow.title} · S${seasonNumber}E${episodeNumber}`,
				revision: 1,
				bpmRange: 'Spoken',
				targetLufs: -16,
				cubiSiteUrl: resolveDefaultCubiSiteUrl(),
				splits: [
					{
						id: 'sp-primary',
						label: 'Primary Educator',
						role: 'Creator / Educator',
						ocmeRole: 'primary',
						weight: 100
					}
				],
				scenes: [
					{
						id: sceneId,
						index: 0,
						title,
						category: 'short-film',
						genre: 'Educational',
						bpm: 120,
						musicalKey: 'C',
						durationSeconds: targetDurationSec,
						paletteId: 'obsidian-gold',
						paletteAnchors: ['#09090B', '#1C1917', '#C9973B', '#F59E0B'],
						captionCue: title,
						productionNotes: input.synopsis?.trim() || '',
						audioPrompt: '',
						audioPath: null,
						audioProxyPath: null,
						peaksPath: null,
						renderedVisualPath: null
					}
				],
				updatedAt: now
			};
			db.insert(schema.projects)
				.values({
					id: project.id,
					slug: project.slug,
					revision: project.revision,
					payloadJson: JSON.stringify(project),
					updatedAt: now
				})
				.run();
			db.insert(schema.scenes)
				.values({
					id: sceneId,
					projectId: project.id,
					sortOrder: 0,
					title,
					category: 'short-film',
					genre: 'Educational',
					bpm: 120,
					musicalKey: 'C',
					paletteId: 'obsidian-gold',
					captionCue: title,
					updatedAt: now
				})
				.run();
			db.insert(schema.projectSplits)
				.values({
					id: `${project.id}:sp-primary`,
					projectId: project.id,
					sortOrder: 0,
					label: 'Primary Educator',
					role: 'Creator / Educator',
					ocmeRole: 'primary',
					weight: 100
				})
				.run();
		}

		// 2. Build & persist backing StudioTimeline with exact sourceStartMs/sourceEndMs, originAttribution, and chapters[]
		const timelineVideoClips: Array<
			TimelineVideoClip & {
				archiveSourceId: string;
				archiveSegmentId: string | null;
				sourceStartMs: number;
				sourceEndMs: number;
				originAttribution: CanonicalOriginAttribution;
				provenanceTier: string;
			}
		> = validatedClips.map((vc, idx) => ({
			id: `v-ep-${idx + 1}-${randomUUID().slice(0, 6)}`,
			label: `${vc.archiveSource.title}${vc.archiveSegment ? ` [${vc.archiveSegment.segmentIndex}]` : ''}`,
			sourcePath: vc.archiveSource.filePath,
			kind: 'video',
			startSeconds: Number((vc.timelineStartMs / 1000).toFixed(3)),
			durationSeconds: Number(((vc.timelineEndMs - vc.timelineStartMs) / 1000).toFixed(3)),
			trimStartSeconds: Number((vc.sourceStartMs / 1000).toFixed(3)),
			transitionIn: idx === 0 ? 'cut' : vc.transitionIn,
			caption: vc.caption,
			archiveSourceId: vc.archiveSource.id,
			archiveSegmentId: vc.archiveSegment?.id ?? null,
			sourceStartMs: vc.sourceStartMs,
			sourceEndMs: vc.sourceEndMs,
			originAttribution: vc.originAttribution,
			provenanceTier: vc.provenanceTier
		}));

		const existingTl = db
			.select()
			.from(schema.timelines)
			.where(eq(schema.timelines.projectId, project.id))
			.get();
		const nextTlRev = existingTl ? existingTl.revision + 1 : 1;
		const timeline: StudioTimeline = {
			id: existingTl ? (JSON.parse(existingTl.payloadJson) as StudioTimeline).id : `tl-${project.id}`,
			projectId: project.id,
			revision: nextTlRev,
			bpm: 120,
			fps: 30,
			width: 1280,
			height: 720,
			targetLufs: -16,
			videoClips: timelineVideoClips,
			audioClips: existingTl ? (JSON.parse(existingTl.payloadJson) as StudioTimeline).audioClips : [],
			chapters,
			...(captionCues.length > 0 ? { captionCues } : {}),
			lastMasterPath: existingTl
				? (JSON.parse(existingTl.payloadJson) as StudioTimeline).lastMasterPath
				: null,
			updatedAt: now
		};

		if (existingTl) {
			db.update(schema.timelines)
				.set({
					revision: nextTlRev,
					payloadJson: JSON.stringify(timeline),
					updatedAt: now
				})
				.where(and(eq(schema.timelines.projectId, project.id), eq(schema.timelines.revision, existingTl.revision)))
				.run();
		} else {
			db.insert(schema.timelines)
				.values({
					projectId: project.id,
					revision: nextTlRev,
					payloadJson: JSON.stringify(timeline),
					updatedAt: now
				})
				.run();
		}

		// 3. Upsert episode + modules + clip usages
		if (existingEpisode) {
			db.update(schema.episodes)
				.set({
					episodeNumber,
					seasonNumber,
					title,
					synopsis: input.synopsis?.trim() ?? existingEpisode.synopsis,
					language: episodeLang,
					targetDurationSec,
					prerequisiteEpisodeId: input.prerequisiteEpisodeId ?? existingEpisode.prerequisiteEpisodeId,
					projectId: project.id,
					status: 'assembled',
					chaptersJson: JSON.stringify(chapters),
					updatedAt: now
				})
				.where(eq(schema.episodes.id, episodeId))
				.run();
			db.delete(schema.episodeModules).where(eq(schema.episodeModules.episodeId, episodeId)).run();
			db.delete(schema.episodeClipUsages)
				.where(eq(schema.episodeClipUsages.episodeId, episodeId))
				.run();
		} else {
			db.insert(schema.episodes)
				.values({
					id: episodeId,
					seriesId: seriesRow.id,
					episodeNumber,
					seasonNumber,
					title,
					synopsis: input.synopsis?.trim() ?? '',
					language: episodeLang,
					targetDurationSec,
					prerequisiteEpisodeId: input.prerequisiteEpisodeId ?? null,
					projectId: project.id,
					status: 'assembled',
					chaptersJson: JSON.stringify(chapters),
					publishedContentDid: null,
					createdAt: now,
					updatedAt: now
				})
				.run();
		}

		for (const mod of plannedModules) {
			db.insert(schema.episodeModules)
				.values({
					id: mod.id,
					episodeId,
					position: mod.position,
					moduleType: mod.moduleType,
					title: mod.title,
					startMs: mod.startMs,
					endMs: mod.endMs,
					scriptText: mod.scriptText,
					voiceId: mod.voiceId,
					createdAt: now
				})
				.run();
		}

		for (const vc of validatedClips) {
			db.insert(schema.episodeClipUsages)
				.values({
					id: `ecu_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
					episodeId,
					archiveSourceId: vc.archiveSource.id,
					archiveSegmentId: vc.archiveSegment?.id ?? null,
					sourceStartMs: vc.sourceStartMs,
					sourceEndMs: vc.sourceEndMs,
					timelineStartMs: vc.timelineStartMs,
					timelineEndMs: vc.timelineEndMs,
					originAttributionJson: JSON.stringify(vc.originAttribution),
					createdAt: now
				})
				.run();
		}

		db.insert(schema.projectEvents)
			.values({
				projectId: project.id,
				entityKind: 'episode',
				action: 'assemble_episode_from_archive',
				revision: nextTlRev,
				payloadJson: JSON.stringify({
					seriesId: seriesRow.id,
					episodeId,
					targetDurationSec,
					modulesCount: plannedModules.length,
					clipsCount: validatedClips.length
				}),
				inverseJson: null,
				createdAt: now
			})
			.run();

		return { project, timeline };
	});

	const { project, timeline } = tx.immediate();
	const savedEpisode = getEpisode(dbInput, episodeId);
	if (!savedEpisode) throw new Error('episode_assembly_readback_failed');
	if (store) {
		// Ensure store cache stays consistent if accessed via store
		store.getProject(project.id);
	}

	const uniqueOrigins = new Map<string, CanonicalOriginAttribution>();
	for (const vc of validatedClips) {
		uniqueOrigins.set(vc.originAttribution.archiveIdentifier, vc.originAttribution);
	}

	return {
		series: mapSeriesRow(seriesRow),
		episode: savedEpisode.episode,
		modules: savedEpisode.modules,
		clipUsages: savedEpisode.clipUsages,
		project,
		timeline,
		chapters,
		voiceSlots: plannedModules.map((m) => ({
			position: m.position,
			moduleType: m.moduleType,
			language: m.language,
			voiceId: m.voiceId
		})),
		originAttributions: Array.from(uniqueOrigins.values())
	};
}

export interface BatchSeriesRenderPublishInput {
	seriesId: string;
	episodeIds?: string[];
	masteringPreset?: MasteringPresetId;
	siteUrl?: string;
	collectionSlug?: string;
	allocations?: OcmePublishAllocation[];
	executeRender?: boolean;
	executePublish?: boolean;
	runMasterQc?: boolean;
}

export interface PreparedEpisodeBatchItem {
	episodeId: string;
	episodeNumber: number;
	seasonNumber: number;
	title: string;
	language: string;
	targetDurationSec: number;
	projectId: string | null;
	masteringPreset: MasteringPresetId;
	chapters: TimelineChapter[];
	voiceSlots: Array<{ position: number; moduleType: string; voiceId: string | null }>;
	ingredients: C2paOriginAttribution[];
	vttContent: string;
	srtContent: string;
	collectionSlug: string;
	renderedOutputPath?: string;
	c2paClaimSha256?: string | null;
	publishedContentDid?: string | null;
	provenanceManifestSha256?: string | null;
	status: 'prepared' | 'rendered' | 'published' | 'failed';
	error?: string;
}

export interface BatchSeriesRenderPublishResult {
	ok: boolean;
	series: SeriesRecord;
	totalEpisodes: number;
	succeededCount: number;
	failedCount: number;
	episodes: PreparedEpisodeBatchItem[];
}

/**
 * Prepares (and optionally renders/publishes) all or selected episodes in a modular learning series,
 * re-verifying PR #53 approved archive lineage, spoken-edu loudness preset, chapters, VTT/SRT captions,
 * and multi-ingredient C2PA origin attributions.
 */
export async function prepareSeriesBatchRenderPublish(
	dbInput: SeriesDbInput,
	input: BatchSeriesRenderPublishInput
): Promise<BatchSeriesRenderPublishResult> {
	const { db, store } = resolveSeriesDb(dbInput);
	const seriesBundle = getSeries(dbInput, input.seriesId);
	if (!seriesBundle) {
		throw new Error(`series_not_found:${input.seriesId}`);
	}

	const filterIds = input.episodeIds?.length ? new Set(input.episodeIds) : null;
	const targetEpisodes = seriesBundle.episodes.filter((ep) => !filterIds || filterIds.has(ep.id));
	if (targetEpisodes.length === 0) {
		throw new Error(`series_has_no_matching_episodes:${input.seriesId}`);
	}

	const masteringPreset = input.masteringPreset ?? 'spoken-edu';
	const collectionSlug =
		input.collectionSlug?.trim() ||
		seriesBundle.series.cubiCollectionId?.trim() ||
		seriesBundle.series.slug;

	const prepared: PreparedEpisodeBatchItem[] = [];
	let failedCount = 0;

	for (const ep of targetEpisodes) {
		const epBundle = getEpisode(dbInput, ep.id);
		if (!epBundle) continue;

		// Re-verify every clip usage's archive_sources row is still commercial-safe approved,
		// re-validate originAttribution, and verify on-disk .origin.json / SHA-256 when filePath exists.
		const rawIngredients: C2paOriginAttribution[] = [];
		let primaryOrigin: CanonicalOriginAttribution | null = null;
		let lineageError: string | undefined;
		for (const usage of epBundle.clipUsages) {
			const srcRow = db
				.select()
				.from(schema.archiveSources)
				.where(eq(schema.archiveSources.id, usage.archiveSourceId))
				.get();
			if (!srcRow) {
				lineageError = `archive_source_not_found:${usage.archiveSourceId}`;
				break;
			}
			if (srcRow.licenseStatus !== 'approved') {
				lineageError = `archive_license_not_approved:${srcRow.id}:${srcRow.licenseStatus}`;
				break;
			}
			const explicitStatus = inspectDossierExplicitStatus(srcRow.dossierJson);
			const allowExplicit =
				(input as { allowViewerDiscretion?: boolean }).allowViewerDiscretion === true;
			if ((explicitStatus === 'viewer_discretion' && !allowExplicit) || explicitStatus === 'corrupted') {
				lineageError = `archive_explicit_content_blocked:${srcRow.id}:${explicitStatus}`;
				break;
			}
			if (srcRow.durationMs && srcRow.durationMs > 0 && usage.sourceEndMs > srcRow.durationMs) {
				lineageError = `archive_clip_source_end_exceeds_duration:${srcRow.id}:${usage.sourceEndMs}:${srcRow.durationMs}`;
				break;
			}
			const rawOrigin =
				usage.originAttribution ??
				safeJsonParse<unknown>(srcRow.originAttributionJson, null);
			if (!rawOrigin) {
				lineageError = `archive_origin_attribution_missing:${srcRow.id}`;
				break;
			}
			const originValidation = validateOriginAttribution(rawOrigin);
			if (!originValidation.ok) {
				lineageError = `archive_origin_attribution_invalid:${srcRow.id}:${originValidation.error}`;
				break;
			}
			let verifiedOrigin = originValidation.originAttribution;

			if (srcRow.originAttributionJson) {
				const dbOriginCheck = validateOriginAttribution(
					safeJsonParse<unknown>(srcRow.originAttributionJson, null)
				);
				if (!dbOriginCheck.ok) {
					lineageError = `archive_origin_attribution_invalid:${srcRow.id}:${dbOriginCheck.error}`;
					break;
				}
			}

			if (srcRow.filePath && existsSync(srcRow.filePath)) {
				if (srcRow.fileSha256) {
					const actualSha = await streamSha256File(srcRow.filePath);
					if (actualSha.toLowerCase() !== srcRow.fileSha256.toLowerCase()) {
						lineageError = `archive_source_sha256_mismatch:${srcRow.id}`;
						break;
					}
				}
				const sidecar = loadValidatedOriginSidecar(
					srcRow.filePath,
					dirname(resolve(srcRow.filePath))
				);
				if (sidecar.found) {
					if (!sidecar.ok) {
						lineageError = `archive_origin_sidecar_invalid:${srcRow.id}:${sidecar.error}`;
						break;
					}
					if (
						sidecar.originAttribution.licenseCode !== verifiedOrigin.licenseCode ||
						sidecar.originAttribution.archiveIdentifier !== verifiedOrigin.archiveIdentifier ||
						sidecar.originAttribution.originUrl !== verifiedOrigin.originUrl
					) {
						lineageError = `archive_origin_sidecar_mismatch:${srcRow.id}`;
						break;
					}
					verifiedOrigin = sidecar.originAttribution;
				}
			}

			if (!primaryOrigin) {
				primaryOrigin = verifiedOrigin;
			}
			rawIngredients.push({
				...verifiedOrigin,
				sourceStartMs: usage.sourceStartMs,
				sourceEndMs: usage.sourceEndMs,
				provenanceTier: srcRow.provenanceTier || verifiedOrigin.custodianRole
			});
		}
		const ingredients = deduplicateC2paIngredients(rawIngredients);

		const cues: TimelineCaptionCue[] = epBundle.modules
			.filter((m) => m.scriptText.trim().length > 0)
			.map((m) => ({
				startMs: m.startMs,
				endMs: m.endMs,
				text: m.scriptText,
				language: ep.language
			}));

		const vttContent = exportCaptionsToVtt(cues, {
			language: ep.language,
			title: ep.title
		});
		const srtContent = exportCaptionsToSrt(cues, { language: ep.language });

		const item: PreparedEpisodeBatchItem = {
			episodeId: ep.id,
			episodeNumber: ep.episodeNumber,
			seasonNumber: ep.seasonNumber,
			title: ep.title,
			language: ep.language,
			targetDurationSec: ep.targetDurationSec,
			projectId: ep.projectId,
			masteringPreset,
			chapters: ep.chapters,
			voiceSlots: epBundle.modules.map((m) => ({
				position: m.position,
				moduleType: m.moduleType,
				voiceId: m.voiceId
			})),
			ingredients,
			vttContent,
			srtContent,
			collectionSlug,
			publishedContentDid: ep.publishedContentDid,
			status: lineageError ? 'failed' : 'prepared',
			...(lineageError ? { error: lineageError } : {})
		};

		if (lineageError) {
			failedCount += 1;
			prepared.push(item);
			continue;
		}

		if (input.executeRender && ep.projectId) {
			try {
				// Avoid passing redundant duplicate ingredients if timeline.videoClips already carries identical entries
				let timelineClipKeys = new Set<string>();
				try {
					const tlRow = store
						? store.getTimeline(ep.projectId)
						: (() => {
								const row = db
									.select()
									.from(schema.timelines)
									.where(eq(schema.timelines.projectId, ep.projectId))
									.get();
								return row ? (JSON.parse(row.payloadJson) as StudioTimeline) : null;
							})();
					if (tlRow) {
						timelineClipKeys = new Set(
							tlRow.videoClips
								.map((rawClip) => {
									const clipMeta = rawClip as unknown as {
										originAttribution?: C2paOriginAttribution | null;
										sourceStartMs?: number;
										sourceEndMs?: number;
									};
									if (!clipMeta.originAttribution) return null;
									return buildC2paIngredientKey({
										...clipMeta.originAttribution,
										...(typeof clipMeta.sourceStartMs === 'number'
											? { sourceStartMs: clipMeta.sourceStartMs }
											: {}),
										...(typeof clipMeta.sourceEndMs === 'number'
											? { sourceEndMs: clipMeta.sourceEndMs }
											: {})
									});
								})
								.filter((k): k is string => Boolean(k))
						);
					}
				} catch {
					// keep empty set; renderProjectTimeline also deduplicates
				}
				const extraIngredients = ingredients.filter(
					(ing) => !timelineClipKeys.has(buildC2paIngredientKey(ing))
				);

				const rendered = await renderProjectTimeline(ep.projectId, {
					masteringPreset,
					chapters: ep.chapters,
					captionCues: cues,
					captionLanguage: ep.language,
					...(extraIngredients.length > 0 ? { ingredients: extraIngredients } : {}),
					runMasterQc: input.runMasterQc
				});

				let exactClaimSha256 = rendered.receipt.c2paClaimSha256 ?? null;
				if (rendered.receipt.c2paClaimPath && existsSync(rendered.receipt.c2paClaimPath)) {
					try {
						const parsedClaim = JSON.parse(
							readFileSync(rendered.receipt.c2paClaimPath, 'utf8')
						) as { claimSha256?: unknown };
						if (
							typeof parsedClaim.claimSha256 === 'string' &&
							/^[a-f0-9]{64}$/iu.test(parsedClaim.claimSha256)
						) {
							exactClaimSha256 = parsedClaim.claimSha256.toLowerCase();
						}
					} catch {
						// keep receipt c2paClaimSha256
					}
				}

				item.renderedOutputPath = rendered.receipt.outputPath;
				item.c2paClaimSha256 = exactClaimSha256;
				item.status = 'rendered';

				if (input.executePublish) {
					if (!input.allocations || input.allocations.length === 0) {
						throw new Error('batch_publish_requires_allocations');
					}
					const activeStore = store ?? getStudioStore();
					const originCheck = resolveTrustedCubiSiteOrigin(input.siteUrl, activeStore);
					if (!originCheck.ok) {
						throw new Error(originCheck.error);
					}
					const pubRes = await uploadAndPublishToOcme({
						siteUrl: originCheck.origin,
						projectId: ep.projectId,
						renderReceiptId: rendered.receipt.id,
						localFilePath: rendered.receipt.outputPath,
						audioProxyPath: rendered.receipt.audioProxyPath,
						peaksPath: rendered.receipt.peaksPath,
						title: ep.title,
						description: ep.synopsis || undefined,
						genre: 'educational',
						collectionSlug,
						collectionTitle: seriesBundle.series.title,
						allocations: input.allocations,
						originAttribution: primaryOrigin,
						ingredients,
						c2paManifestSha256: exactClaimSha256 ?? undefined,
						store: activeStore
					});
					if (!pubRes.ok || !pubRes.contentDid) {
						throw new Error(pubRes.error || 'episode_publish_failed');
					}
					item.publishedContentDid = pubRes.contentDid;
					item.provenanceManifestSha256 = pubRes.provenanceManifestSha256 ?? null;
					item.status = 'published';
					updateEpisode(dbInput, ep.id, {
						status: 'published',
						publishedContentDid: pubRes.contentDid
					});
				}
			} catch (err) {
				item.status = 'failed';
				item.error = err instanceof Error ? err.message : String(err);
				failedCount += 1;
			}
		}

		prepared.push(item);
	}

	return {
		ok: failedCount === 0,
		series: seriesBundle.series,
		totalEpisodes: prepared.length,
		succeededCount: prepared.length - failedCount,
		failedCount,
		episodes: prepared
	};
}

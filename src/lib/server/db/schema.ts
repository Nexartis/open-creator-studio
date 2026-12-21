// SPDX-License-Identifier: MIT
// Drizzle ORM SQLite schema for Open Creator Studio (local-first persistence).

import { blob, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const projects = sqliteTable(
	'projects',
	{
		id: text('id').primaryKey(),
		slug: text('slug').notNull().unique(),
		revision: integer('revision').notNull().default(1),
		payloadJson: text('payload_json').notNull(),
		deletedAt: text('deleted_at'),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [index('idx_projects_updated_at').on(t.updatedAt)]
);

export const scenes = sqliteTable(
	'scenes',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		sortOrder: integer('sort_order').notNull().default(0),
		title: text('title').notNull(),
		category: text('category').notNull(),
		genre: text('genre').notNull(),
		bpm: integer('bpm').notNull().default(120),
		musicalKey: text('musical_key').notNull().default('Am'),
		paletteId: text('palette_id').notNull().default('obsidian-gold'),
		captionCue: text('caption_cue').notNull().default(''),
		renderedVisualPath: text('rendered_visual_path'),
		audioProxyPath: text('audio_proxy_path'),
		peaksPath: text('peaks_path'),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [index('idx_scenes_project_order').on(t.projectId, t.sortOrder)]
);

export const projectSplits = sqliteTable(
	'project_splits',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		sortOrder: integer('sort_order').notNull().default(0),
		label: text('label').notNull(),
		email: text('email'),
		did: text('did'),
		role: text('role').notNull(),
		ocmeRole: text('ocme_role'),
		weight: integer('weight').notNull().default(0),
		inviteStatus: text('invite_status')
	},
	(t) => [index('idx_project_splits_project').on(t.projectId, t.sortOrder)]
);

export const renderReceipts = sqliteTable(
	'render_receipts',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id').notNull(),
		sceneId: text('scene_id'),
		kind: text('kind').notNull(),
		status: text('status').notNull(),
		outputPath: text('output_path').notNull(),
		audioProxyPath: text('audio_proxy_path'),
		peaksPath: text('peaks_path'),
		sha256: text('sha256').notNull(),
		durationSeconds: real('duration_seconds').notNull(),
		encoder: text('encoder').notNull(),
		colorMeta: text('color_meta').notNull(),
		elapsedSeconds: real('elapsed_seconds').notNull(),
		createdAt: text('created_at').notNull()
	},
	(t) => [index('idx_render_receipts_project_created').on(t.projectId, t.createdAt)]
);

export const localAssets = sqliteTable(
	'local_assets',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id').notNull(),
		sceneId: text('scene_id'),
		engine: text('engine').notNull(),
		kind: text('kind').notNull(),
		prompt: text('prompt').notNull(),
		outputPath: text('output_path').notNull(),
		sha256: text('sha256').notNull(),
		durationSeconds: real('duration_seconds').notNull().default(0),
		elapsedSeconds: real('elapsed_seconds').notNull().default(0),
		hearted: integer('hearted').notNull().default(0),
		metaJson: text('meta_json').notNull().default('{}'),
		createdAt: text('created_at').notNull()
	},
	(t) => [
		index('idx_local_assets_project_created').on(t.projectId, t.createdAt),
		index('idx_local_assets_project_scene').on(t.projectId, t.sceneId),
		index('idx_local_assets_sha256').on(t.sha256),
		index('idx_local_assets_project_path').on(t.projectId, t.outputPath)
	]
);

export const timelines = sqliteTable('timelines', {
	projectId: text('project_id').primaryKey(),
	revision: integer('revision').notNull().default(1),
	payloadJson: text('payload_json').notNull(),
	updatedAt: text('updated_at').notNull()
});

export const attributionGrants = sqliteTable(
	'attribution_grants',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id').notNull(),
		assetId: text('asset_id').notNull(),
		contentDid: text('content_did').notNull(),
		sourceSiteOrigin: text('source_site_origin').notNull(),
		sourceSiteTitle: text('source_site_title'),
		creatorName: text('creator_name').notNull(),
		creatorEmail: text('creator_email').notNull(),
		creatorDid: text('creator_did'),
		licenseRuleId: text('license_rule_id').notNull(),
		policyVersion: text('policy_version').notNull(),
		consentReceiptSha256: text('consent_receipt_sha256').notNull(),
		revShareMode: text('rev_share_mode').notNull(),
		minAudioPoolBps: integer('min_audio_pool_bps').notNull().default(0),
		minVisualPoolBps: integer('min_visual_pool_bps').notNull().default(0),
		allowDjSetDerivative: integer('allow_dj_set_derivative').notNull().default(0),
		allowMusicVideoSync: integer('allow_music_video_sync').notNull().default(0),
		allowOcmeBroadcast: integer('allow_ocme_broadcast').notNull().default(0),
		allowAiTraining: integer('allow_ai_training').notNull().default(0),
		attributionText: text('attribution_text'),
		upstreamSplitsJson: text('upstream_splits_json').notNull().default('[]'),
		importedSha256: text('imported_sha256').notNull(),
		createdAt: text('created_at').notNull()
	},
	(t) => [
		uniqueIndex('idx_attribution_grants_asset_unique').on(t.assetId),
		index('idx_attribution_grants_project').on(t.projectId, t.createdAt)
	]
);

export const publishedReleases = sqliteTable(
	'published_releases',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id').notNull(),
		renderReceiptId: text('render_receipt_id'),
		contentDid: text('content_did').notNull(),
		splitSheetDid: text('split_sheet_did'),
		cubiSiteUrl: text('cubi_site_url').notNull(),
		collectionSlug: text('collection_slug'),
		title: text('title').notNull(),
		mediaType: text('media_type').notNull(),
		remixEnabled: integer('remix_enabled').notNull().default(0),
		publishedShowrunnerSitesJson: text('published_showrunner_sites_json').notNull().default('[]'),
		provenanceManifestSha256: text('provenance_manifest_sha256'),
		createdAt: text('created_at').notNull(),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [
		index('idx_published_releases_project').on(t.projectId, t.updatedAt),
		index('idx_published_releases_content_did').on(t.contentDid)
	]
);

export const ocmeCatalogSites = sqliteTable('ocme_catalog_sites', {
	id: text('id').primaryKey(),
	origin: text('origin').notNull().unique(),
	label: text('label').notNull(),
	enabled: integer('enabled').notNull().default(1),
	lastProbedAt: text('last_probed_at'),
	lastItemCount: integer('last_item_count').notNull().default(0),
	createdAt: text('created_at').notNull()
});

export const usbExportPlans = sqliteTable(
	'usb_export_plans',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id').notNull(),
		status: text('status').notNull(),
		payloadJson: text('payload_json').notNull(),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [index('idx_usb_export_plans_project').on(t.projectId, t.updatedAt)]
);

export const studioJobs = sqliteTable(
	'studio_jobs',
	{
		id: text('id').primaryKey(),
		projectId: text('project_id'),
		kind: text('kind').notNull(),
		status: text('status').notNull().default('queued'),
		progress: real('progress').notNull().default(0),
		payloadJson: text('payload_json').notNull().default('{}'),
		resultJson: text('result_json'),
		error: text('error'),
		createdAt: text('created_at').notNull(),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [index('idx_studio_jobs_status_created').on(t.status, t.createdAt)]
);

export const projectEvents = sqliteTable(
	'project_events',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		projectId: text('project_id').notNull(),
		entityKind: text('entity_kind').notNull(),
		action: text('action').notNull(),
		revision: integer('revision').notNull().default(1),
		payloadJson: text('payload_json').notNull(),
		inverseJson: text('inverse_json'),
		createdAt: text('created_at').notNull()
	},
	(t) => [index('idx_project_events_project').on(t.projectId, t.id)]
);

export const agentReceipts = sqliteTable(
	'agent_receipts',
	{
		id: text('id').primaryKey(),
		sessionId: text('session_id'),
		actionName: text('action_name').notNull(),
		status: text('status').notNull(),
		payloadJson: text('payload_json').notNull(),
		createdAt: text('created_at').notNull()
	},
	(t) => [index('idx_agent_receipts_created').on(t.createdAt)]
);

export const studioMeta = sqliteTable('studio_meta', {
	key: text('key').primaryKey(),
	value: text('value').notNull(),
	updatedAt: text('updated_at').notNull()
});

export const runtimeLocks = sqliteTable('runtime_locks', {
	name: text('name').primaryKey(),
	ownerId: text('owner_id').notNull(),
	expiresAt: integer('expires_at').notNull(),
	updatedAt: text('updated_at').notNull()
});

export const archiveSources = sqliteTable(
	'archive_sources',
	{
		id: text('id').primaryKey(),
		filePath: text('file_path').notNull().unique(),
		fileSha256: text('file_sha256'),
		title: text('title').notNull(),
		language: text('language').notNull().default('en'),
		durationMs: integer('duration_ms'),
		originLicenseCode: text('origin_license_code'),
		originAttributionJson: text('origin_attribution_json'),
		licenseStatus: text('license_status').notNull().default('unverified'),
		provenanceTier: text('provenance_tier'),
		dossierJson: text('dossier_json'),
		intelligenceJson: text('intelligence_json'),
		contactSheetPath: text('contact_sheet_path'),
		status: text('status').notNull().default('pending'),
		errorMessage: text('error_message'),
		analyzedAt: text('analyzed_at'),
		createdAt: text('created_at').notNull(),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [
		index('idx_archive_sources_sha256').on(t.fileSha256),
		index('idx_archive_sources_license_status').on(t.licenseStatus, t.status)
	]
);

export const archiveSegments = sqliteTable(
	'archive_segments',
	{
		id: text('id').primaryKey(),
		sourceId: text('source_id')
			.notNull()
			.references(() => archiveSources.id, { onDelete: 'cascade' }),
		segmentIndex: integer('segment_index').notNull(),
		startMs: integer('start_ms').notNull(),
		endMs: integer('end_ms').notNull(),
		text: text('text').notNull().default(''),
		language: text('language').notNull().default('en'),
		visualSummary: text('visual_summary').notNull().default(''),
		speechRatio: real('speech_ratio'),
		energyRms: real('energy_rms'),
		topicTagsJson: text('topic_tags_json').notNull().default('[]'),
		createdAt: text('created_at').notNull()
	},
	(t) => [index('idx_archive_segments_source_idx').on(t.sourceId, t.segmentIndex)]
);

export const assetEmbeddings = sqliteTable(
	'asset_embeddings',
	{
		id: text('id').primaryKey(),
		sourceId: text('source_id')
			.notNull()
			.references(() => archiveSources.id, { onDelete: 'cascade' }),
		segmentId: text('segment_id').references(() => archiveSegments.id, { onDelete: 'cascade' }),
		modelId: text('model_id').notNull(),
		dimensions: integer('dimensions').notNull(),
		vectorBlob: blob('vector_blob', { mode: 'buffer' }).notNull(),
		createdAt: text('created_at').notNull()
	},
	(t) => [
		index('idx_asset_embeddings_source_model').on(t.sourceId, t.modelId),
		index('idx_asset_embeddings_segment').on(t.segmentId)
	]
);

export const assetSimilarityEdges = sqliteTable(
	'asset_similarity_edges',
	{
		sourceId: text('source_id')
			.notNull()
			.references(() => archiveSources.id, { onDelete: 'cascade' }),
		targetId: text('target_id')
			.notNull()
			.references(() => archiveSources.id, { onDelete: 'cascade' }),
		score: real('score').notNull(),
		modality: text('modality').notNull(),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [
		primaryKey({ columns: [t.sourceId, t.targetId, t.modality] }),
		index('idx_asset_sim_edges_source').on(t.sourceId, t.modality, t.score)
	]
);

export const series = sqliteTable('series', {
	id: text('id').primaryKey(),
	slug: text('slug').notNull().unique(),
	title: text('title').notNull(),
	description: text('description').notNull().default(''),
	language: text('language').notNull().default('en'),
	targetDurationSec: integer('target_duration_sec').notNull().default(900),
	topicTagsJson: text('topic_tags_json').notNull().default('[]'),
	difficultyLevel: text('difficulty_level').notNull().default('introductory'),
	cubiCollectionId: text('cubi_collection_id'),
	metadataJson: text('metadata_json').notNull().default('{}'),
	createdAt: text('created_at').notNull(),
	updatedAt: text('updated_at').notNull()
});

export const episodes = sqliteTable(
	'episodes',
	{
		id: text('id').primaryKey(),
		seriesId: text('series_id')
			.notNull()
			.references(() => series.id, { onDelete: 'cascade' }),
		episodeNumber: integer('episode_number').notNull(),
		seasonNumber: integer('season_number').notNull().default(1),
		title: text('title').notNull(),
		synopsis: text('synopsis').notNull().default(''),
		language: text('language').notNull().default('en'),
		targetDurationSec: integer('target_duration_sec').notNull().default(900),
		prerequisiteEpisodeId: text('prerequisite_episode_id'),
		projectId: text('project_id'),
		status: text('status').notNull().default('draft'),
		chaptersJson: text('chapters_json').notNull().default('[]'),
		publishedContentDid: text('published_content_did'),
		createdAt: text('created_at').notNull(),
		updatedAt: text('updated_at').notNull()
	},
	(t) => [index('idx_episodes_series_order').on(t.seriesId, t.seasonNumber, t.episodeNumber)]
);

export const episodeModules = sqliteTable(
	'episode_modules',
	{
		id: text('id').primaryKey(),
		episodeId: text('episode_id')
			.notNull()
			.references(() => episodes.id, { onDelete: 'cascade' }),
		position: integer('position').notNull(),
		moduleType: text('module_type').notNull(),
		title: text('title').notNull(),
		startMs: integer('start_ms').notNull().default(0),
		endMs: integer('end_ms').notNull().default(0),
		scriptText: text('script_text').notNull().default(''),
		voiceId: text('voice_id'),
		createdAt: text('created_at').notNull()
	},
	(t) => [index('idx_episode_modules_order').on(t.episodeId, t.position)]
);

export const episodeClipUsages = sqliteTable(
	'episode_clip_usages',
	{
		id: text('id').primaryKey(),
		episodeId: text('episode_id')
			.notNull()
			.references(() => episodes.id, { onDelete: 'cascade' }),
		archiveSourceId: text('archive_source_id')
			.notNull()
			.references(() => archiveSources.id, { onDelete: 'restrict' }),
		archiveSegmentId: text('archive_segment_id'),
		sourceStartMs: integer('source_start_ms').notNull(),
		sourceEndMs: integer('source_end_ms').notNull(),
		timelineStartMs: integer('timeline_start_ms').notNull(),
		timelineEndMs: integer('timeline_end_ms').notNull(),
		originAttributionJson: text('origin_attribution_json'),
		createdAt: text('created_at').notNull()
	},
	(t) => [
		index('idx_episode_clip_usages_episode').on(t.episodeId, t.timelineStartMs),
		index('idx_episode_clip_usages_source').on(t.archiveSourceId)
	]
);

// Cloud secrets remain in the OS vault. Public tasks never contain provider handles.
export const mediaConnections = sqliteTable('media_connections', {
	provider: text('provider').primaryKey(),
	enabled: integer('enabled', { mode: 'boolean' }).notNull(),
	account: text('account').notNull(),
	source: text('source').notNull(),
	revision: integer('revision').notNull(),
	updatedAt: text('updated_at').notNull()
});

export const mediaReviews = sqliteTable(
	'media_reviews',
	{
		id: text('id').primaryKey(),
		digest: text('digest').notNull(),
		expiresAt: integer('expires_at').notNull()
	},
	(t) => [index('media_reviews_expiry').on(t.expiresAt)]
);

export const mediaGenerations = sqliteTable(
	'media_generations',
	{
		jobId: text('job_id')
			.primaryKey()
			.references(() => studioJobs.id),
		reviewId: text('review_id').notNull().unique(),
		digest: text('digest').notNull(),
		provider: text('provider').notNull(),
		modelId: text('model_id').notNull(),
		credentialBinding: text('credential_binding').notNull(),
		projectId: text('project_id').notNull(),
		sceneId: text('scene_id'),
		prompt: text('prompt').notNull(),
		startAssetId: text('start_asset_id'),
		duration: integer('duration').notNull(),
		estimateMicros: integer('estimate_micros').notNull(),
		remoteId: text('remote_id'),
		remotePath: text('remote_path'),
		stage: text('stage').notNull(),
		error: text('error'),
		nextPoll: integer('next_poll').notNull(),
		lease: text('lease'),
		deadline: integer('deadline').notNull(),
		revision: integer('revision').notNull().default(0),
		createdAt: text('created_at').notNull()
	},
	(t) => [
		uniqueIndex('media_remote').on(t.provider, t.remoteId),
		index('media_due').on(t.stage, t.nextPoll),
		index('media_project').on(t.projectId, t.createdAt)
	]
);

export const mediaBudgetEntries = sqliteTable(
	'media_budget_entries',
	{
		id: text('id').primaryKey(),
		jobId: text('job_id')
			.unique()
			.references(() => mediaGenerations.jobId),
		day: text('day').notNull(),
		provider: text('provider').notNull(),
		estimateMicros: integer('estimate_micros').notNull(),
		confirmedMicros: integer('confirmed_micros'),
		state: text('state').notNull()
	},
	(t) => [index('media_budget_day').on(t.day, t.state)]
);

export const mediaOutputs = sqliteTable(
	'media_outputs',
	{
		jobId: text('job_id')
			.notNull()
			.references(() => mediaGenerations.jobId),
		outputIndex: integer('output_index').notNull(),
		assetId: text('asset_id').notNull().unique(),
		sha256: text('sha256').notNull()
	},
	(t) => [primaryKey({ columns: [t.jobId, t.outputIndex] })]
);

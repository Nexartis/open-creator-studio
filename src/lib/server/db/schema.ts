// SPDX-License-Identifier: MIT
// Drizzle ORM SQLite schema for Open Creator Studio (local-first persistence).

import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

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

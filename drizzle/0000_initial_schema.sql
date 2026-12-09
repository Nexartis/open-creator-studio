CREATE TABLE `agent_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text,
	`action_name` text NOT NULL,
	`status` text NOT NULL,
	`payload_json` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_agent_receipts_created` ON `agent_receipts` (`created_at`);--> statement-breakpoint
CREATE TABLE `attribution_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`asset_id` text NOT NULL,
	`content_did` text NOT NULL,
	`source_site_origin` text NOT NULL,
	`source_site_title` text,
	`creator_name` text NOT NULL,
	`creator_email` text NOT NULL,
	`creator_did` text,
	`license_rule_id` text NOT NULL,
	`policy_version` text NOT NULL,
	`consent_receipt_sha256` text NOT NULL,
	`rev_share_mode` text NOT NULL,
	`min_audio_pool_bps` integer DEFAULT 0 NOT NULL,
	`min_visual_pool_bps` integer DEFAULT 0 NOT NULL,
	`allow_dj_set_derivative` integer DEFAULT 0 NOT NULL,
	`allow_music_video_sync` integer DEFAULT 0 NOT NULL,
	`allow_ocme_broadcast` integer DEFAULT 0 NOT NULL,
	`allow_ai_training` integer DEFAULT 0 NOT NULL,
	`attribution_text` text,
	`upstream_splits_json` text DEFAULT '[]' NOT NULL,
	`imported_sha256` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_attribution_grants_asset_unique` ON `attribution_grants` (`asset_id`);--> statement-breakpoint
CREATE INDEX `idx_attribution_grants_project` ON `attribution_grants` (`project_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `local_assets` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`scene_id` text,
	`engine` text NOT NULL,
	`kind` text NOT NULL,
	`prompt` text NOT NULL,
	`output_path` text NOT NULL,
	`sha256` text NOT NULL,
	`duration_seconds` real DEFAULT 0 NOT NULL,
	`elapsed_seconds` real DEFAULT 0 NOT NULL,
	`hearted` integer DEFAULT 0 NOT NULL,
	`meta_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_local_assets_project_created` ON `local_assets` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_local_assets_project_scene` ON `local_assets` (`project_id`,`scene_id`);--> statement-breakpoint
CREATE INDEX `idx_local_assets_sha256` ON `local_assets` (`sha256`);--> statement-breakpoint
CREATE INDEX `idx_local_assets_project_path` ON `local_assets` (`project_id`,`output_path`);--> statement-breakpoint
CREATE TABLE `ocme_catalog_sites` (
	`id` text PRIMARY KEY NOT NULL,
	`origin` text NOT NULL,
	`label` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`last_probed_at` text,
	`last_item_count` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ocme_catalog_sites_origin_unique` ON `ocme_catalog_sites` (`origin`);--> statement-breakpoint
CREATE TABLE `project_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_id` text NOT NULL,
	`entity_kind` text NOT NULL,
	`action` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`payload_json` text NOT NULL,
	`inverse_json` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_project_events_project` ON `project_events` (`project_id`,`id`);--> statement-breakpoint
CREATE TABLE `project_splits` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`label` text NOT NULL,
	`email` text,
	`did` text,
	`role` text NOT NULL,
	`ocme_role` text,
	`weight` integer DEFAULT 0 NOT NULL,
	`invite_status` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_project_splits_project` ON `project_splits` (`project_id`,`sort_order`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`payload_json` text NOT NULL,
	`deleted_at` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_slug_unique` ON `projects` (`slug`);--> statement-breakpoint
CREATE INDEX `idx_projects_updated_at` ON `projects` (`updated_at`);--> statement-breakpoint
CREATE TABLE `published_releases` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`render_receipt_id` text,
	`content_did` text NOT NULL,
	`split_sheet_did` text,
	`cubi_site_url` text NOT NULL,
	`collection_slug` text,
	`title` text NOT NULL,
	`media_type` text NOT NULL,
	`remix_enabled` integer DEFAULT 0 NOT NULL,
	`published_showrunner_sites_json` text DEFAULT '[]' NOT NULL,
	`provenance_manifest_sha256` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_published_releases_project` ON `published_releases` (`project_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_published_releases_content_did` ON `published_releases` (`content_did`);--> statement-breakpoint
CREATE TABLE `render_receipts` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`scene_id` text,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`output_path` text NOT NULL,
	`audio_proxy_path` text,
	`peaks_path` text,
	`sha256` text NOT NULL,
	`duration_seconds` real NOT NULL,
	`encoder` text NOT NULL,
	`color_meta` text NOT NULL,
	`elapsed_seconds` real NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_render_receipts_project_created` ON `render_receipts` (`project_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `runtime_locks` (
	`name` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `scenes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`title` text NOT NULL,
	`category` text NOT NULL,
	`genre` text NOT NULL,
	`bpm` integer DEFAULT 120 NOT NULL,
	`musical_key` text DEFAULT 'Am' NOT NULL,
	`palette_id` text DEFAULT 'obsidian-gold' NOT NULL,
	`caption_cue` text DEFAULT '' NOT NULL,
	`rendered_visual_path` text,
	`audio_proxy_path` text,
	`peaks_path` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_scenes_project_order` ON `scenes` (`project_id`,`sort_order`);--> statement-breakpoint
CREATE TABLE `studio_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`kind` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`progress` real DEFAULT 0 NOT NULL,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`result_json` text,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_studio_jobs_status_created` ON `studio_jobs` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `studio_meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `timelines` (
	`project_id` text PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`payload_json` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `usb_export_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`status` text NOT NULL,
	`payload_json` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_usb_export_plans_project` ON `usb_export_plans` (`project_id`,`updated_at`);
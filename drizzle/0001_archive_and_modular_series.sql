CREATE TABLE `archive_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`file_path` text NOT NULL,
	`file_sha256` text,
	`title` text NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`duration_ms` integer,
	`origin_license_code` text,
	`origin_attribution_json` text,
	`license_status` text DEFAULT 'unverified' NOT NULL,
	`provenance_tier` text,
	`dossier_json` text,
	`intelligence_json` text,
	`contact_sheet_path` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`error_message` text,
	`analyzed_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `archive_sources_file_path_unique` ON `archive_sources` (`file_path`);
--> statement-breakpoint
CREATE INDEX `idx_archive_sources_sha256` ON `archive_sources` (`file_sha256`);
--> statement-breakpoint
CREATE INDEX `idx_archive_sources_license_status` ON `archive_sources` (`license_status`,`status`);
--> statement-breakpoint
CREATE TABLE `archive_segments` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`segment_index` integer NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`text` text DEFAULT '' NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`visual_summary` text DEFAULT '' NOT NULL,
	`speech_ratio` real,
	`energy_rms` real,
	`topic_tags_json` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `archive_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_archive_segments_source_idx` ON `archive_segments` (`source_id`,`segment_index`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `archive_segments_fts` USING fts5(
	`segment_id` UNINDEXED,
	`source_id` UNINDEXED,
	`text`,
	`visual_summary`,
	`topic_tags`,
	tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TRIGGER `trg_archive_segments_ai` AFTER INSERT ON `archive_segments` BEGIN
	INSERT INTO `archive_segments_fts`(`segment_id`, `source_id`, `text`, `visual_summary`, `topic_tags`)
	VALUES (NEW.`id`, NEW.`source_id`, NEW.`text`, NEW.`visual_summary`, NEW.`topic_tags_json`);
END;
--> statement-breakpoint
CREATE TRIGGER `trg_archive_segments_au` AFTER UPDATE ON `archive_segments` BEGIN
	DELETE FROM `archive_segments_fts` WHERE `segment_id` = OLD.`id`;
	INSERT INTO `archive_segments_fts`(`segment_id`, `source_id`, `text`, `visual_summary`, `topic_tags`)
	VALUES (NEW.`id`, NEW.`source_id`, NEW.`text`, NEW.`visual_summary`, NEW.`topic_tags_json`);
END;
--> statement-breakpoint
CREATE TRIGGER `trg_archive_segments_ad` AFTER DELETE ON `archive_segments` BEGIN
	DELETE FROM `archive_segments_fts` WHERE `segment_id` = OLD.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `trg_archive_sources_fts_cleanup` AFTER DELETE ON `archive_sources` BEGIN
	DELETE FROM `archive_segments_fts` WHERE `source_id` = OLD.`id`;
END;
--> statement-breakpoint
CREATE TABLE `asset_embeddings` (
	`id` text PRIMARY KEY NOT NULL,
	`source_id` text NOT NULL,
	`segment_id` text,
	`model_id` text NOT NULL,
	`dimensions` integer NOT NULL,
	`vector_blob` blob NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`source_id`) REFERENCES `archive_sources`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`segment_id`) REFERENCES `archive_segments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_asset_embeddings_source_model` ON `asset_embeddings` (`source_id`,`model_id`);
--> statement-breakpoint
CREATE INDEX `idx_asset_embeddings_segment` ON `asset_embeddings` (`segment_id`);
--> statement-breakpoint
CREATE TABLE `asset_similarity_edges` (
	`source_id` text NOT NULL,
	`target_id` text NOT NULL,
	`score` real NOT NULL,
	`modality` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`source_id`, `target_id`, `modality`),
	FOREIGN KEY (`source_id`) REFERENCES `archive_sources`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_id`) REFERENCES `archive_sources`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_asset_sim_edges_source` ON `asset_similarity_edges` (`source_id`,`modality`,`score`);
--> statement-breakpoint
CREATE TABLE `series` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`target_duration_sec` integer DEFAULT 900 NOT NULL,
	`topic_tags_json` text DEFAULT '[]' NOT NULL,
	`difficulty_level` text DEFAULT 'introductory' NOT NULL,
	`cubi_collection_id` text,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `series_slug_unique` ON `series` (`slug`);
--> statement-breakpoint
CREATE TABLE `episodes` (
	`id` text PRIMARY KEY NOT NULL,
	`series_id` text NOT NULL,
	`episode_number` integer NOT NULL,
	`season_number` integer DEFAULT 1 NOT NULL,
	`title` text NOT NULL,
	`synopsis` text DEFAULT '' NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`target_duration_sec` integer DEFAULT 900 NOT NULL,
	`prerequisite_episode_id` text,
	`project_id` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`chapters_json` text DEFAULT '[]' NOT NULL,
	`published_content_did` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`series_id`) REFERENCES `series`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_episodes_series_order` ON `episodes` (`series_id`,`season_number`,`episode_number`);
--> statement-breakpoint
CREATE TABLE `episode_modules` (
	`id` text PRIMARY KEY NOT NULL,
	`episode_id` text NOT NULL,
	`position` integer NOT NULL,
	`module_type` text NOT NULL,
	`title` text NOT NULL,
	`start_ms` integer DEFAULT 0 NOT NULL,
	`end_ms` integer DEFAULT 0 NOT NULL,
	`script_text` text DEFAULT '' NOT NULL,
	`voice_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_episode_modules_order` ON `episode_modules` (`episode_id`,`position`);
--> statement-breakpoint
CREATE TABLE `episode_clip_usages` (
	`id` text PRIMARY KEY NOT NULL,
	`episode_id` text NOT NULL,
	`archive_source_id` text NOT NULL,
	`archive_segment_id` text,
	`source_start_ms` integer NOT NULL,
	`source_end_ms` integer NOT NULL,
	`timeline_start_ms` integer NOT NULL,
	`timeline_end_ms` integer NOT NULL,
	`origin_attribution_json` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`archive_source_id`) REFERENCES `archive_sources`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `idx_episode_clip_usages_episode` ON `episode_clip_usages` (`episode_id`,`timeline_start_ms`);
--> statement-breakpoint
CREATE INDEX `idx_episode_clip_usages_source` ON `episode_clip_usages` (`archive_source_id`);

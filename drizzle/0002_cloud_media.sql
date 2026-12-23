CREATE TABLE `media_budget_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text,
	`day` text NOT NULL,
	`provider` text NOT NULL,
	`estimate_micros` integer NOT NULL,
	`confirmed_micros` integer,
	`state` text NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `media_generations`(`job_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_budget_entries_job_id_unique` ON `media_budget_entries` (`job_id`);--> statement-breakpoint
CREATE INDEX `media_budget_day` ON `media_budget_entries` (`day`,`state`);--> statement-breakpoint
CREATE TABLE `media_connections` (
	`provider` text PRIMARY KEY NOT NULL,
	`enabled` integer NOT NULL,
	`account` text NOT NULL,
	`source` text NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `media_generations` (
	`job_id` text PRIMARY KEY NOT NULL,
	`review_id` text NOT NULL,
	`digest` text NOT NULL,
	`provider` text NOT NULL,
	`model_id` text NOT NULL,
	`credential_binding` text NOT NULL,
	`project_id` text NOT NULL,
	`scene_id` text,
	`prompt` text NOT NULL,
	`start_asset_id` text,
	`duration` integer NOT NULL,
	`estimate_micros` integer NOT NULL,
	`remote_id` text,
	`remote_path` text,
	`stage` text NOT NULL,
	`error` text,
	`next_poll` integer NOT NULL,
	`lease` text,
	`deadline` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `studio_jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_generations_review_id_unique` ON `media_generations` (`review_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `media_remote` ON `media_generations` (`provider`,`remote_id`);--> statement-breakpoint
CREATE INDEX `media_due` ON `media_generations` (`stage`,`next_poll`);--> statement-breakpoint
CREATE INDEX `media_project` ON `media_generations` (`project_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `media_outputs` (
	`job_id` text NOT NULL,
	`output_index` integer NOT NULL,
	`asset_id` text NOT NULL,
	`sha256` text NOT NULL,
	PRIMARY KEY(`job_id`, `output_index`),
	FOREIGN KEY (`job_id`) REFERENCES `media_generations`(`job_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_outputs_asset_id_unique` ON `media_outputs` (`asset_id`);--> statement-breakpoint
CREATE TABLE `media_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`digest` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `media_reviews_expiry` ON `media_reviews` (`expires_at`);

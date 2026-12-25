-- Adopt the original strict sidecar in place so terminal decisions stay authoritative.
CREATE TABLE IF NOT EXISTS `playlist_review_v1` (
	`handoff_id` text PRIMARY KEY NOT NULL,
	`key_hash` text NOT NULL,
	`binding` text NOT NULL,
	`status` text NOT NULL,
	CONSTRAINT "playlist_status" CHECK("playlist_review_v1"."status" IN ('pending', 'approved', 'rejected', 'cancelled'))
) STRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `playlist_review_v1_key_hash_unique` ON `playlist_review_v1` (`key_hash`);

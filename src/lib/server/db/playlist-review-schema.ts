// SPDX-License-Identifier: MIT
import { sql } from 'drizzle-orm';
import { check, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const playlistReviews = sqliteTable('playlist_review_v1', {
	handoffId: text('handoff_id').primaryKey(),
	keyHash: text('key_hash').notNull().unique(),
	binding: text('binding').notNull(),
	status: text('status', { enum: ['pending', 'approved', 'rejected', 'cancelled'] }).notNull()
}, (row) => [
	check('playlist_status', sql`${row.status} IN ('pending', 'approved', 'rejected', 'cancelled')`)
]);

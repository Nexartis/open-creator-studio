// SPDX-License-Identifier: MIT
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolveMigrationsFolder } from './connection';

// Keep the replay ledger separate from the project database, including its journal.
export function openPlaylistReviewDatabase(dbPath: string): Database.Database {
	const db = new Database(dbPath);
	try {
		migrate(drizzle(db), { migrationsFolder: join(resolveMigrationsFolder(), 'playlist-review') });
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

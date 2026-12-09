// SPDX-License-Identifier: MIT
// Hardened SQLite + Drizzle ORM connection factory with WAL, foreign keys, busy timeout,
// pre-migration backups, legacy v0 database upgrade bridging, and programmatic Drizzle migrations.

import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as schema from './schema';

export type StudioDrizzleDb = BetterSQLite3Database<typeof schema>;

export interface StudioDatabaseHandle {
	sqlite: Database.Database;
	db: StudioDrizzleDb;
	dbPath: string;
	close: () => void;
}

export function resolveMigrationsFolder(): string {
	const runtimeRoot = process.env.OPEN_CREATOR_RUNTIME_ROOT?.trim();
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		...(runtimeRoot ? [join(runtimeRoot, 'drizzle')] : []),
		resolve(moduleDir, '..', '..', '..', '..', 'drizzle'),
		resolve(process.cwd(), 'drizzle')
	];
	for (const dir of candidates) {
		if (existsSync(join(dir, 'meta', '_journal.json'))) return dir;
	}
	return resolve(process.cwd(), 'drizzle');
}

function tableExists(sqlite: Database.Database, name: string): boolean {
	const row = sqlite
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(name) as { name?: string } | undefined;
	return Boolean(row?.name);
}

function columnExists(sqlite: Database.Database, table: string, column: string): boolean {
	const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
	return rows.some((r) => r.name === column);
}

function backupBeforeMigration(dbPath: string): void {
	if (!existsSync(dbPath)) return;
	try {
		const size = statSync(dbPath).size;
		if (size <= 0) return;
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const bakPath = `${dbPath}.pre-migrate-${stamp}.bak`;
		copyFileSync(dbPath, bakPath);
	} catch {
		// Best-effort backup; never block startup if filesystem disallows copy
	}
}

/**
 * Upgrades pre-Drizzle v0 databases in-place so existing user databases receive all new columns,
 * normalized tables, and indexes cleanly without failing on existing CREATE TABLE statements.
 */
function bridgeLegacyDatabaseIfNeeded(sqlite: Database.Database, dbPath: string): boolean {
	const hasProjects = tableExists(sqlite, 'projects');
	const hasDrizzleJournal = tableExists(sqlite, '__drizzle_migrations');
	if (!hasProjects || hasDrizzleJournal) return false;

	backupBeforeMigration(dbPath);

	sqlite.transaction(() => {
		if (!columnExists(sqlite, 'projects', 'deleted_at')) {
			sqlite.exec('ALTER TABLE projects ADD COLUMN deleted_at TEXT');
		}
		if (tableExists(sqlite, 'timelines') && !columnExists(sqlite, 'timelines', 'revision')) {
			sqlite.exec('ALTER TABLE timelines ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
		}

		sqlite.exec(`
			CREATE TABLE IF NOT EXISTS scenes (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
				sort_order INTEGER NOT NULL DEFAULT 0,
				title TEXT NOT NULL,
				category TEXT NOT NULL,
				genre TEXT NOT NULL,
				bpm INTEGER NOT NULL DEFAULT 120,
				musical_key TEXT NOT NULL DEFAULT 'Am',
				palette_id TEXT NOT NULL DEFAULT 'obsidian-gold',
				caption_cue TEXT NOT NULL DEFAULT '',
				rendered_visual_path TEXT,
				audio_proxy_path TEXT,
				peaks_path TEXT,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS project_splits (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
				sort_order INTEGER NOT NULL DEFAULT 0,
				label TEXT NOT NULL,
				email TEXT,
				did TEXT,
				role TEXT NOT NULL,
				ocme_role TEXT,
				weight INTEGER NOT NULL DEFAULT 0,
				invite_status TEXT
			);
			CREATE TABLE IF NOT EXISTS studio_jobs (
				id TEXT PRIMARY KEY,
				project_id TEXT,
				kind TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'queued',
				progress REAL NOT NULL DEFAULT 0,
				payload_json TEXT NOT NULL DEFAULT '{}',
				result_json TEXT,
				error TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS project_events (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				project_id TEXT NOT NULL,
				entity_kind TEXT NOT NULL,
				action TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 1,
				payload_json TEXT NOT NULL,
				inverse_json TEXT,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS agent_receipts (
				id TEXT PRIMARY KEY,
				session_id TEXT,
				action_name TEXT NOT NULL,
				status TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS studio_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS runtime_locks (
				name TEXT PRIMARY KEY,
				owner_id TEXT NOT NULL,
				expires_at INTEGER NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_projects_updated_at ON projects(updated_at);
			CREATE INDEX IF NOT EXISTS idx_scenes_project_order ON scenes(project_id, sort_order);
			CREATE INDEX IF NOT EXISTS idx_project_splits_project ON project_splits(project_id, sort_order);
			CREATE INDEX IF NOT EXISTS idx_render_receipts_project_created ON render_receipts(project_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_local_assets_project_created ON local_assets(project_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_local_assets_project_scene ON local_assets(project_id, scene_id);
			CREATE INDEX IF NOT EXISTS idx_local_assets_sha256 ON local_assets(sha256);
			CREATE INDEX IF NOT EXISTS idx_local_assets_project_path ON local_assets(project_id, output_path);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_attribution_grants_asset_unique ON attribution_grants(asset_id);
			CREATE INDEX IF NOT EXISTS idx_attribution_grants_project ON attribution_grants(project_id, created_at);
			CREATE INDEX IF NOT EXISTS idx_published_releases_project ON published_releases(project_id, updated_at);
			CREATE INDEX IF NOT EXISTS idx_published_releases_content_did ON published_releases(content_did);
			CREATE INDEX IF NOT EXISTS idx_usb_export_plans_project ON usb_export_plans(project_id, updated_at);
			CREATE INDEX IF NOT EXISTS idx_studio_jobs_status_created ON studio_jobs(status, created_at);
			CREATE INDEX IF NOT EXISTS idx_project_events_project ON project_events(project_id, id);
			CREATE INDEX IF NOT EXISTS idx_agent_receipts_created ON agent_receipts(created_at);
		`);
	})();

	return true;
}

export function openStudioDatabase(dbPath: string): StudioDatabaseHandle {
	mkdirSync(dirname(dbPath), { recursive: true });
	const sqlite = new Database(dbPath);
	sqlite.pragma('journal_mode = WAL');
	sqlite.pragma('foreign_keys = ON');
	sqlite.pragma('busy_timeout = 5000');
	sqlite.pragma('synchronous = NORMAL');
	sqlite.pragma('temp_store = MEMORY');

	const db = drizzle(sqlite, { schema });
	const legacyBridged = bridgeLegacyDatabaseIfNeeded(sqlite, dbPath);

	const migrationsFolder = resolveMigrationsFolder();
	const journalPath = join(migrationsFolder, 'meta', '_journal.json');
	if (!legacyBridged && existsSync(journalPath)) {
		migrate(db, { migrationsFolder });
	} else if (legacyBridged) {
		// Record baseline journal entry matching drizzle's 0000 migration so future migrations (0001+) apply cleanly
		sqlite.exec(`
			CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
				id SERIAL PRIMARY KEY,
				hash text NOT NULL,
				created_at numeric
			);
		`);
		const countRow = sqlite.prepare('SELECT COUNT(*) as c FROM "__drizzle_migrations"').get() as {
			c: number;
		};
		if (countRow.c === 0) {
			let hash = 'legacy-v0-bridged';
			let when = Date.now();
			if (existsSync(journalPath)) {
				try {
					const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
						entries?: Array<{ tag: string; when: number }>;
					};
					const first = journal.entries?.[0];
					if (first) {
						when = first.when;
						const sqlFile = join(migrationsFolder, `${first.tag}.sql`);
						if (existsSync(sqlFile)) {
							hash = createHash('sha256').update(readFileSync(sqlFile, 'utf8')).digest('hex');
						}
					}
				} catch {
					// keep fallback hash/timestamp
				}
			}
			sqlite
				.prepare('INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (?, ?)')
				.run(hash, when);
		}
		if (existsSync(journalPath)) {
			migrate(db, { migrationsFolder });
		}
	}

	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		try {
			sqlite.pragma('wal_checkpoint(TRUNCATE)');
		} catch {
			// ignore checkpoint errors on shutdown
		}
		try {
			sqlite.close();
		} catch {
			// already closed
		}
	};

	return { sqlite, db, dbPath, close };
}

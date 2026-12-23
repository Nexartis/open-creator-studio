// SPDX-License-Identifier: MIT
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditAndGcMediaRoot } from '$lib/server/media-gc';
import { buildLibplaceboShaderFilter } from '$lib/server/timeline-render';
import { createIsolatedStudioStore } from '$lib/server/studio-store';
import * as schema from '$lib/server/db/schema';
import { eq } from 'drizzle-orm';

describe('Phase 2: Drizzle ORM SQLite Persistence, Migrations, CAS, Zero-LIMIT Lineage & Media GC', () => {
	it('configures WAL, foreign_keys=ON, busy_timeout>=5000 and syncs normalized scenes & splits', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-p2-drizzle-'));
		try {
			const store = createIsolatedStudioStore(join(dir, 'studio.db'));
			try {
				expect(String(store.sqlite.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
				expect(Number(store.sqlite.pragma('foreign_keys', { simple: true }))).toBe(1);
				expect(Number(store.sqlite.pragma('busy_timeout', { simple: true }))).toBeGreaterThanOrEqual(5000);

				const proj = store.createProject({ title: 'Drizzle Studio Release', category: 'dj-set' });
				const sceneRows = store.drizzleDb
					.select()
					.from(schema.scenes)
					.where(eq(schema.scenes.projectId, proj.id))
					.all();
				const splitRows = store.drizzleDb
					.select()
					.from(schema.projectSplits)
					.where(eq(schema.projectSplits.projectId, proj.id))
					.all();
				expect(sceneRows).toHaveLength(2);
				expect(splitRows).toHaveLength(1);

				// Soft-delete starter project and verify it does NOT resurrect on reopen
				expect(store.deleteProject('proj-creator-launch')).toBe(true);
				expect(store.getProject('proj-creator-launch')).toBeNull();
			} finally {
				store.close();
			}

			const reopened = createIsolatedStudioStore(join(dir, 'studio.db'));
			try {
				expect(reopened.getProject('proj-creator-launch')).toBeNull();
				expect(reopened.listProjects().some((p) => p.title === 'Drizzle Studio Release')).toBe(true);
			} finally {
				reopened.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('bridges legacy pre-Drizzle v0 SQLite databases with backup and preserves existing projects', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-p2-legacy-'));
		try {
			const dbPath = join(dir, 'legacy.db');
			const raw = new Database(dbPath);
			raw.exec(`
				CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, revision INTEGER NOT NULL DEFAULT 1, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
				CREATE TABLE render_receipts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, output_path TEXT NOT NULL, audio_proxy_path TEXT, peaks_path TEXT, sha256 TEXT NOT NULL, duration_seconds REAL NOT NULL, encoder TEXT NOT NULL, color_meta TEXT NOT NULL, elapsed_seconds REAL NOT NULL, created_at TEXT NOT NULL);
				CREATE TABLE local_assets (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT, engine TEXT NOT NULL, kind TEXT NOT NULL, prompt TEXT NOT NULL, output_path TEXT NOT NULL, sha256 TEXT NOT NULL, duration_seconds REAL NOT NULL, elapsed_seconds REAL NOT NULL, hearted INTEGER NOT NULL DEFAULT 0, meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
				CREATE TABLE timelines (project_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
				CREATE TABLE attribution_grants (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, asset_id TEXT UNIQUE NOT NULL, content_did TEXT NOT NULL, source_site_origin TEXT NOT NULL, source_site_title TEXT, creator_name TEXT NOT NULL, creator_email TEXT NOT NULL, creator_did TEXT, license_rule_id TEXT NOT NULL, policy_version TEXT NOT NULL, consent_receipt_sha256 TEXT NOT NULL, rev_share_mode TEXT NOT NULL, min_audio_pool_bps INTEGER NOT NULL DEFAULT 0, min_visual_pool_bps INTEGER NOT NULL DEFAULT 0, allow_dj_set_derivative INTEGER NOT NULL DEFAULT 0, allow_music_video_sync INTEGER NOT NULL DEFAULT 0, allow_ocme_broadcast INTEGER NOT NULL DEFAULT 0, allow_ai_training INTEGER NOT NULL DEFAULT 0, attribution_text TEXT, upstream_splits_json TEXT NOT NULL DEFAULT '[]', imported_sha256 TEXT NOT NULL, created_at TEXT NOT NULL);
				CREATE TABLE published_releases (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, render_receipt_id TEXT, content_did TEXT NOT NULL, split_sheet_did TEXT, cubi_site_url TEXT NOT NULL, collection_slug TEXT, title TEXT NOT NULL, media_type TEXT NOT NULL, remix_enabled INTEGER NOT NULL DEFAULT 0, published_showrunner_sites_json TEXT NOT NULL DEFAULT '[]', provenance_manifest_sha256 TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
				CREATE TABLE ocme_catalog_sites (id TEXT PRIMARY KEY, origin TEXT UNIQUE NOT NULL, label TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_probed_at TEXT, last_item_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
				CREATE TABLE usb_export_plans (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
			`);
			raw.prepare('INSERT INTO projects (id, slug, revision, payload_json, updated_at) VALUES (?, ?, ?, ?, ?)').run(
				'proj-legacy-1',
				'legacy-1',
				3,
				JSON.stringify({
					id: 'proj-legacy-1',
					slug: 'legacy-1',
					title: 'Legacy Project',
					subtitle: 'Migrated',
					revision: 3,
					bpmRange: '120 BPM',
					targetLufs: -14,
					cubiSiteUrl: 'https://creatorcubi.link',
					splits: [],
					scenes: [],
					updatedAt: '2026-01-01T00:00:00.000Z'
				}),
				'2026-01-01T00:00:00.000Z'
			);
			raw.close();

			const upgraded = createIsolatedStudioStore(dbPath);
			try {
				expect(upgraded.getProject('proj-legacy-1')?.title).toBe('Legacy Project');
				const backups = readdirSync(dir).filter((f) => f.includes('.pre-migrate-'));
				expect(backups.length).toBeGreaterThanOrEqual(1);
			} finally {
				upgraded.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('enforces timeline optimistic locking, preserves concurrent edits on render master patch, and never creates orphan rows', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-p2-timeline-'));
		try {
			const store = createIsolatedStudioStore(join(dir, 'studio.db'));
			try {
				const proj = store.createProject({ title: 'Timeline CAS Test' });
				const tl0 = store.getTimeline(proj.id);
				expect(tl0.revision).toBe(1);

				// Concurrent user edit bumps revision to 2
				const tl1 = store.saveTimeline(
					{
						...tl0,
						videoClips: [
							{
								id: 'v1',
								label: 'Concurrent Clip',
								sourcePath: '/tmp/a.mp4',
								kind: 'video',
								startSeconds: 0,
								durationSeconds: 3,
								transitionIn: 'cut',
								caption: ''
							}
						]
					},
					{ expectedRevision: 1 }
				);
				expect(tl1.revision).toBe(2);

				// Stale expectedRevision=1 must throw conflict
				expect(() => store.saveTimeline(tl0, { expectedRevision: 1 })).toThrow(/timeline_revision_conflict/);

				const stale = store.patchTimelineLastMasterPath(proj.id, '/tmp/stale.mp4', 1);
				expect(stale.revision).toBe(2);
				expect(stale.lastMasterPath).toBeNull();
				expect(store.getTimeline(proj.id).lastMasterPath).toBeNull();
				const patched = store.patchTimelineLastMasterPath(proj.id, '/tmp/master.mp4', 2);
				expect(patched.revision).toBe(3);
				expect(patched.lastMasterPath).toBe('/tmp/master.mp4');
				expect(patched.videoClips).toHaveLength(1);
				expect(patched.videoClips[0].label).toBe('Concurrent Clip');

				// Nonexistent project getTimeline does NOT persist an orphan row
				const missingTl = store.getTimeline('proj-does-not-exist');
				expect(missingTl.projectId).toBe('proj-does-not-exist');
				const count = store.sqlite
					.prepare("SELECT COUNT(*) as c FROM timelines WHERE project_id = 'proj-does-not-exist'")
					.get() as { c: number };
				expect(count.c).toBe(0);
			} finally {
				store.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('never truncates OCME attribution lineage or folder-scan dedup past 100 assets', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-p2-lineage-'));
		try {
			const store = createIsolatedStudioStore(join(dir, 'studio.db'));
			try {
				const proj = store.createProject({ title: '120-Take Project' });
				for (let i = 0; i < 120; i++) {
					const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
					store.saveLocalAsset({
						id: `asset-${i}`,
						projectId: proj.id,
						sceneId: proj.scenes[0].id,
						engine: 'folder-scan',
						kind: 'audio',
						prompt: `Take ${i}`,
						outputPath: `/media/take-${i}.wav`,
						sha256: `sha-${i}`,
						durationSeconds: 3,
						elapsedSeconds: 0.1,
						hearted: false,
						meta: {},
						createdAt
					});
				}
				// Grant points to the OLDEST asset (#0), which falls outside LIMIT 100 DESC!
				store.saveAttributionGrant({
					id: 'grant-oldest',
					projectId: proj.id,
					assetId: 'asset-0',
					contentDid: 'did:ocme:oldest-stem',
					sourceSiteOrigin: 'https://creatorcubi.link',
					sourceSiteTitle: 'Creator Cubi',
					creatorName: 'Origin Artist',
					creatorEmail: 'origin@example.com',
					creatorDid: null,
					licenseRuleId: 'rule-1',
					policyVersion: 'ocme-license-v1',
					consentReceiptSha256: 'abc123',
					revShareMode: 'fixed_bps',
					minAudioPoolBps: 1500,
					minVisualPoolBps: 0,
					allowDjSetDerivative: true,
					allowMusicVideoSync: true,
					allowOcmeBroadcast: true,
					allowAiTraining: false,
					attributionText: 'Origin Artist',
					upstreamSplits: [],
					importedSha256: 'sha-0',
					createdAt: '2026-01-01T00:00:00.000Z'
				});

				expect(store.listAllProjectAssetPaths(proj.id).size).toBe(120);
				const joined = store.listProjectAttributionWithAssets(proj.id);
				expect(joined).toHaveLength(1);
				expect(joined[0].assetOutputPath).toBe('/media/take-0.wav');
			} finally {
				store.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('audits and garbage-collects unreferenced media files while protecting referenced assets, and resolves built-in shaders', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-p2-gc-'));
		try {
			const mediaRoot = join(dir, 'media');
			const store = createIsolatedStudioStore(join(dir, 'studio.db'));
			try {
				const proj = store.createProject({ title: 'GC Project' });
				const projDir = join(mediaRoot, 'projects', proj.slug, 'assets');
				mkdirSync(projDir, { recursive: true });
				const keptFile = join(projDir, 'kept.wav');
				const orphanFile = join(projDir, 'orphan.wav');
				writeFileSync(keptFile, 'kept-audio');
				writeFileSync(orphanFile, 'orphan-audio');

				store.saveLocalAsset({
					id: 'asset-kept',
					projectId: proj.id,
					sceneId: proj.scenes[0].id,
					engine: 'test',
					kind: 'audio',
					prompt: 'Kept',
					outputPath: keptFile,
					sha256: 'sha-kept',
					durationSeconds: 2,
					elapsedSeconds: 0.1,
					hearted: false,
					meta: {},
					createdAt: new Date().toISOString()
				});

				const dry = auditAndGcMediaRoot({ store, mediaRoot, dryRun: true, minAgeHours: 0 });
				expect(dry.orphanCandidates.map((o) => o.path)).toContain(orphanFile);
				expect(existsSync(orphanFile)).toBe(true);

				const swept = auditAndGcMediaRoot({ store, mediaRoot, dryRun: false, minAgeHours: 0 });
				expect(swept.reclaimedFiles).toContain(orphanFile);
				expect(existsSync(orphanFile)).toBe(false);
				expect(existsSync(keptFile)).toBe(true);

				// Built-in shader preset resolves directly in buildLibplaceboShaderFilter
				const shaderFilter = buildLibplaceboShaderFilter('lunar-v5', mediaRoot);
				expect(shaderFilter).toContain('libplacebo=custom_shader_path=');
				expect(shaderFilter).toContain('lunar-v5.glsl');
			} finally {
				store.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

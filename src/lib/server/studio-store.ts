// SPDX-License-Identifier: MIT
// Drizzle ORM + better-sqlite3 repository facade for Open Creator Studio.
// Provides WAL durability, versioned Drizzle migrations, transactional SQL CAS,
// normalized relational sync (scenes & project_splits), pagination, and zero-LIMIT lineage joins.

import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { and, asc, desc, eq, isNull, or } from 'drizzle-orm';
import { resolveDefaultCubiSiteUrl } from '$lib/studio/config';
import type {
	CreatorProject,
	LocalAssetRecord,
	ProjectCategory,
	RenderReceipt,
	SplitCollaborator,
	StudioScene,
	StudioTimeline,
	UsbExportPlanRecord
} from '$lib/studio/types';
import type { AttributionGrantRecord, PublishedReleaseRecord } from '$lib/studio/dto';
import { openStudioDatabase, type StudioDrizzleDb } from './db/connection';
import * as schema from './db/schema';
import { currentPassedRender } from './render-eligibility';
import { buildStarterProject } from './db/seed';

export type { AttributionGrantRecord };

interface OcmeCatalogSiteRecord {
	id: string;
	origin: string;
	label: string;
	enabled: boolean;
	lastProbedAt: string | null;
	lastItemCount: number;
	createdAt: string;
}

interface ProjectEventRecord {
	id: number;
	projectId: string;
	entityKind: string;
	action: string;
	revision: number;
	payload: unknown;
	inverse: unknown;
	createdAt: string;
}

interface ListPaginationOptions {
	limit?: number;
	offset?: number;
}

export function resolveStudioDataDir(): string {
	const explicit = process.env.OPEN_CREATOR_DATA_DIR?.trim();
	if (explicit) return resolve(explicit);
	if (process.platform === 'darwin') {
		return join(homedir(), 'Library', 'Application Support', 'Open Creator Studio');
	}
	if (process.platform === 'win32') {
		const appData =
			process.env.LOCALAPPDATA?.trim() ||
			process.env.APPDATA?.trim() ||
			join(homedir(), 'AppData', 'Local');
		return join(appData, 'Open Creator Studio', 'data');
	}
	const xdg = process.env.XDG_DATA_HOME?.trim();
	const base = xdg && xdg.length > 0 ? xdg : join(homedir(), '.local', 'share');
	return join(base, 'open-creator-studio', 'data');
}

export function resolveMediaRoot(): string {
	const explicit = process.env.OPEN_CREATOR_MEDIA_ROOT?.trim();
	if (explicit) return resolve(explicit);
	return join(homedir(), 'Media', 'open-creator-studio');
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

class OpenCreatorStore {
	readonly sqlite: Database.Database;
	readonly drizzleDb: StudioDrizzleDb;
	readonly dbPath: string;
	private readonly closeHandle: () => void;

	constructor(dbPath?: string) {
		const targetPath = dbPath ?? join(resolveStudioDataDir(), 'open-creator-studio.db');
		const handle = openStudioDatabase(targetPath);
		this.sqlite = handle.sqlite;
		this.drizzleDb = handle.db;
		this.dbPath = handle.dbPath;
		this.closeHandle = handle.close;
		this.seedStarterProjectOnce();
	}

	close(): void {
		this.closeHandle();
	}

	runTransaction<T>(fn: () => T): T {
		const tx = this.sqlite.transaction(fn);
		return tx.immediate();
	}

	private syncProjectRelations(project: CreatorProject): void {
		this.drizzleDb.delete(schema.scenes).where(eq(schema.scenes.projectId, project.id)).run();
		for (let i = 0; i < project.scenes.length; i++) {
			const sc = project.scenes[i];
			this.drizzleDb
				.insert(schema.scenes)
				.values({
					id: sc.id,
					projectId: project.id,
					sortOrder: sc.index ?? i,
					title: sc.title,
					category: sc.category,
					genre: sc.genre,
					bpm: Math.round(sc.bpm || 120),
					musicalKey: sc.musicalKey || 'Am',
					paletteId: sc.paletteId || 'obsidian-gold',
					captionCue: sc.captionCue || '',
					renderedVisualPath: sc.renderedVisualPath ?? null,
					audioProxyPath: sc.audioProxyPath ?? null,
					peaksPath: sc.peaksPath ?? null,
					updatedAt: project.updatedAt
				})
				.run();
		}

		this.drizzleDb
			.delete(schema.projectSplits)
			.where(eq(schema.projectSplits.projectId, project.id))
			.run();
		for (let i = 0; i < project.splits.length; i++) {
			const sp = project.splits[i];
			this.drizzleDb
				.insert(schema.projectSplits)
				.values({
					id: `${project.id}:${sp.id}`,
					projectId: project.id,
					sortOrder: i,
					label: sp.label,
					email: sp.email ?? null,
					did: sp.did ?? null,
					role: sp.role,
					ocmeRole: sp.ocmeRole ?? null,
					weight: Math.round(sp.weight || 0),
					inviteStatus: sp.registered ? 'registered' : sp.email ? 'invite_pending' : null
				})
				.run();
		}
	}

	private seedStarterProjectOnce(): void {
		const seeded = this.drizzleDb
			.select()
			.from(schema.studioMeta)
			.where(eq(schema.studioMeta.key, 'starter_seeded_v1'))
			.get();
		if (seeded) return;

		this.runTransaction(() => {
			const again = this.drizzleDb
				.select()
				.from(schema.studioMeta)
				.where(eq(schema.studioMeta.key, 'starter_seeded_v1'))
				.get();
			if (again) return;

			const starter = buildStarterProject();
			const existing = this.drizzleDb
				.select({ id: schema.projects.id })
				.from(schema.projects)
				.where(eq(schema.projects.id, starter.id))
				.get();

			if (!existing) {
				this.drizzleDb
					.insert(schema.projects)
					.values({
						id: starter.id,
						slug: starter.slug,
						revision: starter.revision,
						payloadJson: JSON.stringify(starter),
						updatedAt: starter.updatedAt
					})
					.run();
				this.syncProjectRelations(starter);
			}
			this.drizzleDb
				.insert(schema.studioMeta)
				.values({
					key: 'starter_seeded_v1',
					value: '1',
					updatedAt: new Date().toISOString()
				})
				.onConflictDoNothing()
				.run();
		});
	}

	getMeta(key: string): string | null {
		const row = this.drizzleDb
			.select({ value: schema.studioMeta.value })
			.from(schema.studioMeta)
			.where(eq(schema.studioMeta.key, key))
			.get();
		return row?.value ?? null;
	}

	setMeta(key: string, value: string): void {
		const now = new Date().toISOString();
		this.drizzleDb
			.insert(schema.studioMeta)
			.values({ key, value, updatedAt: now })
			.onConflictDoUpdate({
				target: schema.studioMeta.key,
				set: { value, updatedAt: now }
			})
			.run();
	}

	listProjects(options?: ListPaginationOptions): CreatorProject[] {
		const limit = Math.max(1, Math.min(500, options?.limit ?? 200));
		const offset = Math.max(0, options?.offset ?? 0);
		const rows = this.drizzleDb
			.select({ payloadJson: schema.projects.payloadJson })
			.from(schema.projects)
			.where(isNull(schema.projects.deletedAt))
			.orderBy(desc(schema.projects.updatedAt))
			.limit(limit)
			.offset(offset)
			.all();
		return rows.map((r) => JSON.parse(r.payloadJson) as CreatorProject);
	}

	getLatestProjectCubiUrl(): string {
		const row = this.drizzleDb
			.select({ payloadJson: schema.projects.payloadJson })
			.from(schema.projects)
			.where(isNull(schema.projects.deletedAt))
			.orderBy(desc(schema.projects.updatedAt))
			.limit(1)
			.get();
		if (!row) return resolveDefaultCubiSiteUrl();
		const parsed = safeJsonParse<Partial<CreatorProject>>(row.payloadJson, {});
		return parsed.cubiSiteUrl?.trim() || resolveDefaultCubiSiteUrl();
	}

	getProject(id: string): CreatorProject | null {
		const row = this.drizzleDb
			.select({ payloadJson: schema.projects.payloadJson })
			.from(schema.projects)
			.where(and(eq(schema.projects.id, id), isNull(schema.projects.deletedAt)))
			.get();
		return row ? (JSON.parse(row.payloadJson) as CreatorProject) : null;
	}

	deleteProject(id: string): boolean {
		const now = new Date().toISOString();
		const res = this.drizzleDb
			.update(schema.projects)
			.set({ deletedAt: now, updatedAt: now })
			.where(and(eq(schema.projects.id, id), isNull(schema.projects.deletedAt)))
			.run();
		return res.changes > 0;
	}

	createProject(input: {
		title: string;
		category?: ProjectCategory;
		bpm?: number;
		genre?: string;
		cubiSiteUrl?: string;
	}): CreatorProject {
		const title = input.title.trim().slice(0, 120) || 'Untitled Creator Project';
		const bpm = Math.max(
			60,
			Math.min(200, Math.round(input.bpm ?? (input.category === 'dj-set' ? 126 : 120)))
		);
		const category: ProjectCategory = input.category ?? 'music-video';
		const genre =
			input.genre?.trim() ||
			(category === 'dj-set'
				? 'Melodic Techno / House'
				: category === 'short-film'
					? 'Cinematic Score'
					: 'Electronic');
		const slugBase =
			title
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, '-')
				.replace(/^-+|-+$/g, '')
				.slice(0, 40) || 'project';
		const suffix = randomUUID().replace(/-/g, '').slice(0, 8);
		const id = `proj-${slugBase}-${suffix}`;
		const slug = `${slugBase}-${suffix}`;
		const now = new Date().toISOString();

		const palette =
			category === 'action-sports'
				? { id: 'action-cobalt', anchors: ['#071324', '#102A43', '#38BDF8', '#0EA5E9'] }
				: category === 'dj-set'
					? { id: 'violet-stage', anchors: ['#0F0B1A', '#1E1635', '#A78BFA', '#38BDF8'] }
					: category === 'audio-release'
						? { id: 'emerald-signal', anchors: ['#061A17', '#0F2E28', '#10B981', '#34D399'] }
						: { id: 'obsidian-gold', anchors: ['#09090B', '#1C1917', '#C9973B', '#F59E0B'] };

		const defaultLufs = category === 'dj-set' ? -9 : category === 'action-sports' ? -12 : -14;

		const project: CreatorProject = {
			id,
			slug,
			title,
			subtitle: `${genre} · ${bpm} BPM · Created in Human Creativity Studio`,
			revision: 1,
			bpmRange: `${bpm} BPM`,
			targetLufs: defaultLufs,
			cubiSiteUrl: input.cubiSiteUrl?.trim() || resolveDefaultCubiSiteUrl(),
			splits: [
				{
					id: 'creator-lead',
					label: 'Lead Creator',
					role: 'Primary Creator',
					ocmeRole: 'primary',
					weight: 100
				}
			],
			updatedAt: now,
			scenes: [
				{
					id: `sc-01-${suffix}`,
					index: 0,
					title: 'Act 1 · Intro & Hook',
					category,
					genre,
					bpm,
					musicalKey: 'Am',
					durationSeconds: 60,
					paletteId: palette.id,
					paletteAnchors: [...palette.anchors],
					captionCue: title,
					productionNotes: 'Opening visual statement & primary groove.',
					audioPrompt: `${genre}, ${bpm} BPM, A minor. Spacious warm bassline, crisp groove, mastering clarity.`,
					audioPath: null,
					audioProxyPath: null,
					peaksPath: null,
					renderedVisualPath: null
				},
				{
					id: `sc-02-${suffix}`,
					index: 1,
					title: 'Act 2 · Main Drop / Climax',
					category,
					genre,
					bpm,
					musicalKey: 'Am',
					durationSeconds: 90,
					paletteId: palette.id,
					paletteAnchors: [...palette.anchors],
					captionCue: 'Full energy · Beat-locked sequence.',
					productionNotes: 'Peak visual edits, motion clips, and full stereo instrumentation.',
					audioPrompt: `${genre}, ${bpm} BPM, peak section with driving sub-bass, energetic drums, wide harmonic pads.`,
					audioPath: null,
					audioProxyPath: null,
					peaksPath: null,
					renderedVisualPath: null
				}
			]
		};

		this.runTransaction(() => {
			this.drizzleDb
				.insert(schema.projects)
				.values({
					id: project.id,
					slug: project.slug,
					revision: project.revision,
					payloadJson: JSON.stringify(project),
					updatedAt: project.updatedAt
				})
				.run();
			this.syncProjectRelations(project);
		});
		return project;
	}

	updateScene(
		projectId: string,
		sceneId: string,
		expectedRevision: number,
		patch: Partial<StudioScene>
	):
		| { ok: true; project: CreatorProject }
		| { ok: false; status: number; error: string; currentRevision?: number } {
		return this.runTransaction(() => {
			const current = this.getProject(projectId);
			if (!current) return { ok: false, status: 404, error: 'project_not_found' };
			if (current.revision !== expectedRevision) {
				return {
					ok: false,
					status: 409,
					error: 'revision_conflict',
					currentRevision: current.revision
				};
			}
			const idx = current.scenes.findIndex((s) => s.id === sceneId);
			if (idx < 0) return { ok: false, status: 404, error: 'scene_not_found' };

			const nextScene: StudioScene = {
				...current.scenes[idx],
				...patch,
				id: current.scenes[idx].id,
				index: current.scenes[idx].index
			};
			const nextProject: CreatorProject = {
				...current,
				revision: current.revision + 1,
				updatedAt: new Date().toISOString(),
				scenes: current.scenes.map((s, i) => (i === idx ? nextScene : s))
			};
			const res = this.drizzleDb
				.update(schema.projects)
				.set({
					revision: nextProject.revision,
					payloadJson: JSON.stringify(nextProject),
					updatedAt: nextProject.updatedAt
				})
				.where(
					and(
						eq(schema.projects.id, nextProject.id),
						eq(schema.projects.revision, expectedRevision),
						isNull(schema.projects.deletedAt)
					)
				)
				.run();
			if (res.changes !== 1) {
				const latest = this.getProject(projectId);
				return {
					ok: false,
					status: 409,
					error: 'revision_conflict',
					currentRevision: latest?.revision
				};
			}
			this.syncProjectRelations(nextProject);
			return { ok: true, project: nextProject };
		});
	}

	updateProjectMeta(
		projectId: string,
		expectedRevision: number,
		patch: {
			title?: string;
			subtitle?: string;
			targetLufs?: number;
			cubiSiteUrl?: string;
			splits?: SplitCollaborator[];
		}
	):
		| { ok: true; project: CreatorProject }
		| { ok: false; status: number; error: string; currentRevision?: number } {
		return this.runTransaction(() => {
			const current = this.getProject(projectId);
			if (!current) return { ok: false, status: 404, error: 'project_not_found' };
			if (current.revision !== expectedRevision) {
				return {
					ok: false,
					status: 409,
					error: 'revision_conflict',
					currentRevision: current.revision
				};
			}
			const nextProject: CreatorProject = {
				...current,
				...(patch.title !== undefined ? { title: patch.title } : {}),
				...(patch.subtitle !== undefined ? { subtitle: patch.subtitle } : {}),
				...(patch.targetLufs !== undefined ? { targetLufs: patch.targetLufs } : {}),
				...(patch.cubiSiteUrl !== undefined ? { cubiSiteUrl: patch.cubiSiteUrl } : {}),
				...(patch.splits !== undefined ? { splits: patch.splits } : {}),
				revision: current.revision + 1,
				updatedAt: new Date().toISOString()
			};
			const res = this.drizzleDb
				.update(schema.projects)
				.set({
					revision: nextProject.revision,
					payloadJson: JSON.stringify(nextProject),
					updatedAt: nextProject.updatedAt
				})
				.where(
					and(
						eq(schema.projects.id, nextProject.id),
						eq(schema.projects.revision, expectedRevision),
						isNull(schema.projects.deletedAt)
					)
				)
				.run();
			if (res.changes !== 1) {
				const latest = this.getProject(projectId);
				return {
					ok: false,
					status: 409,
					error: 'revision_conflict',
					currentRevision: latest?.revision
				};
			}
			this.syncProjectRelations(nextProject);
			return { ok: true, project: nextProject };
		});
	}

	saveLocalAsset(asset: LocalAssetRecord): void {
		this.drizzleDb
			.insert(schema.localAssets)
			.values({
				id: asset.id,
				projectId: asset.projectId,
				sceneId: asset.sceneId,
				engine: asset.engine,
				kind: asset.kind,
				prompt: asset.prompt,
				outputPath: asset.outputPath,
				sha256: asset.sha256,
				durationSeconds: asset.durationSeconds,
				elapsedSeconds: asset.elapsedSeconds,
				hearted: asset.hearted ? 1 : 0,
				metaJson: JSON.stringify(asset.meta ?? {}),
				createdAt: asset.createdAt
			})
			.onConflictDoUpdate({
				target: schema.localAssets.id,
				set: {
					projectId: asset.projectId,
					sceneId: asset.sceneId,
					engine: asset.engine,
					kind: asset.kind,
					prompt: asset.prompt,
					outputPath: asset.outputPath,
					sha256: asset.sha256,
					durationSeconds: asset.durationSeconds,
					elapsedSeconds: asset.elapsedSeconds,
					hearted: asset.hearted ? 1 : 0,
					metaJson: JSON.stringify(asset.meta ?? {}),
					createdAt: asset.createdAt
				}
			})
			.run();
	}

	private mapAssetRow(r: typeof schema.localAssets.$inferSelect): LocalAssetRecord {
		return {
			id: r.id,
			projectId: r.projectId,
			sceneId: r.sceneId ?? null,
			engine: r.engine,
			kind: r.kind as LocalAssetRecord['kind'],
			prompt: r.prompt,
			outputPath: r.outputPath,
			sha256: r.sha256,
			durationSeconds: Number(r.durationSeconds),
			elapsedSeconds: Number(r.elapsedSeconds),
			hearted: Boolean(r.hearted),
			meta: safeJsonParse<Record<string, unknown>>(r.metaJson, {}),
			createdAt: r.createdAt
		};
	}

	getLocalAsset(id: string): LocalAssetRecord | null {
		const row = this.drizzleDb.select().from(schema.localAssets).where(eq(schema.localAssets.id, id)).get();
		return row ? this.mapAssetRow(row) : null;
	}

	listLocalAssets(projectId?: string, sceneId?: string, options?: ListPaginationOptions): LocalAssetRecord[] {
		const limit = Math.max(1, Math.min(2000, options?.limit ?? 500));
		const offset = Math.max(0, options?.offset ?? 0);
		const rows =
			projectId && sceneId
				? this.drizzleDb
						.select()
						.from(schema.localAssets)
						.where(and(eq(schema.localAssets.projectId, projectId), eq(schema.localAssets.sceneId, sceneId)))
						.orderBy(desc(schema.localAssets.createdAt))
						.limit(limit)
						.offset(offset)
						.all()
				: projectId
					? this.drizzleDb
							.select()
							.from(schema.localAssets)
							.where(eq(schema.localAssets.projectId, projectId))
							.orderBy(desc(schema.localAssets.createdAt))
							.limit(limit)
							.offset(offset)
							.all()
					: this.drizzleDb
							.select()
							.from(schema.localAssets)
							.orderBy(desc(schema.localAssets.createdAt))
							.limit(limit)
							.offset(offset)
							.all();
		return rows.map((r) => this.mapAssetRow(r));
	}

	/**
	 * Returns EVERY registered asset path for a project without LIMIT truncation
	 * (used by folder scanners so deduplication never re-ingests past 100 files).
	 */
	listAllProjectAssetPaths(projectId: string): Set<string> {
		const rows = this.drizzleDb
			.select({ outputPath: schema.localAssets.outputPath })
			.from(schema.localAssets)
			.where(eq(schema.localAssets.projectId, projectId))
			.all();
		return new Set(rows.map((r) => r.outputPath));
	}

	/**
	 * Removes DB records for assets indexed from linked folders that are no longer linked.
	 * Never deletes actual files on disk or native project assets.
	 */
	pruneUnlinkedFolderAssets(activeLinkedPaths: string[]): number {
		const normActive = activeLinkedPaths.map((p) => p.replace(/\\/g, '/').replace(/\/+$/, ''));
		const rows = this.drizzleDb
			.select({ id: schema.localAssets.id, outputPath: schema.localAssets.outputPath })
			.from(schema.localAssets)
			.where(eq(schema.localAssets.engine, 'linked-folder'))
			.all();
		let removed = 0;
		for (const row of rows) {
			const normPath = row.outputPath.replace(/\\/g, '/');
			const stillLinked = normActive.some((dir) => normPath === dir || normPath.startsWith(`${dir}/`));
			if (!stillLinked) {
				this.drizzleDb.delete(schema.localAssets).where(eq(schema.localAssets.id, row.id)).run();
				removed += 1;
			}
		}
		return removed;
	}

	/**
	 * Direct indexed SQL JOIN of attribution_grants -> local_assets with zero LIMIT truncation,
	 * guaranteeing OCME upstream attribution lineage is never dropped past 100 takes.
	 */
	listProjectAttributionWithAssets(
		projectId: string
	): Array<{
		grant: AttributionGrantRecord;
		assetOutputPath: string | null;
		assetSha256: string | null;
		assetDurationSeconds: number | null;
	}> {
		const rows = this.drizzleDb
			.select({
				grant: schema.attributionGrants,
				assetOutputPath: schema.localAssets.outputPath,
				assetSha256: schema.localAssets.sha256,
				assetDurationSeconds: schema.localAssets.durationSeconds
			})
			.from(schema.attributionGrants)
			.leftJoin(
				schema.localAssets,
				and(
					eq(schema.attributionGrants.assetId, schema.localAssets.id),
					eq(schema.attributionGrants.projectId, schema.localAssets.projectId)
				)
			)
			.where(eq(schema.attributionGrants.projectId, projectId))
			.orderBy(desc(schema.attributionGrants.createdAt))
			.all();
		return rows.map((row) => ({
			grant: this.mapAttributionGrantRow(row.grant),
			assetOutputPath: row.assetOutputPath ?? null,
			assetSha256: row.assetSha256 ?? null,
			assetDurationSeconds: row.assetDurationSeconds ?? null
		}));
	}

	deleteLocalAsset(assetId: string): boolean {
		const res = this.drizzleDb
			.delete(schema.localAssets)
			.where(eq(schema.localAssets.id, assetId))
			.run();
		return res.changes > 0;
	}

	setAssetHearted(assetId: string, hearted: boolean): boolean {
		const res = this.drizzleDb
			.update(schema.localAssets)
			.set({ hearted: hearted ? 1 : 0 })
			.where(eq(schema.localAssets.id, assetId))
			.run();
		return res.changes > 0;
	}

	getTimeline(projectId: string, options?: { initialize?: boolean }): StudioTimeline {
		const row = this.drizzleDb
			.select()
			.from(schema.timelines)
			.where(eq(schema.timelines.projectId, projectId))
			.get();
		if (row) {
			const parsed = JSON.parse(row.payloadJson) as StudioTimeline;
			return { ...parsed, revision: row.revision };
		}
		const project = this.getProject(projectId);
		const fresh: StudioTimeline = {
			id: `tl-${projectId}`,
			projectId,
			revision: 1,
			bpm: project?.scenes[0]?.bpm ?? 120,
			fps: 30,
			width: 1280,
			height: 720,
			targetLufs: project?.targetLufs ?? -14,
			videoClips: [],
			audioClips: [],
			lastMasterPath: null,
			updatedAt: new Date().toISOString()
		};
		// Never create orphan timeline rows for nonexistent projects on GET.
		if (project && options?.initialize !== false) {
			this.saveTimeline(fresh);
		}
		return fresh;
	}

	saveTimeline(
		timeline: StudioTimeline,
		options?: { expectedRevision?: number }
	): StudioTimeline {
		return this.runTransaction(() => {
			const existing = this.drizzleDb
				.select({ revision: schema.timelines.revision })
				.from(schema.timelines)
				.where(eq(schema.timelines.projectId, timeline.projectId))
				.get();

			if (
				existing &&
				options?.expectedRevision !== undefined &&
				existing.revision !== options.expectedRevision
			) {
				throw new Error(
					`timeline_revision_conflict:expected=${options.expectedRevision}:actual=${existing.revision}`
				);
			}

			const nextRevision = existing ? existing.revision + 1 : 1;
			const now = new Date().toISOString();
			const next: StudioTimeline = {
				...timeline,
				revision: nextRevision,
				updatedAt: now
			};

			if (existing) {
				const res = this.drizzleDb
					.update(schema.timelines)
					.set({
						revision: nextRevision,
						payloadJson: JSON.stringify(next),
						updatedAt: now
					})
					.where(
						and(
							eq(schema.timelines.projectId, next.projectId),
							eq(schema.timelines.revision, existing.revision)
						)
					)
					.run();
				if (res.changes !== 1) {
					throw new Error('timeline_revision_conflict');
				}
			} else {
				this.drizzleDb
					.insert(schema.timelines)
					.values({
						projectId: next.projectId,
						revision: nextRevision,
						payloadJson: JSON.stringify(next),
						updatedAt: now
					})
					.run();
			}
			return next;
		});
	}

	/**
	 * Keep the receipt for a render that finished after an edit, but never promote
	 * that outdated render to the monitor of a newer cut.
	 */
	patchTimelineLastMasterPath(projectId: string, lastMasterPath: string | null, renderedRevision: number): StudioTimeline {
		return this.runTransaction(() => {
			const latest = this.getTimeline(projectId);
			if (latest.revision !== renderedRevision) return latest;
			return this.saveTimeline(
				{ ...latest, lastMasterPath },
				{ expectedRevision: latest.revision }
			);
		});
	}

	// Persist derivative identities separately from paths and replaceable render rows.
	rememberDerivative(sha256: string) {
		this.setMeta(`studio_derivative_v1:${sha256}`, '1');
	}

	isDerivative(sha256: string) {
		return this.getMeta(`studio_derivative_v1:${sha256}`) === '1';
	}

	saveRenderReceipt(receipt: RenderReceipt): void {
		if (receipt.kind !== 'timeline-master' || receipt.status !== 'completed') {
			this.rememberDerivative(receipt.sha256);
		}
		this.drizzleDb
			.insert(schema.renderReceipts)
			.values({
				id: receipt.id,
				projectId: receipt.projectId,
				sceneId: receipt.sceneId,
				kind: receipt.kind,
				status: receipt.status,
				outputPath: receipt.outputPath,
				audioProxyPath: receipt.audioProxyPath,
				peaksPath: receipt.peaksPath,
				sha256: receipt.sha256,
				durationSeconds: receipt.durationSeconds,
				encoder: receipt.encoder,
				colorMeta: receipt.colorMeta,
				elapsedSeconds: receipt.elapsedSeconds,
				createdAt: receipt.createdAt
			})
			.onConflictDoUpdate({
				target: schema.renderReceipts.id,
				set: {
					status: receipt.status,
					outputPath: receipt.outputPath,
					audioProxyPath: receipt.audioProxyPath,
					peaksPath: receipt.peaksPath,
					sha256: receipt.sha256,
					durationSeconds: receipt.durationSeconds,
					encoder: receipt.encoder,
					colorMeta: receipt.colorMeta,
					elapsedSeconds: receipt.elapsedSeconds
				}
			})
			.run();
	}

	// Use all receipts, including old, renamed or copied proofs outside the UI's first page.
	matchUploadReceipts(path: string, sha256: string, receiptId?: string) {
		const receipts = schema.renderReceipts;
		return this.drizzleDb.select().from(receipts).where(or(
			eq(receipts.outputPath, path),
			eq(receipts.audioProxyPath, path),
			eq(receipts.peaksPath, path),
			eq(receipts.sha256, sha256),
			receiptId ? eq(receipts.id, receiptId) : undefined
		)).all();
	}

	listRenderReceipts(projectId?: string, options?: ListPaginationOptions): RenderReceipt[] {
		const limit = Math.max(1, Math.min(500, options?.limit ?? 30));
		const offset = Math.max(0, options?.offset ?? 0);
		const rows = projectId
			? this.drizzleDb
					.select()
					.from(schema.renderReceipts)
					.where(eq(schema.renderReceipts.projectId, projectId))
					.orderBy(desc(schema.renderReceipts.createdAt))
					.limit(limit)
					.offset(offset)
					.all()
			: this.drizzleDb
					.select()
					.from(schema.renderReceipts)
					.orderBy(desc(schema.renderReceipts.createdAt))
					.limit(limit)
					.offset(offset)
					.all();
		return rows.map((r) => ({
			id: r.id,
			projectId: r.projectId,
			sceneId: r.sceneId ?? null,
			kind: r.kind as RenderReceipt['kind'],
			qcPassed: currentPassedRender(this, r) !== null,
			status: r.status as RenderReceipt['status'],
			outputPath: r.outputPath,
			audioProxyPath: r.audioProxyPath ?? null,
			peaksPath: r.peaksPath ?? null,
			sha256: r.sha256,
			durationSeconds: Number(r.durationSeconds),
			encoder: r.encoder,
			colorMeta: r.colorMeta,
			elapsedSeconds: Number(r.elapsedSeconds),
			createdAt: r.createdAt
		}));
	}

	private mapAttributionGrantRow(
		r: typeof schema.attributionGrants.$inferSelect
	): AttributionGrantRecord {
		const parsed = safeJsonParse<unknown>(r.upstreamSplitsJson, []);
		return {
			id: r.id,
			projectId: r.projectId,
			assetId: r.assetId,
			contentDid: r.contentDid,
			sourceSiteOrigin: r.sourceSiteOrigin,
			sourceSiteTitle: r.sourceSiteTitle ?? null,
			creatorName: r.creatorName,
			creatorEmail: r.creatorEmail,
			creatorDid: r.creatorDid ?? null,
			licenseRuleId: r.licenseRuleId,
			policyVersion: r.policyVersion,
			consentReceiptSha256: r.consentReceiptSha256,
			revShareMode: r.revShareMode,
			minAudioPoolBps: Number(r.minAudioPoolBps ?? 0),
			minVisualPoolBps: Number(r.minVisualPoolBps ?? 0),
			allowDjSetDerivative: Boolean(r.allowDjSetDerivative),
			allowMusicVideoSync: Boolean(r.allowMusicVideoSync),
			allowOcmeBroadcast: Boolean(r.allowOcmeBroadcast),
			allowAiTraining: Boolean(r.allowAiTraining),
			attributionText: r.attributionText ?? null,
			upstreamSplits: Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [],
			importedSha256: r.importedSha256,
			createdAt: r.createdAt
		};
	}

	saveAttributionGrant(grant: AttributionGrantRecord): AttributionGrantRecord {
		const createdAt = grant.createdAt || new Date().toISOString();
		const values = {
			id: grant.id,
			projectId: grant.projectId,
			assetId: grant.assetId,
			contentDid: grant.contentDid,
			sourceSiteOrigin: grant.sourceSiteOrigin,
			sourceSiteTitle: grant.sourceSiteTitle,
			creatorName: grant.creatorName,
			creatorEmail: grant.creatorEmail,
			creatorDid: grant.creatorDid,
			licenseRuleId: grant.licenseRuleId,
			policyVersion: grant.policyVersion,
			consentReceiptSha256: grant.consentReceiptSha256,
			revShareMode: grant.revShareMode,
			minAudioPoolBps: Math.max(0, Math.min(10_000, Math.round(grant.minAudioPoolBps || 0))),
			minVisualPoolBps: Math.max(0, Math.min(10_000, Math.round(grant.minVisualPoolBps || 0))),
			allowDjSetDerivative: grant.allowDjSetDerivative ? 1 : 0,
			allowMusicVideoSync: grant.allowMusicVideoSync ? 1 : 0,
			allowOcmeBroadcast: grant.allowOcmeBroadcast ? 1 : 0,
			allowAiTraining: grant.allowAiTraining ? 1 : 0,
			attributionText: grant.attributionText,
			upstreamSplitsJson: JSON.stringify(grant.upstreamSplits ?? []),
			importedSha256: grant.importedSha256,
			createdAt
		};
		this.drizzleDb
			.insert(schema.attributionGrants)
			.values(values)
			.onConflictDoUpdate({
				target: schema.attributionGrants.assetId,
				set: {
					projectId: values.projectId,
					contentDid: values.contentDid,
					sourceSiteOrigin: values.sourceSiteOrigin,
					sourceSiteTitle: values.sourceSiteTitle,
					creatorName: values.creatorName,
					creatorEmail: values.creatorEmail,
					creatorDid: values.creatorDid,
					licenseRuleId: values.licenseRuleId,
					policyVersion: values.policyVersion,
					consentReceiptSha256: values.consentReceiptSha256,
					revShareMode: values.revShareMode,
					minAudioPoolBps: values.minAudioPoolBps,
					minVisualPoolBps: values.minVisualPoolBps,
					allowDjSetDerivative: values.allowDjSetDerivative,
					allowMusicVideoSync: values.allowMusicVideoSync,
					allowOcmeBroadcast: values.allowOcmeBroadcast,
					allowAiTraining: values.allowAiTraining,
					attributionText: values.attributionText,
					upstreamSplitsJson: values.upstreamSplitsJson,
					importedSha256: values.importedSha256
				}
			})
			.run();
		const saved = this.drizzleDb
			.select()
			.from(schema.attributionGrants)
			.where(eq(schema.attributionGrants.assetId, grant.assetId))
			.get();
		return saved ? this.mapAttributionGrantRow(saved) : { ...grant, createdAt };
	}

	listAttributionGrants(
		projectId?: string,
		options?: ListPaginationOptions
	): AttributionGrantRecord[] {
		const limit = Math.max(1, Math.min(2000, options?.limit ?? 200));
		const offset = Math.max(0, options?.offset ?? 0);
		const rows = projectId
			? this.drizzleDb
					.select()
					.from(schema.attributionGrants)
					.where(eq(schema.attributionGrants.projectId, projectId))
					.orderBy(desc(schema.attributionGrants.createdAt))
					.limit(limit)
					.offset(offset)
					.all()
			: this.drizzleDb
					.select()
					.from(schema.attributionGrants)
					.orderBy(desc(schema.attributionGrants.createdAt))
					.limit(limit)
					.offset(offset)
					.all();
		return rows.map((r) => this.mapAttributionGrantRow(r));
	}

	private mapPublishedReleaseRow(
		r: typeof schema.publishedReleases.$inferSelect
	): PublishedReleaseRecord {
		const parsed = safeJsonParse<unknown>(r.publishedShowrunnerSitesJson, []);
		return {
			id: r.id,
			projectId: r.projectId,
			renderReceiptId: r.renderReceiptId ?? null,
			contentDid: r.contentDid,
			splitSheetDid: r.splitSheetDid ?? null,
			cubiSiteUrl: r.cubiSiteUrl,
			collectionSlug: r.collectionSlug ?? null,
			title: r.title,
			mediaType: r.mediaType,
			remixEnabled: Boolean(r.remixEnabled),
			publishedShowrunnerSites: Array.isArray(parsed)
				? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
				: [],
			provenanceManifestSha256: r.provenanceManifestSha256 ?? null,
			createdAt: r.createdAt,
			updatedAt: r.updatedAt
		};
	}

	// A manifest hash does not identify the master. Track actual release evidence by site and DID.
	private releaseEvidenceKey(origin: string, did: string) {
		return `release_master_v1:${createHash('sha256').update(JSON.stringify([origin, did])).digest('hex')}`;
	}

	rememberReleaseHash(origin: string, did: string, sha256: string) {
		if (!did || !/^[a-f0-9]{64}$/i.test(sha256)) return;
		const key = this.releaseEvidenceKey(origin, did);
		const known = this.getMeta(key);
		const value = sha256.toLowerCase();
		if (known !== value) this.setMeta(key, known ? 'conflict' : value);
	}

	releaseHashConflicts(origin: string, did: string, sha256: string) {
		const known = this.getMeta(this.releaseEvidenceKey(origin, did));
		if (known && known !== sha256) return true;
		const releases = schema.publishedReleases;
		const receipts = schema.renderReceipts;
		const linked = this.drizzleDb.select({ sha256: receipts.sha256 }).from(releases)
			.innerJoin(receipts, eq(receipts.id, releases.renderReceiptId))
			.where(and(eq(releases.contentDid, did), eq(releases.cubiSiteUrl, origin))).all();
		return linked.some((r) => r.sha256 !== sha256);
	}

	savePublishedRelease(
		release: Omit<PublishedReleaseRecord, 'createdAt' | 'updatedAt'> & {
			createdAt?: string;
			updatedAt?: string;
		}
	): PublishedReleaseRecord {
		const now = new Date().toISOString();
		const createdAt = release.createdAt || now;
		const updatedAt = release.updatedAt || now;
		this.drizzleDb
			.insert(schema.publishedReleases)
			.values({
				id: release.id,
				projectId: release.projectId,
				renderReceiptId: release.renderReceiptId,
				contentDid: release.contentDid,
				splitSheetDid: release.splitSheetDid,
				cubiSiteUrl: release.cubiSiteUrl,
				collectionSlug: release.collectionSlug,
				title: release.title,
				mediaType: release.mediaType,
				remixEnabled: release.remixEnabled ? 1 : 0,
				publishedShowrunnerSitesJson: JSON.stringify(release.publishedShowrunnerSites ?? []),
				provenanceManifestSha256: release.provenanceManifestSha256,
				createdAt,
				updatedAt
			})
			.onConflictDoUpdate({
				target: schema.publishedReleases.id,
				set: {
					renderReceiptId: release.renderReceiptId,
					contentDid: release.contentDid,
					splitSheetDid: release.splitSheetDid,
					cubiSiteUrl: release.cubiSiteUrl,
					collectionSlug: release.collectionSlug,
					title: release.title,
					mediaType: release.mediaType,
					remixEnabled: release.remixEnabled ? 1 : 0,
					publishedShowrunnerSitesJson: JSON.stringify(release.publishedShowrunnerSites ?? []),
					provenanceManifestSha256: release.provenanceManifestSha256,
					updatedAt
				}
			})
			.run();
		return {
			...release,
			publishedShowrunnerSites: release.publishedShowrunnerSites ?? [],
			createdAt,
			updatedAt
		};
	}

	listPublishedReleases(
		projectId?: string,
		options?: ListPaginationOptions
	): PublishedReleaseRecord[] {
		const limit = Math.max(1, Math.min(2000, options?.limit ?? 200));
		const offset = Math.max(0, options?.offset ?? 0);
		const rows = projectId
			? this.drizzleDb
					.select()
					.from(schema.publishedReleases)
					.where(eq(schema.publishedReleases.projectId, projectId))
					.orderBy(desc(schema.publishedReleases.updatedAt))
					.limit(limit)
					.offset(offset)
					.all()
			: this.drizzleDb
					.select()
					.from(schema.publishedReleases)
					.orderBy(desc(schema.publishedReleases.updatedAt))
					.limit(limit)
					.offset(offset)
					.all();
		return rows.map((r) => this.mapPublishedReleaseRow(r));
	}

	/**
	 * Collect all recorded Showrunner site DIDs for a Content DID across any matching release rows.
	 */
	getPublishedShowrunnerSites(contentDid: string): string[] {
		const cleanedDid = contentDid.trim();
		if (!cleanedDid) return [];
		const rows = this.drizzleDb
			.select({ publishedShowrunnerSitesJson: schema.publishedReleases.publishedShowrunnerSitesJson })
			.from(schema.publishedReleases)
			.where(eq(schema.publishedReleases.contentDid, cleanedDid))
			.orderBy(desc(schema.publishedReleases.updatedAt))
			.all();
		const sites = new Set<string>();
		for (const row of rows) {
			const parsed = safeJsonParse<unknown>(row.publishedShowrunnerSitesJson, []);
			if (Array.isArray(parsed)) {
				for (const entry of parsed) {
					if (typeof entry === 'string' && entry.trim()) {
						sites.add(entry.trim());
					}
				}
			}
		}
		return Array.from(sites);
	}

	updatePublishedReleaseShowrunners(
		contentDid: string,
		publishedShowrunnerSites: string[],
		options?: { remixEnabled?: boolean; collectionSlug?: string | null }
	): PublishedReleaseRecord | null {
		const cleanedDid = contentDid.trim();
		if (!cleanedDid) return null;
		return this.runTransaction(() => {
			const existing = this.drizzleDb
				.select()
				.from(schema.publishedReleases)
				.where(eq(schema.publishedReleases.contentDid, cleanedDid))
				.orderBy(desc(schema.publishedReleases.updatedAt))
				.limit(1)
				.get();
			if (!existing) return null;
			const deduped = Array.from(
				new Set(publishedShowrunnerSites.map((s) => s.trim()).filter((s) => s.length > 0))
			);
			const now = new Date().toISOString();
			const nextRemix =
				options?.remixEnabled !== undefined
					? options.remixEnabled
						? 1
						: 0
					: existing.remixEnabled;
			const nextCollection =
				options?.collectionSlug !== undefined ? options.collectionSlug : existing.collectionSlug;
			this.drizzleDb
				.update(schema.publishedReleases)
				.set({
					publishedShowrunnerSitesJson: JSON.stringify(deduped),
					remixEnabled: nextRemix,
					collectionSlug: nextCollection,
					updatedAt: now
				})
				.where(eq(schema.publishedReleases.contentDid, cleanedDid))
				.run();
			const updated = this.drizzleDb
				.select()
				.from(schema.publishedReleases)
				.where(eq(schema.publishedReleases.id, existing.id))
				.get();
			return updated ? this.mapPublishedReleaseRow(updated) : null;
		});
	}

	private mapCatalogSiteRow(r: typeof schema.ocmeCatalogSites.$inferSelect): OcmeCatalogSiteRecord {
		return {
			id: r.id,
			origin: r.origin,
			label: r.label,
			enabled: Boolean(r.enabled),
			lastProbedAt: r.lastProbedAt ?? null,
			lastItemCount: Number(r.lastItemCount ?? 0),
			createdAt: r.createdAt
		};
	}

	listCatalogSites(options?: { enabledOnly?: boolean }): OcmeCatalogSiteRecord[] {
		const rows = options?.enabledOnly
			? this.drizzleDb
					.select()
					.from(schema.ocmeCatalogSites)
					.where(eq(schema.ocmeCatalogSites.enabled, 1))
					.orderBy(asc(schema.ocmeCatalogSites.createdAt))
					.all()
			: this.drizzleDb
					.select()
					.from(schema.ocmeCatalogSites)
					.orderBy(asc(schema.ocmeCatalogSites.createdAt))
					.all();
		return rows.map((r) => this.mapCatalogSiteRow(r));
	}

	upsertCatalogSite(input: {
		id?: string;
		origin: string;
		label?: string;
		enabled?: boolean;
		lastProbedAt?: string | null;
		lastItemCount?: number;
	}): OcmeCatalogSiteRecord {
		return this.runTransaction(() => {
			const normalizedOrigin = input.origin.trim().replace(/\/+$/, '');
			const existing = this.drizzleDb
				.select()
				.from(schema.ocmeCatalogSites)
				.where(eq(schema.ocmeCatalogSites.origin, normalizedOrigin))
				.get();
			const now = new Date().toISOString();
			let fallbackLabel = normalizedOrigin;
			try {
				fallbackLabel = new URL(normalizedOrigin).host;
			} catch {
				// keep raw origin as label
			}
			if (existing) {
				const nextLabel = input.label?.trim() || existing.label;
				const nextEnabled =
					input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;
				const nextProbedAt =
					input.lastProbedAt !== undefined ? input.lastProbedAt : existing.lastProbedAt;
				const nextCount =
					input.lastItemCount !== undefined
						? Math.max(0, Math.floor(input.lastItemCount))
						: existing.lastItemCount;
				this.drizzleDb
					.update(schema.ocmeCatalogSites)
					.set({
						label: nextLabel,
						enabled: nextEnabled,
						lastProbedAt: nextProbedAt,
						lastItemCount: nextCount
					})
					.where(eq(schema.ocmeCatalogSites.id, existing.id))
					.run();
				const updated = this.drizzleDb
					.select()
					.from(schema.ocmeCatalogSites)
					.where(eq(schema.ocmeCatalogSites.id, existing.id))
					.get();
				return this.mapCatalogSiteRow(updated!);
			}

			const id =
				input.id?.trim() ||
				`site-${normalizedOrigin
					.replace(/^https?:\/\//i, '')
					.replace(/[^a-z0-9]+/gi, '-')
					.toLowerCase()
					.slice(0, 32)}-${randomUUID().slice(0, 6)}`;
			const label = input.label?.trim() || fallbackLabel;
			const enabled = input.enabled !== false ? 1 : 0;
			const lastProbedAt = input.lastProbedAt ?? null;
			const lastItemCount = Math.max(0, Math.floor(input.lastItemCount ?? 0));
			this.drizzleDb
				.insert(schema.ocmeCatalogSites)
				.values({
					id,
					origin: normalizedOrigin,
					label,
					enabled,
					lastProbedAt,
					lastItemCount,
					createdAt: now
				})
				.run();
			return {
				id,
				origin: normalizedOrigin,
				label,
				enabled: Boolean(enabled),
				lastProbedAt,
				lastItemCount,
				createdAt: now
			};
		});
	}

	removeCatalogSite(idOrOrigin: string): boolean {
		const trimmed = idOrOrigin.trim().replace(/\/+$/, '');
		const res = this.drizzleDb
			.delete(schema.ocmeCatalogSites)
			.where(or(eq(schema.ocmeCatalogSites.id, trimmed), eq(schema.ocmeCatalogSites.origin, trimmed)))
			.run();
		return res.changes > 0;
	}

	setCatalogSiteEnabled(idOrOrigin: string, enabled: boolean): OcmeCatalogSiteRecord | null {
		const trimmed = idOrOrigin.trim().replace(/\/+$/, '');
		const res = this.drizzleDb
			.update(schema.ocmeCatalogSites)
			.set({ enabled: enabled ? 1 : 0 })
			.where(or(eq(schema.ocmeCatalogSites.id, trimmed), eq(schema.ocmeCatalogSites.origin, trimmed)))
			.run();
		if (res.changes === 0) return null;
		const row = this.drizzleDb
			.select()
			.from(schema.ocmeCatalogSites)
			.where(or(eq(schema.ocmeCatalogSites.id, trimmed), eq(schema.ocmeCatalogSites.origin, trimmed)))
			.get();
		return row ? this.mapCatalogSiteRow(row) : null;
	}

	saveUsbExportPlan(plan: UsbExportPlanRecord): UsbExportPlanRecord {
		this.drizzleDb
			.insert(schema.usbExportPlans)
			.values({
				id: plan.id,
				projectId: plan.projectId,
				status: plan.status,
				payloadJson: JSON.stringify(plan),
				updatedAt: plan.updatedAt
			})
			.onConflictDoUpdate({
				target: schema.usbExportPlans.id,
				set: {
					status: plan.status,
					payloadJson: JSON.stringify(plan),
					updatedAt: plan.updatedAt
				}
			})
			.run();
		return plan;
	}

	atomicTransitionUsbPlanStatus(
		planId: string,
		allowedFromStatuses: ReadonlyArray<UsbExportPlanRecord['status']>,
		nextPlan: UsbExportPlanRecord
	): boolean {
		return this.runTransaction(() => {
			const existing = this.drizzleDb
				.select({ status: schema.usbExportPlans.status })
				.from(schema.usbExportPlans)
				.where(eq(schema.usbExportPlans.id, planId))
				.get();
			if (!existing || !allowedFromStatuses.includes(existing.status as UsbExportPlanRecord['status'])) {
				return false;
			}
			const res = this.drizzleDb
				.update(schema.usbExportPlans)
				.set({
					status: nextPlan.status,
					payloadJson: JSON.stringify(nextPlan),
					updatedAt: nextPlan.updatedAt
				})
				.where(
					and(
						eq(schema.usbExportPlans.id, planId),
						eq(schema.usbExportPlans.status, existing.status)
					)
				)
				.run();
			return res.changes === 1;
		});
	}

	getUsbExportPlan(id: string): UsbExportPlanRecord | null {
		const row = this.drizzleDb
			.select({ payloadJson: schema.usbExportPlans.payloadJson })
			.from(schema.usbExportPlans)
			.where(eq(schema.usbExportPlans.id, id))
			.get();
		return row ? (JSON.parse(row.payloadJson) as UsbExportPlanRecord) : null;
	}

	listUsbExportPlans(projectId?: string, options?: ListPaginationOptions): UsbExportPlanRecord[] {
		const limit = Math.max(1, Math.min(200, options?.limit ?? 30));
		const offset = Math.max(0, options?.offset ?? 0);
		const rows = projectId
			? this.drizzleDb
					.select({ payloadJson: schema.usbExportPlans.payloadJson })
					.from(schema.usbExportPlans)
					.where(eq(schema.usbExportPlans.projectId, projectId))
					.orderBy(desc(schema.usbExportPlans.updatedAt))
					.limit(limit)
					.offset(offset)
					.all()
			: this.drizzleDb
					.select({ payloadJson: schema.usbExportPlans.payloadJson })
					.from(schema.usbExportPlans)
					.orderBy(desc(schema.usbExportPlans.updatedAt))
					.limit(limit)
					.offset(offset)
					.all();
		return rows.map((r) => JSON.parse(r.payloadJson) as UsbExportPlanRecord);
	}

	appendProjectEvent(input: {
		projectId: string;
		entityKind: string;
		action: string;
		revision: number;
		payload: unknown;
		inverse?: unknown;
	}): number {
		const res = this.drizzleDb
			.insert(schema.projectEvents)
			.values({
				projectId: input.projectId,
				entityKind: input.entityKind,
				action: input.action,
				revision: input.revision,
				payloadJson: JSON.stringify(input.payload ?? {}),
				inverseJson: input.inverse !== undefined ? JSON.stringify(input.inverse) : null,
				createdAt: new Date().toISOString()
			})
			.returning({ id: schema.projectEvents.id })
			.get();
		return res.id;
	}

	listProjectEvents(projectId: string, limit = 100): ProjectEventRecord[] {
		const rows = this.drizzleDb
			.select()
			.from(schema.projectEvents)
			.where(eq(schema.projectEvents.projectId, projectId))
			.orderBy(desc(schema.projectEvents.id))
			.limit(Math.max(1, Math.min(500, limit)))
			.all();
		return rows.map((r) => ({
			id: r.id,
			projectId: r.projectId,
			entityKind: r.entityKind,
			action: r.action,
			revision: r.revision,
			payload: safeJsonParse(r.payloadJson, {}),
			inverse: safeJsonParse(r.inverseJson, null),
			createdAt: r.createdAt
		}));
	}

	saveAgentReceipt(input: {
		id: string;
		sessionId?: string | null;
		actionName: string;
		status: string;
		payload: unknown;
		createdAt?: string;
	}): void {
		this.drizzleDb
			.insert(schema.agentReceipts)
			.values({
				id: input.id,
				sessionId: input.sessionId ?? null,
				actionName: input.actionName,
				status: input.status,
				payloadJson: JSON.stringify(input.payload ?? {}),
				createdAt: input.createdAt || new Date().toISOString()
			})
			.onConflictDoNothing()
			.run();
	}

	listAgentReceipts(limit = 80): Array<{
		id: string;
		sessionId: string | null;
		actionName: string;
		status: string;
		payload: unknown;
		createdAt: string;
	}> {
		const rows = this.drizzleDb
			.select()
			.from(schema.agentReceipts)
			.orderBy(desc(schema.agentReceipts.createdAt))
			.limit(Math.max(1, Math.min(500, limit)))
			.all();
		return rows.map((r) => ({
			id: r.id,
			sessionId: r.sessionId ?? null,
			actionName: r.actionName,
			status: r.status,
			payload: safeJsonParse(r.payloadJson, {}),
			createdAt: r.createdAt
		}));
	}
}

export type StudioStore = OpenCreatorStore;

let singleton: OpenCreatorStore | null = null;
let shutdownHookRegistered = false;
const trackedIsolatedStores = new Set<OpenCreatorStore>();

export function getStudioStore(): OpenCreatorStore {
	if (!singleton) {
		singleton = new OpenCreatorStore();
		if (!shutdownHookRegistered) {
			shutdownHookRegistered = true;
			const closeOnExit = () => {
				try {
					singleton?.close();
				} catch {
					// ignore shutdown error
				}
			};
			process.once('beforeExit', closeOnExit);
		}
	}
	return singleton;
}

export function resetStudioStoreSingleton(): void {
	if (singleton) {
		singleton.close();
		singleton = null;
	}
	for (const st of trackedIsolatedStores) {
		try {
			st.close();
		} catch {
			// ignore double-close
		}
	}
	trackedIsolatedStores.clear();
}

export function createIsolatedStudioStore(dbPath: string): OpenCreatorStore {
	const store = new OpenCreatorStore(dbPath);
	trackedIsolatedStores.add(store);
	const origClose = store.close.bind(store);
	store.close = () => {
		trackedIsolatedStores.delete(store);
		origClose();
	};
	return store;
}

export function checkMediaRootStatus(): { path: string; exists: boolean } {
	const root = resolveMediaRoot();
	return { path: root, exists: existsSync(root) };
}

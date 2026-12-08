// SPDX-License-Identifier: MIT
import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_CUBI_SITE_URL, resolveDefaultCubiSiteUrl } from '$lib/studio/config';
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

export interface AttributionGrantRecord {
	id: string;
	projectId: string;
	assetId: string;
	contentDid: string;
	sourceSiteOrigin: string;
	sourceSiteTitle: string | null;
	creatorName: string;
	creatorEmail: string;
	creatorDid: string | null;
	licenseRuleId: string;
	policyVersion: string;
	consentReceiptSha256: string;
	revShareMode: string;
	minAudioPoolBps: number;
	minVisualPoolBps: number;
	allowDjSetDerivative: boolean;
	allowMusicVideoSync: boolean;
	allowOcmeBroadcast: boolean;
	allowAiTraining: boolean;
	attributionText: string | null;
	upstreamSplits: Array<Record<string, unknown>>;
	importedSha256: string;
	createdAt: string;
}

export interface PublishedReleaseRecord {
	id: string;
	projectId: string;
	renderReceiptId: string | null;
	contentDid: string;
	splitSheetDid: string | null;
	cubiSiteUrl: string;
	collectionSlug: string | null;
	title: string;
	mediaType: 'audio' | 'video' | string;
	remixEnabled: boolean;
	publishedShowrunnerSites: string[];
	provenanceManifestSha256: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface OcmeCatalogSiteRecord {
	id: string;
	origin: string;
	label: string;
	enabled: boolean;
	lastProbedAt: string | null;
	lastItemCount: number;
	createdAt: string;
}

export function resolveStudioDataDir(): string {
	const explicit = process.env.OPEN_CREATOR_DATA_DIR?.trim();
	if (explicit) return resolve(explicit);
	if (process.platform === 'darwin') {
		return join(homedir(), 'Library', 'Application Support', 'Open Creator Studio');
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

const DEFAULT_STARTER_PROJECT: CreatorProject = {
	id: 'proj-creator-launch',
	slug: 'creator-v2-launch-session',
	title: 'Creator v2 Launch Session',
	subtitle:
		'Cross-platform starter session for AI music videos, action sports highlights, lossless audio releases, and live channel promos',
	revision: 1,
	bpmRange: '118 → 128 BPM',
	targetLufs: -14,
	cubiSiteUrl: DEFAULT_CUBI_SITE_URL,
	splits: [
		{ id: 'creator-lead', label: 'Lead Creator', role: 'Producer / Visual Director', weight: 70 },
		{ id: 'audio-collab', label: 'Featured Vocalist / Sound', role: 'Audio & Mix', weight: 30 }
	],
	updatedAt: '2026-12-07T04:00:00.000Z',
	scenes: [
		{
			id: 'sc-01-music-video',
			index: 0,
			title: 'AI Music Video Opener',
			category: 'music-video',
			genre: 'Organic Electronic',
			bpm: 118,
			musicalKey: 'Dm',
			durationSeconds: 180,
			paletteId: 'obsidian-gold',
			paletteAnchors: ['#09090B', '#1C1917', '#C9973B', '#F59E0B'],
			captionCue: 'Own your catalog. Broadcast everywhere.',
			productionNotes:
				'Warm analog sub pulse, generous negative space, crisp 4/4 kick locked to frame cuts.',
			audioPrompt:
				'Minimalist organic house opener, 118 BPM, D minor. Warm analog bassline, tactile percussion, atmospheric pads, wide stereo mastering clarity.',
			audioPath: null,
			audioProxyPath: null,
			peaksPath: null,
			renderedVisualPath: null
		},
		{
			id: 'sc-02-action-sports',
			index: 1,
			title: 'Action Sports Reel',
			category: 'action-sports',
			genre: 'Breakbeat / Kinetic',
			bpm: 128,
			musicalKey: 'Em',
			durationSeconds: 150,
			paletteId: 'action-cobalt',
			paletteAnchors: ['#071324', '#102A43', '#38BDF8', '#0EA5E9'],
			captionCue: 'Live motion. Zero middlemen.',
			productionNotes: 'High-contrast cobalt motion graphics synchronized to punchy 128 BPM transients.',
			audioPrompt:
				'Energetic kinetic electronic breakbeat, 128 BPM, E minor. Crisp snare pocket, driving bass synth, bright coastal pads for action sports edit.',
			audioPath: null,
			audioProxyPath: null,
			peaksPath: null,
			renderedVisualPath: null
		},
		{
			id: 'sc-03-audio-release',
			index: 2,
			title: 'Lossless Audio Single',
			category: 'audio-release',
			genre: 'Deep House',
			bpm: 122,
			musicalKey: 'Am',
			durationSeconds: 210,
			paletteId: 'emerald-signal',
			paletteAnchors: ['#061A17', '#0F2E28', '#10B981', '#34D399'],
			captionCue: 'Mastered at -14 LUFS web & -23 LUFS broadcast.',
			productionNotes:
				'Generates stream.m4a proxy + normalized peaks.json waveform ready for Creator Cubi v2 audio player.',
			audioPrompt:
				'Spacious deep house single, 122 BPM, A minor. Rolling sub bass, warm electric piano chords, subtle dub delay texture.',
			audioPath: null,
			audioProxyPath: null,
			peaksPath: null,
			renderedVisualPath: null
		},
		{
			id: 'sc-04-channel-promo',
			index: 3,
			title: 'Channel Two Live Promo',
			category: 'channel-promo',
			genre: 'Melodic Techno',
			bpm: 124,
			musicalKey: 'Cm',
			durationSeconds: 90,
			paletteId: 'ember-pulse',
			paletteAnchors: ['#12090B', '#2A1215', '#FB7185', '#F97316'],
			captionCue: 'Creator + Showrunner + Broadcaster v2.',
			productionNotes:
				'30-to-90s channel bumper with exact 10,000-bps split attribution and Stripe commerce link.',
			audioPrompt:
				'Driving melodic techno bumper, 124 BPM, C minor. Clean sub punch, uplifting harmonic swell, crisp broadcast outro tail.',
			audioPath: null,
			audioProxyPath: null,
			peaksPath: null,
			renderedVisualPath: null
		}
	]
};

class OpenCreatorStore {
	private db: Database.Database;
	readonly dbPath: string;

	constructor(dbPath?: string) {
		this.dbPath = dbPath ?? join(resolveStudioDataDir(), 'open-creator-studio.db');
		mkdirSync(dirname(this.dbPath), { recursive: true });
		this.db = new Database(this.dbPath);
		this.db.pragma('journal_mode = WAL');
		this.migrate();
		this.seedStarterProject();
	}

	private migrate() {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS projects (
				id TEXT PRIMARY KEY,
				slug TEXT UNIQUE NOT NULL,
				revision INTEGER NOT NULL DEFAULT 1,
				payload_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS render_receipts (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				scene_id TEXT,
				kind TEXT NOT NULL,
				status TEXT NOT NULL,
				output_path TEXT NOT NULL,
				audio_proxy_path TEXT,
				peaks_path TEXT,
				sha256 TEXT NOT NULL,
				duration_seconds REAL NOT NULL,
				encoder TEXT NOT NULL,
				color_meta TEXT NOT NULL,
				elapsed_seconds REAL NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS local_assets (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				scene_id TEXT,
				engine TEXT NOT NULL,
				kind TEXT NOT NULL,
				prompt TEXT NOT NULL,
				output_path TEXT NOT NULL,
				sha256 TEXT NOT NULL,
				duration_seconds REAL NOT NULL DEFAULT 0,
				elapsed_seconds REAL NOT NULL DEFAULT 0,
				hearted INTEGER NOT NULL DEFAULT 0,
				meta_json TEXT NOT NULL DEFAULT '{}',
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS timelines (
				project_id TEXT PRIMARY KEY,
				payload_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS attribution_grants (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				asset_id TEXT UNIQUE NOT NULL,
				content_did TEXT NOT NULL,
				source_site_origin TEXT NOT NULL,
				source_site_title TEXT,
				creator_name TEXT NOT NULL,
				creator_email TEXT NOT NULL,
				creator_did TEXT,
				license_rule_id TEXT NOT NULL,
				policy_version TEXT NOT NULL,
				consent_receipt_sha256 TEXT NOT NULL,
				rev_share_mode TEXT NOT NULL,
				min_audio_pool_bps INTEGER NOT NULL DEFAULT 0,
				min_visual_pool_bps INTEGER NOT NULL DEFAULT 0,
				allow_dj_set_derivative INTEGER NOT NULL DEFAULT 0,
				allow_music_video_sync INTEGER NOT NULL DEFAULT 0,
				allow_ocme_broadcast INTEGER NOT NULL DEFAULT 0,
				allow_ai_training INTEGER NOT NULL DEFAULT 0,
				attribution_text TEXT,
				upstream_splits_json TEXT NOT NULL DEFAULT '[]',
				imported_sha256 TEXT NOT NULL,
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_attribution_grants_project
				ON attribution_grants (project_id, created_at DESC);
			CREATE TABLE IF NOT EXISTS published_releases (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				render_receipt_id TEXT,
				content_did TEXT NOT NULL,
				split_sheet_did TEXT,
				cubi_site_url TEXT NOT NULL,
				collection_slug TEXT,
				title TEXT NOT NULL,
				media_type TEXT NOT NULL,
				remix_enabled INTEGER NOT NULL DEFAULT 0,
				published_showrunner_sites_json TEXT NOT NULL DEFAULT '[]',
				provenance_manifest_sha256 TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_published_releases_project
				ON published_releases (project_id, updated_at DESC);
			CREATE INDEX IF NOT EXISTS idx_published_releases_content_did
				ON published_releases (content_did);
			CREATE TABLE IF NOT EXISTS ocme_catalog_sites (
				id TEXT PRIMARY KEY,
				origin TEXT UNIQUE NOT NULL,
				label TEXT NOT NULL,
				enabled INTEGER NOT NULL DEFAULT 1,
				last_probed_at TEXT,
				last_item_count INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS usb_export_plans (
				id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				status TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_usb_export_plans_project
				ON usb_export_plans (project_id, updated_at DESC);
		`);
	}

	private seedStarterProject() {
		const row = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(DEFAULT_STARTER_PROJECT.id);
		if (!row) {
			this.db
				.prepare('INSERT INTO projects (id, slug, revision, payload_json, updated_at) VALUES (?, ?, ?, ?, ?)')
				.run(
					DEFAULT_STARTER_PROJECT.id,
					DEFAULT_STARTER_PROJECT.slug,
					DEFAULT_STARTER_PROJECT.revision,
					JSON.stringify(DEFAULT_STARTER_PROJECT),
					DEFAULT_STARTER_PROJECT.updatedAt
				);
		}
	}

	listProjects(): CreatorProject[] {
		const rows = this.db
			.prepare('SELECT payload_json FROM projects ORDER BY updated_at DESC')
			.all() as Array<{ payload_json: string }>;
		return rows.map((r) => JSON.parse(r.payload_json) as CreatorProject);
	}

	getProject(id: string): CreatorProject | null {
		const row = this.db.prepare('SELECT payload_json FROM projects WHERE id = ?').get(id) as
			| { payload_json: string }
			| undefined;
		return row ? (JSON.parse(row.payload_json) as CreatorProject) : null;
	}

	createProject(input: {
		title: string;
		category?: ProjectCategory;
		bpm?: number;
		genre?: string;
		cubiSiteUrl?: string;
	}): CreatorProject {
		const title = input.title.trim().slice(0, 120) || 'Untitled Creator Project';
		const bpm = Math.max(60, Math.min(200, Math.round(input.bpm ?? (input.category === 'dj-set' ? 126 : 120))));
		const category: ProjectCategory = input.category ?? 'music-video';
		const genre =
			input.genre?.trim() ||
			(category === 'dj-set'
				? 'Melodic Techno / House'
				: category === 'short-film'
					? 'Cinematic Score'
					: 'Electronic');
		const slugBase = title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40) || 'project';
		const suffix = Date.now().toString(36).slice(-5);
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

		const defaultLufs =
			category === 'dj-set' ? -9 : category === 'action-sports' ? -12 : -14;

		const project: CreatorProject = {
			id,
			slug,
			title,
			subtitle: `${genre} · ${bpm} BPM · Created in Open Creator Studio`,
			revision: 1,
			bpmRange: `${bpm} BPM`,
			targetLufs: defaultLufs,
			cubiSiteUrl: input.cubiSiteUrl?.trim() || resolveDefaultCubiSiteUrl(),
			splits: [{ id: 'creator-lead', label: 'Lead Creator', role: 'Primary Creator', ocmeRole: 'primary', weight: 100 }],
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

		this.db
			.prepare('INSERT INTO projects (id, slug, revision, payload_json, updated_at) VALUES (?, ?, ?, ?, ?)')
			.run(project.id, project.slug, project.revision, JSON.stringify(project), project.updatedAt);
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
		this.db
			.prepare('UPDATE projects SET revision = ?, payload_json = ?, updated_at = ? WHERE id = ?')
			.run(nextProject.revision, JSON.stringify(nextProject), nextProject.updatedAt, nextProject.id);
		return { ok: true, project: nextProject };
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
		this.db
			.prepare('UPDATE projects SET revision = ?, payload_json = ?, updated_at = ? WHERE id = ?')
			.run(nextProject.revision, JSON.stringify(nextProject), nextProject.updatedAt, nextProject.id);
		return { ok: true, project: nextProject };
	}

	saveLocalAsset(asset: LocalAssetRecord): void {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO local_assets
				 (id, project_id, scene_id, engine, kind, prompt, output_path, sha256, duration_seconds, elapsed_seconds, hearted, meta_json, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				asset.id,
				asset.projectId,
				asset.sceneId,
				asset.engine,
				asset.kind,
				asset.prompt,
				asset.outputPath,
				asset.sha256,
				asset.durationSeconds,
				asset.elapsedSeconds,
				asset.hearted ? 1 : 0,
				JSON.stringify(asset.meta ?? {}),
				asset.createdAt
			);
	}

	listLocalAssets(projectId?: string, sceneId?: string): LocalAssetRecord[] {
		let rows: Array<Record<string, unknown>>;
		if (projectId && sceneId) {
			rows = this.db
				.prepare(
					'SELECT * FROM local_assets WHERE project_id = ? AND scene_id = ? ORDER BY created_at DESC LIMIT 100'
				)
				.all(projectId, sceneId) as Array<Record<string, unknown>>;
		} else if (projectId) {
			rows = this.db
				.prepare('SELECT * FROM local_assets WHERE project_id = ? ORDER BY created_at DESC LIMIT 100')
				.all(projectId) as Array<Record<string, unknown>>;
		} else {
			rows = this.db
				.prepare('SELECT * FROM local_assets ORDER BY created_at DESC LIMIT 100')
				.all() as Array<Record<string, unknown>>;
		}
		return rows.map((r) => ({
			id: String(r.id),
			projectId: String(r.project_id),
			sceneId: r.scene_id ? String(r.scene_id) : null,
			engine: String(r.engine),
			kind: r.kind as LocalAssetRecord['kind'],
			prompt: String(r.prompt),
			outputPath: String(r.output_path),
			sha256: String(r.sha256),
			durationSeconds: Number(r.duration_seconds),
			elapsedSeconds: Number(r.elapsed_seconds),
			hearted: Boolean(r.hearted),
			meta: (() => {
				try {
					return JSON.parse(String(r.meta_json || '{}')) as Record<string, unknown>;
				} catch {
					return {};
				}
			})(),
			createdAt: String(r.created_at)
		}));
	}

	setAssetHearted(assetId: string, hearted: boolean): boolean {
		const res = this.db
			.prepare('UPDATE local_assets SET hearted = ? WHERE id = ?')
			.run(hearted ? 1 : 0, assetId);
		return res.changes > 0;
	}

	getTimeline(projectId: string): StudioTimeline {
		const row = this.db
			.prepare('SELECT payload_json FROM timelines WHERE project_id = ?')
			.get(projectId) as { payload_json: string } | undefined;
		if (row) return JSON.parse(row.payload_json) as StudioTimeline;
		const project = this.getProject(projectId);
		const fresh: StudioTimeline = {
			id: `tl-${projectId}`,
			projectId,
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
		this.saveTimeline(fresh);
		return fresh;
	}

	saveTimeline(timeline: StudioTimeline): StudioTimeline {
		const next: StudioTimeline = {
			...timeline,
			updatedAt: new Date().toISOString()
		};
		this.db
			.prepare('INSERT OR REPLACE INTO timelines (project_id, payload_json, updated_at) VALUES (?, ?, ?)')
			.run(next.projectId, JSON.stringify(next), next.updatedAt);
		return next;
	}

	saveRenderReceipt(receipt: RenderReceipt): void {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO render_receipts
				 (id, project_id, scene_id, kind, status, output_path, audio_proxy_path, peaks_path, sha256, duration_seconds, encoder, color_meta, elapsed_seconds, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				receipt.id,
				receipt.projectId,
				receipt.sceneId,
				receipt.kind,
				receipt.status,
				receipt.outputPath,
				receipt.audioProxyPath,
				receipt.peaksPath,
				receipt.sha256,
				receipt.durationSeconds,
				receipt.encoder,
				receipt.colorMeta,
				receipt.elapsedSeconds,
				receipt.createdAt
			);
	}

	listRenderReceipts(projectId?: string): RenderReceipt[] {
		const rows = projectId
			? (this.db
					.prepare('SELECT * FROM render_receipts WHERE project_id = ? ORDER BY created_at DESC LIMIT 30')
					.all(projectId) as Array<Record<string, unknown>>)
			: (this.db
					.prepare('SELECT * FROM render_receipts ORDER BY created_at DESC LIMIT 30')
					.all() as Array<Record<string, unknown>>);
		return rows.map((r) => ({
			id: String(r.id),
			projectId: String(r.project_id),
			sceneId: r.scene_id ? String(r.scene_id) : null,
			kind: r.kind as RenderReceipt['kind'],
			status: r.status as RenderReceipt['status'],
			outputPath: String(r.output_path),
			audioProxyPath: r.audio_proxy_path ? String(r.audio_proxy_path) : null,
			peaksPath: r.peaks_path ? String(r.peaks_path) : null,
			sha256: String(r.sha256),
			durationSeconds: Number(r.duration_seconds),
			encoder: String(r.encoder),
			colorMeta: String(r.color_meta),
			elapsedSeconds: Number(r.elapsed_seconds),
			createdAt: String(r.created_at)
		}));
	}

	private mapAttributionGrantRow(r: Record<string, unknown>): AttributionGrantRecord {
		return {
			id: String(r.id),
			projectId: String(r.project_id),
			assetId: String(r.asset_id),
			contentDid: String(r.content_did),
			sourceSiteOrigin: String(r.source_site_origin),
			sourceSiteTitle: r.source_site_title ? String(r.source_site_title) : null,
			creatorName: String(r.creator_name),
			creatorEmail: String(r.creator_email),
			creatorDid: r.creator_did ? String(r.creator_did) : null,
			licenseRuleId: String(r.license_rule_id),
			policyVersion: String(r.policy_version),
			consentReceiptSha256: String(r.consent_receipt_sha256),
			revShareMode: String(r.rev_share_mode),
			minAudioPoolBps: Number(r.min_audio_pool_bps ?? 0),
			minVisualPoolBps: Number(r.min_visual_pool_bps ?? 0),
			allowDjSetDerivative: Boolean(r.allow_dj_set_derivative),
			allowMusicVideoSync: Boolean(r.allow_music_video_sync),
			allowOcmeBroadcast: Boolean(r.allow_ocme_broadcast),
			allowAiTraining: Boolean(r.allow_ai_training),
			attributionText: r.attribution_text ? String(r.attribution_text) : null,
			upstreamSplits: (() => {
				try {
					const parsed = JSON.parse(String(r.upstream_splits_json || '[]'));
					return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
				} catch {
					return [];
				}
			})(),
			importedSha256: String(r.imported_sha256),
			createdAt: String(r.created_at)
		};
	}

	saveAttributionGrant(grant: AttributionGrantRecord): AttributionGrantRecord {
		const createdAt = grant.createdAt || new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO attribution_grants (
					id, project_id, asset_id, content_did, source_site_origin, source_site_title,
					creator_name, creator_email, creator_did, license_rule_id, policy_version,
					consent_receipt_sha256, rev_share_mode, min_audio_pool_bps, min_visual_pool_bps,
					allow_dj_set_derivative, allow_music_video_sync, allow_ocme_broadcast,
					allow_ai_training, attribution_text, upstream_splits_json, imported_sha256, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(asset_id) DO UPDATE SET
					project_id = excluded.project_id,
					content_did = excluded.content_did,
					source_site_origin = excluded.source_site_origin,
					source_site_title = excluded.source_site_title,
					creator_name = excluded.creator_name,
					creator_email = excluded.creator_email,
					creator_did = excluded.creator_did,
					license_rule_id = excluded.license_rule_id,
					policy_version = excluded.policy_version,
					consent_receipt_sha256 = excluded.consent_receipt_sha256,
					rev_share_mode = excluded.rev_share_mode,
					min_audio_pool_bps = excluded.min_audio_pool_bps,
					min_visual_pool_bps = excluded.min_visual_pool_bps,
					allow_dj_set_derivative = excluded.allow_dj_set_derivative,
					allow_music_video_sync = excluded.allow_music_video_sync,
					allow_ocme_broadcast = excluded.allow_ocme_broadcast,
					allow_ai_training = excluded.allow_ai_training,
					attribution_text = excluded.attribution_text,
					upstream_splits_json = excluded.upstream_splits_json,
					imported_sha256 = excluded.imported_sha256`
			)
			.run(
				grant.id,
				grant.projectId,
				grant.assetId,
				grant.contentDid,
				grant.sourceSiteOrigin,
				grant.sourceSiteTitle,
				grant.creatorName,
				grant.creatorEmail,
				grant.creatorDid,
				grant.licenseRuleId,
				grant.policyVersion,
				grant.consentReceiptSha256,
				grant.revShareMode,
				Math.max(0, Math.min(10_000, Math.round(grant.minAudioPoolBps || 0))),
				Math.max(0, Math.min(10_000, Math.round(grant.minVisualPoolBps || 0))),
				grant.allowDjSetDerivative ? 1 : 0,
				grant.allowMusicVideoSync ? 1 : 0,
				grant.allowOcmeBroadcast ? 1 : 0,
				grant.allowAiTraining ? 1 : 0,
				grant.attributionText,
				JSON.stringify(grant.upstreamSplits ?? []),
				grant.importedSha256,
				createdAt
			);
		return { ...grant, createdAt };
	}

	listAttributionGrants(projectId?: string): AttributionGrantRecord[] {
		const rows = projectId
			? (this.db
					.prepare('SELECT * FROM attribution_grants WHERE project_id = ? ORDER BY created_at DESC LIMIT 200')
					.all(projectId) as Array<Record<string, unknown>>)
			: (this.db
					.prepare('SELECT * FROM attribution_grants ORDER BY created_at DESC LIMIT 200')
					.all() as Array<Record<string, unknown>>);
		return rows.map((r) => this.mapAttributionGrantRow(r));
	}

	private mapPublishedReleaseRow(r: Record<string, unknown>): PublishedReleaseRecord {
		return {
			id: String(r.id),
			projectId: String(r.project_id),
			renderReceiptId: r.render_receipt_id ? String(r.render_receipt_id) : null,
			contentDid: String(r.content_did),
			splitSheetDid: r.split_sheet_did ? String(r.split_sheet_did) : null,
			cubiSiteUrl: String(r.cubi_site_url),
			collectionSlug: r.collection_slug ? String(r.collection_slug) : null,
			title: String(r.title),
			mediaType: String(r.media_type),
			remixEnabled: Boolean(r.remix_enabled),
			publishedShowrunnerSites: (() => {
				try {
					const parsed = JSON.parse(String(r.published_showrunner_sites_json || '[]'));
					return Array.isArray(parsed)
						? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
						: [];
				} catch {
					return [];
				}
			})(),
			provenanceManifestSha256: r.provenance_manifest_sha256 ? String(r.provenance_manifest_sha256) : null,
			createdAt: String(r.created_at),
			updatedAt: String(r.updated_at)
		};
	}

	savePublishedRelease(release: Omit<PublishedReleaseRecord, 'createdAt' | 'updatedAt'> & {
		createdAt?: string;
		updatedAt?: string;
	}): PublishedReleaseRecord {
		const now = new Date().toISOString();
		const createdAt = release.createdAt || now;
		const updatedAt = release.updatedAt || now;
		this.db
			.prepare(
				`INSERT OR REPLACE INTO published_releases (
					id, project_id, render_receipt_id, content_did, split_sheet_did,
					cubi_site_url, collection_slug, title, media_type, remix_enabled,
					published_showrunner_sites_json, provenance_manifest_sha256, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				release.id,
				release.projectId,
				release.renderReceiptId,
				release.contentDid,
				release.splitSheetDid,
				release.cubiSiteUrl,
				release.collectionSlug,
				release.title,
				release.mediaType,
				release.remixEnabled ? 1 : 0,
				JSON.stringify(release.publishedShowrunnerSites ?? []),
				release.provenanceManifestSha256,
				createdAt,
				updatedAt
			);
		return {
			...release,
			publishedShowrunnerSites: release.publishedShowrunnerSites ?? [],
			createdAt,
			updatedAt
		};
	}

	listPublishedReleases(projectId?: string): PublishedReleaseRecord[] {
		const rows = projectId
			? (this.db
					.prepare('SELECT * FROM published_releases WHERE project_id = ? ORDER BY updated_at DESC LIMIT 200')
					.all(projectId) as Array<Record<string, unknown>>)
			: (this.db
					.prepare('SELECT * FROM published_releases ORDER BY updated_at DESC LIMIT 200')
					.all() as Array<Record<string, unknown>>);
		return rows.map((r) => this.mapPublishedReleaseRow(r));
	}

	updatePublishedReleaseShowrunners(
		contentDid: string,
		publishedShowrunnerSites: string[],
		options?: { remixEnabled?: boolean; collectionSlug?: string | null }
	): PublishedReleaseRecord | null {
		const existing = this.db
			.prepare('SELECT * FROM published_releases WHERE content_did = ? ORDER BY updated_at DESC LIMIT 1')
			.get(contentDid) as Record<string, unknown> | undefined;
		if (!existing) return null;
		const deduped = Array.from(
			new Set(publishedShowrunnerSites.map((s) => s.trim()).filter((s) => s.length > 0))
		);
		const now = new Date().toISOString();
		const nextRemix =
			options?.remixEnabled !== undefined ? (options.remixEnabled ? 1 : 0) : Number(existing.remix_enabled ?? 0);
		const nextCollection =
			options?.collectionSlug !== undefined ? options.collectionSlug : existing.collection_slug;
		this.db
			.prepare(
				`UPDATE published_releases
				 SET published_showrunner_sites_json = ?, remix_enabled = ?, collection_slug = ?, updated_at = ?
				 WHERE id = ?`
			)
			.run(JSON.stringify(deduped), nextRemix, nextCollection, now, String(existing.id));
		const updated = this.db
			.prepare('SELECT * FROM published_releases WHERE id = ?')
			.get(String(existing.id)) as Record<string, unknown> | undefined;
		return updated ? this.mapPublishedReleaseRow(updated) : null;
	}

	private mapCatalogSiteRow(r: Record<string, unknown>): OcmeCatalogSiteRecord {
		return {
			id: String(r.id),
			origin: String(r.origin),
			label: String(r.label),
			enabled: Boolean(r.enabled),
			lastProbedAt: r.last_probed_at ? String(r.last_probed_at) : null,
			lastItemCount: Number(r.last_item_count ?? 0),
			createdAt: String(r.created_at)
		};
	}

	listCatalogSites(options?: { enabledOnly?: boolean }): OcmeCatalogSiteRecord[] {
		const rows = options?.enabledOnly
			? (this.db
					.prepare('SELECT * FROM ocme_catalog_sites WHERE enabled = 1 ORDER BY created_at ASC')
					.all() as Array<Record<string, unknown>>)
			: (this.db
					.prepare('SELECT * FROM ocme_catalog_sites ORDER BY created_at ASC')
					.all() as Array<Record<string, unknown>>);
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
		const normalizedOrigin = input.origin.trim().replace(/\/+$/, '');
		const existing = this.db
			.prepare('SELECT * FROM ocme_catalog_sites WHERE origin = ?')
			.get(normalizedOrigin) as Record<string, unknown> | undefined;
		const now = new Date().toISOString();
		let fallbackLabel = normalizedOrigin;
		try {
			fallbackLabel = new URL(normalizedOrigin).host;
		} catch {
			// keep raw origin as label
		}
		if (existing) {
			const nextLabel = input.label?.trim() || String(existing.label);
			const nextEnabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : Number(existing.enabled ?? 1);
			const nextProbedAt =
				input.lastProbedAt !== undefined
					? input.lastProbedAt
					: existing.last_probed_at
						? String(existing.last_probed_at)
						: null;
			const nextCount =
				input.lastItemCount !== undefined
					? Math.max(0, Math.floor(input.lastItemCount))
					: Number(existing.last_item_count ?? 0);
			this.db
				.prepare(
					`UPDATE ocme_catalog_sites
					 SET label = ?, enabled = ?, last_probed_at = ?, last_item_count = ?
					 WHERE id = ?`
				)
				.run(nextLabel, nextEnabled, nextProbedAt, nextCount, String(existing.id));
			const updated = this.db
				.prepare('SELECT * FROM ocme_catalog_sites WHERE id = ?')
				.get(String(existing.id)) as Record<string, unknown>;
			return this.mapCatalogSiteRow(updated);
		}

		const id =
			input.id?.trim() ||
			`site-${normalizedOrigin
				.replace(/^https?:\/\//i, '')
				.replace(/[^a-z0-9]+/gi, '-')
				.toLowerCase()
				.slice(0, 32)}-${Date.now().toString(36).slice(-4)}`;
		const label = input.label?.trim() || fallbackLabel;
		const enabled = input.enabled !== false ? 1 : 0;
		const lastProbedAt = input.lastProbedAt ?? null;
		const lastItemCount = Math.max(0, Math.floor(input.lastItemCount ?? 0));
		this.db
			.prepare(
				`INSERT INTO ocme_catalog_sites (id, origin, label, enabled, last_probed_at, last_item_count, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`
			)
			.run(id, normalizedOrigin, label, enabled, lastProbedAt, lastItemCount, now);
		return {
			id,
			origin: normalizedOrigin,
			label,
			enabled: Boolean(enabled),
			lastProbedAt,
			lastItemCount,
			createdAt: now
		};
	}

	removeCatalogSite(idOrOrigin: string): boolean {
		const trimmed = idOrOrigin.trim().replace(/\/+$/, '');
		const res = this.db
			.prepare('DELETE FROM ocme_catalog_sites WHERE id = ? OR origin = ?')
			.run(trimmed, trimmed);
		return res.changes > 0;
	}

	setCatalogSiteEnabled(idOrOrigin: string, enabled: boolean): OcmeCatalogSiteRecord | null {
		const trimmed = idOrOrigin.trim().replace(/\/+$/, '');
		const res = this.db
			.prepare('UPDATE ocme_catalog_sites SET enabled = ? WHERE id = ? OR origin = ?')
			.run(enabled ? 1 : 0, trimmed, trimmed);
		if (res.changes === 0) return null;
		const row = this.db
			.prepare('SELECT * FROM ocme_catalog_sites WHERE id = ? OR origin = ?')
			.get(trimmed, trimmed) as Record<string, unknown> | undefined;
		return row ? this.mapCatalogSiteRow(row) : null;
	}

	saveUsbExportPlan(plan: UsbExportPlanRecord): UsbExportPlanRecord {
		this.db
			.prepare(
				`INSERT INTO usb_export_plans (id, project_id, status, payload_json, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   status = excluded.status,
				   payload_json = excluded.payload_json,
				   updated_at = excluded.updated_at`
			)
			.run(plan.id, plan.projectId, plan.status, JSON.stringify(plan), plan.updatedAt);
		return plan;
	}

	getUsbExportPlan(id: string): UsbExportPlanRecord | null {
		const row = this.db
			.prepare('SELECT payload_json FROM usb_export_plans WHERE id = ?')
			.get(id) as { payload_json: string } | undefined;
		return row ? (JSON.parse(row.payload_json) as UsbExportPlanRecord) : null;
	}

	listUsbExportPlans(projectId?: string): UsbExportPlanRecord[] {
		const rows = projectId
			? (this.db
					.prepare('SELECT payload_json FROM usb_export_plans WHERE project_id = ? ORDER BY updated_at DESC LIMIT 30')
					.all(projectId) as Array<{ payload_json: string }>)
			: (this.db
					.prepare('SELECT payload_json FROM usb_export_plans ORDER BY updated_at DESC LIMIT 30')
					.all() as Array<{ payload_json: string }>);
		return rows.map((r) => JSON.parse(r.payload_json) as UsbExportPlanRecord);
	}
}

export type StudioStore = OpenCreatorStore;

let singleton: OpenCreatorStore | null = null;
export function getStudioStore(): OpenCreatorStore {
	if (!singleton) singleton = new OpenCreatorStore();
	return singleton;
}

export function createIsolatedStudioStore(dbPath: string): OpenCreatorStore {
	return new OpenCreatorStore(dbPath);
}

export function checkMediaRootStatus(): { path: string; exists: boolean } {
	const root = resolveMediaRoot();
	return { path: root, exists: existsSync(root) };
}

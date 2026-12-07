// SPDX-License-Identifier: MIT
import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
	CreatorProject,
	LocalAssetRecord,
	RenderReceipt,
	SplitCollaborator,
	StudioScene,
	StudioTimeline
} from '$lib/studio/types';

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
	cubiSiteUrl: 'https://dev.creatorcubi.link',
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
		category?: 'music-video' | 'action-sports' | 'audio-release' | 'channel-promo';
		bpm?: number;
		genre?: string;
		cubiSiteUrl?: string;
	}): CreatorProject {
		const title = input.title.trim().slice(0, 120) || 'Untitled Music Video Project';
		const bpm = Math.max(60, Math.min(200, Math.round(input.bpm ?? 120)));
		const category = input.category ?? 'music-video';
		const genre = input.genre?.trim() || 'Electronic';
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
				: category === 'audio-release'
					? { id: 'emerald-signal', anchors: ['#061A17', '#0F2E28', '#10B981', '#34D399'] }
					: { id: 'obsidian-gold', anchors: ['#09090B', '#1C1917', '#C9973B', '#F59E0B'] };

		const project: CreatorProject = {
			id,
			slug,
			title,
			subtitle: `${genre} · ${bpm} BPM · Created in Open Creator Studio`,
			revision: 1,
			bpmRange: `${bpm} BPM`,
			targetLufs: -14,
			cubiSiteUrl: input.cubiSiteUrl?.trim() || 'https://dev.creatorcubi.link',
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
}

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

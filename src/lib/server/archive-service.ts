// SPDX-License-Identifier: MIT
// Local Archive Media Intelligence Service:
// - Confined folder scan with PR #53 .origin.json commercial-safe license firewall
// - 4-pass FFmpeg DSP/visual analysis + 3x3 keyframe contact sheet + Whisper + ONNX embeddings + Dossier
// - Hybrid FTS5 BM25 + dense vector cosine RRF search (EN/ES multilingual)
// - Timecode & attribution-preserving clip attachment to project timelines

import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
	assertPathWithinMediaRoots,
	MediaRootError,
	type MediaRootEntry
} from '@open-creator-studio/desktop-shell';
import {
	analyzeMediaIntelligence,
	type ArchiveLicenseStatus,
	bufferToFloat32,
	buildSonicDspVector,
	computeFileSha256,
	cosineSimilarity,
	type DirectorDossier,
	embedImageLocal,
	embedTextLocal,
	embedVisualQueryLocal,
	float32ToBuffer,
	generateKeyframeContactSheet,
	type HybridSearchResult,
	type LocalModelRuntimeOptions,
	type LocalWhisperResult,
	type MediaIntelligenceRecord,
	type MediaStreamProbe,
	NEURAL_TEXT_DIM,
	probeMediaStreams,
	reciprocalRankFusion,
	type RrfCandidate,
	SONIC_DSP_DIM,
	SONIC_DSP_MODEL_ID,
	type SonicDspInput,
	synthesizeDirectorDossier,
	transcribeWithLocalWhisper,
	VISUAL_CLIP_MODEL_ID,
	writeCachedMediaIntelligence
} from '@open-creator-studio/media-intelligence';
import { and, desc, eq } from 'drizzle-orm';
import type { StudioDatabaseHandle, StudioDrizzleDb } from './db/connection';
import * as schema from './db/schema';
import { resolveAllAuthorizedMediaRoots } from './linked-folders';
import {
	type CanonicalOriginAttribution,
	loadValidatedOriginSidecar,
	validateOriginAttribution
} from './origin-attribution';
import { getStudioStore, resolveStudioDataDir, type StudioStore } from './studio-store';
import type { CreatorProject, StudioTimeline, TimelineVideoClip } from '$lib/studio/types';

export type ArchiveDbInput = StudioDatabaseHandle | StudioStore | null | undefined;

const ARCHIVE_MEDIA_EXTENSIONS = new Set([
	'.mp4',
	'.mov',
	'.mkv',
	'.webm',
	'.m4v',
	'.avi',
	'.mp3',
	'.wav',
	'.flac',
	'.m4a',
	'.aac',
	'.ogg'
]);

const QUARANTINED_LICENSE_PATTERN = /(?:^|[-_])(NC|ND|SA|IGO|ARR)(?:$|[-_0-9.])/iu;

export function inspectDossierExplicitStatus(
	dossierJson: string | null | undefined
): 'clean' | 'mild' | 'viewer_discretion' | 'corrupted' {
	if (dossierJson === null || dossierJson === undefined || dossierJson === '') {
		return 'clean';
	}
	try {
		const parsed = JSON.parse(dossierJson) as { explicitFlag?: unknown } | null;
		if (!parsed || typeof parsed !== 'object') return 'corrupted';
		if (parsed.explicitFlag === 'viewer_discretion') return 'viewer_discretion';
		if (parsed.explicitFlag === 'mild') return 'mild';
		if (parsed.explicitFlag === 'clean' || parsed.explicitFlag === undefined) return 'clean';
		return 'corrupted';
	} catch {
		return 'corrupted';
	}
}

function resolveArchiveDb(input?: ArchiveDbInput): {
	sqlite: Database.Database;
	db: StudioDrizzleDb;
	store?: StudioStore;
} {
	if (!input) {
		const store = getStudioStore();
		return { sqlite: store.sqlite, db: store.drizzleDb, store };
	}
	if ('drizzleDb' in input) {
		return { sqlite: input.sqlite, db: input.drizzleDb, store: input };
	}
	return { sqlite: input.sqlite, db: input.db };
}

function defaultArtifactRoot(): string {
	return join(resolveStudioDataDir(), 'archive-artifacts');
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function isStrictlyInside(candidate: string, root: string): boolean {
	const rel = relative(root, candidate);
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function peekUnvalidatedLicenseCode(sidecarPath: string, rootReal?: string): string | null {
	try {
		const realSidecar = realpathSync(sidecarPath);
		if (rootReal && !isStrictlyInside(realSidecar, rootReal)) {
			return null;
		}
		const st = statSync(realSidecar);
		if (!st.isFile() || st.size > 64 * 1024) return null;
		const parsed = JSON.parse(readFileSync(realSidecar, 'utf8')) as Record<string, unknown>;
		if (parsed && typeof parsed === 'object' && typeof parsed.licenseCode === 'string') {
			return parsed.licenseCode.trim().slice(0, 80) || null;
		}
	} catch {
		// malformed JSON or unresolvable symlink; keep null
	}
	return null;
}

function collectMediaFilesConfined(rootReal: string, maxFiles = 2000): string[] {
	const results: string[] = [];
	const queue: string[] = [rootReal];
	const visitedDirs = new Set<string>();

	while (queue.length > 0 && results.length < maxFiles) {
		const dir = queue.shift()!;
		if (visitedDirs.has(dir)) continue;
		visitedDirs.add(dir);

		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		entries.sort();

		for (const name of entries) {
			if (name.startsWith('.')) continue;
			const full = join(dir, name);
			let lst: ReturnType<typeof lstatSync>;
			try {
				lst = lstatSync(full);
			} catch {
				continue;
			}
			// Never follow symlinks escaping the confined folder root
			let realEntry = full;
			if (lst.isSymbolicLink()) {
				try {
					realEntry = realpathSync(full);
				} catch {
					continue;
				}
				if (!isStrictlyInside(realEntry, rootReal)) {
					continue;
				}
			}
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(realEntry);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				queue.push(realEntry);
			} else if (st.isFile()) {
				const ext = extname(name).toLowerCase();
				if (ARCHIVE_MEDIA_EXTENSIONS.has(ext)) {
					results.push(realEntry);
					if (results.length >= maxFiles) break;
				}
			}
		}
	}

	return results;
}

function resolveAllowedScanRoots(extraRoots?: readonly string[]): MediaRootEntry[] {
	const authorized = resolveAllAuthorizedMediaRoots();
	if (!extraRoots || extraRoots.length === 0) return authorized;
	const merged = [...authorized];
	const seen = new Set(merged.map((r) => r.resolvedPath ?? r.path));
	for (let i = 0; i < extraRoots.length; i++) {
		const abs = resolve(extraRoots[i]);
		if (!existsSync(abs)) continue;
		try {
			const real = realpathSync(abs);
			if (seen.has(real)) continue;
			seen.add(real);
			merged.push({ id: `allowed-${i}`, path: abs, resolvedPath: real, online: true });
		} catch {
			// skip unresolvable extra root
		}
	}
	return merged;
}

export interface ArchiveSourceRecord {
	id: string;
	filePath: string;
	fileSha256: string | null;
	title: string;
	language: string;
	durationMs: number | null;
	originLicenseCode: string | null;
	originAttribution: CanonicalOriginAttribution | null;
	licenseStatus: ArchiveLicenseStatus;
	provenanceTier: string | null;
	dossier: DirectorDossier | null;
	intelligence: MediaIntelligenceRecord | null;
	contactSheetPath: string | null;
	status: string;
	errorMessage: string | null;
	analyzedAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface ArchiveSegmentRecord {
	id: string;
	sourceId: string;
	segmentIndex: number;
	startMs: number;
	endMs: number;
	text: string;
	language: string;
	visualSummary: string;
	speechRatio: number | null;
	energyRms: number | null;
	topicTags: string[];
	createdAt: string;
}

function mapSourceRow(row: typeof schema.archiveSources.$inferSelect): ArchiveSourceRecord {
	return {
		id: row.id,
		filePath: row.filePath,
		fileSha256: row.fileSha256 ?? null,
		title: row.title,
		language: row.language,
		durationMs: row.durationMs ?? null,
		originLicenseCode: row.originLicenseCode ?? null,
		originAttribution: safeJsonParse<CanonicalOriginAttribution | null>(row.originAttributionJson, null),
		licenseStatus: (row.licenseStatus as ArchiveLicenseStatus) || 'unverified',
		provenanceTier: row.provenanceTier ?? null,
		dossier: safeJsonParse<DirectorDossier | null>(row.dossierJson, null),
		intelligence: safeJsonParse<MediaIntelligenceRecord | null>(row.intelligenceJson, null),
		contactSheetPath: row.contactSheetPath ?? null,
		status: row.status,
		errorMessage: row.errorMessage ?? null,
		analyzedAt: row.analyzedAt ?? null,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt
	};
}

function mapSegmentRow(row: typeof schema.archiveSegments.$inferSelect): ArchiveSegmentRecord {
	return {
		id: row.id,
		sourceId: row.sourceId,
		segmentIndex: row.segmentIndex,
		startMs: row.startMs,
		endMs: row.endMs,
		text: row.text,
		language: row.language,
		visualSummary: row.visualSummary,
		speechRatio: row.speechRatio ?? null,
		energyRms: row.energyRms ?? null,
		topicTags: safeJsonParse<string[]>(row.topicTagsJson, []),
		createdAt: row.createdAt
	};
}

export interface ScanArchiveFolderOptions {
	allowedRoots?: readonly string[];
	defaultLanguage?: string;
	maxFiles?: number;
}

export interface ScanArchiveFolderResult {
	folderPath: string;
	scanned: number;
	approved: number;
	quarantined: number;
	unverified: number;
	sources: ArchiveSourceRecord[];
}

/**
 * Scan a confined local/linked media folder, compute file SHA-256 hashes, and enforce the PR #53
 * `.origin.json` license firewall at ingest time (`NC`, `ND`, `SA`, `IGO`, `ARR`, or malformed
 * sidecars are hard-quarantined; missing sidecars are marked `'unverified'`).
 */
export async function scanLinkedArchiveFolder(
	dbInput: ArchiveDbInput,
	folderPath: string,
	options: ScanArchiveFolderOptions = {}
): Promise<ScanArchiveFolderResult> {
	if (typeof folderPath !== 'string' || !folderPath.trim() || folderPath.includes('\0')) {
		throw new MediaRootError('media_root_path_invalid', 'Invalid archive folder path.', 400);
	}
	// Reject explicit '..' traversal segments in input before resolving
	const rawSegments = folderPath.trim().split(/[\\/]+/);
	if (rawSegments.includes('..')) {
		throw new MediaRootError(
			'media_root_escape_refused',
			'Path traversal segments ("..") are not allowed in archive folder paths.',
			403
		);
	}

	const { db } = resolveArchiveDb(dbInput);
	const roots = resolveAllowedScanRoots(options.allowedRoots);
	const { realPath: realFolderRoot } = assertPathWithinMediaRoots(folderPath, roots);
	if (!statSync(realFolderRoot).isDirectory()) {
		throw new MediaRootError('media_root_path_invalid', 'Archive scan path must be a directory.', 400);
	}

	const mediaFiles = collectMediaFilesConfined(realFolderRoot, options.maxFiles ?? 2000);
	const defaultLang = options.defaultLanguage?.trim() || 'en';
	const now = new Date().toISOString();

	let approved = 0;
	let quarantined = 0;
	let unverified = 0;
	const sources: ArchiveSourceRecord[] = [];

	for (const filePath of mediaFiles) {
		const sha256 = await computeFileSha256(filePath);
		const sidecar = loadValidatedOriginSidecar(filePath, realFolderRoot);

		let licenseStatus: ArchiveLicenseStatus = 'unverified';
		let originLicenseCode: string | null = null;
		let originAttributionJson: string | null = null;
		let provenanceTier: string | null = 'unverified';
		let errorMessage: string | null = null;
		let title = basename(filePath, extname(filePath)).replace(/[_-]+/g, ' ').trim() || basename(filePath);

		if (sidecar.found && sidecar.ok) {
			licenseStatus = 'approved';
			originLicenseCode = sidecar.originAttribution.licenseCode;
			originAttributionJson = JSON.stringify(sidecar.originAttribution);
			provenanceTier = sidecar.originAttribution.custodianRole;
			title = sidecar.originAttribution.originTitle || title;
			approved += 1;
		} else if (sidecar.found && !sidecar.ok) {
			licenseStatus = 'quarantined';
			const rawCode =
				sidecar.error === 'origin_sidecar_outside_media_root'
					? null
					: peekUnvalidatedLicenseCode(sidecar.sidecarPath, realFolderRoot);
			originLicenseCode = rawCode;
			originAttributionJson = null;
			provenanceTier = 'quarantined';
			const isNonCommercialCode = rawCode ? QUARANTINED_LICENSE_PATTERN.test(rawCode) : false;
			errorMessage = isNonCommercialCode
				? `origin_license_quarantined:${rawCode}`
				: `origin_sidecar_quarantined:${sidecar.error}`;
			quarantined += 1;
		} else {
			licenseStatus = 'unverified';
			provenanceTier = 'unverified';
			unverified += 1;
		}

		const existing = db
			.select()
			.from(schema.archiveSources)
			.where(eq(schema.archiveSources.filePath, filePath))
			.get();

		if (existing) {
			db.update(schema.archiveSources)
				.set({
					fileSha256: sha256,
					title,
					originLicenseCode,
					originAttributionJson,
					licenseStatus,
					provenanceTier,
					errorMessage,
					updatedAt: now
				})
				.where(eq(schema.archiveSources.id, existing.id))
				.run();
			const refreshed = db
				.select()
				.from(schema.archiveSources)
				.where(eq(schema.archiveSources.id, existing.id))
				.get();
			if (refreshed) sources.push(mapSourceRow(refreshed));
		} else {
			const id = `arch_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
			db.insert(schema.archiveSources)
				.values({
					id,
					filePath,
					fileSha256: sha256,
					title,
					language: defaultLang,
					durationMs: null,
					originLicenseCode,
					originAttributionJson,
					licenseStatus,
					provenanceTier,
					dossierJson: null,
					intelligenceJson: null,
					contactSheetPath: null,
					status: licenseStatus === 'quarantined' ? 'quarantined' : 'pending',
					errorMessage,
					analyzedAt: null,
					createdAt: now,
					updatedAt: now
				})
				.run();
			const inserted = db
				.select()
				.from(schema.archiveSources)
				.where(eq(schema.archiveSources.id, id))
				.get();
			if (inserted) sources.push(mapSourceRow(inserted));
		}
	}

	return {
		folderPath: realFolderRoot,
		scanned: mediaFiles.length,
		approved,
		quarantined,
		unverified,
		sources
	};
}

export interface AnalyzeArchiveSourceOptions {
	artifactRoot?: string;
	force?: boolean;
	enableWhisper?: boolean;
	enableNeuralEmbeddings?: boolean;
	maxWhisperDurationSec?: number;
	modelOptions?: LocalModelRuntimeOptions;
	probeOverride?: MediaStreamProbe;
	intelligenceOverride?: MediaIntelligenceRecord;
	transcriptOverride?: LocalWhisperResult | null;
	contactSheetOverride?: string | null;
	ffmpegRunText?: (args: readonly string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>;
	ffmpegRunBuffer?: (args: readonly string[], timeoutMs?: number) => Promise<Buffer>;
}

export interface AnalyzeArchiveSourceResult {
	source: ArchiveSourceRecord;
	segments: ArchiveSegmentRecord[];
	embeddingsCount: number;
}

function buildArchiveSemanticDocument(
	source: ArchiveSourceRecord,
	dossier: DirectorDossier | null,
	transcriptText: string | null
): string {
	const parts: string[] = [`Title: ${source.title}`, `Language: ${source.language}`];
	if (source.originAttribution) {
		parts.push(
			`Origin: ${source.originAttribution.originAgencyOrAuthor} (${source.originAttribution.originSource})`
		);
	}
	if (dossier) {
		parts.push(`Pitch: ${dossier.oneLinePitch}`);
		parts.push(`Style: ${dossier.artStyle}`);
		if (dossier.visualMotifs.length > 0) parts.push(`Motifs: ${dossier.visualMotifs.join(', ')}`);
		if (dossier.lyricalThemes.length > 0) parts.push(`Themes: ${dossier.lyricalThemes.join(', ')}`);
	}
	if (transcriptText) {
		parts.push(`Transcript: ${transcriptText.slice(0, 1200)}`);
	}
	return parts.join('\n').slice(0, 2400);
}

/**
 * Run multimodal analysis on an archive source: probe, 4-pass FFmpeg contextual intelligence,
 * 3x3 keyframe contact sheet, Whisper transcription, Director's Dossier, FTS-indexed segments,
 * and 384d text + 16d sonic DSP + optional 512d CLIP visual embeddings.
 */
export async function analyzeArchiveSource(
	dbInput: ArchiveDbInput,
	sourceId: string,
	options: AnalyzeArchiveSourceOptions = {}
): Promise<AnalyzeArchiveSourceResult> {
	const { sqlite, db } = resolveArchiveDb(dbInput);
	const row = db
		.select()
		.from(schema.archiveSources)
		.where(eq(schema.archiveSources.id, sourceId))
		.get();
	if (!row) {
		throw new Error(`archive_source_not_found:${sourceId}`);
	}
	if (row.licenseStatus === 'quarantined') {
		throw new Error(
			`archive_source_quarantined:${sourceId}:${row.originLicenseCode ?? 'unknown'}`
		);
	}

	const nowStart = new Date().toISOString();
	db.update(schema.archiveSources)
		.set({ status: 'analyzing', updatedAt: nowStart })
		.where(eq(schema.archiveSources.id, sourceId))
		.run();

	try {
		const artifactRoot = options.artifactRoot ?? defaultArtifactRoot();
		const sha256 =
			row.fileSha256 ?? (existsSync(row.filePath) ? await computeFileSha256(row.filePath) : randomUUID().replace(/-/g, '').padEnd(64, '0').slice(0, 64));

		const probe = options.probeOverride ?? (await probeMediaStreams(row.filePath));
		const durationSec = Math.max(
			1,
			probe.durationSeconds ?? options.intelligenceOverride?.durationSeconds ?? (row.durationMs ? row.durationMs / 1000 : 30)
		);
		const durationMs = Math.round(durationSec * 1000);

		const intelligence =
			options.intelligenceOverride ??
			(await analyzeMediaIntelligence({
				filePath: row.filePath,
				sha256,
				durationSeconds: durationSec,
				artifactRoot,
				hasAudio: probe.hasAudio,
				hasVideo: probe.videoCodec !== null || probe.width !== null,
				metadataText: `${row.title} ${row.originLicenseCode ?? ''}`,
				force: options.force,
				runText: options.ffmpegRunText,
				runBuffer: options.ffmpegRunBuffer
			}));
		if (options.intelligenceOverride) {
			await writeCachedMediaIntelligence(artifactRoot, sha256, intelligence);
		}

		const contactSheetPath =
			options.contactSheetOverride !== undefined
				? options.contactSheetOverride
				: probe.videoCodec !== null || probe.width !== null
					? await generateKeyframeContactSheet({
							filePath: row.filePath,
							sha256,
							durationSeconds: durationSec,
							artifactRoot,
							force: options.force
						})
					: null;

		let transcript: LocalWhisperResult | null = null;
		if (options.transcriptOverride !== undefined) {
			transcript = options.transcriptOverride;
		} else if (options.enableWhisper !== false && probe.hasAudio) {
			transcript = await transcribeWithLocalWhisper({
				filePath: row.filePath,
				scratchDir: join(artifactRoot, 'scratch'),
				hasAudio: probe.hasAudio,
				maxDurationSec: options.maxWhisperDurationSec
			});
		}

		const sourceRecord = mapSourceRow(row);
		const detectedLang = transcript?.language || row.language || 'en';
		const dossier = await synthesizeDirectorDossier({
			title: row.title,
			creatorName: sourceRecord.originAttribution?.originAgencyOrAuthor,
			description: sourceRecord.originAttribution?.originTitle,
			durationSeconds: durationSec,
			moods: intelligence.moods,
			themes: intelligence.themes,
			seasons: intelligence.seasons,
			intelligence,
			transcript,
			contactSheetPath
		});

		const analyzedAt = new Date().toISOString();
		db.update(schema.archiveSources)
			.set({
				fileSha256: sha256,
				language: detectedLang,
				durationMs,
				intelligenceJson: JSON.stringify(intelligence),
				dossierJson: JSON.stringify(dossier),
				contactSheetPath,
				status: 'analyzed',
				errorMessage: row.licenseStatus === 'quarantined' ? row.errorMessage : null,
				analyzedAt,
				updatedAt: analyzedAt
			})
			.where(eq(schema.archiveSources.id, sourceId))
			.run();

		// Rebuild segments atomically (triggers keep archive_segments_fts synchronized)
		const baseTags = Array.from(
			new Set([...intelligence.themes, ...intelligence.moods, ...dossier.visualMotifs])
		);
		const visualSummary = [
			dossier.artStyle.replace(/_/g, ' '),
			intelligence.visualTone?.replace(/_/g, ' ') ?? '',
			intelligence.dominantPalette?.replace(/_/g, ' ') ?? '',
			dossier.oneLinePitch
		]
			.filter(Boolean)
			.join(' · ');
		const speechRatio =
			intelligence.speechVsMusicHint === 'spoken_narrative'
				? 0.9
				: intelligence.speechVsMusicHint === 'balanced_vocal'
					? 0.55
					: 0.2;

		const rawSegs =
			transcript && transcript.segments.length > 0
				? transcript.segments.map((seg, idx) => {
						const startMs = Math.max(0, Math.round(seg.startSec * 1000));
						const endMs = Math.max(startMs + 200, Math.round(seg.endSec * 1000));
						return {
							id: `${sourceId}_seg_${idx}`,
							sourceId,
							segmentIndex: idx,
							startMs,
							endMs: Math.min(durationMs, endMs),
							text: seg.text,
							language: seg.language || detectedLang,
							visualSummary,
							speechRatio,
							energyRms: intelligence.energy,
							topicTagsJson: JSON.stringify(baseTags),
							createdAt: analyzedAt
						};
					})
				: [
						{
							id: `${sourceId}_seg_0`,
							sourceId,
							segmentIndex: 0,
							startMs: 0,
							endMs: durationMs,
							text: `${row.title}. ${dossier.oneLinePitch}`,
							language: detectedLang,
							visualSummary,
							speechRatio,
							energyRms: intelligence.energy,
							topicTagsJson: JSON.stringify(baseTags),
							createdAt: analyzedAt
						}
					];

		const tx = sqlite.transaction(() => {
			db.delete(schema.archiveSegments).where(eq(schema.archiveSegments.sourceId, sourceId)).run();
			for (const seg of rawSegs) {
				db.insert(schema.archiveSegments).values(seg).run();
			}
		});
		tx();

		const savedSegments = db
			.select()
			.from(schema.archiveSegments)
			.where(eq(schema.archiveSegments.sourceId, sourceId))
			.all()
			.map(mapSegmentRow);

		// Populate embeddings (384d text + 16d sonic DSP + optional 512d CLIP visual)
		let embeddingsCount = 0;
		if (options.enableNeuralEmbeddings !== false) {
			db.delete(schema.assetEmbeddings).where(eq(schema.assetEmbeddings.sourceId, sourceId)).run();

			const updatedSourceRow = db
				.select()
				.from(schema.archiveSources)
				.where(eq(schema.archiveSources.id, sourceId))
				.get()!;
			const updatedSource = mapSourceRow(updatedSourceRow);
			const sourceDoc = buildArchiveSemanticDocument(
				updatedSource,
				dossier,
				transcript?.text ?? null
			);
			const srcTextEmb = await embedTextLocal(sourceDoc, 'passage', options.modelOptions);
			db.insert(schema.assetEmbeddings)
				.values({
					id: `emb_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
					sourceId,
					segmentId: null,
					modelId: srcTextEmb.modelId,
					dimensions: srcTextEmb.dim,
					vectorBlob: float32ToBuffer(srcTextEmb.vector),
					createdAt: analyzedAt
				})
				.run();
			embeddingsCount += 1;

			for (const seg of savedSegments.slice(0, 120)) {
				const segDoc = `${updatedSource.title} | ${seg.text} | ${seg.visualSummary} | ${seg.topicTags.join(' ')}`;
				const segEmb = await embedTextLocal(segDoc, 'passage', options.modelOptions);
				db.insert(schema.assetEmbeddings)
					.values({
						id: `emb_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
						sourceId,
						segmentId: seg.id,
						modelId: segEmb.modelId,
						dimensions: segEmb.dim,
						vectorBlob: float32ToBuffer(segEmb.vector),
						createdAt: analyzedAt
					})
					.run();
				embeddingsCount += 1;
			}

			const sonicVec = buildSonicDspVector(intelligence, transcript?.wordCount ?? 0);
			db.insert(schema.assetEmbeddings)
				.values({
					id: `emb_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
					sourceId,
					segmentId: null,
					modelId: SONIC_DSP_MODEL_ID,
					dimensions: SONIC_DSP_DIM,
					vectorBlob: float32ToBuffer(sonicVec),
					createdAt: analyzedAt
				})
				.run();
			embeddingsCount += 1;

			if (contactSheetPath && existsSync(contactSheetPath)) {
				const visEmb = await embedImageLocal(contactSheetPath, options.modelOptions);
				if (visEmb) {
					db.insert(schema.assetEmbeddings)
						.values({
							id: `emb_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
							sourceId,
							segmentId: null,
							modelId: visEmb.modelId,
							dimensions: visEmb.dim,
							vectorBlob: float32ToBuffer(visEmb.vector),
							createdAt: analyzedAt
						})
						.run();
					embeddingsCount += 1;
				}
			}
		}

		const finalRow = db
			.select()
			.from(schema.archiveSources)
			.where(eq(schema.archiveSources.id, sourceId))
			.get()!;
		return {
			source: mapSourceRow(finalRow),
			segments: savedSegments,
			embeddingsCount
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		db.update(schema.archiveSources)
			.set({
				status: 'failed',
				errorMessage: msg,
				updatedAt: new Date().toISOString()
			})
			.where(eq(schema.archiveSources.id, sourceId))
			.run();
		throw err;
	}
}

export interface SearchArchiveQuery {
	query?: string;
	limit?: number;
	language?: string;
	commercialSafeOnly?: boolean;
	minDurationMs?: number;
	maxDurationMs?: number;
	topic?: string;
	includeVisualSearch?: boolean;
	rerank?: boolean;
	targetDspProfile?: SonicDspInput;
	modelOptions?: LocalModelRuntimeOptions;
}

export interface ArchiveSearchHitItem {
	segmentId: string;
	sourceId: string;
	segmentIndex: number;
	startMs: number;
	endMs: number;
	durationMs: number;
	text: string;
	visualSummary: string;
	topicTags: string[];
	language: string;
	sourceTitle: string;
	filePath: string;
	licenseStatus: ArchiveLicenseStatus;
	originLicenseCode: string | null;
	originAttribution: CanonicalOriginAttribution | null;
	contactSheetPath: string | null;
}

export interface SearchArchiveResponse {
	query: string;
	commercialSafeOnly: boolean;
	totalCandidates: number;
	hits: HybridSearchResult<ArchiveSearchHitItem>[];
}

function buildSafeFts5MatchQuery(rawQuery: string): string | null {
	const tokens = rawQuery
		.normalize('NFC')
		.replace(/[^\p{L}\p{N}_]+/gu, ' ')
		.trim()
		.split(/\s+/u)
		.filter((t) => t.length >= 2)
		.slice(0, 10);
	if (tokens.length === 0) return null;
	return tokens.map((t) => `"${t}"*`).join(' OR ');
}

/**
 * Hybrid archive search combining FTS5 BM25 + 384d text cosine + 512d CLIP visual cosine +
 * 16d Sonic DSP cosine via Reciprocal Rank Fusion (`k = 60`).
 * Enforces `commercialSafeOnly: true` by default so only `'approved'` sources are returned.
 */
export async function searchArchive(
	dbInput: ArchiveDbInput,
	input: SearchArchiveQuery
): Promise<SearchArchiveResponse> {
	const { sqlite, db } = resolveArchiveDb(dbInput);
	const query = (input.query ?? '').trim();
	const limit = Math.max(1, Math.min(100, input.limit ?? 20));
	const commercialSafeOnly = input.commercialSafeOnly !== false;
	const normalizedLang = input.language?.trim().toLowerCase() || null;
	const normalizedTopic = input.topic?.trim().toLowerCase() || null;

	const excludeExplicit = (input as { excludeExplicit?: boolean }).excludeExplicit !== false;
	const rawSources = db.select().from(schema.archiveSources).all();
	const eligibleSourceMap = new Map<string, ArchiveSourceRecord>();
	for (const row of rawSources) {
		const src = mapSourceRow(row);
		if (commercialSafeOnly && src.licenseStatus !== 'approved') continue;
		if (!commercialSafeOnly && src.licenseStatus === 'quarantined') continue;
		if (excludeExplicit) {
			const explicitStatus = inspectDossierExplicitStatus(row.dossierJson);
			if (explicitStatus === 'viewer_discretion' || explicitStatus === 'corrupted') continue;
		}
		if (normalizedLang && src.language.toLowerCase() !== normalizedLang) continue;
		eligibleSourceMap.set(src.id, src);
	}

	const allSegments = db.select().from(schema.archiveSegments).all().map(mapSegmentRow);
	const eligibleSegments = allSegments.filter((seg) => {
		const src = eligibleSourceMap.get(seg.sourceId);
		if (!src) return false;
		if (normalizedLang && seg.language.toLowerCase() !== normalizedLang) return false;
		const segDur = Math.max(0, seg.endMs - seg.startMs);
		const effectiveDur = segDur > 0 ? segDur : (src.durationMs ?? 0);
		if (input.minDurationMs !== undefined && effectiveDur < input.minDurationMs) return false;
		if (input.maxDurationMs !== undefined && effectiveDur > input.maxDurationMs) return false;
		if (normalizedTopic) {
			const hay = `${seg.topicTags.join(' ')} ${seg.text} ${seg.visualSummary} ${src.title}`.toLowerCase();
			if (!hay.includes(normalizedTopic)) return false;
		}
		return true;
	});

	if (eligibleSegments.length === 0) {
		return { query, commercialSafeOnly, totalCandidates: 0, hits: [] };
	}

	// Leg 1: FTS5 BM25
	const lexRankMap = new Map<string, number>();
	const ftsQuery = query ? buildSafeFts5MatchQuery(query) : null;
	if (ftsQuery) {
		try {
			const ftsRows = sqlite
				.prepare(
					`SELECT segment_id, bm25(archive_segments_fts) AS score
					 FROM archive_segments_fts
					 WHERE archive_segments_fts MATCH ?
					 ORDER BY score
					 LIMIT 120`
				)
				.all(ftsQuery) as Array<{ segment_id: string; score: number }>;
			ftsRows.forEach((r, idx) => {
				if (!lexRankMap.has(r.segment_id)) {
					lexRankMap.set(r.segment_id, idx + 1);
				}
			});
		} catch {
			// Safe fallback if FTS query syntax yields no match
		}
	}

	// Leg 2: Dense 384d text cosine + Leg 3: 512d CLIP visual + Leg 4: 16d Sonic DSP
	const [textQueryEmb, visualQueryEmb] = await Promise.all([
		query ? embedTextLocal(query, 'query', input.modelOptions) : Promise.resolve(null),
		query && input.includeVisualSearch !== false
			? embedVisualQueryLocal(query, input.modelOptions)
			: Promise.resolve(null)
	]);
	const targetDspVec = input.targetDspProfile ? buildSonicDspVector(input.targetDspProfile) : null;

	const embRows = db.select().from(schema.assetEmbeddings).all();
	const segTextVecs = new Map<string, Float32Array>();
	const srcTextVecs = new Map<string, Float32Array>();
	const srcVisVecs = new Map<string, Float32Array>();
	const srcDspVecs = new Map<string, Float32Array>();

	for (const er of embRows) {
		if (!eligibleSourceMap.has(er.sourceId)) continue;
		const vec = bufferToFloat32(er.vectorBlob);
		if (er.modelId === VISUAL_CLIP_MODEL_ID) {
			srcVisVecs.set(er.sourceId, vec);
		} else if (er.modelId === SONIC_DSP_MODEL_ID) {
			srcDspVecs.set(er.sourceId, vec);
		} else if (er.dimensions === NEURAL_TEXT_DIM) {
			if (textQueryEmb && er.modelId !== textQueryEmb.modelId) continue;
			if (er.segmentId) {
				segTextVecs.set(er.segmentId, vec);
			} else {
				srcTextVecs.set(er.sourceId, vec);
			}
		}
	}

	const rrfCandidates: RrfCandidate<ArchiveSearchHitItem>[] = [];
	for (const seg of eligibleSegments) {
		const src = eligibleSourceMap.get(seg.sourceId)!;
		const lexRank = lexRankMap.get(seg.id) ?? null;

		const textVec = segTextVecs.get(seg.id) ?? srcTextVecs.get(seg.sourceId);
		const textCosine =
			textQueryEmb && textVec && textVec.length === textQueryEmb.vector.length
				? Math.max(0, cosineSimilarity(textQueryEmb.vector, textVec))
				: 0;

		const visVec = srcVisVecs.get(seg.sourceId);
		const visualCosine =
			visualQueryEmb && visVec && visVec.length === visualQueryEmb.vector.length
				? Math.max(0, cosineSimilarity(visualQueryEmb.vector, visVec))
				: 0;

		const dspVec = srcDspVecs.get(seg.sourceId);
		const dspCosine =
			targetDspVec && dspVec && dspVec.length === targetDspVec.length
				? Math.max(0, cosineSimilarity(targetDspVec, dspVec))
				: 0;

		if (query && lexRank === null && textCosine <= 0.05 && visualCosine <= 0.12 && dspCosine <= 0.4) {
			continue;
		}

		const item: ArchiveSearchHitItem = {
			segmentId: seg.id,
			sourceId: src.id,
			segmentIndex: seg.segmentIndex,
			startMs: seg.startMs,
			endMs: seg.endMs,
			durationMs: Math.max(0, seg.endMs - seg.startMs),
			text: seg.text,
			visualSummary: seg.visualSummary,
			topicTags: seg.topicTags,
			language: seg.language,
			sourceTitle: src.title,
			filePath: src.filePath,
			licenseStatus: src.licenseStatus,
			originLicenseCode: src.originLicenseCode,
			originAttribution: src.originAttribution,
			contactSheetPath: src.contactSheetPath
		};

		rrfCandidates.push({
			id: seg.id,
			item,
			passage: `${src.title}: ${seg.text} (${seg.visualSummary})`,
			lexicalRank: lexRank,
			textCosine,
			visualCosine,
			dspCosine
		});
	}

	const fused = await reciprocalRankFusion(rrfCandidates, {
		query,
		rerank: input.rerank === true,
		modelOptions: input.modelOptions
	});

	return {
		query,
		commercialSafeOnly,
		totalCandidates: eligibleSegments.length,
		hits: fused.slice(0, limit)
	};
}

export interface ArchiveSourceContext {
	source: ArchiveSourceRecord;
	licenseVerdict: {
		status: ArchiveLicenseStatus;
		commercialSafe: boolean;
		licenseCode: string | null;
		errorMessage: string | null;
	};
	segments: ArchiveSegmentRecord[];
	embeddings: Array<{
		id: string;
		segmentId: string | null;
		modelId: string;
		dimensions: number;
		createdAt: string;
	}>;
	similarityEdges: Array<{
		targetId: string;
		score: number;
		modality: string;
		updatedAt: string;
	}>;
}

export function getArchiveSourceContext(
	dbInput: ArchiveDbInput,
	sourceId: string
): ArchiveSourceContext {
	const { db } = resolveArchiveDb(dbInput);
	const row = db
		.select()
		.from(schema.archiveSources)
		.where(eq(schema.archiveSources.id, sourceId))
		.get();
	if (!row) {
		throw new Error(`archive_source_not_found:${sourceId}`);
	}
	if (row.licenseStatus === 'quarantined') {
		throw new Error(
			`archive_source_quarantined:${sourceId}:${row.originLicenseCode ?? 'unknown'}`
		);
	}

	const source = mapSourceRow(row);
	const segments = db
		.select()
		.from(schema.archiveSegments)
		.where(eq(schema.archiveSegments.sourceId, sourceId))
		.all()
		.map(mapSegmentRow)
		.sort((a, b) => a.segmentIndex - b.segmentIndex);

	const embeddings = db
		.select({
			id: schema.assetEmbeddings.id,
			segmentId: schema.assetEmbeddings.segmentId,
			modelId: schema.assetEmbeddings.modelId,
			dimensions: schema.assetEmbeddings.dimensions,
			createdAt: schema.assetEmbeddings.createdAt
		})
		.from(schema.assetEmbeddings)
		.where(eq(schema.assetEmbeddings.sourceId, sourceId))
		.all();

	const similarityEdges = db
		.select({
			targetId: schema.assetSimilarityEdges.targetId,
			score: schema.assetSimilarityEdges.score,
			modality: schema.assetSimilarityEdges.modality,
			updatedAt: schema.assetSimilarityEdges.updatedAt
		})
		.from(schema.assetSimilarityEdges)
		.where(eq(schema.assetSimilarityEdges.sourceId, sourceId))
		.orderBy(desc(schema.assetSimilarityEdges.score))
		.all();

	return {
		source,
		licenseVerdict: {
			status: source.licenseStatus,
			commercialSafe: source.licenseStatus === 'approved',
			licenseCode: source.originLicenseCode,
			errorMessage: source.errorMessage
		},
		segments,
		embeddings,
		similarityEdges
	};
}

export function listArchiveSources(
	dbInput: ArchiveDbInput,
	filters?: {
		licenseStatus?: ArchiveLicenseStatus;
		language?: string;
		status?: string;
		limit?: number;
	}
): ArchiveSourceRecord[] {
	const { db } = resolveArchiveDb(dbInput);
	const rows = db
		.select()
		.from(schema.archiveSources)
		.orderBy(desc(schema.archiveSources.updatedAt))
		.limit(Math.max(1, Math.min(500, filters?.limit ?? 200)))
		.all();
	return rows.map(mapSourceRow).filter((src) => {
		if (filters?.licenseStatus && src.licenseStatus !== filters.licenseStatus) return false;
		if (filters?.language && src.language.toLowerCase() !== filters.language.toLowerCase()) return false;
		if (filters?.status && src.status !== filters.status) return false;
		return true;
	});
}

export interface ClipArchiveSegmentOptions {
	sourceStartMs?: number;
	sourceEndMs?: number;
	timelineStartMs?: number;
	label?: string;
	caption?: string;
	transitionIn?: TimelineVideoClip['transitionIn'];
	episodeId?: string;
}

export interface ClipArchiveSegmentResult {
	projectId: string;
	segmentId: string;
	sourceId: string;
	clip: TimelineVideoClip & {
		archiveSourceId: string;
		archiveSegmentId: string;
		sourceStartMs: number;
		sourceEndMs: number;
		originAttribution: CanonicalOriginAttribution;
	};
	timeline: StudioTimeline;
	originAttribution: CanonicalOriginAttribution;
}

/**
 * Attach an archive segment to a project's timeline while enforcing commercial-safe license
 * checks and preserving exact `sourceStartMs`, `sourceEndMs`, and validated `originAttribution`.
 */
export function clipArchiveSegmentToTimeline(
	dbInput: ArchiveDbInput,
	projectId: string,
	segmentId: string,
	options: ClipArchiveSegmentOptions = {}
): ClipArchiveSegmentResult {
	const { db, store } = resolveArchiveDb(dbInput);

	const projectRow = db
		.select()
		.from(schema.projects)
		.where(eq(schema.projects.id, projectId))
		.get();
	if (!projectRow || projectRow.deletedAt) {
		throw new Error(`project_not_found:${projectId}`);
	}
	const project = JSON.parse(projectRow.payloadJson) as CreatorProject;

	const segRow = db
		.select()
		.from(schema.archiveSegments)
		.where(eq(schema.archiveSegments.id, segmentId))
		.get();
	if (!segRow) {
		throw new Error(`archive_segment_not_found:${segmentId}`);
	}

	const srcRow = db
		.select()
		.from(schema.archiveSources)
		.where(eq(schema.archiveSources.id, segRow.sourceId))
		.get();
	if (!srcRow) {
		throw new Error(`archive_source_not_found:${segRow.sourceId}`);
	}

	const source = mapSourceRow(srcRow);
	if (source.licenseStatus === 'quarantined') {
		throw new Error(`archive_license_quarantined:${source.originLicenseCode ?? 'unknown'}`);
	}
	if (source.licenseStatus !== 'approved') {
		throw new Error(`archive_license_not_approved:${source.licenseStatus}`);
	}
	const explicitStatus = inspectDossierExplicitStatus(srcRow.dossierJson);
	const allowExplicit = (options as { allowViewerDiscretion?: boolean }).allowViewerDiscretion === true;
	if ((explicitStatus === 'viewer_discretion' && !allowExplicit) || explicitStatus === 'corrupted') {
		throw new Error(`archive_explicit_content_blocked:${source.id}:${explicitStatus}`);
	}

	if (!source.originAttribution) {
		throw new Error('archive_origin_attribution_missing');
	}
	const originCheck = validateOriginAttribution(source.originAttribution);
	if (!originCheck.ok) {
		throw new Error(`archive_origin_attribution_invalid:${originCheck.error}`);
	}
	const validatedOrigin: CanonicalOriginAttribution = originCheck.originAttribution;

	const sourceStartMs = Math.max(0, Math.round(options.sourceStartMs ?? segRow.startMs));
	const rawEndMs = Math.round(options.sourceEndMs ?? segRow.endMs);
	if (!Number.isFinite(rawEndMs) || (options.sourceEndMs !== undefined && rawEndMs <= sourceStartMs)) {
		throw new Error(
			`archive_clip_invalid_source_range:${source.id}:${sourceStartMs}-${rawEndMs}`
		);
	}
	const sourceEndMs = Math.max(sourceStartMs + 100, rawEndMs);
	if (source.durationMs && source.durationMs > 0 && sourceEndMs > source.durationMs) {
		throw new Error(
			`archive_clip_source_end_exceeds_duration:${source.id}:${sourceEndMs}:${source.durationMs}`
		);
	}
	const clipDurationSec = Number(((sourceEndMs - sourceStartMs) / 1000).toFixed(3));

	let timeline: StudioTimeline;
	if (store) {
		timeline = store.getTimeline(projectId);
	} else {
		const tlRow = db
			.select()
			.from(schema.timelines)
			.where(eq(schema.timelines.projectId, projectId))
			.get();
		timeline = tlRow
			? { ...(JSON.parse(tlRow.payloadJson) as StudioTimeline), revision: tlRow.revision }
			: {
					id: `tl-${projectId}`,
					projectId,
					revision: 1,
					bpm: project.scenes[0]?.bpm ?? 120,
					fps: 30,
					width: 1280,
					height: 720,
					targetLufs: project.targetLufs ?? -14,
					videoClips: [],
					audioClips: [],
					lastMasterPath: null,
					updatedAt: new Date().toISOString()
				};
	}

	const defaultStartSec = timeline.videoClips.reduce(
		(maxEnd, c) => Math.max(maxEnd, c.startSeconds + c.durationSeconds),
		0
	);
	const timelineStartMs =
		options.timelineStartMs !== undefined
			? Math.max(0, Math.round(options.timelineStartMs))
			: Math.round(defaultStartSec * 1000);
	const timelineEndMs = timelineStartMs + (sourceEndMs - sourceStartMs);

	const clipId = `v-arch-${randomUUID().slice(0, 8)}`;
	const clipPayload: ClipArchiveSegmentResult['clip'] = {
		id: clipId,
		label: options.label?.trim() || `${source.title} [${segRow.segmentIndex}]`,
		sourcePath: source.filePath,
		kind: 'video',
		startSeconds: Number((timelineStartMs / 1000).toFixed(3)),
		durationSeconds: clipDurationSec,
		trimStartSeconds: Number((sourceStartMs / 1000).toFixed(3)),
		transitionIn: options.transitionIn ?? (timeline.videoClips.length === 0 ? 'cut' : 'fade'),
		caption: options.caption ?? segRow.text.slice(0, 140),
		archiveSourceId: source.id,
		archiveSegmentId: segRow.id,
		sourceStartMs,
		sourceEndMs,
		originAttribution: validatedOrigin
	};

	const now = new Date().toISOString();
	const nextTimelinePayload: StudioTimeline = {
		...timeline,
		videoClips: [...timeline.videoClips, clipPayload]
	};

	let savedTimeline: StudioTimeline;
	if (store) {
		savedTimeline = store.saveTimeline(nextTimelinePayload);
		store.appendProjectEvent({
			projectId,
			entityKind: 'timeline',
			action: 'clip_archive_segment',
			revision: savedTimeline.revision ?? 1,
			payload: {
				clipId,
				archiveSourceId: source.id,
				archiveSegmentId: segRow.id,
				sourceStartMs,
				sourceEndMs,
				originAttribution: validatedOrigin
			}
		});
	} else {
		const existingTl = db
			.select({ revision: schema.timelines.revision })
			.from(schema.timelines)
			.where(eq(schema.timelines.projectId, projectId))
			.get();
		const nextRevision = existingTl ? existingTl.revision + 1 : 1;
		savedTimeline = {
			...nextTimelinePayload,
			revision: nextRevision,
			updatedAt: now
		};
		if (existingTl) {
			db.update(schema.timelines)
				.set({
					revision: nextRevision,
					payloadJson: JSON.stringify(savedTimeline),
					updatedAt: now
				})
				.where(and(eq(schema.timelines.projectId, projectId), eq(schema.timelines.revision, existingTl.revision)))
				.run();
		} else {
			db.insert(schema.timelines)
				.values({
					projectId,
					revision: nextRevision,
					payloadJson: JSON.stringify(savedTimeline),
					updatedAt: now
				})
				.run();
		}
		db.insert(schema.projectEvents)
			.values({
				projectId,
				entityKind: 'timeline',
				action: 'clip_archive_segment',
				revision: nextRevision,
				payloadJson: JSON.stringify({
					clipId,
					archiveSourceId: source.id,
					archiveSegmentId: segRow.id,
					sourceStartMs,
					sourceEndMs,
					originAttribution: validatedOrigin
				}),
				inverseJson: null,
				createdAt: now
			})
			.run();
	}

	if (options.episodeId) {
		const ep = db
			.select({ id: schema.episodes.id })
			.from(schema.episodes)
			.where(eq(schema.episodes.id, options.episodeId))
			.get();
		if (ep) {
			db.insert(schema.episodeClipUsages)
				.values({
					id: `ecu_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
					episodeId: ep.id,
					archiveSourceId: source.id,
					archiveSegmentId: segRow.id,
					sourceStartMs,
					sourceEndMs,
					timelineStartMs,
					timelineEndMs,
					originAttributionJson: validatedOrigin ? JSON.stringify(validatedOrigin) : null,
					createdAt: now
				})
				.run();
		}
	}

	return {
		projectId,
		segmentId: segRow.id,
		sourceId: source.id,
		clip: clipPayload,
		timeline: savedTimeline,
		originAttribution: validatedOrigin
	};
}

export function isArchivePathInsideRoot(filePath: string, rootDir: string): boolean {
	try {
		const realTarget = realpathSync(resolve(filePath));
		const realRoot = realpathSync(resolve(rootDir));
		return isStrictlyInside(realTarget, realRoot);
	} catch {
		return false;
	}
}

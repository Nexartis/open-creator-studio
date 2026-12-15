// SPDX-License-Identifier: MIT
import { eq } from 'drizzle-orm';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getStudioAction, listAllStudioActions } from '$lib/server/agent-os/studio-actions';
import {
	analyzeArchiveSource,
	clipArchiveSegmentToTimeline,
	getArchiveSourceContext,
	isArchivePathInsideRoot,
	scanLinkedArchiveFolder,
	searchArchive
} from '$lib/server/archive-service';
import { openStudioDatabase, type StudioDatabaseHandle } from '$lib/server/db/connection';
import * as schema from '$lib/server/db/schema';
import { buildStarterProject } from '$lib/server/db/seed';
import { CONTEXTUAL_INTELLIGENCE_SCHEMA } from '@open-creator-studio/media-intelligence';

const tempDirs: string[] = [];
const handles: StudioDatabaseHandle[] = [];

function createTestEnv(): { dir: string; dbHandle: StudioDatabaseHandle; mediaDir: string; artifactDir: string } {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocs-archive-test-')));
	tempDirs.push(dir);
	const dbPath = join(dir, 'test-studio.db');
	const dbHandle = openStudioDatabase(dbPath);
	handles.push(dbHandle);

	const mediaDir = join(dir, 'archive-media');
	const artifactDir = join(dir, 'artifacts');
	mkdirSync(mediaDir, { recursive: true });
	mkdirSync(artifactDir, { recursive: true });

	const starter = buildStarterProject();
	dbHandle.db
		.insert(schema.projects)
		.values({
			id: starter.id,
			slug: starter.slug,
			revision: starter.revision,
			payloadJson: JSON.stringify(starter),
			updatedAt: starter.updatedAt
		})
		.run();

	return { dir, dbHandle, mediaDir, artifactDir };
}

function makeOriginSidecar(overrides: Record<string, unknown> = {}) {
	return {
		originSource: 'nasa-image-library',
		originAgencyOrAuthor: 'NASA',
		originTitle: 'Apollo 11 Lunar Landing Footage',
		originUrl: 'https://images.nasa.gov/details/apollo-11-lunar',
		originYear: 1969,
		licenseCode: 'US-GOV-PD',
		licenseUrl: 'https://www.usa.gov/government-works',
		archiveIdentifier: 'apollo-11-lunar-001',
		custodianRole: 'archivist_custodian',
		...overrides
	};
}

afterEach(() => {
	while (handles.length > 0) {
		handles.pop()!.close();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe('archive-service + PR #53 ingest firewall + FTS5/vector RRF search', () => {
	it('migrates 0000 + 0001 cleanly and registers all 5 archive Studio actions', () => {
		const { dbHandle } = createTestEnv();
		const tables = dbHandle.sqlite
			.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
			.all() as Array<{ name: string }>;
		const names = new Set(tables.map((t) => t.name));

		for (const expected of [
			'archive_sources',
			'archive_segments',
			'archive_segments_fts',
			'asset_embeddings',
			'asset_similarity_edges',
			'series',
			'episodes',
			'episode_modules',
			'episode_clip_usages'
		]) {
			expect(names.has(expected)).toBe(true);
		}

		const actionNames = listAllStudioActions().map((a) => a.name);
		expect(actionNames).toContain('studio_archive_scan');
		expect(actionNames).toContain('studio_archive_analyze');
		expect(actionNames).toContain('studio_archive_search');
		expect(actionNames).toContain('studio_archive_get_context');
		expect(actionNames).toContain('studio_archive_clip_to_timeline');
	});

	it('enforces path confinement and rejects directory traversal and symlink escapes', async () => {
		const { dir, dbHandle, mediaDir } = createTestEnv();
		const outsideDir = join(dir, 'outside-secret');
		mkdirSync(outsideDir, { recursive: true });
		const outsideVideo = join(outsideDir, 'secret.mp4');
		writeFileSync(outsideVideo, 'secret-video');

		await expect(
			scanLinkedArchiveFolder(dbHandle, `${mediaDir}/../outside-secret`, {
				allowedRoots: [mediaDir]
			})
		).rejects.toThrow(/Path traversal segments/i);

		await expect(
			scanLinkedArchiveFolder(dbHandle, outsideDir, {
				allowedRoots: [mediaDir]
			})
		).rejects.toMatchObject({ code: 'media_root_escape_refused' });

		// Symlink inside confined mediaDir pointing outside must be skipped cleanly
		symlinkSync(outsideVideo, join(mediaDir, 'escaped-link.mp4'));
		const res = await scanLinkedArchiveFolder(dbHandle, mediaDir, {
			allowedRoots: [mediaDir]
		});
		expect(res.scanned).toBe(0);
	});

	it('enforces PR #53 license firewall: approves CC-BY-4.0 / PDM-1.0 and quarantines CC-BY-NC-4.0 / ARR / malformed', async () => {
		const { dbHandle, mediaDir } = createTestEnv();

		const approvedCcBy = join(mediaDir, 'apollo_cc_by.mp4');
		writeFileSync(approvedCcBy, 'video-cc-by');
		writeFileSync(
			`${approvedCcBy}.origin.json`,
			JSON.stringify(
				makeOriginSidecar({
					licenseCode: 'CC-BY-4.0',
					licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
					originTitle: 'Solar Corona Observation'
				})
			)
		);

		const approvedPdm = join(mediaDir, 'ocean_pdm.mp4');
		writeFileSync(approvedPdm, 'video-pdm');
		writeFileSync(
			`${approvedPdm}.origin.json`,
			JSON.stringify(
				makeOriginSidecar({
					licenseCode: 'PDM-1.0',
					licenseUrl: 'https://creativecommons.org/publicdomain/mark/1.0/',
					originTitle: 'Deep Ocean Trench Expedition',
					archiveIdentifier: 'ocean-pdm-002'
				})
			)
		);

		const quarantinedNc = join(mediaDir, 'restricted_nc.mp4');
		writeFileSync(quarantinedNc, 'video-nc');
		writeFileSync(
			`${quarantinedNc}.origin.json`,
			JSON.stringify(
				makeOriginSidecar({
					licenseCode: 'CC-BY-NC-4.0',
					licenseUrl: 'https://creativecommons.org/licenses/by-nc/4.0/'
				})
			)
		);

		const quarantinedArr = join(mediaDir, 'commercial_arr.mp4');
		writeFileSync(quarantinedArr, 'video-arr');
		writeFileSync(
			`${quarantinedArr}.origin.json`,
			JSON.stringify(
				makeOriginSidecar({
					licenseCode: 'ARR',
					originUrl: 'https://example.com/arr'
				})
			)
		);

		const quarantinedMalformed = join(mediaDir, 'bad_sidecar.mp4');
		writeFileSync(quarantinedMalformed, 'video-bad');
		writeFileSync(`${quarantinedMalformed}.origin.json`, '{not-valid-json');

		const unverifiedClip = join(mediaDir, 'no_sidecar.mp4');
		writeFileSync(unverifiedClip, 'video-unverified');

		const scan = await scanLinkedArchiveFolder(dbHandle, mediaDir, {
			allowedRoots: [mediaDir]
		});

		expect(scan.scanned).toBe(6);
		expect(scan.approved).toBe(2);
		expect(scan.quarantined).toBe(3);
		expect(scan.unverified).toBe(1);

		const byFile = new Map(scan.sources.map((s) => [s.filePath, s]));
		expect(byFile.get(approvedCcBy)?.licenseStatus).toBe('approved');
		expect(byFile.get(approvedPdm)?.licenseStatus).toBe('approved');
		expect(byFile.get(quarantinedNc)?.licenseStatus).toBe('quarantined');
		expect(byFile.get(quarantinedNc)?.originLicenseCode).toBe('CC-BY-NC-4.0');
		expect(byFile.get(quarantinedArr)?.licenseStatus).toBe('quarantined');
		expect(byFile.get(quarantinedMalformed)?.licenseStatus).toBe('quarantined');
		expect(byFile.get(unverifiedClip)?.licenseStatus).toBe('unverified');
	});

	it('analyzes EN+ES archive sources, runs hybrid FTS5+vector RRF search with commercialSafeOnly, and clips to timeline with attribution', async () => {
		const { dbHandle, mediaDir, artifactDir } = createTestEnv();

		const enVideo = join(mediaDir, 'apollo_en.mp4');
		writeFileSync(enVideo, 'en-apollo-video');
		const enOrigin = makeOriginSidecar({
			licenseCode: 'CC-BY-4.0',
			licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
			originTitle: 'Apollo Orbital Mechanics',
			archiveIdentifier: 'apollo-en-101'
		});
		writeFileSync(`${enVideo}.origin.json`, JSON.stringify(enOrigin));

		const esVideo = join(mediaDir, 'oceano_es.mp4');
		writeFileSync(esVideo, 'es-ocean-video');
		const esOrigin = makeOriginSidecar({
			licenseCode: 'PDM-1.0',
			licenseUrl: 'https://creativecommons.org/publicdomain/mark/1.0/',
			originTitle: 'Corrientes Marinas del Pacífico',
			archiveIdentifier: 'ocean-es-202'
		});
		writeFileSync(`${esVideo}.origin.json`, JSON.stringify(esOrigin));

		const ncVideo = join(mediaDir, 'blocked_nc.mp4');
		writeFileSync(ncVideo, 'nc-apollo-video');
		writeFileSync(
			`${ncVideo}.origin.json`,
			JSON.stringify(makeOriginSidecar({ licenseCode: 'CC-BY-NC-4.0' }))
		);

		const unverifiedVideo = join(mediaDir, 'unverified_apollo.mp4');
		writeFileSync(unverifiedVideo, 'unverified-apollo');

		const scan = await scanLinkedArchiveFolder(dbHandle, mediaDir, { allowedRoots: [mediaDir] });
		const srcEn = scan.sources.find((s) => s.filePath === enVideo)!;
		const srcEs = scan.sources.find((s) => s.filePath === esVideo)!;
		const srcNc = scan.sources.find((s) => s.filePath === ncVideo)!;
		const srcUnv = scan.sources.find((s) => s.filePath === unverifiedVideo)!;

		const makeIntel = (sha: string, themes: string[]) => ({
			schema: CONTEXTUAL_INTELLIGENCE_SCHEMA,
			sha256: sha,
			analyzedAt: new Date().toISOString(),
			durationSeconds: 120,
			integratedLufs: -16,
			truePeakDbtp: -1.5,
			loudnessRangeLu: 12,
			bpm: 110,
			bpmConfidence: 0.2,
			energy: 0.45,
			energyBand: 'mid' as const,
			introRmsDb: -24,
			bodyRmsDb: -16,
			tailRmsDb: -22,
			tailDecayDb: 6,
			headSilenceSeconds: 0.3,
			tailSilenceSeconds: 0.4,
			headBlackSeconds: 0,
			tailBlackSeconds: 0,
			blackSegmentCount: 0,
			openingCadence: 'cold_open' as const,
			endingCadence: 'soft_fade' as const,
			recommendedExitTemplate: 'natural_tail' as const,
			moods: ['cinematic'],
			themes,
			seasons: [],
			visualAnalysisVersion: 2,
			sceneCutCount: 12,
			cutsPerMinute: 6,
			averageLuminance: 0.42,
			averageSaturation: 0.48,
			averageMotionDelta: 9.5,
			visualPacing: 'measured' as const,
			visualTone: 'moody_twilight' as const,
			colorSaturation: 'rich' as const,
			dominantPalette: 'cool_cyan' as const,
			speechVsMusicHint: 'spoken_narrative' as const
		});

		const enRes = await analyzeArchiveSource(dbHandle, srcEn.id, {
			artifactRoot: artifactDir,
			probeOverride: {
				durationSeconds: 120,
				width: 1920,
				height: 1080,
				fps: 30,
				videoCodec: 'h264',
				audioCodec: 'aac',
				hasAudio: true
			},
			intelligenceOverride: makeIntel(srcEn.fileSha256!, ['space_exploration']),
			contactSheetOverride: null,
			transcriptOverride: {
				text: 'Orbital mechanics keeps spacecraft in lunar trajectory.',
				language: 'en',
				wordCount: 7,
				model: 'whisper-small',
				segments: [
					{ startSec: 12.5, endSec: 28.0, text: 'Orbital mechanics keeps spacecraft in lunar trajectory.' }
				]
			}
		});

		await analyzeArchiveSource(dbHandle, srcEs.id, {
			artifactRoot: artifactDir,
			probeOverride: {
				durationSeconds: 90,
				width: 1920,
				height: 1080,
				fps: 30,
				videoCodec: 'h264',
				audioCodec: 'aac',
				hasAudio: true
			},
			intelligenceOverride: makeIntel(srcEs.fileSha256!, ['marine_science']),
			contactSheetOverride: null,
			transcriptOverride: {
				text: 'Las corrientes marinas regulan el clima oceánico global.',
				language: 'es',
				wordCount: 8,
				model: 'whisper-small',
				segments: [
					{ startSec: 5.0, endSec: 19.0, text: 'Las corrientes marinas regulan el clima oceánico global.' }
				]
			}
		});

		// Quarantined NC source MUST be refused by analyzeArchiveSource, preserving status:'quarantined' and writing 0 segments/embeddings
		await expect(
			analyzeArchiveSource(dbHandle, srcNc.id, {
				artifactRoot: artifactDir,
				probeOverride: {
					durationSeconds: 60,
					width: 1280,
					height: 720,
					fps: 30,
					videoCodec: 'h264',
					audioCodec: 'aac',
					hasAudio: true
				},
				intelligenceOverride: makeIntel(srcNc.fileSha256!, ['space_exploration']),
				contactSheetOverride: null,
				transcriptOverride: {
					text: 'Orbital mechanics restricted NC test clip.',
					language: 'en',
					wordCount: 6,
					model: 'whisper-small',
					segments: [{ startSec: 0, endSec: 15, text: 'Orbital mechanics restricted NC test clip.' }]
				}
			})
		).rejects.toThrow(/archive_source_quarantined/);

		const ncRowAfter = dbHandle.db
			.select()
			.from(schema.archiveSources)
			.where(eq(schema.archiveSources.id, srcNc.id))
			.get()!;
		expect(ncRowAfter.status).toBe('quarantined');
		expect(
			dbHandle.db
				.select()
				.from(schema.archiveSegments)
				.where(eq(schema.archiveSegments.sourceId, srcNc.id))
				.all()
		).toHaveLength(0);
		expect(
			dbHandle.db
				.select()
				.from(schema.assetEmbeddings)
				.where(eq(schema.assetEmbeddings.sourceId, srcNc.id))
				.all()
		).toHaveLength(0);

		const unvRes = await analyzeArchiveSource(dbHandle, srcUnv.id, {
			artifactRoot: artifactDir,
			probeOverride: {
				durationSeconds: 60,
				width: 1280,
				height: 720,
				fps: 30,
				videoCodec: 'h264',
				audioCodec: 'aac',
				hasAudio: true
			},
			intelligenceOverride: makeIntel(srcUnv.fileSha256!, ['space_exploration']),
			contactSheetOverride: null,
			transcriptOverride: {
				text: 'Orbital mechanics unverified clip.',
				language: 'en',
				wordCount: 4,
				model: 'whisper-small',
				segments: [{ startSec: 0, endSec: 15, text: 'Orbital mechanics unverified clip.' }]
			}
		});

		// English hybrid search: only approved EN item returned, never NC or unverified
		const enSearch = await searchArchive(dbHandle, { query: 'orbital mechanics' });
		expect(enSearch.commercialSafeOnly).toBe(true);
		expect(enSearch.hits.length).toBeGreaterThanOrEqual(1);
		expect(enSearch.hits[0]?.item.sourceId).toBe(srcEn.id);
		expect(enSearch.hits.some((h) => h.item.sourceId === srcNc.id)).toBe(false);
		expect(enSearch.hits.some((h) => h.item.sourceId === srcUnv.id)).toBe(false);

		// Spanish hybrid search
		const esSearch = await searchArchive(dbHandle, { query: 'corrientes marinas', language: 'es' });
		expect(esSearch.hits.length).toBe(1);
		expect(esSearch.hits[0]?.item.sourceId).toBe(srcEs.id);
		expect(esSearch.hits[0]?.item.language).toBe('es');

		// commercialSafeOnly: false exposes unverified, still never quarantined
		const allSafeAndUnv = await searchArchive(dbHandle, {
			query: 'orbital mechanics',
			commercialSafeOnly: false
		});
		expect(allSafeAndUnv.hits.some((h) => h.item.sourceId === srcUnv.id)).toBe(true);
		expect(allSafeAndUnv.hits.some((h) => h.item.sourceId === srcNc.id)).toBe(false);

		// Context inspection
		const ctx = getArchiveSourceContext(dbHandle, srcEn.id);
		expect(ctx.licenseVerdict.commercialSafe).toBe(true);
		expect(ctx.segments.length).toBe(1);
		expect(ctx.embeddings.length).toBeGreaterThanOrEqual(3);
		expect(existsSync(join(artifactDir, 'analysis', 'intelligence'))).toBe(true);

		// Defense-in-depth: even if a segment exists for a quarantined source, clipping is refused
		dbHandle.db
			.insert(schema.archiveSegments)
			.values({
				id: 'seg_nc_synthetic',
				sourceId: srcNc.id,
				segmentIndex: 0,
				startMs: 0,
				endMs: 15_000,
				text: 'Synthetic quarantined segment',
				language: 'en',
				visualSummary: '',
				createdAt: new Date().toISOString()
			})
			.run();
		expect(() =>
			clipArchiveSegmentToTimeline(dbHandle, 'proj-creator-launch', 'seg_nc_synthetic')
		).toThrow(/archive_license_quarantined/);

		// Clipping unverified source is always refused (no commercialSafeOnly: false bypass)
		expect(() =>
			clipArchiveSegmentToTimeline(dbHandle, 'proj-creator-launch', unvRes.segments[0]!.id)
		).toThrow(/archive_license_not_approved/);
		expect(() =>
			clipArchiveSegmentToTimeline(dbHandle, 'proj-creator-launch', unvRes.segments[0]!.id, {
				commercialSafeOnly: false
			} as Record<string, unknown>)
		).toThrow(/archive_license_not_approved/);

		// studio_archive_clip_to_timeline action must not expose commercialSafeOnly bypass
		const clipAction = getStudioAction('studio_archive_clip_to_timeline');
		expect(clipAction).toBeDefined();
		expect('commercialSafeOnly' in (clipAction!.schema as { shape?: Record<string, unknown> }).shape!).toBe(false);

		// sourceEndMs > source.durationMs must be rejected
		expect(() =>
			clipArchiveSegmentToTimeline(dbHandle, 'proj-creator-launch', enRes.segments[0]!.id, {
				sourceStartMs: 10_000,
				sourceEndMs: 150_000
			})
		).toThrow(/archive_clip_source_end_exceeds_duration/);

		// Clipping approved segment preserves exact sourceStartMs, sourceEndMs, and validated originAttribution
		const clipRes = clipArchiveSegmentToTimeline(
			dbHandle,
			'proj-creator-launch',
			enRes.segments[0]!.id,
			{ timelineStartMs: 4000 }
		);
		expect(clipRes.clip.sourceStartMs).toBe(12500);
		expect(clipRes.clip.sourceEndMs).toBe(28000);
		expect(clipRes.clip.trimStartSeconds).toBe(12.5);
		expect(clipRes.clip.durationSeconds).toBe(15.5);
		expect(clipRes.clip.startSeconds).toBe(4);
		expect(clipRes.originAttribution?.licenseCode).toBe('CC-BY-4.0');
		expect(clipRes.originAttribution?.archiveIdentifier).toBe('apollo-en-101');
		expect(clipRes.timeline.videoClips.some((c) => c.id === clipRes.clip.id)).toBe(true);
	});

	it('refuses symlinked sidecar reads outside media root and verifies realpath containment in isArchivePathInsideRoot', async () => {
		const { dir, dbHandle, mediaDir } = createTestEnv();
		const outsideDir = join(dir, 'outside-secret');
		mkdirSync(outsideDir, { recursive: true });
		const outsideSidecar = join(outsideDir, 'leaked.origin.json');
		writeFileSync(
			outsideSidecar,
			JSON.stringify(makeOriginSidecar({ licenseCode: 'CC-BY-NC-4.0' }))
		);

		const mediaFile = join(mediaDir, 'escaped_sidecar.mp4');
		writeFileSync(mediaFile, 'escaped-video');
		symlinkSync(outsideSidecar, `${mediaFile}.origin.json`);

		const escapedLink = join(mediaDir, 'symlink_to_outside.mp4');
		const outsideTarget = join(outsideDir, 'target.mp4');
		writeFileSync(outsideTarget, 'outside');
		symlinkSync(outsideTarget, escapedLink);

		expect(isArchivePathInsideRoot(escapedLink, mediaDir)).toBe(false);
		expect(isArchivePathInsideRoot(mediaFile, mediaDir)).toBe(true);

		const scan = await scanLinkedArchiveFolder(dbHandle, mediaDir, { allowedRoots: [mediaDir] });
		const escapedSrc = scan.sources.find((s) => s.filePath === mediaFile)!;
		expect(escapedSrc.licenseStatus).toBe('quarantined');
		// Must never read outside symlink via peekUnvalidatedLicenseCode
		expect(escapedSrc.originLicenseCode).toBeNull();
		expect(escapedSrc.errorMessage).toContain('origin_sidecar_outside_media_root');
	});
});

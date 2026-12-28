// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	CANONICAL_MASTERING_PROFILES,
	resolveCanonicalMasteringProfile,
	SPOKEN_EDU_PROFILE,
	validateEncodedAssemblyPlan
} from '@open-creator-studio/media-engine';
import {
	buildFfmetadataChapters,
	exportCaptionsToSrt,
	exportCaptionsToVtt,
	exportTimelineToOtio,
	extractCaptionCuesFromTimeline,
	importTimelineFromOtio,
	type PortableTimeline
} from '@open-creator-studio/media-timeline';
import { listAllStudioActions } from '$lib/server/agent-os/studio-actions';
import {
	computeProxyVbvPlan,
	normalizeOcmeDerivationsAndSegmentsForPublish,
	resolveOcmeGatewayUrl,
	resolveProjectAttributionLineage,
	uploadAndPublishToOcme
} from '$lib/server/creator-cubi-client';
import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';
import { openStudioDatabase, type StudioDatabaseHandle } from '$lib/server/db/connection';
import * as schema from '$lib/server/db/schema';
import {
	assembleEpisodeFromArchive,
	createSeries,
	deleteEpisode,
	deleteSeries,
	getEpisode,
	getSeries,
	listSeries,
	prepareSeriesBatchRenderPublish,
	resolveKokoroVoiceSlot,
	updateSeries
} from '$lib/server/series-service';
import { createIsolatedStudioStore, getStudioStore, type StudioStore } from '$lib/server/studio-store';
import {
	buildXfadeJoinGraph,
	computeScaledRenderTimeoutMs,
	MAX_MODULAR_CLIP_DURATION_SEC,
	MAX_RENDER_TIMEOUT_MS,
	planModularAssemblySegments,
	renderProjectTimeline,
	resolveMasteringPreset,
	validateTimelineClipDurationSeconds
} from '$lib/server/timeline-render';

const tempDirs: string[] = [];
const handles: StudioDatabaseHandle[] = [];
const stores: StudioStore[] = [];

function createTempDir(prefix = 'ocs-mod-series-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeOrigin(id: string, overrides: Record<string, unknown> = {}) {
	return {
		originSource: 'nasa-image-library',
		originAgencyOrAuthor: 'NASA Educational Archive',
		originTitle: `Orbital Mechanics Lecture Clip ${id}`,
		originUrl: `https://images.nasa.gov/details/${id}`,
		originYear: 1972,
		licenseCode: 'US-GOV-PD' as const,
		licenseUrl: 'https://www.usa.gov/government-works',
		archiveIdentifier: id,
		custodianRole: 'archivist_custodian' as const,
		...overrides
	};
}

afterEach(() => {
	while (stores.length > 0) {
		stores.pop()!.close();
	}
	while (handles.length > 0) {
		handles.pop()!.close();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe('Modular Learning Series Render, Loudness, Captions & VBV Proxy', () => {
	it('renders a cut followed by a crossfade from MP4 parts on one clock', () => {
		const dir = createTempDir();
		const input = join(dir, 'source.mp4');
		const output = join(dir, 'joined.mp4');
		const ffmpeg = (path: string, args: string[]) => {
			const run = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args,
				'-an', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', path],
				{ encoding: 'utf8', timeout: 10000 });
			expect(run.status, run.stderr).toBe(0);
		};
		ffmpeg(input, ['-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=60:d=2']);
		const graph = buildXfadeJoinGraph([
			{ path: input, durationSeconds: 2, transitionIn: 'cut' },
			{ path: input, durationSeconds: 2, transitionIn: 'cut' },
			{ path: input, durationSeconds: 2, transitionIn: 'xfade' }
		]);
		expect(graph?.effectiveDuration).toBe(5.55);
		if (!graph) throw new Error('Expected a mixed join graph');
		ffmpeg(output, ['-i', input, '-i', input, '-i', input, '-filter_complex_threads', '1',
			'-filter_complex', graph.filterComplex, '-map', graph.outLabel]);
		const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
			'-show_entries', 'stream=nb_frames,duration', '-of', 'json', output],
			{ encoding: 'utf8', timeout: 10000 });
		expect(probe.status, probe.stderr).toBe(0);
		const [stream] = JSON.parse(probe.stdout).streams;
		expect(Number(stream.nb_frames)).toBe(333);
		expect(Number(stream.duration)).toBeCloseTo(graph.effectiveDuration, 3);
	}, 35000);

	it('raises clip duration ceiling to 7200s (2h, supporting 3600s 1-hour DJ sets) and rejects invalid/out-of-bounds values', () => {
		expect(MAX_MODULAR_CLIP_DURATION_SEC).toBe(7200);
		expect(validateTimelineClipDurationSeconds(600, 'ep-10m')).toBe(600);
		expect(validateTimelineClipDurationSeconds(900, 'ep-15m')).toBe(900);
		expect(validateTimelineClipDurationSeconds(3600, 'dj-set-1h')).toBe(3600);
		expect(validateTimelineClipDurationSeconds(7200, 'dj-set-2h')).toBe(7200);

		expect(() => validateTimelineClipDurationSeconds(7200.1, 'too-long')).toThrow(
			/timeline_clip_duration_out_of_bounds/
		);
		expect(() => validateTimelineClipDurationSeconds(-5, 'negative')).toThrow(
			/timeline_clip_duration_out_of_bounds/
		);
		expect(() => validateTimelineClipDurationSeconds(0, 'zero')).toThrow(
			/timeline_clip_duration_out_of_bounds/
		);
		expect(() => validateTimelineClipDurationSeconds(Number.NaN, 'nan')).toThrow(
			/timeline_clip_duration_out_of_bounds/
		);
		expect(() => validateTimelineClipDurationSeconds(Number.POSITIVE_INFINITY, 'inf')).toThrow(
			/timeline_clip_duration_out_of_bounds/
		);
	});

	it('plans 3.000s-GOP modular assembly segments for >= 2 chapters and > 180s timelines with scaled timeouts', () => {
		expect(computeScaledRenderTimeoutMs(30)).toBe(240_000);
		expect(computeScaledRenderTimeoutMs(600)).toBe(900_000);
		expect(computeScaledRenderTimeoutMs(900)).toBe(1_350_000);
		expect(computeScaledRenderTimeoutMs(3600)).toBe(5_400_000);
		expect(computeScaledRenderTimeoutMs(12_000)).toBe(MAX_RENDER_TIMEOUT_MS);

		// Case 1: >= 2 chapters spanning 900s (15 minutes)
		const chapterPlan = planModularAssemblySegments({
			fps: 30,
			videoClips: [
				{
					id: 'c1',
					label: 'Hook & Context',
					sourcePath: '/tmp/a.mp4',
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 300,
					transitionIn: 'cut',
					caption: ''
				},
				{
					id: 'c2',
					label: 'Deep Dive',
					sourcePath: '/tmp/b.mp4',
					kind: 'video',
					startSeconds: 300,
					durationSeconds: 600,
					transitionIn: 'fade',
					caption: ''
				}
			],
			chapters: [
				{ title: 'Module 1: Hook', startMs: 0, endMs: 180_000, moduleType: 'hook', language: 'en' },
				{
					title: 'Module 2: Analysis',
					startMs: 180_000,
					endMs: 600_000,
					moduleType: 'deep_dive',
					language: 'en'
				},
				{ title: 'Module 3: Recap', startMs: 600_000, endMs: 900_000, moduleType: 'recap', language: 'en' }
			]
		});

		expect(chapterPlan.useModularAssembly).toBe(true);
		expect(chapterPlan.reason).toBe('chapters');
		expect(chapterPlan.gopSeconds).toBe(3);
		expect(chapterPlan.gopSizeFrames).toBe(90);
		expect(chapterPlan.totalFrames).toBe(27_000);
		expect(chapterPlan.segments).toHaveLength(3);
		expect(chapterPlan.segments[0].startFrame).toBe(0);
		expect(chapterPlan.segments[2].endFrame).toBe(27_000);

		const planCheck = validateEncodedAssemblyPlan({
			schema: 'aimvs-dj-mix-encoded-assembly/v1',
			parentRevision: { projectId: 'proj-edu', revision: 1, sha256: 'a'.repeat(64) },
			soundtrack: { filePath: '/tmp/master.wav', sha256: 'b'.repeat(64) },
			fps: chapterPlan.fps,
			frameCount: chapterPlan.totalFrames,
			title: '15m Episode',
			parts: chapterPlan.segments.map((s) => ({
				id: s.id,
				filePath: `/tmp/${s.id}.mp4`,
				sha256: 'c'.repeat(64),
				startFrame: s.startFrame,
				endFrame: s.endFrame
			}))
		});
		expect(planCheck.ok).toBe(true);

		// Case 2: single 600s clip without chapters (> 180s triggers modular GOP partitioning)
		const longSinglePlan = planModularAssemblySegments({
			fps: 30,
			videoClips: [
				{
					id: 'c-long',
					label: 'Full Lecture',
					sourcePath: '/tmp/lecture.mp4',
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 600,
					transitionIn: 'cut',
					caption: ''
				}
			]
		});
		expect(longSinglePlan.useModularAssembly).toBe(true);
		expect(longSinglePlan.reason).toBe('long_duration');
		expect(longSinglePlan.segments.length).toBeGreaterThanOrEqual(2);
		expect(longSinglePlan.segments[0].startFrame).toBe(0);
		expect(longSinglePlan.segments.at(-1)!.endFrame).toBe(18_000);

		// Case 3: 3600s 1-hour DJ set with pre-roll & post-roll xfade bumpers
		const oneHourDjSetPlan = planModularAssemblySegments({
			fps: 30,
			videoClips: [
				{
					id: 'preroll',
					label: 'Pre-Roll Bumper',
					sourcePath: '/tmp/preroll.mp4',
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 8,
					transitionIn: 'cut',
					caption: ''
				},
				{
					id: 'main-set',
					label: '1-Hour Live DJ Set',
					sourcePath: '/tmp/set-1h.mp4',
					kind: 'video',
					startSeconds: 8,
					durationSeconds: 3600,
					transitionIn: 'xfade',
					caption: ''
				},
				{
					id: 'postroll',
					label: 'Post-Roll Credits',
					sourcePath: '/tmp/postroll.mp4',
					kind: 'video',
					startSeconds: 3608,
					durationSeconds: 8,
					transitionIn: 'xfade',
					caption: ''
				}
			]
		});
		expect(oneHourDjSetPlan.useModularAssembly).toBe(true);
		// 8 + 3600 - 0.45 (pre-roll xfade) + 8 - 0.45 (post-roll xfade) = 3615.10s (exact A/V sync!)
		expect(oneHourDjSetPlan.totalDurationSeconds).toBe(3615.1);
		expect(oneHourDjSetPlan.totalFrames).toBe(108_453);
		expect(oneHourDjSetPlan.segments.length).toBeGreaterThanOrEqual(20);
		expect(oneHourDjSetPlan.segments[0].clipIndices).toEqual([0, 1]);
		expect(oneHourDjSetPlan.segments[1].clipIndices).toEqual([1]);
		expect(oneHourDjSetPlan.segments.at(-1)!.clipIndices).toEqual([1, 2]);
		expect(oneHourDjSetPlan.segments.at(-1)!.endFrame).toBe(108_453);

		// Case 4: xfade right at a 180s boundary is nudged so xfade stays inside a multi-clip segment
		const boundaryXfadePlan = planModularAssemblySegments({
			fps: 30,
			videoClips: [
				{
					id: 'part-a',
					label: 'Part A',
					sourcePath: '/tmp/a.mp4',
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 180,
					transitionIn: 'cut',
					caption: ''
				},
				{
					id: 'part-b',
					label: 'Part B',
					sourcePath: '/tmp/b.mp4',
					kind: 'video',
					startSeconds: 180,
					durationSeconds: 180,
					transitionIn: 'xfade',
					caption: ''
				}
			]
		});
		expect(boundaryXfadePlan.totalDurationSeconds).toBe(359.55);
		expect(boundaryXfadePlan.segments.some((s) => s.clipIndices.includes(0) && s.clipIndices.includes(1))).toBe(true);
	});

	it('defines spoken-edu (-16 LUFS, -1.5 dBTP, 7 LRA) canonical profile and timeline preset', () => {
		expect(SPOKEN_EDU_PROFILE.id).toBe('spoken-edu');
		expect(SPOKEN_EDU_PROFILE.targetLufs).toBe(-16);
		expect(SPOKEN_EDU_PROFILE.maxTruePeakDbtp).toBe(-1.5);
		expect(SPOKEN_EDU_PROFILE.targetLraLu).toBe(7);

		expect(CANONICAL_MASTERING_PROFILES.some((p) => p.id === 'spoken-edu')).toBe(true);
		expect(resolveCanonicalMasteringProfile('spoken-edu').id).toBe('spoken-edu');
		expect(resolveCanonicalMasteringProfile('educational').id).toBe('spoken-edu');
		expect(resolveCanonicalMasteringProfile(null, -16).id).toBe('spoken-edu');

		const preset = resolveMasteringPreset('spoken-edu');
		expect(preset.id).toBe('spoken-edu');
		expect(preset.targetI).toBe(-16);
		expect(preset.targetTp).toBe(-1.5);
		expect(preset.targetLra).toBe(7);
	});

	it('exports valid EN/ES WebVTT (.vtt), SubRip (.srt), and round-trips chapters[] in OTIO', () => {
		const cues = [
			{ startMs: 0, endMs: 4500, text: 'Welcome to orbital mechanics.', language: 'en', speaker: 'Narrator' },
			{ startMs: 0, endMs: 4500, text: 'Bienvenidos a mecánica orbital.', language: 'es', speaker: 'Narrador' },
			{ startMs: 5000, endMs: 12_250, text: 'Kepler laws govern every transfer orbit.', language: 'en' },
			{ startMs: 5000, endMs: 12_250, text: 'Las leyes de Kepler rigen cada órbita.', language: 'es' }
		];

		const vttEn = exportCaptionsToVtt(cues, { language: 'en', title: 'Orbital Intro' });
		expect(vttEn).toContain('WEBVTT');
		expect(vttEn).toContain('Language: en');
		expect(vttEn).toContain('00:00:00.000 --> 00:00:04.500');
		expect(vttEn).toContain('<v Narrator>Welcome to orbital mechanics.');
		expect(vttEn).not.toContain('Bienvenidos');

		const srtEs = exportCaptionsToSrt(cues, { language: 'es' });
		expect(srtEs).toContain('00:00:00,000 --> 00:00:04,500');
		expect(srtEs).toContain('[Narrador] Bienvenidos a mecánica orbital.');
		expect(srtEs).not.toContain('Kepler laws');

		const tl: PortableTimeline = {
			id: 'tl-edu-1',
			projectId: 'proj-edu-1',
			bpm: 120,
			fps: 30,
			width: 1280,
			height: 720,
			targetLufs: -16,
			videoClips: [
				{
					id: 'v1',
					label: 'Intro',
					sourcePath: '/tmp/v1.mp4',
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 300,
					transitionIn: 'cut',
					caption: 'Opening clip caption'
				}
			],
			audioClips: [],
			chapters: [
				{ title: 'Chapter 1: Foundations', startMs: 0, endMs: 300_000, moduleType: 'hook', language: 'en' },
				{ title: 'Capítulo 2: Aplicación', startMs: 300_000, endMs: 600_000, moduleType: 'case_study', language: 'es' }
			],
			lastMasterPath: null,
			updatedAt: '2026-12-14T00:00:00.000Z'
		};

		const otio = exportTimelineToOtio(tl, 'Edu Episode 1');
		const imported = importTimelineFromOtio(otio, { projectId: 'proj-edu-1' });
		expect(imported.chapters).toHaveLength(2);
		expect(imported.chapters![0].title).toBe('Chapter 1: Foundations');
		expect(imported.chapters![1].language).toBe('es');
		expect(extractCaptionCuesFromTimeline(tl)).toHaveLength(1);
		expect(buildFfmetadataChapters(tl.chapters!, 'Edu Episode 1')).toContain('[CHAPTER]');
	});

	it('computes VBV proxy plans with nominal and -maxrate peak <= 24 MiB across 600s, 900s, and 1800s', () => {
		const MAX_BYTES = 24 * 1024 * 1024;
		for (const durSec of [600, 900, 1800]) {
			const plan = computeProxyVbvPlan(durSec, MAX_BYTES);
			expect(plan.estimatedBytes).toBeLessThanOrEqual(MAX_BYTES);
			expect(plan.targetBudgetBytes).toBe(Math.floor(MAX_BYTES * (22 / 24)));
			const maxratePeakBytes = Math.ceil(
				((plan.maxrateKbps + plan.audioBitrateKbps) * 1000 * durSec * 1.02) / 8
			);
			expect(maxratePeakBytes).toBeLessThanOrEqual(MAX_BYTES);
			if (durSec <= 900) {
				expect(plan.audioBitrateKbps).toBeGreaterThanOrEqual(64);
				expect(plan.audioBitrateKbps).toBeLessThanOrEqual(96);
				expect(plan.videoBitrateKbps).toBeGreaterThanOrEqual(48);
			} else {
				expect(plan.audioBitrateKbps).toBeLessThanOrEqual(48);
			}
			expect(plan.maxrateKbps).toBeGreaterThanOrEqual(plan.videoBitrateKbps);
			expect(plan.bufsizeKbps).toBeGreaterThanOrEqual(plan.videoBitrateKbps * 2);
			expect(plan.timeoutMs).toBe(durSec * 1000);
		}
	});

	it('preserves exact sourceStartMs and sourceEndMs in resolveProjectAttributionLineage', () => {
		const dir = createTempDir('ocs-lineage-');
		const store = createIsolatedStudioStore(join(dir, 'studio.db'));
		stores.push(store);

		const project = store.createProject({ title: 'Lineage Test' });
		const videoPath = join(dir, 'archive-clip.mp4');
		const audioPath = join(dir, 'archive-audio.m4a');
		writeFileSync(videoPath, 'video-bytes');
		writeFileSync(audioPath, 'audio-bytes');

		store.saveLocalAsset({
			id: 'asset-v1',
			projectId: project.id,
			sceneId: null,
			engine: 'ocme-import',
			kind: 'video',
			prompt: 'Apollo Clip',
			outputPath: videoPath,
			sha256: '1'.repeat(64),
			durationSeconds: 300,
			elapsedSeconds: 0,
			hearted: false,
			meta: {},
			createdAt: new Date().toISOString()
		});
		store.saveLocalAsset({
			id: 'asset-a1',
			projectId: project.id,
			sceneId: null,
			engine: 'ocme-import',
			kind: 'audio',
			prompt: 'Narration Stem',
			outputPath: audioPath,
			sha256: '2'.repeat(64),
			durationSeconds: 300,
			elapsedSeconds: 0,
			hearted: false,
			meta: {},
			createdAt: new Date().toISOString()
		});

		store.saveAttributionGrant({
			id: 'grant-v1',
			projectId: project.id,
			assetId: 'asset-v1',
			contentDid: 'did:webvh:ocmeregistry.com:content:vid-src',
			sourceSiteOrigin: 'https://cubi.example.org',
			sourceSiteTitle: 'Science Archive',
			creatorName: 'Archive Custodian',
			creatorEmail: 'archivist@example.org',
			creatorDid: null,
			licenseRuleId: 'lr-1',
			policyVersion: 'v1',
			consentReceiptSha256: '3'.repeat(64),
			revShareMode: 'pro_rata_audible',
			minAudioPoolBps: 0,
			minVisualPoolBps: 1000,
			allowDjSetDerivative: false,
			allowMusicVideoSync: true,
			allowOcmeBroadcast: true,
			allowAiTraining: false,
			attributionText: null,
			upstreamSplits: [],
			importedSha256: '1'.repeat(64),
			createdAt: new Date().toISOString()
		});
		store.saveAttributionGrant({
			id: 'grant-a1',
			projectId: project.id,
			assetId: 'asset-a1',
			contentDid: 'did:webvh:ocmeregistry.com:content:aud-src',
			sourceSiteOrigin: 'https://cubi.example.org',
			sourceSiteTitle: 'Science Archive',
			creatorName: 'Audio Custodian',
			creatorEmail: 'audio@example.org',
			creatorDid: null,
			licenseRuleId: 'lr-2',
			policyVersion: 'v1',
			consentReceiptSha256: '4'.repeat(64),
			revShareMode: 'pro_rata_audible',
			minAudioPoolBps: 1000,
			minVisualPoolBps: 0,
			allowDjSetDerivative: true,
			allowMusicVideoSync: false,
			allowOcmeBroadcast: true,
			allowAiTraining: false,
			attributionText: null,
			upstreamSplits: [],
			importedSha256: '2'.repeat(64),
			createdAt: new Date().toISOString()
		});

		const tl = store.getTimeline(project.id);
		store.saveTimeline({
			...tl,
			videoClips: [
				{
					id: 'vc1',
					label: 'Segment 1',
					sourcePath: videoPath,
					kind: 'video',
					startSeconds: 10,
					durationSeconds: 45,
					trimStartSeconds: 120,
					transitionIn: 'cut',
					caption: ''
				}
			],
			audioClips: [
				{
					id: 'ac1',
					bus: 'voice',
					label: 'Voice 1',
					sourcePath: audioPath,
					startSeconds: 5,
					durationSeconds: 30,
					trimStartSeconds: 60,
					gainDb: 0,
					muted: false
				}
			]
		});

		const lineage = resolveProjectAttributionLineage(project.id, store);
		expect(lineage.attributionSegments).toHaveLength(2);
		expect(lineage.attributionSegments[0]).toMatchObject({
			sourceContentDid: 'did:webvh:ocmeregistry.com:content:vid-src',
			derivedStartMs: 10_000,
			derivedEndMs: 55_000,
			sourceStartMs: 120_000,
			sourceEndMs: 165_000
		});
		expect(lineage.attributionSegments[1]).toMatchObject({
			sourceContentDid: 'did:webvh:ocmeregistry.com:content:aud-src',
			derivedStartMs: 5_000,
			derivedEndMs: 35_000,
			sourceStartMs: 60_000,
			sourceEndMs: 90_000
		});

		expect(lineage.derivations[0].metadata).toMatchObject({
			sourceStartMs: 120_000,
			sourceEndMs: 165_000
		});

		const normalized = normalizeOcmeDerivationsAndSegmentsForPublish(
			lineage.derivations,
			lineage.attributionSegments
		);
		expect(normalized.attributionSegments[0].sourceStartMs).toBe(120_000);
		expect(normalized.attributionSegments[0].sourceEndMs).toBe(165_000);
	});

	it('manages series CRUD, rejects quarantined/unverified archive sources, and assembles EN/ES modular episodes', async () => {
		const dir = createTempDir('ocs-series-');
		const dbHandle = openStudioDatabase(join(dir, 'series.db'));
		handles.push(dbHandle);

		const now = new Date().toISOString();
		const mediaDir = join(dir, 'media');
		mkdirSync(mediaDir, { recursive: true });
		const approvedVideo = join(mediaDir, 'apollo.mp4');
		const quarantinedVideo = join(mediaDir, 'nc.mp4');
		const unverifiedVideo = join(mediaDir, 'raw.mp4');
		writeFileSync(approvedVideo, 'approved');
		writeFileSync(quarantinedVideo, 'quarantined');
		writeFileSync(unverifiedVideo, 'unverified');

		const approvedOrigin = makeOrigin('apollo-17-eva');
		dbHandle.db
			.insert(schema.archiveSources)
			.values([
				{
					id: 'arch_approved_1',
					filePath: approvedVideo,
					fileSha256: createHash('sha256').update('approved').digest('hex'),
					title: 'Apollo 17 EVA',
					language: 'en',
					durationMs: 600_000,
					originLicenseCode: 'US-GOV-PD',
					originAttributionJson: JSON.stringify(approvedOrigin),
					licenseStatus: 'approved',
					provenanceTier: 'archivist_custodian',
					status: 'analyzed',
					createdAt: now,
					updatedAt: now
				},
				{
					id: 'arch_quarantined_1',
					filePath: quarantinedVideo,
					fileSha256: 'b'.repeat(64),
					title: 'NonCommercial Film',
					language: 'en',
					durationMs: 300_000,
					originLicenseCode: 'CC-BY-NC-4.0',
					originAttributionJson: null,
					licenseStatus: 'quarantined',
					provenanceTier: 'quarantined',
					status: 'quarantined',
					createdAt: now,
					updatedAt: now
				},
				{
					id: 'arch_unverified_1',
					filePath: unverifiedVideo,
					fileSha256: 'c'.repeat(64),
					title: 'No Sidecar Film',
					language: 'es',
					durationMs: 300_000,
					originLicenseCode: null,
					originAttributionJson: null,
					licenseStatus: 'unverified',
					provenanceTier: 'unverified',
					status: 'pending',
					createdAt: now,
					updatedAt: now
				}
			])
			.run();

		dbHandle.db
			.insert(schema.archiveSegments)
			.values([
				{
					id: 'seg_ok_1',
					sourceId: 'arch_approved_1',
					segmentIndex: 0,
					startMs: 12_000,
					endMs: 192_000,
					text: 'Astronauts examine lunar basalt samples.',
					language: 'en',
					visualSummary: 'Lunar rover & horizon',
					createdAt: now
				},
				{
					id: 'seg_quar_1',
					sourceId: 'arch_quarantined_1',
					segmentIndex: 0,
					startMs: 0,
					endMs: 60_000,
					text: 'Restricted clip',
					language: 'en',
					visualSummary: '',
					createdAt: now
				},
				{
					id: 'seg_unver_1',
					sourceId: 'arch_unverified_1',
					segmentIndex: 0,
					startMs: 0,
					endMs: 60_000,
					text: 'Unverified clip',
					language: 'es',
					visualSummary: '',
					createdAt: now
				}
			])
			.run();

		// Series CRUD
		const created = createSeries(dbHandle, {
			title: 'Spaceflight Physics',
			language: 'en',
			targetDurationSec: 900,
			topicTags: ['physics', 'apollo'],
			cubiCollectionId: 'spaceflight-physics'
		});
		expect(created.slug).toBe('spaceflight-physics');
		expect(listSeries(dbHandle)).toHaveLength(1);
		const updated = updateSeries(dbHandle, created.id, { difficultyLevel: 'intermediate' });
		expect(updated.difficultyLevel).toBe('intermediate');

		// PR #53 hard rejection of quarantined & unverified archive sources
		expect(() =>
			assembleEpisodeFromArchive(dbHandle, {
				seriesId: created.id,
				title: 'Should Fail Quarantined',
				targetDurationSec: 600,
				modules: [
					{
						moduleType: 'hook',
						title: 'Blocked Hook',
						clips: [{ archiveSegmentId: 'seg_quar_1' }]
					}
				]
			})
		).toThrow(/archive_license_quarantined/);

		expect(() =>
			assembleEpisodeFromArchive(dbHandle, {
				seriesId: created.id,
				title: 'Should Fail Unverified',
				targetDurationSec: 600,
				modules: [
					{
						moduleType: 'hook',
						title: 'Unverified Hook',
						clips: [{ archiveSegmentId: 'seg_unver_1' }]
					}
				]
			})
		).toThrow(/archive_license_not_approved/);

		// Valid EN 15m (900s) episode assembly
		const assembledEn = assembleEpisodeFromArchive(dbHandle, {
			seriesId: created.id,
			title: 'Ep 1: Geology of Taurus-Littrow',
			language: 'en',
			targetDurationSec: 900,
			modules: [
				{
					moduleType: 'hook',
					title: 'Introduction',
					startMs: 0,
					endMs: 180_000,
					scriptText: 'How lunar samples reveal planetary history.',
					voiceId: 'am_michael',
					clips: [{ archiveSegmentId: 'seg_ok_1', sourceStartMs: 12_000, sourceEndMs: 192_000 }]
				},
				{
					moduleType: 'deep_dive',
					title: 'Basalt Core Analysis',
					startMs: 180_000,
					endMs: 900_000,
					scriptText: 'Let us inspect the crystalline structure.',
					clips: [{ archiveSourceId: 'arch_approved_1', sourceStartMs: 200_000, sourceEndMs: 550_000 }]
				}
			]
		});

		expect(assembledEn.episode.targetDurationSec).toBe(900);
		expect(assembledEn.chapters).toHaveLength(2);
		expect(assembledEn.voiceSlots).toEqual([
			{ position: 1, moduleType: 'hook', language: 'en', voiceId: 'am_michael' },
			{ position: 2, moduleType: 'deep_dive', language: 'en', voiceId: 'af_heart' }
		]);
		expect(assembledEn.clipUsages).toHaveLength(2);
		expect(assembledEn.clipUsages[0].sourceStartMs).toBe(12_000);
		expect(assembledEn.clipUsages[0].sourceEndMs).toBe(192_000);
		expect(assembledEn.clipUsages[0].originAttribution?.licenseCode).toBe('US-GOV-PD');
		expect(assembledEn.timeline.targetLufs).toBe(-16);
		expect(assembledEn.timeline.chapters).toHaveLength(2);

		// Valid ES 10m (600s) episode assembly with Spanish Kokoro voice slot
		const assembledEs = assembleEpisodeFromArchive(dbHandle, {
			seriesId: created.id,
			title: 'Ep 2: Geología Lunar (ES)',
			language: 'es',
			targetDurationSec: 600,
			prerequisiteEpisodeId: assembledEn.episode.id,
			modules: [
				{
					moduleType: 'hook',
					title: 'Introducción',
					durationSec: 200,
					scriptText: 'Bienvenidos al análisis geológico lunar.',
					clips: [{ archiveSegmentId: 'seg_ok_1' }]
				},
				{
					moduleType: 'recap',
					title: 'Resumen',
					voiceId: 'em_alex',
					scriptText: 'Estas rocas conservan cuatro mil millones de años.'
				}
			]
		});
		expect(assembledEs.voiceSlots[0].voiceId).toBe('ef_dora');
		expect(assembledEs.voiceSlots[1].voiceId).toBe('em_alex');
		expect(resolveKokoroVoiceSlot('es', 'em_santa')).toBe('em_santa');

		// Batch render/publish preparation
		const batchPrep = await prepareSeriesBatchRenderPublish(dbHandle, {
			seriesId: created.id,
			executeRender: false,
			executePublish: false
		});
		expect(batchPrep.ok).toBe(true);
		expect(batchPrep.totalEpisodes).toBe(2);
		expect(batchPrep.episodes[0].masteringPreset).toBe('spoken-edu');
		expect(batchPrep.episodes[0].ingredients).toHaveLength(2);
		expect(batchPrep.episodes[0].ingredients[0].sourceStartMs).toBe(12_000);
		expect(batchPrep.episodes[0].vttContent).toContain('WEBVTT');
		expect(batchPrep.episodes[1].srtContent).toContain('Bienvenidos');

		// Studio actions registration check
		const actionNames = listAllStudioActions().map((a) => a.name);
		expect(actionNames).toContain('studio_series_create');
		expect(actionNames).toContain('studio_episode_assemble_from_archive');
		expect(actionNames).toContain('studio_series_batch_render_publish');

		// Readback & cleanup
		expect(getSeries(dbHandle, created.id)?.episodes).toHaveLength(2);
		expect(getEpisode(dbHandle, assembledEn.episode.id)?.modules).toHaveLength(2);
		expect(deleteEpisode(dbHandle, assembledEs.episode.id)).toBe(true);
		expect(deleteSeries(dbHandle, created.id)).toBe(true);
		expect(existsSync(approvedVideo)).toBe(true);
	});

	it('rejects sourceEndMs > durationMs across assembleEpisodeFromArchive, resolveProjectAttributionLineage, and normalizeOcmeDerivationsAndSegmentsForPublish', () => {
		const dir = createTempDir('ocs-bounds-');
		const store = createIsolatedStudioStore(join(dir, 'studio.db'));
		stores.push(store);

		const now = new Date().toISOString();
		const clipPath = join(dir, 'bounded.mp4');
		writeFileSync(clipPath, 'bounded');
		store.drizzleDb
			.insert(schema.archiveSources)
			.values({
				id: 'arch_bounded_1',
				filePath: clipPath,
				fileSha256: createHash('sha256').update('bounded').digest('hex'),
				title: 'Bounded Clip',
				language: 'en',
				durationMs: 30_000,
				originLicenseCode: 'US-GOV-PD',
				originAttributionJson: JSON.stringify(makeOrigin('bounded-1')),
				licenseStatus: 'approved',
				provenanceTier: 'archivist_custodian',
				status: 'analyzed',
				createdAt: now,
				updatedAt: now
			})
			.run();
		const s = createSeries(store, { title: 'Bounds Series', targetDurationSec: 600 });
		expect(() =>
			assembleEpisodeFromArchive(store, {
				seriesId: s.id,
				title: 'Exceeds Source Duration',
				targetDurationSec: 600,
				modules: [
					{
						moduleType: 'hook',
						title: 'Overrun',
						clips: [{ archiveSourceId: 'arch_bounded_1', sourceStartMs: 5000, sourceEndMs: 45_000 }]
					}
				]
			})
		).toThrow(/archive_clip_source_end_exceeds_duration/);

		// resolveProjectAttributionLineage rejects sourceEndMs > asset.durationSeconds * 1000
		const proj = store.createProject({ title: 'Bounded Lineage' });
		store.saveLocalAsset({
			id: 'asset-bound-1',
			projectId: proj.id,
			sceneId: null,
			engine: 'ocme-import',
			kind: 'video',
			prompt: 'Short clip',
			outputPath: clipPath,
			sha256: '5'.repeat(64),
			durationSeconds: 30,
			elapsedSeconds: 0,
			hearted: false,
			meta: {},
			createdAt: now
		});
		store.saveAttributionGrant({
			id: 'grant-bound-1',
			projectId: proj.id,
			assetId: 'asset-bound-1',
			contentDid: 'did:webvh:ocmeregistry.com:content:bound-1',
			sourceSiteOrigin: 'https://cubi.example.org',
			sourceSiteTitle: 'Archive',
			creatorName: 'Archivist',
			creatorEmail: 'arch@example.org',
			creatorDid: null,
			licenseRuleId: 'lr-b',
			policyVersion: 'v1',
			consentReceiptSha256: '6'.repeat(64),
			revShareMode: 'pro_rata_audible',
			minAudioPoolBps: 0,
			minVisualPoolBps: 1000,
			allowDjSetDerivative: false,
			allowMusicVideoSync: true,
			allowOcmeBroadcast: true,
			allowAiTraining: false,
			attributionText: null,
			upstreamSplits: [],
			importedSha256: '5'.repeat(64),
			createdAt: now
		});
		const tl = store.getTimeline(proj.id);
		store.saveTimeline({
			...tl,
			videoClips: [
				{
					id: 'vc-over',
					label: 'Overrun',
					sourcePath: clipPath,
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 40,
					trimStartSeconds: 5,
					transitionIn: 'cut',
					caption: ''
				}
			]
		});
		expect(() => resolveProjectAttributionLineage(proj.id, store)).toThrow(
			/exceeds source durationMs/
		);

		// normalizeOcmeDerivationsAndSegmentsForPublish rejects sourceEndMs > sourceDurationMs
		expect(() =>
			normalizeOcmeDerivationsAndSegmentsForPublish(undefined, [
				{
					sourceContentDid: 'did:webvh:ocmeregistry.com:content:bound-1',
					derivedStartMs: 0,
					derivedEndMs: 40_000,
					sourceStartMs: 5000,
					sourceEndMs: 45_000,
					sourceDurationMs: 30_000
				}
			])
		).toThrow(/exceeds source durationMs/);
	});

	it('deduplicates c2pa.ingredient assertions across assembleEpisodeFromArchive + renderProjectTimeline, keeps .c2pa.json and DB manifest hash aligned, and blocks bad ingredients/tampered sources', async () => {
		const store = getStudioStore();
		const mediaRoot = process.env.OPEN_CREATOR_MEDIA_ROOT!;
		mkdirSync(mediaRoot, { recursive: true });
		const srcVideo = join(mediaRoot, `edu-sample-${Date.now()}.mp4`);

		const gen = spawnSync(
			'ffmpeg',
			[
				'-y',
				'-f',
				'lavfi',
				'-i',
				'color=c=0x102030:s=320x240:r=24:d=2',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:duration=2:sample_rate=44100',
				'-c:v',
				'libx264',
				'-pix_fmt',
				'yuv420p',
				'-c:a',
				'aac',
				srcVideo
			],
			{ stdio: 'ignore' }
		);
		expect(gen.status).toBe(0);
		expect(existsSync(srcVideo)).toBe(true);

		const realSha = createHash('sha256').update(readFileSync(srcVideo)).digest('hex');
		const origin = makeOrigin('apollo-dedupe-1');
		writeFileSync(`${srcVideo}.origin.json`, JSON.stringify(origin));

		const now = new Date().toISOString();
		store.drizzleDb
			.insert(schema.archiveSources)
			.values({
				id: 'arch_dedupe_1',
				filePath: srcVideo,
				fileSha256: realSha,
				title: 'Apollo Sample',
				language: 'en',
				durationMs: 2000,
				originLicenseCode: 'US-GOV-PD',
				originAttributionJson: JSON.stringify(origin),
				licenseStatus: 'approved',
				provenanceTier: 'archivist_custodian',
				status: 'analyzed',
				createdAt: now,
				updatedAt: now
			})
			.run();

		const series = createSeries(store, {
			title: 'Dedupe Series',
			targetDurationSec: 600,
			cubiCollectionId: 'dedupe-series'
		});
		const episodeInput: Parameters<typeof assembleEpisodeFromArchive>[1] = {
			seriesId: series.id,
			title: 'Dedupe Ep 1',
			targetDurationSec: 600,
			modules: [
				{
					moduleType: 'hook',
					title: 'Module 1',
					startMs: 0,
					endMs: 2000,
					scriptText: 'Orbital test narration.',
					clips: [{ archiveSourceId: 'arch_dedupe_1', sourceStartMs: 0, sourceEndMs: 2000 }]
				}
			]
		};
		const assembled = assembleEpisodeFromArchive(store, episodeInput);
		for (const keepClipAudio of [false, true]) {
			store.saveTimeline({ ...store.getTimeline(assembled.project.id), keepClipAudio });
			const reassembled = assembleEpisodeFromArchive(store, { ...episodeInput, episodeId: assembled.episode.id });
			expect(reassembled.timeline.keepClipAudio).toBe(keepClipAudio);
			expect(store.getTimeline(assembled.project.id).keepClipAudio).toBe(keepClipAudio);
		}
		// Render directly with duplicate options.ingredients matching timeline.videoClips
		const rendered = await renderProjectTimeline(assembled.project.id, {
			masteringPreset: 'spoken-edu',
			ingredients: [{ ...origin, sourceStartMs: 0, sourceEndMs: 2000, provenanceTier: 'archivist_custodian' }]
		});
		expect(rendered.receipt.c2paClaimPath).toBeTruthy();
		expect(rendered.receipt.c2paClaimSha256).toMatch(/^[a-f0-9]{64}$/);
		const c2paDisk = JSON.parse(readFileSync(rendered.receipt.c2paClaimPath!, 'utf8')) as {
			claimSha256: string;
			claimCborHex: string;
		};
		expect(c2paDisk.claimSha256).toBe(rendered.receipt.c2paClaimSha256);

		// Verify claimCborHex contains only ONE c2pa.ingredient assertion (never duplicated)
		const c2paBytes = Buffer.from(c2paDisk.claimCborHex, 'hex');
		expect(c2paBytes.includes(Buffer.from('c2pa.ingredient'))).toBe(true);
		expect(c2paBytes.includes(Buffer.from('c2pa.ingredient__1'))).toBe(false);

		// uploadAndPublishToOcme rejects bad/NC/SSRF ingredients before upload
		const uncalledFetch = vi.fn();
		await expect(
			uploadAndPublishToOcme({
				siteUrl: DEFAULT_CUBI_SITE_URL,
				localFilePath: rendered.receipt.outputPath,
				title: 'Bad Ingredients',
				allocations: [{ creatorEmail: 'edu@example.com', percentage: 100, role: 'primary' }],
				ingredients: [{ ...origin, licenseCode: 'CC-BY-NC-4.0' }],
				attachRenditions: false,
				token: 'test-jwt',
				fetchImpl: uncalledFetch as unknown as typeof fetch,
				pollDelayMs: 0
			})
		).rejects.toThrow(/invalid_ingredient_0/);
		await expect(
			uploadAndPublishToOcme({
				siteUrl: DEFAULT_CUBI_SITE_URL,
				localFilePath: rendered.receipt.outputPath,
				title: 'SSRF Ingredient',
				allocations: [{ creatorEmail: 'edu@example.com', percentage: 100, role: 'primary' }],
				ingredients: [{ ...origin, originUrl: 'http://127.0.0.1/secret' }],
				attachRenditions: false,
				token: 'test-jwt',
				fetchImpl: uncalledFetch as unknown as typeof fetch,
				pollDelayMs: 0
			})
		).rejects.toThrow(/invalid_ingredient_0/);
		expect(uncalledFetch).not.toHaveBeenCalled();

		// uploadAndPublishToOcme without explicit c2paManifestSha256 reads exact .c2pa.json / receipt hash so DB matches .c2pa.json
		const gatewayUrl = resolveOcmeGatewayUrl(DEFAULT_CUBI_SITE_URL);
		const pubFetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (url === `${gatewayUrl}/api/upload/check-duplicate`) {
				return new Response(
					JSON.stringify({
						success: true,
						data: { existingContentDid: 'did:webvh:ocmeregistry.com:content:edu-dedupe-1' }
					}),
					{ status: 200 }
				);
			}
			if (url.startsWith(`${DEFAULT_CUBI_SITE_URL}/api/mcp`)) {
				return new Response(
					JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"ok":true}' }] } }),
					{ status: 200 }
				);
			}
			if (url === `${DEFAULT_CUBI_SITE_URL}/api/content/sync`) {
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		const pubRes = await uploadAndPublishToOcme({
			siteUrl: DEFAULT_CUBI_SITE_URL,
			projectId: assembled.project.id,
			renderReceiptId: rendered.receipt.id,
			localFilePath: rendered.receipt.outputPath,
			title: 'Dedupe Ep 1',
			allocations: [{ creatorEmail: 'edu@example.com', percentage: 100, role: 'primary' }],
			originAttribution: origin,
			ingredients: [{ ...origin, sourceStartMs: 0, sourceEndMs: 2000 }],
			attachRenditions: false,
			store,
			token: 'test-jwt',
			fetchImpl: pubFetch as unknown as typeof fetch,
			pollDelayMs: 0
		});
		expect(pubRes.ok).toBe(true);
		expect(pubRes.provenanceManifestSha256).toBe(c2paDisk.claimSha256);
		const releases = store.listPublishedReleases(assembled.project.id);
		expect(releases[0]?.provenanceManifestSha256).toBe(c2paDisk.claimSha256);

		// prepareSeriesBatchRenderPublish catches tampered .origin.json on disk before publishing
		writeFileSync(
			`${srcVideo}.origin.json`,
			JSON.stringify({ ...origin, licenseCode: 'CC-BY-NC-4.0' })
		);
		const tamperedBatch = await prepareSeriesBatchRenderPublish(store, {
			seriesId: series.id,
			executeRender: false,
			executePublish: false
		});
		expect(tamperedBatch.ok).toBe(false);
		expect(tamperedBatch.episodes[0]?.status).toBe('failed');
		expect(tamperedBatch.episodes[0]?.error).toContain('archive_origin_sidecar_invalid');
	});
});

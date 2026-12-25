// SPDX-License-Identifier: MIT
// Unit tests for Phase 5: @open-creator-studio/plugin-sdk, 7 Open Registries,
// Canonical Mastering Profiles, Custom Skins, OTIO Interchange, and Undo/Redo History.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	CANONICAL_MASTERING_PROFILES,
	resolveCanonicalMasteringProfile
} from '@open-creator-studio/media-engine/loudness';
import {
	exportTimelineToOtio,
	importTimelineFromOtio,
	type PortableTimeline
} from '@open-creator-studio/media-timeline/otio';
import { UndoRedoManager } from '@open-creator-studio/media-timeline/history';
import {
	discoverPluginManifests,
	validatePluginManifest
} from '@open-creator-studio/plugin-sdk';
import {
	discoverCustomSkins,
	getStudioExtensionSummary,
	studioRegistries
} from '$lib/server/plugins/registry';
import { buildClipFxChain, resolveMasteringPreset } from '$lib/server/timeline-render';
import { MASTERING_PROFILES } from '$lib/studio/types';

describe('Phase 5: Plugin SDK, Registries & Canonical Mastering Profiles', () => {
	it('validates plugin manifests with Zod and discovers plugins from <mediaRoot>/plugins', () => {
		const valid = validatePluginManifest({
			id: 'acme.custom-engine',
			name: 'Acme Custom Engine',
			version: '1.2.0',
			capabilities: ['media:read', 'engine:register']
		});
		expect(valid.ok).toBe(true);

		const invalid = validatePluginManifest({
			id: 'INVALID ID WITH SPACES',
			name: 'x',
			version: 'not-semver'
		});
		expect(invalid.ok).toBe(false);

		const dir = mkdtempSync(join(tmpdir(), 'ocs-p5-plugins-'));
		try {
			const pluginDir = join(dir, 'plugins', 'hello-engine');
			mkdirSync(pluginDir, { recursive: true });
			writeFileSync(
				join(pluginDir, 'plugin.json'),
				JSON.stringify({
					id: 'community.hello-engine',
					name: 'Hello Engine',
					version: '1.0.0',
					capabilities: ['engine:register']
				})
			);

			const report = discoverPluginManifests(join(dir, 'plugins'));
			expect(report.errors).toEqual([]);
			expect(report.plugins).toHaveLength(1);
			expect(report.plugins[0].manifest.id).toBe('community.hello-engine');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('discovers custom drop-in JSON skins and seeds all 7 extension registries', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-p5-skins-'));
		try {
			const skinsDir = join(dir, 'skins');
			mkdirSync(skinsDir, { recursive: true });
			writeFileSync(
				join(skinsDir, 'cyber-slate.json'),
				JSON.stringify({
					id: 'cyber-slate',
					name: 'Cyber Slate',
					accentHex: '#10b981',
					surfacePreview: ['#06110e', '#0f201b', '#10b981'],
					cssVars: { '--accent-primary': '#10b981' }
				})
			);

			const found = discoverCustomSkins(dir);
			expect(found.errors).toEqual([]);
			expect(found.skins).toHaveLength(1);
			expect(found.skins[0].id).toBe('cyber-slate');

			const summary = getStudioExtensionSummary(dir);
			expect(summary.registries.engines.length).toBeGreaterThanOrEqual(5);
			expect(summary.registries.shaders.length).toBeGreaterThanOrEqual(6);
			expect(summary.registries.videoFx.length).toBeGreaterThanOrEqual(5);
			expect(summary.registries.masteringProfiles.length).toBe(5);
			expect(summary.registries.exportTargets.length).toBeGreaterThanOrEqual(4);
			expect(summary.registries.skins.some((s) => s.id === 'cyber-slate')).toBe(true);
			expect(summary.registries.stations.length).toBe(5);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('consolidates mastering profiles across media-engine, UI types, and timeline-render', () => {
		expect(MASTERING_PROFILES).toBe(CANONICAL_MASTERING_PROFILES);
		expect(resolveCanonicalMasteringProfile('social-x').id).toBe('web-release');
		expect(resolveCanonicalMasteringProfile('social-x-punch').id).toBe('social-punch');
		expect(resolveMasteringPreset('club-dj').targetI).toBe(-9);
		expect(resolveMasteringPreset('broadcast-tv').targetTp).toBe(-2);
	});

	it('allows registering custom runtime Video FX plugins used by buildClipFxChain', () => {
		studioRegistries.videoFx.register({
			id: 'test-sepia-fx',
			label: 'Sepia Test FX',
			description: 'Custom test filter',
			source: 'plugin',
			buildFilters: () => ['colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131']
		});
		try {
			const chain = buildClipFxChain(
				{
					id: 'c1',
					label: 'Clip 1',
					sourcePath: '/tmp/a.mp4',
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 4,
					fx: 'test-sepia-fx',
					transitionIn: 'cut',
					caption: ''
				},
				1280,
				720,
				4,
				124
			);
			expect(chain.some((f) => f.includes('colorchannelmixer'))).toBe(true);
		} finally {
			studioRegistries.videoFx.unregister('test-sepia-fx');
		}
	});
});

describe('Phase 5: OpenTimelineIO Interchange & Undo/Redo History', () => {
	it('round-trips a multitrack StudioTimeline through OTIO Timeline.1 JSON preserving gaps & metadata', () => {
		const original: PortableTimeline = {
			id: 'tl-otio-1',
			projectId: 'proj-otio',
			bpm: 128,
			fps: 30,
			width: 1920,
			height: 1080,
			targetLufs: -12,
			shaderPreset: 'lunar-v5',
			videoClips: [
				{
					id: 'v1',
					label: 'Intro Shot',
					sourcePath: '/media/intro.mp4',
					kind: 'video',
					startSeconds: 0,
					durationSeconds: 4,
					trimStartSeconds: 1,
					speed: 1,
					fx: 'neon-grade',
					transitionIn: 'cut',
					caption: 'OPENING',
					captionStyle: 'impact'
				},
				{
					id: 'v2',
					label: 'Drop Shot',
					sourcePath: '/media/drop.mp4',
					kind: 'video',
					startSeconds: 6,
					durationSeconds: 5,
					trimStartSeconds: 0,
					fx: 'beat-zoom',
					transitionIn: 'fade',
					caption: ''
				}
			],
			audioClips: [
				{
					id: 'a1',
					bus: 'music',
					label: 'Main Mix',
					sourcePath: '/media/mix.wav',
					startSeconds: 0,
					durationSeconds: 11,
					gainDb: -1.5,
					fadeInSeconds: 0.5,
					fadeOutSeconds: 1,
					muted: false
				},
				{
					id: 'a2',
					bus: 'voice',
					label: 'DJ Drop',
					sourcePath: '/media/drop-vox.wav',
					startSeconds: 2,
					durationSeconds: 2.5,
					gainDb: 1.0,
					muted: false
				}
			],
			lastMasterPath: null,
			updatedAt: new Date().toISOString()
		};

		const otio = exportTimelineToOtio(original, 'Sunset Set');
		expect(otio.OTIO_SCHEMA).toBe('Timeline.1');
		expect(otio.tracks.children[0].children.some((c) => c.OTIO_SCHEMA === 'Gap.1')).toBe(true);

		const restored = importTimelineFromOtio(otio, { projectId: 'proj-otio' });
		expect(restored.bpm).toBe(128);
		expect(restored.width).toBe(1920);
		expect(restored.shaderPreset).toBe('lunar-v5');
		expect(restored.videoClips).toHaveLength(2);
		expect(restored.videoClips[1].startSeconds).toBe(6);
		expect(restored.videoClips[0].fx).toBe('neon-grade');
		expect(restored.audioClips).toHaveLength(2);
		expect(restored.audioClips.find((c) => c.bus === 'voice')?.label).toBe('DJ Drop');
	});

	it.each(['V2', 'Text', 'Overlay'])('preserves video alongside pathless cues on %s', (name) => {
		const otio = exportTimelineToOtio({
			id: 'mix', projectId: 'studio', bpm: 110, fps: 30, width: 1280, height: 720,
			targetLufs: -14, lastMasterPath: null, updatedAt: new Date().toISOString(),
			videoClips: [{
				id: 'footage', label: 'Real footage', kind: 'video',
				sourcePath: '/media/second.mp4', startSeconds: 0, durationSeconds: 2,
				trimStartSeconds: 1, transitionIn: 'cut', caption: ''
			}],
			audioClips: []
		}, 'Mixed track');
		const video = otio.tracks.children[0];
		video.name = name;
		const first = video.children[0];
		if (first.OTIO_SCHEMA !== 'Clip.2') throw new Error('missing video fixture');
		video.children.push({
			...first, name: 'Closing credits', metadata: {},
			media_reference: { ...first.media_reference, target_url: '' }
		});

		const result = importTimelineFromOtio(otio, { projectId: 'studio' });
		expect(result.videoClips).toMatchObject([{
			id: 'footage', sourcePath: '/media/second.mp4', trimStartSeconds: 1
		}]);
		expect(result.captionCues).toEqual([{ text: 'Closing credits', startMs: 2000, endMs: 4000 }]);
	});

	it('manages bounded undo/redo command stacks cleanly', () => {
		const mgr = new UndoRedoManager<number>(10);
		expect(mgr.canUndo()).toBe(false);
		mgr.push({ id: '1', label: 'Add clip', before: 0, after: 1 });
		mgr.push({ id: '2', label: 'Trim clip', before: 1, after: 2 });
		expect(mgr.canUndo()).toBe(true);
		expect(mgr.undo()?.before).toBe(1);
		expect(mgr.canRedo()).toBe(true);
		expect(mgr.redo()?.after).toBe(2);
		expect(mgr.canRedo()).toBe(false);
	});
});

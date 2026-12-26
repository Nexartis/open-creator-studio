// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLIP_MODELS } from '@open-creator-studio/media-generation';
import { allocateHamiltonBasisPoints, TOTAL_BASIS_POINTS } from '@open-creator-studio/platform-ports';
import { createIsolatedStudioStore } from '../../src/lib/server/studio-store';
import { buildWaveformPeaks, compileSceneAss } from '../../src/lib/server/visual-engines';
import { normalizeCubiOrigin } from '../../src/lib/server/creator-cubi-client';
import { probeOpenToolbox } from '../../src/lib/server/open-toolbox';
import { appendBoundedTail, defaultFfmpegMemoryCap } from '../../src/lib/server/process-guard';
import { AETHR_CONNECT_URL, AETHR_MCP_ENDPOINT, resolveAethrToken } from '../../src/lib/server/aethr-client';
import { DEFAULT_CUBI_SITE_URL } from '../../src/lib/studio/config';

describe('Human Creativity Studio core', () => {
	it('seeds Creator v2 Launch Session (4 scenes) and enforces 409 optimistic revision fencing', () => {
		const dir = mkdtempSync(join(tmpdir(), 'open-creator-test-'));
		let store: ReturnType<typeof createIsolatedStudioStore> | null = null;
		try {
			store = createIsolatedStudioStore(join(dir, 'studio.db'));
			const projects = store.listProjects();
			expect(projects.length).toBe(1);
			const project = projects[0];
			expect(project.title).toBe('Creator v2 Launch Session');
			expect(project.scenes.map((s) => s.bpm)).toEqual([118, 128, 122, 124]);

			const ok = store.updateScene(project.id, 'sc-01-music-video', project.revision, {
				captionCue: 'Own your catalog. Broadcast everywhere.'
			});
			expect(ok.ok).toBe(true);

			const conflict = store.updateScene(project.id, 'sc-01-music-video', project.revision, {
				captionCue: 'Stale revision must be rejected'
			});
			expect(conflict.ok).toBe(false);
			if (!conflict.ok) expect(conflict.status).toBe(409);

			// Timeline persistence
			const tl = store.getTimeline(project.id);
			expect(tl.projectId).toBe(project.id);
			expect(tl.videoClips).toEqual([]);
		} finally {
			store?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('probes local open-source media & AI tools cleanly', async () => {
		const status = await probeOpenToolbox();
		expect(status.totalCount).toBeGreaterThanOrEqual(8);
		expect(status.readyCount).toBeGreaterThanOrEqual(2);
		expect(status.capabilities.some((c) => c.id === 'builtin-still-motion' && c.ready)).toBe(true);
		expect(status.capabilities.some((c) => c.id === 'sd-zimage')).toBe(true);
		expect(status.capabilities.some((c) => c.id === 'acestep')).toBe(true);
		expect(status.capabilities.some((c) => c.id === 'acemusic-flash')).toBe(true);
		expect(status.capabilities.some((c) => c.id === 'ollama')).toBe(true);
	}, 15_000);

	it('enforces OOM-safe bounded stderr tail and memory cap defaults', () => {
		const cap = defaultFfmpegMemoryCap();
		expect(cap.memoryMaxMb).toBeGreaterThanOrEqual(1024);
		expect(cap.swapMaxMb).toBe(0);
		expect(appendBoundedTail('abcdef', '1234', 6)).toBe('ef1234');
	});

	it('compiles scene ASS subtitle overlays cleanly', () => {
		const dir = mkdtempSync(join(tmpdir(), 'open-creator-ass-'));
		let store: ReturnType<typeof createIsolatedStudioStore> | null = null;
		try {
			store = createIsolatedStudioStore(join(dir, 'studio.db'));
			const project = store.listProjects()[0];
			const ass = compileSceneAss({
				project,
				scene: project.scenes[0],
				durationSeconds: 5
			});
			expect(ass).toContain('[Events]');
			expect(ass).toContain('AI MUSIC VIDEO OPENER');
			expect(ass).toContain('HUMAN CREATIVITY STUDIO');
		} finally {
			store?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('generates normalized Creator Cubi v2 waveform peaks.json payloads', () => {
		const peaks = buildWaveformPeaks({ bpm: 124, durationSeconds: 5, bins: 160 });
		expect(peaks.version).toBe(1);
		expect(peaks.peaks.length).toBe(160);
		expect(peaks.peaks.every((p) => p >= 0 && p <= 1)).toBe(true);
	});

	it('allocates exact 10,000-bps Hamilton split sheets with zero rounding drift', () => {
		const rows = allocateHamiltonBasisPoints([
			{ id: 'creator-a', weight: 1, label: 'Creator A' },
			{ id: 'creator-b', weight: 1, label: 'Creator B' },
			{ id: 'creator-c', weight: 1, label: 'Creator C' }
		]);
		const sum = rows.reduce((acc, r) => acc + r.basisPoints, 0);
		expect(sum).toBe(TOTAL_BASIS_POINTS);
		expect(rows.map((r) => r.basisPoints)).toEqual([3334, 3333, 3333]);
	});

	it('normalizes Creator Cubi v2 origins and rejects non-HTTP schemes', () => {
		expect(normalizeCubiOrigin(`${DEFAULT_CUBI_SITE_URL}/admin/releases`)).toBe(
			DEFAULT_CUBI_SITE_URL
		);
		expect(() => normalizeCubiOrigin('file:///etc/passwd')).toThrow();
	});

	it('creates custom music video and audio projects with seeded timelines', () => {
		const dir = mkdtempSync(join(tmpdir(), 'open-creator-multi-'));
		let store: ReturnType<typeof createIsolatedStudioStore> | null = null;
		try {
			store = createIsolatedStudioStore(join(dir, 'studio.db'));
			const created = store.createProject({
				title: 'Midnight Signal EP',
				category: 'music-video',
				genre: 'Organic House',
				bpm: 128
			});
			expect(created.title).toBe('Midnight Signal EP');
			expect(created.scenes.length).toBeGreaterThanOrEqual(2);
			expect(created.scenes[0].bpm).toBe(128);
			expect(store.listProjects().length).toBe(2);
			const tl = store.getTimeline(created.id);
			expect(tl.bpm).toBe(128);
		} finally {
			store?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('exposes official AethrMusik MCP endpoints and keyring resolver', () => {
		expect(AETHR_MCP_ENDPOINT).toBe('https://aethrmusik.com/mcp');
		expect(AETHR_CONNECT_URL).toBe('https://aethrmusik.com/create/connect');
		const resolved = resolveAethrToken();
		expect([
			'env:AETHR_API_KEY',
			'macos-keychain',
			'linux-secret-tool',
			'windows-dpapi',
			'keyring-legacy',
			'none'
		]).toContain(resolved.store);
	});

	it('exposes the media generation catalog from @open-creator-studio/media-generation', () => {
		expect(CLIP_MODELS.length).toBeGreaterThanOrEqual(10);
	});
});

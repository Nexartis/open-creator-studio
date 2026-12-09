// SPDX-License-Identifier: MIT
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createIsolatedStudioStore } from '$lib/server/studio-store';
import { scanProjectMediaAssets } from '$lib/server/open-toolbox';
import { STUDIO_MCP_TOOL_NAMES } from '../../mcp/server';

describe('PR 3: Local folder asset scanner & expanded MCP tool registry', () => {
	it('exposes voice, RIFE enhance, scan, layer review, and USB MCP tools', () => {
		expect(STUDIO_MCP_TOOL_NAMES).toContain('studio_generate_voice');
		expect(STUDIO_MCP_TOOL_NAMES).toContain('studio_enhance_video');
		expect(STUDIO_MCP_TOOL_NAMES).toContain('studio_scan_media_assets');
		expect(STUDIO_MCP_TOOL_NAMES).toContain('studio_review_layers');
		expect(STUDIO_MCP_TOOL_NAMES).toContain('studio_usb_volumes');
	});

	it('scans untracked project assets on disk idempotently and tags voice files accurately', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-pr3-scan-'));
		const prevRoot = process.env.OPEN_CREATOR_MEDIA_ROOT;
		process.env.OPEN_CREATOR_MEDIA_ROOT = dir;
		let store: ReturnType<typeof createIsolatedStudioStore> | null = null;
		try {
			store = createIsolatedStudioStore(join(dir, 'scan.db'));
			const project = store.createProject({ title: 'Scan Test', category: 'short-film' });
			const imgDir = join(dir, 'projects', project.slug, 'assets', 'image');
			const voiceDir = join(dir, 'projects', project.slug, 'assets', 'voice');
			mkdirSync(imgDir, { recursive: true });
			mkdirSync(voiceDir, { recursive: true });
			writeFileSync(join(imgDir, 'frame-01.png'), Buffer.from('fake-png-bytes'));
			writeFileSync(join(voiceDir, 'cue-01.wav'), Buffer.from('fake-wav-bytes'));

			const first = await scanProjectMediaAssets({ projectId: project.id, store });
			expect(first.scanned).toBe(2);
			expect(first.registered).toBe(2);
			expect(first.assets.map((a) => a.kind).sort()).toEqual(['image', 'voice']);

			// Second scan must be idempotent (0 duplicate inserts)
			const second = await scanProjectMediaAssets({ projectId: project.id, store });
			expect(second.scanned).toBe(2);
			expect(second.registered).toBe(0);
		} finally {
			store?.close();
			if (prevRoot === undefined) delete process.env.OPEN_CREATOR_MEDIA_ROOT;
			else process.env.OPEN_CREATOR_MEDIA_ROOT = prevRoot;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

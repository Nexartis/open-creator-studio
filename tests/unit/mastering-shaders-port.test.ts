// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import {
	admitFinishingRepair,
	buildComfyRifeExactRepairGraph,
	buildProtectedSpans,
	buildProvenanceReceipt,
	planSlidingWindows,
	selectHardwareEncoderProfile,
	validateEncodedAssemblyPlan,
	validateMasteringWindow
} from '@open-creator-studio/media-engine';
import {
	SHADER_PRESETS,
	listAvailableShaders,
	resolveShaderPresetPath
} from '$lib/server/shaders';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

describe('Ported mastering-windows, finishing-recipes & encoded-assembly contracts', () => {
	it('plans non-overlapping sliding windows with protected cut tracking', () => {
		const windows = planSlidingWindows({
			totalFrames: 1500,
			fps: 30,
			coreSeconds: 20,
			overlapFrames: 12,
			authoredCutFrames: [300, 600, 1200]
		});
		expect(windows).toHaveLength(3);
		expect(windows[0]).toMatchObject({ coreStartFrame: 0, coreEndFrame: 600, contextStartFrame: 0, contextEndFrame: 612 });
		expect(windows[1]).toMatchObject({ coreStartFrame: 600, coreEndFrame: 1200, contextStartFrame: 588, contextEndFrame: 1212 });
		expect(windows[2]).toMatchObject({ coreStartFrame: 1200, coreEndFrame: 1500, contextStartFrame: 1188, contextEndFrame: 1500 });
		expect(windows[0].protectedCuts).toContain(300);
	});

	it('protects graphics windows from stabilization and validates valid picture windows', () => {
		const bad = validateMasteringWindow(
			{
				projectId: 'proj-1',
				expectedRevision: 1,
				expectedSha256: SHA_A,
				source: { filePath: '/tmp/in.mp4', sha256: SHA_B },
				raster: 'hd',
				color: 'bt709-limited',
				window: { startFrame: 0, endFrame: 120, content: 'graphics', stabilize: true, direction: 'clean' }
			},
			{ fps: 30, totalFrames: 900 }
		);
		expect(bad.ok).toBe(false);
		expect(bad.code).toBe('mastering_window_protected');

		const good = validateMasteringWindow(
			{
				projectId: 'proj-1',
				expectedRevision: 1,
				expectedSha256: SHA_A,
				source: { filePath: '/tmp/in.mp4', sha256: SHA_B },
				raster: 'uhd',
				color: 'bt709-limited',
				window: { startFrame: 0, endFrame: 120, content: 'picture', stabilize: true, direction: 'stabilize' }
			},
			{ fps: 30, totalFrames: 900 }
		);
		expect(good.ok).toBe(true);
	});

	it('selects platform-appropriate hardware encoders', () => {
		expect(selectHardwareEncoderProfile({ platform: 'darwin', availableEncoders: ['h264_videotoolbox'] }).encoder).toBe('h264_videotoolbox');
		expect(selectHardwareEncoderProfile({ platform: 'linux', availableEncoders: ['h264_vaapi'] }).encoder).toBe('h264_vaapi');
		expect(selectHardwareEncoderProfile({ platform: 'linux', availableEncoders: [] }).encoder).toBe('libx264');
	});

	it('enforces protected cut spans and exact 1-frame RIFE admission', () => {
		const spans = buildProtectedSpans({ totalFrames: 900, fps: 30, handleFrames: 12, authoredCutFrames: [300] });
		const hit = admitFinishingRepair({
			candidate: { id: 'r1', method: 'comfy-rife-exact-repair', startFrame: 295, endFrame: 296, leftAnchorFrame: 294, rightAnchorFrame: 296 },
			totalFrames: 900,
			protectedSpans: spans
		});
		expect(hit.ok).toBe(false);
		expect(hit.code).toBe('finishing_repair_hits_protected_span');

		const ok = admitFinishingRepair({
			candidate: { id: 'r2', method: 'comfy-rife-exact-repair', startFrame: 450, endFrame: 451, leftAnchorFrame: 449, rightAnchorFrame: 451 },
			totalFrames: 900,
			protectedSpans: spans
		});
		expect(ok.ok).toBe(true);

		const graph = buildComfyRifeExactRepairGraph({ inputVideoFile: 'clip.mp4' });
		expect(graph['3'].inputs.model_name).toBe('rife_v4.26_heavy.safetensors');
	});

	it('validates contiguous encoded assembly plans and builds deterministic provenance receipts', () => {
		const res = validateEncodedAssemblyPlan({
			schema: 'aimvs-dj-mix-encoded-assembly/v1',
			parentRevision: { projectId: 'proj-1', revision: 2, sha256: SHA_A },
			soundtrack: { filePath: '/media/audio.wav', sha256: SHA_B },
			parts: [
				{ id: 'p1', filePath: '/media/p1.mp4', sha256: SHA_A, startFrame: 0, endFrame: 300 },
				{ id: 'p2', filePath: '/media/p2.mp4', sha256: SHA_C, startFrame: 300, endFrame: 600 }
			],
			frameCount: 600,
			fps: 30,
			title: 'Test Assembly'
		});
		expect(res.ok).toBe(true);
		expect(res.planSha256).toMatch(/^[a-f0-9]{64}$/);

		const receipt = buildProvenanceReceipt({
			kind: 'encoded-assembly',
			outputPath: '/media/out.mp4',
			outputSha256: SHA_C,
			byteLength: 1024,
			projectId: 'proj-1',
			projectRevision: 2,
			engine: 'ffmpeg-copy',
			inputs: [{ label: 'soundtrack', sha256: SHA_B }],
			createdAt: '2026-12-08T00:00:00.000Z'
		});
		expect(receipt.id).toMatch(/^prov-[a-f0-9]{64}$/);
	});

	it('ships all 6 Vulkan GLSL shader presets on disk', () => {
		const shaders = listAvailableShaders();
		expect(shaders).toHaveLength(SHADER_PRESETS.length);
		expect(shaders.every((s) => s.available)).toBe(true);
		expect(resolveShaderPresetPath('noir-warmth-35mm')).toBeTruthy();
		expect(resolveShaderPresetPath('nonexistent')).toBeNull();
	});
});

// SPDX-License-Identifier: MIT
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
	const meta = new Map<string, string>();
	let dataDir = '';
	let mediaDir = '';
	let projectId = 'proj-sec-1';
	let assets: Array<{
		id: string;
		kind: 'image' | 'video' | 'audio';
		outputPath: string;
		sceneId: string | null;
	}> = [];

	return {
		meta,
		get dataDir() {
			return dataDir;
		},
		set dataDir(v: string) {
			dataDir = v;
		},
		get mediaDir() {
			return mediaDir;
		},
		set mediaDir(v: string) {
			mediaDir = v;
		},
		get projectId() {
			return projectId;
		},
		set projectId(v: string) {
			projectId = v;
		},
		get assets() {
			return assets;
		},
		set assets(v: typeof assets) {
			assets = v;
		},
		falSubmit: vi.fn()
	};
});

const MOCK_FAL_KEY = 'fal_test_key_0123456789abcdef';

vi.mock('$lib/server/keyring', () => ({
	getKeyringSecret: () => ({ secret: MOCK_FAL_KEY, store: 'mock' }),
	setKeyringSecret: () => ({ ok: true, store: 'mock' }),
	deleteKeyringSecret: () => ({ ok: true })
}));

vi.mock('$lib/server/studio-store', () => ({
	resolveStudioDataDir: () => mocks.dataDir,
	resolveMediaRoot: () => mocks.mediaDir,
	getStudioStore: () => ({
		getMeta: (key: string) => mocks.meta.get(key) ?? null,
		setMeta: (key: string, value: string) => {
			mocks.meta.set(key, value);
		},
		getProject: (id: string) => (id === mocks.projectId ? { id, title: 'Sec Test', slug: 'sec-test' } : null),
		listLocalAssets: (id: string) => (id === mocks.projectId ? mocks.assets : [])
	})
}));

vi.mock('@open-creator-studio/media-generation', async () => {
	const actual = await vi.importActual<typeof import('@open-creator-studio/media-generation')>(
		'@open-creator-studio/media-generation'
	);
	return {
		...actual,
		falSubmit: (...args: unknown[]) => mocks.falSubmit(...args)
	};
});

import { createSpendLedger, SpendError } from '@open-creator-studio/media-generation';
import { setDailyCeilingUsd, submitCloudClip } from '$lib/server/cloud-clip-service';
import { isPathInsideLinkedFolder } from '$lib/server/linked-folders';

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempRoots.push(dir);
	return dir;
}

describe('PR #42 security follow-up: fal spend guard & linked-folder canonicalization', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.meta.clear();
		mocks.dataDir = makeTempDir('ocs-data-');
		mocks.mediaDir = makeTempDir('ocs-media-');
		const startImg = join(mocks.mediaDir, 'frame.png');
		writeFileSync(startImg, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
		mocks.assets = [
			{
				id: 'asset-img-1',
				kind: 'image',
				outputPath: startImg,
				sceneId: null
			}
		];
		mocks.falSubmit.mockResolvedValue({
			statusUrl: 'https://queue.fal.run/fal-ai/test/requests/1/status',
			responseUrl: 'https://queue.fal.run/fal-ai/test/requests/1'
		});
	});

	afterEach(() => {
		while (tempRoots.length > 0) {
			const dir = tempRoots.pop();
			if (dir && existsSync(dir)) {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	it('enforces daily ceiling and records spend for extended fal.ai preset submissions', async () => {
		expect(setDailyCeilingUsd(1).ok).toBe(true);

		const okRes = await submitCloudClip({
			modelId: 'fal-kling-o3-std',
			projectId: mocks.projectId,
			startAssetId: 'asset-img-1',
			prompt: 'slow pan across neon skyline',
			durationSeconds: 5
		});

		expect(okRes.ok).toBe(true);
		expect(okRes.estimatedUsd).toBe(0.6);
		expect(mocks.falSubmit).toHaveBeenCalledTimes(1);

		const ledger = createSpendLedger(join(mocks.dataDir, 'cloud-clips'), { ceilingUsd: 1 });
		expect(ledger.spentToday()).toBe(0.6);
		expect(ledger.listSpend()[0]?.modelId).toBe('fal-kling-o3-std');

		// Second $0.60 ($1.20 > $1.00) must fail BEFORE falSubmit.
		const blockedRes = await submitCloudClip({
			modelId: 'fal-kling-o3-std',
			projectId: mocks.projectId,
			startAssetId: 'asset-img-1',
			prompt: 'over budget pan',
			durationSeconds: 5
		});
		expect(blockedRes.ok).toBe(false);
		expect(blockedRes.code).toBe('spend_ceiling_exceeded');
		expect(mocks.falSubmit).toHaveBeenCalledTimes(1);
	});

	it('enforces daily ceiling, fallback duration on NaN/negative inputs, and records spend for fal-custom', async () => {
		expect(setDailyCeilingUsd(1).ok).toBe(true);

		const invalidDur = await submitCloudClip({
			modelId: 'fal-custom',
			customFalEndpoint: 'fal-ai/wan/v2.2-a14b/image-to-video',
			projectId: mocks.projectId,
			startAssetId: 'asset-img-1',
			prompt: 'fallback duration shot',
			durationSeconds: Number.NaN
		});
		expect(invalidDur.ok).toBe(true);
		// Falls back to 5s * $0.10/s = $0.50 (non-NaN, finite spend recorded).
		expect(invalidDur.estimatedUsd).toBe(0.5);

		const first = await submitCloudClip({
			modelId: 'fal-custom',
			customFalEndpoint: 'fal-ai/wan/v2.2-a14b/image-to-video',
			projectId: mocks.projectId,
			startAssetId: 'asset-img-1',
			prompt: 'cinematic dolly',
			durationSeconds: -5 // falls back to 5s ($0.50 -> cumulative $1.00 <= $1.00)
		});
		expect(first.ok).toBe(true);
		expect(first.estimatedUsd).toBe(0.5);

		const blocked = await submitCloudClip({
			modelId: 'fal-custom',
			customFalEndpoint: 'fal-ai/wan/v2.2-a14b/image-to-video',
			projectId: mocks.projectId,
			startAssetId: 'asset-img-1',
			prompt: 'over ceiling dolly',
			durationSeconds: 5
		});
		expect(blocked.ok).toBe(false);
		expect(blocked.code).toBe('spend_ceiling_exceeded');
		expect(mocks.falSubmit).toHaveBeenCalledTimes(2);

		const ledger = createSpendLedger(join(mocks.dataDir, 'cloud-clips'), { ceilingUsd: 1 });
		expect(ledger.spentToday()).toBe(1);
		expect(ledger.listSpend()[0]?.modelId).toBe('fal-ai/wan/v2.2-a14b/image-to-video');
	});

	it('does not record spend and redacts API keys when falSubmit rejects', async () => {
		expect(setDailyCeilingUsd(5).ok).toBe(true);
		mocks.falSubmit.mockRejectedValueOnce(
			new SpendError('provider_down', `502 bad gateway auth Key ${MOCK_FAL_KEY}`, 502)
		);

		const failed = await submitCloudClip({
			modelId: 'fal-kling-o3-std',
			projectId: mocks.projectId,
			startAssetId: 'asset-img-1',
			prompt: 'failing shot',
			durationSeconds: 5
		});
		expect(failed.ok).toBe(false);
		expect(failed.code).toBe('provider_down');
		expect(failed.error).toContain('[redacted]');
		expect(failed.error).not.toContain(MOCK_FAL_KEY);

		const ledger = createSpendLedger(join(mocks.dataDir, 'cloud-clips'), { ceilingUsd: 5 });
		expect(ledger.spentToday()).toBe(0);
	});

	it('canonicalizes linked folder checks against dot-dot, symlink/.., dangling symlinks, sibling prefixes, offline roots, and NUL bytes', () => {
		const workspace = realpathSync(makeTempDir('ocs-lf-'));
		const linkedDir = join(workspace, 'linked');
		const siblingDir = join(workspace, 'linked-evil');
		const outsideDir = join(workspace, 'outside');
		const offlineDir = join(workspace, 'offline-missing');
		const replacedDir = join(workspace, 'replaced-file');

		mkdirSync(join(linkedDir, 'nested'), { recursive: true });
		mkdirSync(siblingDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		const insideFile = join(linkedDir, 'nested', 'clip.mp4');
		const dotDotNamedFile = join(linkedDir, '..clip.mp4');
		const siblingFile = join(siblingDir, 'secret.mp4');
		const outsideFile = join(outsideDir, 'escape.mp4');
		writeFileSync(insideFile, 'ok');
		writeFileSync(dotDotNamedFile, 'ok');
		writeFileSync(siblingFile, 'no');
		writeFileSync(outsideFile, 'no');
		// Simulate a linked folder replaced by a symlink to an outside file (offline / non-dir).
		symlinkSync(outsideFile, replacedDir, 'file');

		const symlinkToOutsideFile = join(linkedDir, 'escape-link.mp4');
		const symlinkToOutsideDir = join(linkedDir, 'escape-dir');
		const danglingSymlink = join(linkedDir, 'dangling.mp4');
		symlinkSync(outsideFile, symlinkToOutsideFile, 'file');
		symlinkSync(outsideDir, symlinkToOutsideDir, process.platform === 'win32' ? 'junction' : 'dir');
		symlinkSync(join(outsideDir, 'nonexistent-target.mp4'), danglingSymlink, 'file');

		// Persist linked-folders.json directly in sandboxed dataDir (portable across Linux/macOS/Windows).
		writeFileSync(
			join(mocks.dataDir, 'linked-folders.json'),
			JSON.stringify({
				version: 1,
				folders: [
					{
						id: 'lf-test',
						path: linkedDir,
						label: 'Test Linked',
						addedAt: new Date().toISOString()
					},
					{
						id: 'lf-offline',
						path: offlineDir,
						label: 'Offline Linked',
						addedAt: new Date().toISOString()
					},
					{
						id: 'lf-replaced',
						path: replacedDir,
						label: 'Replaced With File',
						addedAt: new Date().toISOString()
					}
				]
			}),
			'utf8'
		);

		expect(isPathInsideLinkedFolder(insideFile)?.id).toBe('lf-test');
		expect(isPathInsideLinkedFolder(dotDotNamedFile)?.id).toBe('lf-test');
		expect(isPathInsideLinkedFolder(join(linkedDir, 'nested', 'future.mp4'))?.id).toBe('lf-test');

		// All escape/invalid cases must fail closed (concat with sep so raw '..' reaches the resolver).
		expect(isPathInsideLinkedFolder(`${linkedDir}${sep}..${sep}outside${sep}escape.mp4`)).toBeNull();
		expect(
			isPathInsideLinkedFolder(`${symlinkToOutsideDir}${sep}..${sep}outside${sep}escape.mp4`)
		).toBeNull();
		expect(isPathInsideLinkedFolder(`${symlinkToOutsideDir}${sep}..${sep}nonexistent.mp4`)).toBeNull();
		expect(
			isPathInsideLinkedFolder(`${linkedDir}${sep}nonexistent${sep}..${sep}escape-dir${sep}secret.mp4`)
		).toBeNull();
		if (process.platform !== 'win32') {
			const backslashSymlink = join(linkedDir, 'a\\b');
			symlinkSync(outsideDir, backslashSymlink, 'dir');
			expect(isPathInsideLinkedFolder(`${linkedDir}${sep}a\\b${sep}escape.mp4`)).toBeNull();
		}
		expect(isPathInsideLinkedFolder(siblingFile)).toBeNull();
		expect(isPathInsideLinkedFolder(symlinkToOutsideFile)).toBeNull();
		expect(isPathInsideLinkedFolder(join(symlinkToOutsideDir, 'nonexistent.mp4'))).toBeNull();
		expect(isPathInsideLinkedFolder(danglingSymlink)).toBeNull();
		expect(isPathInsideLinkedFolder(join(offlineDir, 'clip.mp4'))).toBeNull();
		expect(isPathInsideLinkedFolder(outsideFile)).toBeNull();
		expect(isPathInsideLinkedFolder(join(linkedDir, 'clip\0.mp4'))).toBeNull();
		expect(isPathInsideLinkedFolder('')).toBeNull();
		expect(isPathInsideLinkedFolder('   ')).toBeNull();
	});
});

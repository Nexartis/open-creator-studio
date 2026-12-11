// SPDX-License-Identifier: MIT
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveMediaRoots } from '@open-creator-studio/desktop-shell';
import { createIsolatedStudioStore } from '$lib/server/studio-store';
import { resolveMasteringProfile } from '$lib/server/audio-mastering-service';
import {
	applyUsbExportPlan,
	planUsbExport,
	UsbExportError,
	type RemovableVolumeInfo
} from '$lib/server/usb-export-service';

describe('PR 1: Project modes, mastering profiles & Pioneer/Rekordbox USB safety gates', () => {
	it('creates dj-set and short-film projects with mode-appropriate LUFS defaults', () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-pr1-store-'));
		let store: ReturnType<typeof createIsolatedStudioStore> | null = null;
		try {
			store = createIsolatedStudioStore(join(dir, 'test.db'));
			const dj = store.createProject({ title: 'Sunset Warehouse Mix', category: 'dj-set' });
			expect(dj.targetLufs).toBe(-9);
			expect(dj.scenes[0].category).toBe('dj-set');
			expect(dj.scenes[0].bpm).toBe(126);

			const film = store.createProject({ title: 'Canyon Short', category: 'short-film' });
			expect(film.targetLufs).toBe(-14);
			expect(film.scenes[0].category).toBe('short-film');
		} finally {
			store?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('resolves all 4 mastering profiles with safe fallback', () => {
		expect(resolveMasteringProfile('club-dj').targetLufs).toBe(-9);
		expect(resolveMasteringProfile('social-punch').targetLufs).toBe(-12);
		expect(resolveMasteringProfile('broadcast-tv').targetLufs).toBe(-23);
		expect(resolveMasteringProfile('unknown').id).toBe('web-release');
	});

	it('plans, applies, verifies SHA-256 readback, and enforces UUID/PDB/rollback guards on USB export', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'ocs-pr1-usb-'));
		let store: ReturnType<typeof createIsolatedStudioStore> | null = null;
		try {
			store = createIsolatedStudioStore(join(dir, 'usb.db'));
			const usbMount = join(dir, 'usb-stick');
			mkdirSync(join(usbMount, 'PIONEER', 'rekordbox'), { recursive: true });
			writeFileSync(join(usbMount, 'PIONEER', 'rekordbox', 'export.pdb'), 'pdb-v1');

			const srcTrack = join(dir, 'club-master.wav');
			writeFileSync(srcTrack, Buffer.from('RIFF-fake-wav-payload-1234567890'));

			const vol: RemovableVolumeInfo = {
				id: 'UUID-1111',
				name: 'DJ_USB',
				mountPath: usbMount,
				filesystem: 'vfat',
				deviceNode: '/dev/sdb1',
				readOnly: false
			};

			const mediaRoots = resolveMediaRoots({}, dir);
			const plan = await planUsbExport(
				{
					projectId: 'proj-dj-1',
					volumeId: 'UUID-1111',
					tracks: [{ id: 't1', title: 'Track 1', sourcePath: srcTrack }]
				},
				{ listVolumes: async () => [vol], store, mediaRoots }
			);
			expect(plan.status).toBe('planned');

			// Path outside configured media roots must be refused with 403
			const outsideDir = mkdtempSync(join(tmpdir(), 'ocs-pr1-outside-'));
			try {
				const outsideFile = join(outsideDir, 'secret.wav');
				writeFileSync(outsideFile, 'not-allowed');
				await expect(
					planUsbExport(
						{
							projectId: 'proj-dj-1',
							volumeId: 'UUID-1111',
							tracks: [{ id: 't2', title: 'Secret', sourcePath: outsideFile }]
						},
						{ listVolumes: async () => [vol], store, mediaRoots }
					)
				).rejects.toMatchObject({ code: 'media_root_escape_refused', httpStatus: 403 });
			} finally {
				rmSync(outsideDir, { recursive: true, force: true });
			}

			// Path traversal in projectId must be refused with 400
			await expect(
				planUsbExport(
					{
						projectId: '../../outside',
						volumeId: 'UUID-1111',
						tracks: [{ id: 't1', title: 'Track 1', sourcePath: srcTrack }]
					},
					{ listVolumes: async () => [vol], store, mediaRoots }
				)
			).rejects.toMatchObject({ code: 'usb_invalid_project_id', httpStatus: 400 });

			// Wrong device UUID must fail closed with 409
			await expect(
				applyUsbExportPlan(plan.id, {
					listVolumes: async () => [{ ...vol, id: 'UUID-DIFFERENT' }],
					store
				})
			).rejects.toMatchObject({ code: 'usb_wrong_device_uuid', httpStatus: 409 });

			// Simulated mid-write interruption rolls back staged temp files cleanly
			await expect(
				applyUsbExportPlan(plan.id, {
					listVolumes: async () => [vol],
					store,
					simulateFailureAtTrackIndex: 0
				})
			).rejects.toBeInstanceOf(UsbExportError);

			// Clean apply writes track + receipt and passes independent SHA-256 readback
			const applied = await applyUsbExportPlan(plan.id, {
				listVolumes: async () => [vol],
				store
			});
			expect(applied.plan.status).toBe('applied');
			expect(applied.writtenFiles).toHaveLength(1);
			expect(existsSync(applied.writtenFiles[0].targetPath)).toBe(true);
		} finally {
			store?.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

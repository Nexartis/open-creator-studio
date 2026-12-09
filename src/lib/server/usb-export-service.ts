// SPDX-License-Identifier: MIT
// Pioneer / Rekordbox USB export planner, atomic staged writer, rollback guard,
// and independent SHA-256 readback verifier for DJ / Live Set workflows.

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import {
	assertPathWithinMediaRoots,
	assertSafePathSegment,
	MediaRootError,
	resolveMediaRoots,
	type MediaRootEntry
} from '@open-creator-studio/desktop-shell';
import type { UsbExportPlanRecord } from '$lib/studio/types';
import { streamSha256File } from '$lib/server/process-guard';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';

const exec = promisify(execFile);

export class UsbExportError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly httpStatus: number
	) {
		super(message);
		this.name = 'UsbExportError';
	}
}

export interface RemovableVolumeInfo {
	id: string;
	name: string;
	mountPath: string;
	filesystem: string;
	deviceNode: string;
	readOnly: boolean;
}

export interface UsbTrackInput {
	id: string;
	title: string;
	sourcePath: string;
}

async function sha256File(filePath: string): Promise<string> {
	return streamSha256File(filePath);
}

async function hashOptionalPdb(mountPath: string): Promise<string | null> {
	const pdbPath = join(mountPath, 'PIONEER', 'rekordbox', 'export.pdb');
	if (!existsSync(pdbPath)) return null;
	return sha256File(pdbPath);
}

export async function discoverRemovableVolumes(): Promise<RemovableVolumeInfo[]> {
	if (process.platform === 'linux') {
		try {
			const { stdout } = await exec(
				'lsblk',
				['-J', '-o', 'NAME,PATH,FSTYPE,LABEL,UUID,RM,TRAN,RO,MOUNTPOINT'],
				{ timeout: 5000 }
			);
			const parsed = JSON.parse(stdout) as { blockdevices?: Array<Record<string, unknown>> };
			const out: RemovableVolumeInfo[] = [];
			const walk = (nodes: Array<Record<string, unknown>> | undefined, parentRm = false, parentTran = '') => {
				for (const n of nodes ?? []) {
					const tran = String(n.tran ?? '') || parentTran;
					const rmFlag = Boolean(n.rm) || parentRm || tran === 'usb' || tran === 'mmc';
					const mp = typeof n.mountpoint === 'string' ? n.mountpoint : '';
					if (mp && rmFlag && existsSync(mp)) {
						out.push({
							id: String(n.uuid || n.name || basename(mp)),
							name: String(n.label || basename(mp)),
							mountPath: mp,
							filesystem: String(n.fstype || 'unknown'),
							deviceNode: String(n.path || n.name || ''),
							readOnly: Boolean(n.ro)
						});
					}
					walk(n.children as Array<Record<string, unknown>> | undefined, rmFlag, tran);
				}
			};
			walk(parsed.blockdevices);
			return out;
		} catch {
			return [];
		}
	}

	if (process.platform === 'darwin' && existsSync('/Volumes')) {
		try {
			const entries = readdirSync('/Volumes', { withFileTypes: true });
			const out: RemovableVolumeInfo[] = [];
			for (const entry of entries) {
				if (!entry.isDirectory() || entry.name === 'Macintosh HD') continue;
				const mp = join('/Volumes', entry.name);
				out.push({
					id: entry.name,
					name: entry.name,
					mountPath: mp,
					filesystem: 'external',
					deviceNode: mp,
					readOnly: false
				});
			}
			return out;
		} catch {
			return [];
		}
	}

	if (process.platform === 'win32') {
		try {
			const { stdout } = await exec(
				'powershell.exe',
				[
					'-NoProfile',
					'-NonInteractive',
					'-Command',
					'Get-Volume | Where-Object { $_.DriveType -eq "Removable" -and $_.DriveLetter } | Select-Object DriveLetter,FileSystemLabel,FileSystem,UniqueId | ConvertTo-Json -Compress'
				],
				{ timeout: 5000 }
			);
			const trimmed = stdout.trim();
			if (!trimmed) return [];
			const raw = JSON.parse(trimmed) as Record<string, unknown> | Array<Record<string, unknown>>;
			const list = Array.isArray(raw) ? raw : [raw];
			const out: RemovableVolumeInfo[] = [];
			for (const entry of list) {
				const letter = String(entry.DriveLetter ?? '').trim();
				if (!/^[A-Za-z]$/.test(letter)) continue;
				const mp = `${letter}:\\`;
				if (!existsSync(mp)) continue;
				out.push({
					id: String(entry.UniqueId || `WIN-${letter}`),
					name: String(entry.FileSystemLabel || `Removable (${letter}:)`),
					mountPath: mp,
					filesystem: String(entry.FileSystem || 'unknown'),
					deviceNode: mp,
					readOnly: false
				});
			}
			return out;
		} catch {
			return [];
		}
	}

	return [];
}

/**
 * Creates a volume-UUID-bound, PDB-state-bound USB export plan with exact
 * source WAV SHA-256 digests and byte lengths before touching the USB stick.
 */
export async function planUsbExport(
	input: {
		projectId: string;
		volumeId: string;
		tracks: UsbTrackInput[];
	},
	options: {
		listVolumes?: () => Promise<RemovableVolumeInfo[]>;
		store?: ReturnType<typeof getStudioStore>;
		mediaRoots?: ReadonlyArray<MediaRootEntry>;
	} = {}
): Promise<UsbExportPlanRecord> {
	const safeProjectId = (() => {
		try {
			return assertSafePathSegment(input.projectId, 'projectId');
		} catch (err) {
			throw new UsbExportError(
				'usb_invalid_project_id',
				err instanceof Error ? err.message : 'Invalid projectId for USB export.',
				400
			);
		}
	})();
	const store = options.store ?? getStudioStore();
	const mediaRoots = options.mediaRoots ?? resolveMediaRoots(process.env, resolveMediaRoot());
	const volumes = await (options.listVolumes ?? discoverRemovableVolumes)();
	const volume = volumes.find((v) => v.id === input.volumeId);
	if (!volume) {
		throw new UsbExportError('usb_volume_not_found', `Removable volume not found: ${input.volumeId}`, 404);
	}
	if (volume.readOnly) {
		throw new UsbExportError('usb_volume_readonly', `Target USB volume "${volume.name}" is read-only.`, 409);
	}
	if (!input.tracks.length) {
		throw new UsbExportError('usb_tracks_empty', 'Select at least one mastered audio track for USB export.', 422);
	}

	const boundTracks: UsbExportPlanRecord['tracks'] = [];
	for (const track of input.tracks) {
		let confinedPath: string;
		try {
			confinedPath = assertPathWithinMediaRoots(track.sourcePath, mediaRoots).realPath;
		} catch (err) {
			if (err instanceof MediaRootError) {
				throw new UsbExportError(err.code, err.message, err.httpStatus);
			}
			throw new UsbExportError('usb_source_refused', 'Track source path is outside allowed media roots.', 403);
		}
		const info = await stat(confinedPath).catch(() => null);
		if (!info || !info.isFile() || info.size <= 0) {
			throw new UsbExportError('usb_source_missing', `Track source missing or empty: ${confinedPath}`, 404);
		}
		boundTracks.push({
			id: track.id,
			title: track.title,
			sourcePath: confinedPath,
			sha256: await sha256File(confinedPath),
			byteLength: info.size
		});
	}

	const expectedPdbSha256 = await hashOptionalPdb(volume.mountPath);
	const now = new Date().toISOString();
	const body = {
		projectId: safeProjectId,
		volumeId: volume.id,
		volumeName: volume.name,
		mountPath: volume.mountPath,
		expectedPdbSha256,
		tracks: boundTracks
	};
	const planSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');

	const record: UsbExportPlanRecord = {
		id: `usb-${randomUUID().slice(0, 12)}`,
		planSha256,
		...body,
		status: 'planned',
		createdAt: now,
		updatedAt: now
	};
	store.saveUsbExportPlan(record);
	return record;
}

/**
 * Applies a previously bound USB export plan with strict safety gates:
 * - Rejects same-name wrong device (UUID mismatch) with 409
 * - Rejects stale plan if export.pdb changed since planning with 409
 * - Rejects if any selected source master changed bytes since planning with 409
 * - Rolls back staged files on mid-write interruption so retries stay clean
 * - Performs independent SHA-256 readback verification of every written track
 */
export async function applyUsbExportPlan(
	planId: string,
	options: {
		listVolumes?: () => Promise<RemovableVolumeInfo[]>;
		store?: ReturnType<typeof getStudioStore>;
		simulateFailureAtTrackIndex?: number;
	} = {}
): Promise<{
	plan: UsbExportPlanRecord;
	writtenFiles: Array<{ trackId: string; targetPath: string; sha256: string; byteLength: number }>;
}> {
	const store = options.store ?? getStudioStore();
	const plan = store.getUsbExportPlan(planId);
	if (!plan) {
		throw new UsbExportError('usb_plan_not_found', `USB export plan not found: ${planId}`, 404);
	}

	const volumes = await (options.listVolumes ?? discoverRemovableVolumes)();
	const atMount = volumes.find((v) => v.mountPath === plan.mountPath);
	const byUuid = volumes.find((v) => v.id === plan.volumeId);

	if (!byUuid || (atMount && atMount.id !== plan.volumeId)) {
		throw new UsbExportError(
			'usb_wrong_device_uuid',
			`Refusing USB write: expected volume UUID "${plan.volumeId}" at ${plan.mountPath}, found "${atMount?.id ?? 'none'}".`,
			409
		);
	}

	const livePdbSha = await hashOptionalPdb(byUuid.mountPath);
	if (livePdbSha !== plan.expectedPdbSha256) {
		throw new UsbExportError(
			'usb_stale_plan_pdb_changed',
			'Refusing USB write: PIONEER/rekordbox/export.pdb changed since this export plan was created.',
			409
		);
	}

	for (const track of plan.tracks) {
		const liveSourceSha = await sha256File(track.sourcePath).catch(() => null);
		if (liveSourceSha !== track.sha256) {
			throw new UsbExportError(
				'usb_source_sha_drifted',
				`Source master "${track.title}" changed bytes since export plan was created.`,
				409
			);
		}
	}

	let safeProjectId: string;
	try {
		safeProjectId = assertSafePathSegment(plan.projectId, 'projectId');
	} catch (err) {
		throw new UsbExportError(
			'usb_invalid_project_id',
			err instanceof Error ? err.message : 'Invalid projectId in stored USB plan.',
			400
		);
	}
	const targetDir = join(byUuid.mountPath, 'Contents', 'Open-Creator-Studio', safeProjectId);
	const receiptDir = join(byUuid.mountPath, 'PIONEER', 'rekordbox');
	await mkdir(targetDir, { recursive: true });
	await mkdir(receiptDir, { recursive: true });

	const staged: Array<{ tmpPath: string; finalPath: string; track: UsbExportPlanRecord['tracks'][number] }> = [];
	const applying: UsbExportPlanRecord = {
		...plan,
		status: 'applying',
		updatedAt: new Date().toISOString()
	};
	const claimed = store.atomicTransitionUsbPlanStatus(plan.id, ['planned', 'rolled_back'], applying);
	if (!claimed) {
		throw new UsbExportError(
			'usb_plan_already_applying',
			`USB export plan "${plan.id}" is already applying or already applied.`,
			409
		);
	}

	try {
		for (let i = 0; i < plan.tracks.length; i++) {
			const track = plan.tracks[i];
			const safeName = `${String(i + 1).padStart(2, '0')}-${basename(track.sourcePath)}`;
			const finalPath = join(targetDir, safeName);
			const tmpPath = `${finalPath}.staging-${plan.id}.tmp`;

			if (options.simulateFailureAtTrackIndex === i) {
				throw new Error('simulated_usb_write_interruption');
			}
			await copyFile(track.sourcePath, tmpPath);
			staged.push({ tmpPath, finalPath, track });
		}

		const writtenFiles: Array<{ trackId: string; targetPath: string; sha256: string; byteLength: number }> = [];
		for (const item of staged) {
			await rename(item.tmpPath, item.finalPath);
			const readbackStat = await stat(item.finalPath);
			const readbackSha = await sha256File(item.finalPath);
			if (readbackSha !== item.track.sha256 || readbackStat.size !== item.track.byteLength) {
				throw new UsbExportError(
					'usb_readback_mismatch',
					`Independent readback mismatch for ${item.track.title}.`,
					500
				);
			}
			writtenFiles.push({
				trackId: item.track.id,
				targetPath: item.finalPath,
				sha256: readbackSha,
				byteLength: readbackStat.size
			});
		}

		await writeFile(
			join(targetDir, 'open-creator-usb-receipt.json'),
			JSON.stringify(
				{
					schema: 'open-creator-studio/usb-export-receipt/v1',
					planId: plan.id,
					planSha256: plan.planSha256,
					volumeId: plan.volumeId,
					writtenFiles,
					verifiedAt: new Date().toISOString()
				},
				null,
				2
			),
			'utf8'
		);

		const applied: UsbExportPlanRecord = {
			...applying,
			status: 'applied',
			error: undefined,
			rollbackManifest: { stagedCount: writtenFiles.length, targetDir },
			updatedAt: new Date().toISOString()
		};
		store.saveUsbExportPlan(applied);
		return { plan: applied, writtenFiles };
	} catch (err) {
		for (const item of staged) {
			await rm(item.tmpPath, { force: true }).catch(() => {});
		}
		const rolledBack: UsbExportPlanRecord = {
			...applying,
			status: 'rolled_back',
			error: err instanceof Error ? err.message : String(err),
			rollbackManifest: { cleanedTempFiles: staged.length },
			updatedAt: new Date().toISOString()
		};
		store.saveUsbExportPlan(rolledBack);
		if (err instanceof UsbExportError) throw err;
		throw new UsbExportError(
			'usb_write_interrupted_rolled_back',
			`USB export interrupted and rolled back cleanly: ${rolledBack.error}`,
			500
		);
	}
}

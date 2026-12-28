// SPDX-License-Identifier: MIT
// Unified Master QC + 3x3 Visual Contact Sheet Verification Gate (Sprint A4).

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
	assertPathWithinMediaRoots,
	MediaRootError,
	resolveMediaRoots,
	type MediaRootEntry
} from '@open-creator-studio/desktop-shell';
import { verifyMasterFile, type MasterQcReport } from '$lib/server/master-qc';
import { streamSha256File } from '$lib/server/process-guard';
import { resolveMediaRoot } from '$lib/server/studio-store';

export interface MasterPackVerificationResult {
	ok: boolean;
	filePath: string;
	sha256: string;
	contactSheetPath: string | null;
	qc: MasterQcReport;
}

function assertOutputPathWithinMediaRoots(
	targetPath: string,
	roots: ReadonlyArray<MediaRootEntry>
): string {
	if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
		throw new MediaRootError('media_root_path_invalid', 'Output media path is invalid.', 400);
	}
	const abs = resolve(targetPath);

	// Check for dangling symlinks on the target itself or any non-existent intermediate segments
	let probe = abs;
	while (!existsSync(probe)) {
		try {
			const st = lstatSync(probe);
			if (st.isSymbolicLink()) {
				throw new MediaRootError(
					'media_root_escape_refused',
					`Dangling symlink refused in media output path: ${probe}`,
					403
				);
			}
		} catch (err) {
			if (err instanceof MediaRootError) throw err;
		}
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}

	const checkedAncestor = assertPathWithinMediaRoots(probe, roots);
	if (probe === abs) {
		return checkedAncestor.realPath;
	}
	const rel = relative(probe, abs);
	if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
		throw new MediaRootError(
			'media_root_escape_refused',
			`Resolved media output path escapes configured media roots: ${abs}`,
			403
		);
	}
	const safeTarget = join(checkedAncestor.realPath, rel);
	const verifyRel = relative(checkedAncestor.realPath, safeTarget);
	if (verifyRel.startsWith('..') || isAbsolute(verifyRel)) {
		throw new MediaRootError(
			'media_root_escape_refused',
			`Resolved media output path escapes configured media roots: ${safeTarget}`,
			403
		);
	}
	return safeTarget;
}

/**
 * Runs strict full-file Master QC (`verifyMasterFile`: -xerror decode, BT.709, PTS/A-V sync,
 * EBU R128 loudness) AND optionally emits a 3x3 visual QA contact sheet for instant inspection.
 * Defaults `generateContactSheet` to `false` when `contactSheetPath` is omitted so passive QC
 * inspection stays strictly read-only by default.
 */
export async function verifyMasterPack(options: {
	videoPath: string;
	targetLufs?: number;
	requireBt709?: boolean;
	generateContactSheet?: boolean;
	contactSheetPath?: string;
}): Promise<MasterPackVerificationResult> {
	const roots = resolveMediaRoots(process.env, resolveMediaRoot());
	const checked = assertPathWithinMediaRoots(options.videoPath, roots);
	if (!existsSync(checked.realPath)) {
		throw new Error(`master_video_not_found:${options.videoPath}`);
	}

	const explicitSheetPath = options.contactSheetPath?.trim() || undefined;
	const shouldGenerateContactSheet =
		options.generateContactSheet ?? Boolean(explicitSheetPath);
	let validatedTarget: string | null = null;
	if (shouldGenerateContactSheet) {
		const rawTarget =
			explicitSheetPath ?? checked.realPath.replace(/\.[^.]+$/u, '-contact-3x3.jpg');
		validatedTarget = assertOutputPathWithinMediaRoots(rawTarget, roots);
	}

	const sha256 = await streamSha256File(checked.realPath);
	const qc = await verifyMasterFile(checked.realPath, {
		targetLufs: options.targetLufs,
		requireBt709: options.requireBt709 ?? true
	});
	if (await streamSha256File(checked.realPath) !== sha256) throw new Error('master_changed_during_qc');

	let contactSheetPath: string | null = null;
	if (validatedTarget && qc.videoStream.present) {
		mkdirSync(dirname(validatedTarget), { recursive: true });
		const dur = Math.max(1, qc.durationSeconds || 8);
		const sampleFps = (9 / dur).toFixed(4);
		const ffmpegBin = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
		const res = spawnSync(
			ffmpegBin,
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-y',
				'-i',
				checked.realPath,
				'-vf',
				`fps=${sampleFps},scale=426:240:force_original_aspect_ratio=decrease,pad=426:240:(ow-iw)/2:(oh-ih)/2,tile=3x3`,
				'-frames:v',
				'1',
				'-q:v',
				'3',
				validatedTarget
			],
			{ encoding: 'utf8', timeout: 60_000 }
		);
		if (res.status === 0 && existsSync(validatedTarget)) {
			contactSheetPath = validatedTarget;
		}
	}

	return {
		ok: qc.ok,
		filePath: checked.realPath,
		sha256,
		contactSheetPath,
		qc
	};
}

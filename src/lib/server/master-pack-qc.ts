// SPDX-License-Identifier: MIT
// Unified Master QC + 3x3 Visual Contact Sheet Verification Gate (Sprint A4).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
	assertPathWithinMediaRoots,
	resolveMediaRoots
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

/**
 * Runs strict full-file Master QC (`verifyMasterFile`: -xerror decode, BT.709, PTS/A-V sync,
 * EBU R128 loudness) AND optionally emits a 3x3 visual QA contact sheet for instant inspection.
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

	const [qc, sha256] = await Promise.all([
		verifyMasterFile(checked.realPath, {
			targetLufs: options.targetLufs,
			requireBt709: options.requireBt709 ?? true
		}),
		streamSha256File(checked.realPath)
	]);

	let contactSheetPath: string | null = null;
	if (options.generateContactSheet !== false && qc.videoStream.present) {
		const target =
			options.contactSheetPath ??
			checked.realPath.replace(/\.[^.]+$/u, '-contact-3x3.jpg');
		mkdirSync(dirname(target), { recursive: true });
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
				target
			],
			{ encoding: 'utf8', timeout: 60_000 }
		);
		if (res.status === 0 && existsSync(target)) {
			contactSheetPath = target;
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

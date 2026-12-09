// SPDX-License-Identifier: MIT
// Async, TTL-cached health & diagnostics endpoint for desktop shell, E2E, and studio doctor.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { RequestHandler } from './$types';
import { resolveCubiBearerToken } from '$lib/server/creator-cubi-client';
import { apiOk } from '$lib/server/http/api';
import { checkMediaRootStatus, getStudioStore } from '$lib/server/studio-store';
import { STUDIO_VERSION } from '$lib/server/version';

const execFileAsync = promisify(execFile);

type HwAccel = 'videotoolbox' | 'nvenc' | 'vaapi' | 'software' | 'unknown';

interface CachedProbe {
	expiresAt: number;
	hardwareAcceleration: HwAccel;
	ffmpegVersion: string | null;
}

let probeCache: CachedProbe | null = null;
const PROBE_TTL_MS = 60_000;

async function probeFfmpegAsync(): Promise<{ hardwareAcceleration: HwAccel; ffmpegVersion: string | null }> {
	if (probeCache && Date.now() < probeCache.expiresAt) {
		return {
			hardwareAcceleration: probeCache.hardwareAcceleration,
			ffmpegVersion: probeCache.ffmpegVersion
		};
	}

	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	let hardwareAcceleration: HwAccel = 'unknown';
	let ffmpegVersion: string | null = null;

	try {
		const [encRes, verRes] = await Promise.all([
			execFileAsync(ffmpegPath, ['-hide_banner', '-encoders'], { timeout: 2000 }),
			execFileAsync(ffmpegPath, ['-version'], { timeout: 1500 }).catch(() => ({ stdout: '' }))
		]);
		const encoders = encRes.stdout ?? '';
		const firstVerLine = (verRes.stdout ?? '').split('\n')[0]?.trim() || null;
		ffmpegVersion = firstVerLine;

		if (process.platform === 'darwin') {
			hardwareAcceleration = /\bh264_videotoolbox\b/u.test(encoders) ? 'videotoolbox' : 'software';
		} else if (process.platform === 'linux') {
			const vaapiDevice = process.env.OPEN_CREATOR_VAAPI_DEVICE?.trim() || '/dev/dri/renderD128';
			if (/\bh264_nvenc\b/u.test(encoders) && existsSync('/dev/nvidiactl')) {
				hardwareAcceleration = 'nvenc';
			} else if (/\bh264_vaapi\b/u.test(encoders) && existsSync(vaapiDevice)) {
				hardwareAcceleration = 'vaapi';
			} else {
				hardwareAcceleration = 'software';
			}
		} else if (process.platform === 'win32') {
			hardwareAcceleration = /\bh264_nvenc\b/u.test(encoders) ? 'nvenc' : 'software';
		} else {
			hardwareAcceleration = 'software';
		}
	} catch {
		hardwareAcceleration = 'unknown';
	}

	probeCache = {
		expiresAt: Date.now() + PROBE_TTL_MS,
		hardwareAcceleration,
		ffmpegVersion
	};
	return { hardwareAcceleration, ffmpegVersion };
}

export const GET: RequestHandler = async ({ locals }) => {
	const store = locals?.store ?? getStudioStore();
	const mediaRoot = checkMediaRootStatus();
	const cubiAuth = resolveCubiBearerToken().status;
	const { hardwareAcceleration, ffmpegVersion } = await probeFfmpegAsync();
	let sqliteWal = false;
	try {
		sqliteWal = String(store.sqlite.pragma('journal_mode', { simple: true })).toLowerCase() === 'wal';
	} catch {
		sqliteWal = false;
	}

	return apiOk(
		{
			service: 'open-creator-studio',
			version: STUDIO_VERSION,
			license: 'MIT',
			platform: process.platform,
			arch: process.arch,
			uptimeSeconds: Math.round(process.uptime()),
			hardwareAcceleration,
			ffmpegVersion,
			sqliteWal,
			mediaRoot,
			dbPath: store.dbPath,
			cubiAuth,
			checkedAt: new Date().toISOString()
		},
		{ requestId: locals?.requestId }
	);
};

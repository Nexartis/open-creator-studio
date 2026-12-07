// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { checkMediaRootStatus, getStudioStore } from '$lib/server/studio-store';
import { resolveCubiBearerToken } from '$lib/server/creator-cubi-client';

function probeHardwareAcceleration(): 'videotoolbox' | 'nvenc' | 'vaapi' | 'software' | 'unknown' {
	const ffmpegPath = process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg';
	try {
		const res = spawnSync(ffmpegPath, ['-hide_banner', '-encoders'], {
			encoding: 'utf8',
			timeout: 1500
		});
		if (res.status !== 0) return 'unknown';
		const encoders = res.stdout ?? '';
		if (process.platform === 'darwin') {
			return /\bh264_videotoolbox\b/u.test(encoders) ? 'videotoolbox' : 'software';
		}
		if (process.platform === 'linux') {
			const vaapiDevice = process.env.OPEN_CREATOR_VAAPI_DEVICE?.trim() || '/dev/dri/renderD128';
			if (/\bh264_nvenc\b/u.test(encoders) && existsSync('/dev/nvidiactl')) return 'nvenc';
			if (/\bh264_vaapi\b/u.test(encoders) && existsSync(vaapiDevice)) return 'vaapi';
			return 'software';
		}
		return 'software';
	} catch {
		return 'unknown';
	}
}

export const GET: RequestHandler = async () => {
	const store = getStudioStore();
	const mediaRoot = checkMediaRootStatus();
	const cubiAuth = resolveCubiBearerToken().status;

	return json({
		ok: true,
		service: 'open-creator-studio',
		version: '0.1.0',
		license: 'MIT',
		platform: process.platform,
		arch: process.arch,
		hardwareAcceleration: probeHardwareAcceleration(),
		mediaRoot,
		dbPath: store.dbPath,
		cubiAuth,
		checkedAt: new Date().toISOString()
	});
};

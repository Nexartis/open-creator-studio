// SPDX-License-Identifier: MIT
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { cloudOperations, cloudCatalog, type CloudOperation } from '@open-creator-studio/media-generation';

// The QA launcher owns this disposable tree. Never share a ledger or library with normal Studio.
export function cloudSandbox() {
	const root = process.env.OPEN_CREATOR_CLOUD_SANDBOX;
	if (!root) return false;
	const dir = realpathSync(root);
	if (
		dirname(dir) !== realpathSync(tmpdir()) ||
		!/ocs-e2e-sandbox-[\w-]+$/.test(dir) ||
		process.env.OPEN_CREATOR_DISABLE_OS_KEYRING !== '1' ||
		process.env.OPEN_CREATOR_MEDIA_ROOTS?.trim() ||
		process.env.NEXARTIS_MEDIA_ROOTS?.trim() ||
		process.env.FAL_KEY !== 'isolated-test-credential' ||
		realpathSync(resolve(process.env.OPEN_CREATOR_DATA_DIR || '.')) !== join(dir, 'data') ||
		realpathSync(resolve(process.env.OPEN_CREATOR_MEDIA_ROOT || '.')) !== join(dir, 'media')
	)
		throw Error('invalid_cloud_sandbox');
	return true;
}

// Fixed exercise values, never eligible for a live quote.
const demoRates = { '720p': 0.005, '1080p': 0.01, '1440p': 0.015 };
export const minimumVivixMicros = demoRates['720p'] * 5 * 1e6;
export const microsPerDemoCredit = 3000;
const sampleOperations = cloudOperations.map(
	(m): CloudOperation => ({
		...m,
		label: m.label + ' · Demo',
		...(m.id === 'vivix/w1.2/text-to-video'
			? {
					blocked: undefined,
					usdPerSecondHint: demoRates['720p'],
					ratesByResolution: demoRates
				}
			: {})
	})
);
export function operations() {
	return cloudSandbox() ? sampleOperations : cloudOperations;
}
export function catalog() {
	if (!cloudSandbox()) return cloudCatalog;
	return sampleOperations.map(({ endpoint: _endpoint, ...m }) => ({
		...m,
		status: m.blocked ? 'planned' : 'simulation',
		usdPerSecondHint: m.blocked ? null : m.usdPerSecondHint
	}));
}

export async function falFixture(url: string, init?: RequestInit) {
	if (!cloudSandbox()) throw Error('sandbox_required');
	if (init?.method === 'POST') {
		const response_url = url + '/requests/' + randomUUID();
		return Response.json({ response_url, status_url: response_url + '/status' });
	}
	return Response.json(url.endsWith('/status') ? { status: 'COMPLETED' } : { video: { url: sampleUrl } });
}

export const sampleUrl = 'https://sample.invalid/offline.webm';
// Only local FFmpeg input, independent of the prompt, attachment, and any remote URL.
export async function sampleVideo(url: string, seconds: number) {
	const root = process.env.OPEN_CREATOR_CLOUD_SANDBOX;
	if (
		!root ||
		!cloudSandbox() ||
		url !== sampleUrl ||
		!Number.isInteger(seconds) ||
		seconds < 1 ||
		seconds > 30
	)
		throw Error('invalid_sample');
	// Chromium builds without H.264 need WebM. A seekable output lets FFmpeg finalize
	// duration metadata before the same validation and import used for provider videos.
	const dir = await mkdtemp(join(root, 'sample-'));
	const path = join(dir, 'test.webm');
	try {
		await promisify(execFile)(
			process.env.OPEN_CREATOR_FFMPEG_PATH?.trim() || 'ffmpeg',
			[
				'-v',
				'error',
				'-nostdin',
				'-f',
				'lavfi',
				'-i',
				'testsrc2=size=480x270:rate=15',
				'-t',
				String(seconds),
				'-c:v',
				'libvpx-vp9',
				'-deadline',
				'realtime',
				'-cpu-used',
				'6',
				'-b:v',
				'550k',
				'-fs',
				String(8 * 1024 * 1024),
				path
			],
			{ timeout: 30000 }
		);
		return new Response(new Uint8Array(await readFile(path)), { headers: { 'content-type': 'video/webm' } });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// SPDX-License-Identifier: MIT
// Host adapter wiring `@open-creator-studio/agent-os/creator-owned-upload` into Open Creator Studio:
// - Confines local MP4 paths via `assertSafeMediaPath`
// - Pins target origin via `resolveTrustedCubiSiteOrigin`
// - Attaches Sentinel bearer auth from OS keyring (`resolveCubiBearerToken`)
// - Isolates 0o700 resumable checkpoints per studio data dir
// - Runs asynchronously on `studioJobRunner` (or synchronously when `async: false`).

import { statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
	normalizeOwnedMediaOrigin,
	selectOwnedMediaPartSize,
	uploadOwnedMedia,
	UploadError,
	type OwnedMediaAssetReceipt
} from '@open-creator-studio/agent-os/creator-owned-upload';
import {
	resolveCubiBearerToken,
	resolveTrustedCubiSiteOrigin
} from '$lib/server/creator-cubi-client';
import { studioJobRunner, type StudioJobRecord } from '$lib/server/job-runner';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';
import { streamSha256File } from '$lib/server/process-guard';
import { getStudioStore, resolveStudioDataDir } from '$lib/server/studio-store';
import { assertSafeMediaPath } from '$lib/server/timeline-render';

export interface StudioOwnedMediaUploadInput {
	siteUrl: string;
	localFilePath: string;
	fileName?: string;
	projectId?: string | null;
	partSizeBytes?: number;
	autoWaitOnRateLimit?: boolean;
	async?: boolean;
}

export type StudioOwnedMediaUploadResult =
	| { ok: true; async: true; job: StudioJobRecord; origin: string; partSizeBytes: number; sizeBytes: number }
	| { ok: true; async: false; origin: string; partSizeBytes: number; receipt: OwnedMediaAssetReceipt };

export async function runStudioOwnedMediaUpload(
	input: StudioOwnedMediaUploadInput
): Promise<StudioOwnedMediaUploadResult> {
	const store = getStudioStore();
	const originCheck = resolveTrustedCubiSiteOrigin(input.siteUrl, store);
	if (!originCheck.ok) {
		throw new Error(originCheck.error);
	}
	const origin = normalizeOwnedMediaOrigin(originCheck.origin);
	const safePath = assertSafeMediaPath(input.localFilePath);
	const st = statSync(safePath);
	if (!st.isFile() || st.size < 12) {
		throw new Error(`invalid_owned_media_file:${safePath}`);
	}

	const { token, status } = resolveCubiBearerToken(origin);
	if (!status.configured || !token) {
		throw new Error('creator_cubi_auth_required');
	}

	const fileName = (input.fileName?.trim() || basename(safePath)).trim();
	const partSizeBytes = selectOwnedMediaPartSize(st.size, input.partSizeBytes);
	const checkpointDir = join(resolveStudioDataDir(), 'owned-media-checkpoints');

	const authenticatedFetch = async (routePath: string, init: RequestInit): Promise<Response> => {
		const url = await assertSafeOutboundUrl(`${origin}${routePath}`, {
			resolveDns: true,
			allowOfflineDnsFailure: false
		}).catch(() => {
			throw new UploadError('DISPATCH_REFUSED');
		});
		if (url.origin !== origin) throw new UploadError('DISPATCH_REFUSED');
		const headers = new Headers(init.headers);
		headers.set('Authorization', `Bearer ${token}`);
		return fetch(url.href, {
			...init,
			headers,
			redirect: 'error'
		});
	};

	const executeUpload = async (
		signal?: AbortSignal,
		setProgress?: (pct: number) => void
	): Promise<OwnedMediaAssetReceipt> => {
		const sha256 = await streamSha256File(safePath);
		return uploadOwnedMedia({
			origin,
			path: safePath,
			size: st.size,
			sha256,
			name: fileName,
			checkpointDir,
			partSizeBytes,
			fetch: authenticatedFetch,
			signal,
			autoWaitOnRateLimit: input.autoWaitOnRateLimit === true,
			onProgress: (ev) => {
				if (!setProgress) return;
				if (ev.phase === 'checking') setProgress(5);
				else if (ev.phase === 'uploading') {
					const ratio = ev.size > 0 ? ev.confirmedBytes / ev.size : 0;
					setProgress(10 + Math.round(ratio * 70));
				} else if (ev.phase === 'verifying') setProgress(90);
				else if (ev.phase === 'done') setProgress(100);
			}
		});
	};

	if (input.async !== false) {
		const { job } = studioJobRunner.enqueue({
			kind: 'owned_media_upload',
			lane: 'default',
			projectId: input.projectId ?? null,
			payload: {
				origin,
				fileName,
				sizeBytes: st.size,
				partSizeBytes
			},
			run: ({ signal, setProgress }) => executeUpload(signal, setProgress)
		});
		return {
			ok: true,
			async: true,
			job,
			origin,
			partSizeBytes,
			sizeBytes: st.size
		};
	}

	const receipt = await executeUpload();
	return {
		ok: true,
		async: false,
		origin,
		partSizeBytes,
		receipt
	};
}

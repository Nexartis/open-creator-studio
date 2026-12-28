// SPDX-License-Identifier: MIT
import { existsSync, statSync } from 'node:fs';
import { assertPathWithinMediaRoots } from '@open-creator-studio/desktop-shell';
import { resolveAllAuthorizedMediaRoots } from './linked-folders';
import { streamSha256File } from './process-guard';
import type { StudioStore } from './studio-store';
import { renderTimingKey } from './timeline-cues';
import { sameUploadSource, uploadSourceStamp } from './verified-upload';

function outputKey(path: string) {
	return `studio_output:${renderTimingKey('reserved', path)}`;
}

// Mark the intended output before invoking the encoder. Hold partial files even on failure.
export function reserveOutput(store: StudioStore, path: string) {
	store.setMeta(outputKey(path), 'hold');
}

export async function rememberOutput(store: StudioStore, path: string) {
	if (!existsSync(path)) return;
	const { realPath } = assertPathWithinMediaRoots(path, resolveAllAuthorizedMediaRoots());
	const stat = statSync(realPath, { bigint: true });
	if (!stat.size) return;
	const stamp = uploadSourceStamp(stat);
	const sha256 = await streamSha256File(realPath);
	store.rememberDerivative(sha256);
	if (!sameUploadSource(realPath, stamp)) throw new Error('mastering_output_changed');
	return { realPath, sha256, stamp };
}

export function allowWave(
	store: StudioStore, path: string, projectId: string, revision: number, sha256: string, buses: string[]
) {
	store.setMeta(outputKey(path), JSON.stringify([projectId, revision, sha256, buses]));
}

export function waveBuses(store: StudioStore, path: string): string[] | undefined {
	const raw = store.getMeta(outputKey(path));
	if (!raw || raw === 'hold') return undefined;
	try {
		const buses: unknown = JSON.parse(raw)?.[3];
		return Array.isArray(buses) && buses.length && buses.every((b) => ['music', 'voice', 'sfx'].includes(b))
			? buses : undefined;
	} catch {
		return undefined;
	}
}

// An exact registered full WAV may be sent after checking its current edit and inputs.
// Copies never acquire the authority of a master via a new path or a new file name.
export function canSendWithoutRenderReceipt(store: StudioStore, path: string, projectId: string | undefined, sha256: string) {
	const receipt = store.getMeta(outputKey(path));
	if (!receipt) return !store.isDerivative(sha256);
	if (!projectId || receipt === 'hold') return false;
	const { revision } = store.getTimeline(projectId, { initialize: false });
	const binding = store.getMeta(renderTimingKey(projectId, path));
	const buses = waveBuses(store, path);
	return Boolean(buses) && receipt === JSON.stringify([projectId, revision, sha256, buses]) &&
		Boolean(binding?.startsWith(`sources-v1:${revision}:${sha256}:`) && !binding.endsWith(':hold'));
}

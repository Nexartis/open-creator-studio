// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { statSync, type BigIntStats } from 'node:fs';
import { stat, open } from 'node:fs/promises';
import { assertPathWithinMediaRoots } from '@open-creator-studio/desktop-shell';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import type { StudioStore } from '$lib/server/studio-store';
import { waveBuses } from './wav-receipt';
import { planContributions, renderTimingKey } from '$lib/server/timeline-cues';
import type { SourceCheck, StudioTimeline } from '$lib/studio/types';

type Imports = ReturnType<StudioStore['listProjectAttributionWithAssets']>;
type Observation = { path: string; digest: string; stamp: string };
export type SourceObservations = ReadonlyMap<string, Observation | null>;

function digest(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const stamp = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
type Roots = ReturnType<typeof resolveAllAuthorizedMediaRoots>;

// Check again after the last asynchronous read. A source or linked folder may have changed meanwhile.
function stillCurrent(path: string, observation: Observation, roots: Roots) {
	try {
		const { realPath } = assertPathWithinMediaRoots(path, roots);
		return realPath === observation.path && stamp(statSync(realPath, { bigint: true })) === observation.stamp;
	} catch {
		return false;
	}
}

// Match catalog paths to the timeline's spelling, including aliases of a linked root.
// Keep every matching grant so that ambiguous records remain visible and stop attribution.
export function contributingImports(timeline: StudioTimeline, imports: Imports, buses?: readonly string[]): Imports {
	if (!imports.length) return [];
	const roots = resolveAllAuthorizedMediaRoots();
	const aliases = new Map<string, Set<string>>();
	const paths = new Set(planContributions(timeline, buses).rows.map(({ clip }) => clip.sourcePath));
	for (const path of paths) {
		try {
			const { realPath } = assertPathWithinMediaRoots(path, roots);
			const names = aliases.get(realPath) ?? new Set<string>();
			names.add(path);
			aliases.set(realPath, names);
		} catch {
			// observeSources marks unavailable contributors separately.
		}
	}
	const matched: Imports = [];
	for (const record of imports) {
		if (!record.assetOutputPath) continue;
		try {
			const { realPath } = assertPathWithinMediaRoots(record.assetOutputPath, roots);
			for (const path of aliases.get(realPath) ?? []) matched.push({ ...record, assetOutputPath: path });
		} catch {
			if (paths.has(record.assetOutputPath)) matched.push(record);
		}
	}
	return matched;
}

// An observation describes one file, not the identity of the owner or a license.
async function observe(path: string): Promise<Observation | null> {
	const first = await stat(path, { bigint: true });
	if (!first.isFile() || first.size <= 0n) return null;
	const file = await open(path, 'r');
	try {
		const before = stamp(first);
		if (stamp(await file.stat({ bigint: true })) !== before) return null;
		const hash = createHash('sha256');
		for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
		if (stamp(await file.stat({ bigint: true })) !== before) return null;
		if (stamp(await stat(path, { bigint: true })) !== before) return null;
		return { path, digest: hash.digest('hex'), stamp: before };
	} finally {
		await file.close();
	}
}

/** Stream each distinct file once per pass, without loading full clips or copying media. */
export async function observeSources(timeline: StudioTimeline, buses?: readonly string[]): Promise<SourceObservations> {
	const roots = resolveAllAuthorizedMediaRoots();
	const byPath = new Map<string, Observation | null>();
	const observed = new Map<string, Observation | null>();
	for (const { clip } of planContributions(timeline, buses).rows) {
		const path = clip.sourcePath;
		if (observed.has(path)) continue;
		try {
			const { realPath } = assertPathWithinMediaRoots(path, roots);
			if (!byPath.has(realPath)) byPath.set(realPath, await observe(realPath));
			observed.set(path, byPath.get(realPath) ?? null);
		} catch {
			// The ordinary renderer still enforces media access independently.
			observed.set(path, null);
		}
	}
	return observed;
}

function recordsByPath(imports: Imports) {
	const records = new Map<string, Imports[number] | null>();
	for (const item of imports) {
		const path = item.assetOutputPath;
		if (path) records.set(path, records.has(path) ? null : item);
	}
	return records;
}

/** Compare the render's two observations, or recompute its reference at publication. */
export function reviewSources(
	timeline: StudioTimeline,
	current: Imports,
	observed: SourceObservations,
	initial?: { imports: Imports; observations: SourceObservations },
	buses?: readonly string[]
) {
	const roots = resolveAllAuthorizedMediaRoots();
	const freshness = new Map<string, boolean>();
	const records = recordsByPath(current);
	const original = initial && recordsByPath(initial.imports);
	const checks: SourceCheck[] = [];
	const inputs = planContributions(timeline, buses).rows.map(({ clip, ...interval }) => {
		const path = clip.sourcePath;
		const now = observed.get(path);
		const before = initial?.observations.get(path);
		const record = records.get(path);
		if (now && !freshness.has(path)) freshness.set(path, stillCurrent(path, now, roots));
		let check: SourceCheck;
		if (!now || (initial && !before)) check = 'unavailable';
		else if (!freshness.get(path)) check = 'changed';
		else if (
			before &&
			(before.path !== now.path || before.stamp !== now.stamp || before.digest !== now.digest)
		)
			check = 'changed';
		else if (
			original &&
			digest([original.has(path), original.get(path)]) !== digest([records.has(path), record])
		)
			check = 'changed';
		else if (record === undefined) check = 'local';
		else if (
			!record ||
			record.grant.projectId !== timeline.projectId ||
			record.assetSha256 !== now.digest ||
			record.grant.importedSha256 !== now.digest
		)
			check = 'conflict';
		else check = 'matched';
		checks.push(check);
		// Keep the receipt pathless. The catalog record includes the original asset and grant IDs.
		return [interval, clip.id, now?.digest, record ?? null];
	});
	const valid = checks.every((check) => check === 'matched' || check === 'local');
	return { checks, fingerprint: valid ? digest([timeline.projectId, timeline.id, inputs]) : null };
}

export function sourceBinding(revision: number, sha256: string, fingerprint: string | null) {
	return `sources-v1:${revision}:${sha256}:${fingerprint ?? 'hold'}`;
}

export const changedSourceMessage =
	'Source media or import evidence changed. Check the sources and render again before attribution.';

/** Only known Studio masters have a source reference. Other files retain their external edit list. */
export async function observeMasterInputs(
	store: StudioStore,
	projectId: string,
	canonicalPath: string
): Promise<SourceObservations | undefined> {
	const binding = store.getMeta(renderTimingKey(projectId, canonicalPath));
	if (!binding?.startsWith('sources-v1:')) return undefined;
	const timeline = store.getTimeline(projectId);
	if (!binding.startsWith(`sources-v1:${timeline.revision}:`) || binding.endsWith(':hold')) {
		throw new Error(changedSourceMessage);
	}
	return observeSources(timeline, waveBuses(store, canonicalPath));
}

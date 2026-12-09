// SPDX-License-Identifier: MIT
// Reference-counted media integrity audit & safe orphan garbage collector.
// Never deletes any file referenced by projects, scenes, timelines, local_assets, or render_receipts.

import { existsSync, readdirSync, statSync, unlinkSync, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { getStudioStore, resolveMediaRoot, type StudioStore } from './studio-store';

export interface MediaAuditReport {
	mediaRoot: string;
	trackedPaths: number;
	missingFiles: string[];
	orphanCandidates: Array<{ path: string; bytes: number; ageHours: number }>;
	reclaimedFiles: string[];
	reclaimedBytes: number;
}

function collectFilesRecursive(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	let entries: Dirent[] = [];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			collectFilesRecursive(full, out);
		} else if (entry.isFile()) {
			out.push(resolve(full));
		}
	}
	return out;
}

export function auditAndGcMediaRoot(options?: {
	store?: StudioStore;
	mediaRoot?: string;
	dryRun?: boolean;
	minAgeHours?: number;
}): MediaAuditReport {
	const store = options?.store ?? getStudioStore();
	const mediaRoot = resolve(options?.mediaRoot ?? resolveMediaRoot());
	const dryRun = options?.dryRun ?? true;
	const minAgeHours = Math.max(0, options?.minAgeHours ?? 24);
	const referenced = new Set<string>();

	const addRef = (p: string | null | undefined) => {
		if (p && p.trim()) referenced.add(resolve(p));
	};

	const projects = store.listProjects({ limit: 500 });
	for (const proj of projects) {
		for (const sc of proj.scenes) {
			addRef(sc.audioPath);
			addRef(sc.audioProxyPath);
			addRef(sc.peaksPath);
			addRef(sc.renderedVisualPath);
		}
		const tl = store.getTimeline(proj.id);
		addRef(tl.lastMasterPath);
		for (const vc of tl.videoClips) addRef(vc.sourcePath);
		for (const ac of tl.audioClips) addRef(ac.sourcePath);
		for (const assetPath of store.listAllProjectAssetPaths(proj.id)) {
			addRef(assetPath);
		}
		for (const receipt of store.listRenderReceipts(proj.id, { limit: 500 })) {
			addRef(receipt.outputPath);
			addRef(receipt.audioProxyPath);
			addRef(receipt.peaksPath);
		}
	}

	const missingFiles: string[] = [];
	for (const refPath of referenced) {
		if (!existsSync(refPath)) missingFiles.push(refPath);
	}

	const projectsDir = join(mediaRoot, 'projects');
	const allDiskFiles = collectFilesRecursive(projectsDir);
	const nowMs = Date.now();
	const orphanCandidates: MediaAuditReport['orphanCandidates'] = [];
	const reclaimedFiles: string[] = [];
	let reclaimedBytes = 0;

	for (const diskPath of allDiskFiles) {
		if (referenced.has(diskPath)) continue;
		try {
			const info = statSync(diskPath);
			const ageHours = Number(((nowMs - info.mtimeMs) / 3_600_000).toFixed(2));
			if (ageHours < minAgeHours) continue;
			orphanCandidates.push({ path: diskPath, bytes: info.size, ageHours });
			if (!dryRun) {
				unlinkSync(diskPath);
				reclaimedFiles.push(diskPath);
				reclaimedBytes += info.size;
			}
		} catch {
			// skip raced file
		}
	}

	return {
		mediaRoot,
		trackedPaths: referenced.size,
		missingFiles,
		orphanCandidates,
		reclaimedFiles,
		reclaimedBytes
	};
}

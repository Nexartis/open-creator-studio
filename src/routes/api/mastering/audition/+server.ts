// SPDX-License-Identifier: MIT
// Instant 12-second A/B Dry vs. Wet Mastering Audition API (`POST /api/mastering/audition`).

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { MasteringProfileId } from '$lib/studio/types';
import {
	mixAndMasterTimelineAudio,
	type BusControlState
} from '$lib/server/audio-mastering-service';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';

function pruneOldAuditions(dir: string, keepCount = 24): void {
	try {
		const entries = readdirSync(dir)
			.filter((name) => name.startsWith('audition-') && name.endsWith('.wav'))
			.map((name) => {
				const full = join(dir, name);
				return { full, mtimeMs: statSync(full).mtimeMs };
			})
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
		for (const stale of entries.slice(keepCount)) {
			rmSync(stale.full, { force: true });
		}
	} catch {
		// Best-effort pruning
	}
}

export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json().catch(() => null)) as {
		projectId?: unknown;
		profileId?: unknown;
		startSec?: unknown;
		durationSec?: unknown;
		busControl?: BusControlState;
	} | null;

	const projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
	if (!projectId) {
		return json({ ok: false, error: 'project_id_required' }, { status: 400 });
	}

	const store = getStudioStore();
	const project = store.getProject(projectId);
	if (!project) {
		return json({ ok: false, error: 'project_not_found', projectId }, { status: 404 });
	}

	const timeline = store.getTimeline(projectId);
	const fallbackAudio =
		project.scenes.find((s) => s.audioPath && existsSync(s.audioPath))?.audioPath ??
		project.scenes.find((s) => s.audioProxyPath && existsSync(s.audioProxyPath))?.audioProxyPath ??
		store
			.listLocalAssets(projectId)
			.find((a) => (a.kind === 'audio' || a.kind === 'video') && existsSync(a.outputPath))
			?.outputPath ??
		store.listRenderReceipts(projectId).find((r) => existsSync(r.outputPath))?.outputPath ??
		null;

	const startSec = Number.isFinite(Number(body?.startSec)) ? Math.max(0, Number(body?.startSec)) : 0;
	const durationSec = Number.isFinite(Number(body?.durationSec))
		? Math.max(4, Math.min(20, Number(body?.durationSec)))
		: 12;

	const auditionsDir = join(resolveMediaRoot(), 'projects', project.slug, 'auditions');
	mkdirSync(auditionsDir, { recursive: true });
	const stamp = Date.now();
	const wetWavPath = join(auditionsDir, `audition-wet-${stamp}.wav`);
	const dryWavPath = join(auditionsDir, `audition-dry-${stamp}.wav`);

	try {
		const res = await mixAndMasterTimelineAudio({
			timeline,
			fallbackAudioPath: fallbackAudio,
			profileId: (typeof body?.profileId === 'string' ? body.profileId : undefined) as
				| MasteringProfileId
				| undefined,
			outputWavPath: wetWavPath,
			dryWavPath,
			windowStartSec: startSec,
			windowDurationSec: durationSec,
			bitDepth: 16,
			busControl: body?.busControl
		});

		pruneOldAuditions(auditionsDir);

		return json({
			ok: true,
			windowStartSec: startSec,
			windowDurationSec: durationSec,
			wetUrl: '/api/media?path=' + encodeURIComponent(res.outputWavPath),
			dryUrl: res.dryWavPath ? '/api/media?path=' + encodeURIComponent(res.dryWavPath) : null,
			...res
		});
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

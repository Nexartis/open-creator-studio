// SPDX-License-Identifier: MIT
// Full-Length Mastered WAV Render API (`POST /api/mastering/render`).

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertPathWithinMediaRoots } from '@open-creator-studio/desktop-shell';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { LocalAssetRecord, MasteringProfileId } from '$lib/studio/types';
import {
	activeMasteringBuses,
	mixAndMasterTimelineAudio,
	type BusControlState
} from '$lib/server/audio-mastering-service';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import { contributingImports, observeSources, reviewSources, sourceBinding } from '$lib/server/master-sources';
import { renderTimingKey } from '$lib/server/timeline-cues';
import { sameUploadSource } from '$lib/server/verified-upload';
import { allowWave, rememberOutput, reserveOutput } from '$lib/server/wav-receipt';

export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json().catch(() => null)) as {
		projectId?: unknown;
		profileId?: unknown;
		bitDepth?: unknown;
		label?: unknown;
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

	const bitDepth: 16 | 24 = body?.bitDepth === 16 ? 16 : 24;
	const rendersDir = join(resolveMediaRoot(), 'projects', project.slug, 'renders');
	mkdirSync(rendersDir, { recursive: true });
	// The receipt, returned path and upload check must use the same physical directory.
	const outputDir = assertPathWithinMediaRoots(rendersDir, resolveAllAuthorizedMediaRoots()).realPath;
	const outputWavPath = join(outputDir, `master-audio-${randomUUID()}.wav`);
	reserveOutput(store, outputWavPath);

	try {
		const buses = activeMasteringBuses(body?.busControl);
		const initial = {
			imports: contributingImports(timeline, store.listProjectAttributionWithAssets(projectId), buses),
			observations: await observeSources(timeline, buses)
		};
		const res = await mixAndMasterTimelineAudio({
			timeline,
			profileId: (typeof body?.profileId === 'string' ? body.profileId : undefined) as
				| MasteringProfileId
				| undefined,
			outputWavPath,
			bitDepth,
			busControl: body?.busControl
		});

		const observed = await observeSources(timeline, buses);
		const output = await rememberOutput(store, outputWavPath);
		if (!output || output.sha256 !== res.sha256) throw new Error('mastering_output_changed');
		if (!res.compliancePass) {
			return json({ ok: false, error: 'mastering_out_of_spec', ...res }, { status: 422 });
		}
		const { sha256, realPath, stamp } = output;
		const customLabel = typeof body?.label === 'string' ? body.label.trim() : '';
		const promptLabel =
			customLabel ||
			`${project.title} · Master (${res.probe.integratedLufs.toFixed(1)} LUFS · ${bitDepth}-bit WAV)`;

		const asset: LocalAssetRecord = {
			id: `master-${randomUUID().slice(0, 12)}`,
			projectId: project.id,
			sceneId: project.scenes[0]?.id ?? null,
			engine: res.engine,
			kind: 'audio',
			prompt: promptLabel,
			outputPath: res.outputWavPath,
			sha256,
			durationSeconds: res.probe.durationSec,
			elapsedSeconds: Number((res.elapsedMs / 1000).toFixed(2)),
			hearted: false,
			meta: {
				mastered: true,
				timelineRevision: timeline.revision,
				targetLufs: res.profile.targetLufs,
				busControl: {
					musicMuted: Boolean(body?.busControl?.musicMuted), musicSolo: Boolean(body?.busControl?.musicSolo),
					voiceMuted: Boolean(body?.busControl?.voiceMuted), voiceSolo: Boolean(body?.busControl?.voiceSolo),
					sfxMuted: Boolean(body?.busControl?.sfxMuted), sfxSolo: Boolean(body?.busControl?.sfxSolo)
				},
				engine: res.engine,
				profile: res.profile.id,
				bitDepth,
				sampleRate: res.probe.sampleRate,
				integratedLufs: res.probe.integratedLufs,
				truePeakDbtp: res.probe.truePeakDbtp,
				lraLu: res.probe.lraLu,
				compliancePass: res.compliancePass
			},
			createdAt: new Date().toISOString()
		};
		store.runTransaction(() => {
			const { revision } = store.getTimeline(projectId);
			const imports = contributingImports(timeline, store.listProjectAttributionWithAssets(projectId), buses);
			const { fingerprint } = reviewSources(timeline, imports, observed, initial, buses);
			if (!revision || revision !== timeline.revision || !fingerprint) throw new Error('mastering_edit_changed');
			if (!sameUploadSource(realPath, stamp)) throw new Error('mastering_output_changed');
			store.setMeta(renderTimingKey(projectId, realPath), sourceBinding(revision, sha256, fingerprint));
			allowWave(store, realPath, projectId, revision, sha256, buses);
			store.saveLocalAsset(asset);
		});

		return json({
			ok: true,
			asset,
			url: `/api/media?path=${encodeURIComponent(res.outputWavPath)}`,
			...res
		});
	} catch (err) {
		await rememberOutput(store, outputWavPath);
		return json(
			{ ok: false, error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

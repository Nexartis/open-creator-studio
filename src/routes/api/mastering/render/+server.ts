// SPDX-License-Identifier: MIT
// Full-Length Mastered WAV Render API (`POST /api/mastering/render`).

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { LocalAssetRecord, MasteringProfileId } from '$lib/studio/types';
import {
	mixAndMasterTimelineAudio,
	type BusControlState
} from '$lib/server/audio-mastering-service';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';

async function sha256File(filePath: string): Promise<string> {
	return new Promise((resolveHash, rejectHash) => {
		const hash = createHash('sha256');
		const stream = createReadStream(filePath);
		stream.on('data', (chunk) => hash.update(chunk));
		stream.on('end', () => resolveHash(hash.digest('hex')));
		stream.on('error', rejectHash);
	});
}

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
	const fallbackAudio =
		project.scenes.find((s) => s.audioPath && existsSync(s.audioPath))?.audioPath ??
		project.scenes.find((s) => s.audioProxyPath && existsSync(s.audioProxyPath))?.audioProxyPath ??
		store
			.listLocalAssets(projectId)
			.find((a) => (a.kind === 'audio' || a.kind === 'video') && existsSync(a.outputPath))
			?.outputPath ??
		store.listRenderReceipts(projectId).find((r) => existsSync(r.outputPath))?.outputPath ??
		null;

	const bitDepth: 16 | 24 = body?.bitDepth === 16 ? 16 : 24;
	const rendersDir = join(resolveMediaRoot(), 'projects', project.slug, 'renders');
	mkdirSync(rendersDir, { recursive: true });
	const outputWavPath = join(rendersDir, `master-audio-${Date.now()}.wav`);

	try {
		const res = await mixAndMasterTimelineAudio({
			timeline,
			fallbackAudioPath: fallbackAudio,
			profileId: (typeof body?.profileId === 'string' ? body.profileId : undefined) as
				| MasteringProfileId
				| undefined,
			outputWavPath,
			bitDepth,
			busControl: body?.busControl
		});

		const sha256 = await sha256File(res.outputWavPath);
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
			durationSeconds: Number(res.probe.durationSec.toFixed(2)),
			elapsedSeconds: Number((res.elapsedMs / 1000).toFixed(2)),
			hearted: false,
			meta: {
				mastered: true,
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
		store.saveLocalAsset(asset);

		return json({
			ok: true,
			asset,
			url: '/api/media?path=' + encodeURIComponent(res.outputWavPath),
			...res
		});
	} catch (err) {
		return json(
			{ ok: false, error: err instanceof Error ? err.message : String(err) },
			{ status: 500 }
		);
	}
};

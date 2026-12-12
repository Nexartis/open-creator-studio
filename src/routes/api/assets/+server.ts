// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { RequestHandler } from './$types';
import { getStudioStore, resolveMediaRoot } from '$lib/server/studio-store';
import { streamSha256File } from '$lib/server/process-guard';
import type { LocalAssetKind, LocalAssetRecord } from '$lib/studio/types';

const ALLOWED_EXTS: Record<string, LocalAssetKind> = {
	'.png': 'image',
	'.jpg': 'image',
	'.jpeg': 'image',
	'.webp': 'image',
	'.mp4': 'video',
	'.webm': 'video',
	'.mov': 'video',
	'.wav': 'audio',
	'.m4a': 'audio',
	'.mp3': 'audio',
	'.flac': 'audio'
};

export const GET: RequestHandler = async ({ url }) => {
	const projectId = url.searchParams.get('projectId')?.trim() || undefined;
	const sceneId = url.searchParams.get('sceneId')?.trim() || undefined;
	const assets = getStudioStore().listLocalAssets(projectId, sceneId);
	return json({ ok: true, assets });
};

export const POST: RequestHandler = async ({ request }) => {
	const ct = request.headers.get('content-type') || '';

	if (ct.includes('multipart/form-data')) {
		const form = await request.formData();
		const file = form.get('file');
		const projectId = String(form.get('projectId') ?? 'proj-creator-launch');
		const sceneId = String(form.get('sceneId') ?? '') || null;
		if (!(file instanceof File)) {
			return json({ ok: false, error: 'file_required' }, { status: 400 });
		}
		const ext = extname(file.name).toLowerCase();
		const kind = ALLOWED_EXTS[ext];
		if (!kind) {
			return json({ ok: false, error: `unsupported_extension:${ext}` }, { status: 415 });
		}
		const store = getStudioStore();
		const project = store.getProject(projectId);
		if (!project) return json({ ok: false, error: 'project_not_found' }, { status: 404 });

		const outDir = join(resolveMediaRoot(), 'projects', project.slug, 'imports');
		mkdirSync(outDir, { recursive: true });
		const stem = file.name
			.slice(0, Math.max(1, file.name.length - ext.length))
			.replace(/[^a-zA-Z0-9._-]/g, '_')
			.slice(0, 72);
		const safeName = `${stem}${ext}`;
		const outPath = join(outDir, `${Date.now()}-${safeName}`);
		const bytes = Buffer.from(await file.arrayBuffer());
		writeFileSync(outPath, bytes);

		const asset: LocalAssetRecord = {
			id: randomUUID(),
			projectId: project.id,
			sceneId,
			engine: 'local-import',
			kind,
			prompt: `Imported ${file.name}`,
			outputPath: outPath,
			sha256: await streamSha256File(outPath),
			durationSeconds: 0,
			elapsedSeconds: 0,
			hearted: false,
			meta: { originalName: file.name, byteSize: bytes.byteLength },
			createdAt: new Date().toISOString()
		};
		store.saveLocalAsset(asset);
		return json({ ok: true, asset });
	}

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}

	if (body.action === 'heart') {
		const assetId = String(body.assetId ?? '');
		const hearted = Boolean(body.hearted);
		const ok = getStudioStore().setAssetHearted(assetId, hearted);
		return json({ ok, assetId, hearted }, { status: ok ? 200 : 404 });
	}

	return json({ ok: false, error: 'unsupported_asset_action' }, { status: 400 });
};

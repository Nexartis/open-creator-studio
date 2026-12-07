// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	checkAndIngestAethrJob,
	getAethrStatus,
	quoteAethrCreation,
	saveAethrToken,
	submitAethrCreation
} from '$lib/server/aethr-client';

export const GET: RequestHandler = async () => {
	return json({ ok: true, ...(await getAethrStatus()) });
};

export const POST: RequestHandler = async ({ request }) => {
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ ok: false, error: 'invalid_json' }, { status: 400 });
	}

	const action = String(body.action ?? '').trim();

	if (action === 'save_key') {
		const saved = saveAethrToken(String(body.token ?? ''));
		if (!saved.ok) return json(saved, { status: 400 });
		return json({ ok: true, ...(await getAethrStatus()) });
	}

	if (action === 'quote') {
		const prompt = String(body.prompt ?? '').trim();
		const model = String(body.model ?? 'MusicGen v6').trim();
		const lyrics = typeof body.lyrics === 'string' ? body.lyrics : undefined;
		const instrumental = typeof body.instrumental === 'boolean' ? body.instrumental : undefined;
		const aspect = typeof body.aspect === 'string' ? body.aspect : undefined;
		if (!prompt) return json({ ok: false, error: 'prompt_required' }, { status: 400 });
		const res = await quoteAethrCreation({ model, prompt, lyrics, instrumental, aspect });
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'generate') {
		const quoteId = String(body.quoteId ?? '').trim();
		if (!quoteId) return json({ ok: false, error: 'quoteId_required' }, { status: 400 });
		const res = await submitAethrCreation(quoteId);
		return json(res, { status: res.ok ? 200 : 400 });
	}

	if (action === 'poll_ingest') {
		const jobId = String(body.jobId ?? '').trim();
		const projectId = String(body.projectId ?? 'proj-creator-launch').trim();
		const sceneId = typeof body.sceneId === 'string' ? body.sceneId : null;
		const prompt = String(body.prompt ?? 'AethrMusik creation').trim();
		if (!jobId) return json({ ok: false, error: 'jobId_required' }, { status: 400 });
		const res = await checkAndIngestAethrJob({ jobId, projectId, sceneId, prompt });
		return json(res, { status: res.ok ? 200 : 400 });
	}

	return json({ ok: false, error: `unsupported_aethr_action:${action}` }, { status: 400 });
};

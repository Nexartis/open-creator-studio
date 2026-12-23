// SPDX-License-Identifier: MIT
import { z } from 'zod';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { guardOperatorControlRequest } from '$lib/server/loopback-guard';
import { AppError } from '$lib/server/http/api';
import { listEditorNotes, mutateEditorNotes } from '$lib/server/editor-notes';

const command = z.strictObject({ expectedRevision: z.number().int().nonnegative(), change: z.unknown() });
const reply = (body: unknown, status = 200) =>
	json(body, { status, headers: { 'cache-control': 'no-store' } });

const handle: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event);
	if (blocked) return blocked;
	const id = event.url.searchParams.get('projectId');
	if (!id || id.length > 120) return reply({ ok: false, error: 'project_required' }, 400);
	try {
		const { request } = event;
		if (request.method === 'GET') return reply({ ok: true, ...listEditorNotes(id) });
		if (
			request.method !== 'POST' ||
			request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json'
		)
			return reply({ ok: false, error: 'invalid_request' }, 400);
		const limit = 16384;
		if (Number(request.headers.get('content-length')) > limit)
			return reply({ ok: false, error: 'invalid_request' }, 413);
		const reader = request.body?.getReader();
		if (!reader) return reply({ ok: false, error: 'invalid_request' }, 400);
		const chunks: Buffer[] = [];
		let bytes = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.length;
			if (bytes > limit) {
				await reader.cancel();
				return reply({ ok: false, error: 'invalid_request' }, 413);
			}
			chunks.push(Buffer.from(value));
		}
		let raw: unknown;
		try {
			raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		} catch {
			return reply({ ok: false, error: 'invalid_request' }, 400);
		}
		const parsed = command.safeParse(raw);
		if (!parsed.success) return reply({ ok: false, error: 'invalid_request' }, 400);
		const { expectedRevision, change } = parsed.data;
		return reply({ ok: true, ...mutateEditorNotes(id, expectedRevision, change) });
	} catch (err) {
		if (err instanceof AppError) return reply({ ok: false, error: err.code }, err.httpStatus);
		return reply({ ok: false, error: 'notes_unavailable' }, 503);
	}
};
export const GET = handle;
export const POST = handle;

// SPDX-License-Identifier: MIT
import { json } from '@sveltejs/kit';
import { guardOperatorControlRequest } from '$lib/server/loopback-guard';
import { manageVivix, vivixCommand, vivixConnection } from '$lib/server/vivix-connection';
import type { RequestHandler } from './$types';

const reply = (data: unknown, status = 200) =>
	json(data, { status, headers: { 'cache-control': 'no-store' } });
const unavailable = () =>
	reply({ ok: false, error: 'Vivix settings unavailable. Refresh before retrying.' }, 503);

export const GET: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event);
	if (blocked) return blocked;
	try {
		return reply({ ok: true, connection: vivixConnection() });
	} catch {
		return unavailable();
	}
};

async function commandBody(request: Request) {
	const reader = request.body?.getReader();
	if (!reader) return null;
	let size = 0;
	const chunks: Buffer[] = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 4096) return null;
			chunks.push(Buffer.from(value));
		}
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		return null;
	} finally {
		await reader.cancel().catch(() => {});
	}
}

export const POST: RequestHandler = async (event) => {
	const blocked = guardOperatorControlRequest(event);
	if (blocked) return blocked;
	if (
		event.request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
		Number(event.request.headers.get('content-length')) > 4096
	)
		return reply({ ok: false, error: 'Invalid Vivix request.' }, 400);
	const parsed = vivixCommand.safeParse(await commandBody(event.request));
	if (!parsed.success) return reply({ ok: false, error: 'Check the action and API key format.' }, 400);
	try {
		const result = await manageVivix(parsed.data);
		return reply({ ...result, connection: vivixConnection() }, result.ok ? 200 : 409);
	} catch {
		return unavailable();
	}
};

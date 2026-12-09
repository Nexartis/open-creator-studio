// SPDX-License-Identifier: MIT
// Standardized Zod-validated HTTP API boundary helpers & deterministic error envelopes.

import { json } from '@sveltejs/kit';
import { ZodError, type z } from 'zod';
import { MediaRootError } from '@open-creator-studio/desktop-shell';

export interface ApiErrorDetail {
	field?: string;
	message: string;
}

export class AppError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly httpStatus: number,
		readonly details?: ApiErrorDetail[]
	) {
		super(message);
		this.name = 'AppError';
	}
}

export const badRequest = (code: string, message?: string, details?: ApiErrorDetail[]) =>
	new AppError(code, message ?? code, 400, details);

export const forbidden = (code: string, message?: string) =>
	new AppError(code, message ?? code, 403);

export const notFound = (code: string, message?: string) =>
	new AppError(code, message ?? code, 404);

export const conflict = (code: string, message?: string) =>
	new AppError(code, message ?? code, 409);

export const unprocessable = (code: string, message?: string, details?: ApiErrorDetail[]) =>
	new AppError(code, message ?? code, 422, details);

export async function parseJsonBody<T extends z.ZodTypeAny>(
	request: Request,
	schema: T
): Promise<z.infer<T>> {
	let raw: unknown;
	try {
		raw = await request.json();
	} catch {
		throw badRequest('invalid_json', 'Request body must be valid JSON.');
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		const details: ApiErrorDetail[] = parsed.error.issues.map((i) => ({
			field: i.path.join('.') || undefined,
			message: i.message
		}));
		throw badRequest('validation_error', details.map((d) => `${d.field ? `${d.field}: ` : ''}${d.message}`).join('; '), details);
	}
	return parsed.data;
}

export function apiOk<T extends Record<string, unknown>>(
	payload: T,
	options?: { status?: number; requestId?: string; headers?: Record<string, string> }
): Response {
	const headers: Record<string, string> = { ...(options?.headers ?? {}) };
	if (options?.requestId) headers['x-request-id'] = options.requestId;
	return json(
		{
			ok: true,
			...payload,
			...(options?.requestId ? { requestId: options.requestId } : {})
		},
		{ status: options?.status ?? 200, headers }
	);
}

function classifyUnknownError(err: unknown): {
	status: number;
	code: string;
	message: string;
	details?: ApiErrorDetail[];
} {
	if (err instanceof AppError) {
		return {
			status: err.httpStatus,
			code: err.code,
			message: err.message,
			details: err.details
		};
	}
	if (err instanceof MediaRootError) {
		return { status: err.httpStatus, code: err.code, message: err.message };
	}
	if (err instanceof ZodError) {
		const details = err.issues.map((i) => ({
			field: i.path.join('.') || undefined,
			message: i.message
		}));
		return {
			status: 400,
			code: 'validation_error',
			message: details.map((d) => d.message).join('; '),
			details
		};
	}
	if (err && typeof err === 'object' && 'httpStatus' in err && 'code' in err) {
		const typed = err as { httpStatus: unknown; code: unknown; message?: unknown };
		const status = typeof typed.httpStatus === 'number' ? typed.httpStatus : 400;
		const code = String(typed.code);
		return { status, code, message: String(typed.message ?? code) };
	}

	const msg = err instanceof Error ? err.message : String(err);
	if (msg.startsWith('project_not_found') || msg.startsWith('scene_not_found') || msg.startsWith('input_video_not_found')) {
		return { status: 404, code: msg.split(':')[0] || 'not_found', message: msg };
	}
	if (msg.startsWith('timeline_revision_conflict') || msg.startsWith('revision_conflict')) {
		return { status: 409, code: 'revision_conflict', message: msg };
	}
	if (msg.startsWith('media_path_not_allowed') || msg.includes('outside_media_root') || msg.includes('untrusted_cubi_token_origin')) {
		return { status: 403, code: 'forbidden_media_path', message: msg };
	}
	if (
		msg === 'timeline_has_no_video_clips' ||
		msg === 'no_active_audio_clips_to_master' ||
		msg === 'voice_text_required'
	) {
		return { status: 422, code: msg, message: msg };
	}
	return { status: 500, code: 'internal_server_error', message: msg };
}

export function apiError(err: unknown, requestId?: string): Response {
	const mapped = classifyUnknownError(err);
	const headers: Record<string, string> = {};
	if (requestId) headers['x-request-id'] = requestId;
	return json(
		{
			ok: false,
			code: mapped.code,
			error: mapped.message,
			message: mapped.message,
			...(mapped.details ? { details: mapped.details } : {}),
			...(requestId ? { requestId } : {})
		},
		{ status: mapped.status, headers }
	);
}

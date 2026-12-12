// SPDX-License-Identifier: MIT
// Authenticated CubiSync Studio MCP actions backed by paired Creator Cubi REST endpoints.

import { z } from 'zod';
import {
	isTrustedCubiTokenOrigin,
	listTrustedPairedCubiOrigins,
	normalizeCubiOrigin,
	refreshSentinelToken,
	resolveCubiBearerToken,
	resolveCubiRefreshToken
} from '$lib/server/creator-cubi-client';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';
import { getStudioStore } from '$lib/server/studio-store';
import { defineAction, type StudioActionDefinition } from './define-action';

const ROOM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_ENTITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEFAULT_SYNC_TIMEOUT_MS = 12_000;
const MAX_ROOM_TITLE_LEN = 120;
const MAX_INVITEE_LABEL_LEN = 100;
const DEFAULT_INVITE_TTL_HOURS = 72;
const MAX_INVITE_TTL_HOURS = 24 * 30;
const MAX_INVITE_TTL_SECONDS = MAX_INVITE_TTL_HOURS * 3600;

export const SYNC_ACCESS_POLICIES = ['invite_only', 'token_gated', 'owner_only'] as const;
export type SyncAccessPolicy = (typeof SYNC_ACCESS_POLICIES)[number];
const SYNC_ACCESS_POLICY_SET = new Set<string>(SYNC_ACCESS_POLICIES);

export const SYNC_INVITE_ROLES = ['host', 'collaborator', 'reviewer'] as const;
export type SyncInviteRole = (typeof SYNC_INVITE_ROLES)[number];
const SYNC_INVITE_ROLE_SET = new Set<string>(SYNC_INVITE_ROLES);

export interface SyncRequestOptions {
	siteUrl?: string;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	token?: string;
}

export interface SyncContactsResult {
	ok: true;
	siteUrl: string;
	contacts: Array<Record<string, unknown>>;
	count: number;
}

export interface SyncCreateRoomInput {
	siteUrl?: string;
	title: string;
	postId?: string;
	accessPolicy?: SyncAccessPolicy;
	relayRequired?: boolean;
	gatingRuleId?: string;
	/** @deprecated Use `accessPolicy` instead. Mapped to `accessPolicy` on the wire. */
	accessMode?: string;
	/** @deprecated Use `relayRequired` instead. Mapped to `relayRequired` on the wire. */
	requireRelay?: boolean;
}

export interface SyncCreateRoomResult {
	ok: true;
	siteUrl: string;
	room: Record<string, unknown>;
}

export interface SyncCreateInviteInput {
	siteUrl?: string;
	roomId: string;
	inviteeLabel?: string;
	role?: SyncInviteRole;
	contactId?: string;
	ttlHours?: number;
	/** @deprecated Use `ttlHours` instead. Converted cleanly to integer `ttlHours` in [1, 720]. */
	ttlSeconds?: number;
}

export interface SyncCreateInviteResult {
	ok: true;
	siteUrl: string;
	roomId: string;
	invite: Record<string, unknown>;
}

export interface SyncIceStatusResult {
	ok: true;
	siteUrl: string;
	relayAvailable: boolean;
	ttlSeconds: number | null;
	iceServerCount: number;
}

/** Validate a CubiSync room identifier or slug before interpolating into a REST path. */
export function validateSyncRoomId(rawRoomId: string): string {
	const cleaned = typeof rawRoomId === 'string' ? rawRoomId.trim() : '';
	if (!cleaned || cleaned.includes('..') || !ROOM_ID_RE.test(cleaned)) {
		throw new Error('invalid_sync_room_id: roomId must be a 1-128 char alphanumeric slug or id.');
	}
	return cleaned;
}

function validateOptionalEntityId(rawId: string | undefined, field: string): string | undefined {
	if (rawId === undefined) return undefined;
	const cleaned = rawId.trim();
	if (!cleaned) return undefined;
	if (cleaned.includes('..') || !SAFE_ENTITY_ID_RE.test(cleaned)) {
		throw new Error(`invalid_${field}: ${field} contains unsupported characters.`);
	}
	return cleaned;
}

function resolveCandidateCubiSiteUrl(explicitSiteUrl?: string): string {
	if (explicitSiteUrl !== undefined) {
		const trimmed = explicitSiteUrl.trim();
		if (!trimmed) {
			throw new Error('missing_cubi_base_url: Creator Cubi siteUrl cannot be empty.');
		}
		return trimmed;
	}

	const envUrl =
		process.env.OPEN_CREATOR_STUDIO_CUBI_URL?.trim() || process.env.PUBLIC_CUBI_SITE_URL?.trim();
	if (envUrl) return envUrl;

	try {
		const store = getStudioStore();
		const projects = store.listProjects({ limit: 1, offset: 0 });
		const projectUrl = projects[0]?.cubiSiteUrl?.trim();
		if (projectUrl) return projectUrl;
	} catch {
		// Fall through to paired origins / default lookup
	}

	const paired = listTrustedPairedCubiOrigins();
	if (paired.length > 0) {
		return paired[paired.length - 1];
	}

	try {
		const fallback = getStudioStore().getLatestProjectCubiUrl().trim();
		if (fallback) return fallback;
	} catch {
		// Handled below by fail-closed empty check
	}

	throw new Error('missing_cubi_base_url: No paired Creator Cubi base URL is configured.');
}

async function resolveAuthenticatedSyncContext(options?: SyncRequestOptions): Promise<{
	origin: string;
	token: string;
	fetchImpl: typeof fetch;
}> {
	const rawSiteUrl = resolveCandidateCubiSiteUrl(options?.siteUrl);
	let origin: string;
	try {
		origin = normalizeCubiOrigin(rawSiteUrl);
	} catch (err) {
		throw new Error(
			`invalid_cubi_base_url: ${err instanceof Error ? err.message : 'Invalid Creator Cubi URL'}`
		);
	}

	await assertSafeOutboundUrl(origin, {
		allowLoopbackHttp: true,
		resolveDns: !options?.fetchImpl && process.env.VITEST !== 'true'
	});

	if (!options?.token && !isTrustedCubiTokenOrigin(origin)) {
		throw new Error(
			`untrusted_cubi_origin: ${origin} is not a paired or canonical trusted Creator Cubi origin.`
		);
	}

	const token = options?.token?.trim() || resolveCubiBearerToken(origin).token;
	if (!token) {
		throw new Error(
			'missing_cubi_credentials: Creator Cubi pairing credentials are absent. Pair Open Creator Studio with Creator Cubi first.'
		);
	}

	return {
		origin,
		token,
		fetchImpl: options?.fetchImpl ?? fetch
	};
}

function unwrapSyncPayload(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
	const obj = raw as Record<string, unknown>;
	if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
		return obj.data as Record<string, unknown>;
	}
	return obj;
}

function combineRequestSignal(callerSignal?: AbortSignal, timeoutMs = DEFAULT_SYNC_TIMEOUT_MS): {
	signal: AbortSignal;
	cleanup: () => void;
} {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(new Error(`cubi_sync_timeout:${timeoutMs}ms`)), timeoutMs);
	const onAbort = () => ctrl.abort(callerSignal?.reason ?? new Error('cubi_sync_aborted'));
	if (callerSignal) {
		if (callerSignal.aborted) {
			onAbort();
		} else {
			callerSignal.addEventListener('abort', onAbort, { once: true });
		}
	}
	return {
		signal: ctrl.signal,
		cleanup: () => {
			clearTimeout(timer);
			callerSignal?.removeEventListener('abort', onAbort);
		}
	};
}

async function callPairedCubiSyncApi(
	method: 'GET' | 'POST',
	path: string,
	options?: SyncRequestOptions & { body?: Record<string, unknown> }
): Promise<{ origin: string; rawBody: unknown }> {
	const { origin, token: initialToken, fetchImpl } = await resolveAuthenticatedSyncContext(options);
	let bearer = initialToken;
	const targetUrl = `${origin}${path}`;

	const executeOnce = async (authToken: string) => {
		const { signal, cleanup } = combineRequestSignal(options?.signal);
		try {
			const headers: Record<string, string> = {
				accept: 'application/json',
				authorization: `Bearer ${authToken}`
			};
			if (method === 'POST') {
				headers['content-type'] = 'application/json';
			}
			const res = await fetchImpl(targetUrl, {
				method,
				redirect: 'error',
				headers,
				...(method === 'POST' ? { body: JSON.stringify(options?.body ?? {}) } : {}),
				signal
			});
			const parsed = await res.json().catch(() => null);
			return { res, parsed };
		} finally {
			cleanup();
		}
	};

	let { res, parsed } = await executeOnce(bearer);
	if ((res.status === 401 || res.status === 403) && !options?.token && resolveCubiRefreshToken(origin)) {
		const refreshed = await refreshSentinelToken(origin, {
			currentAccessToken: bearer,
			fetchImpl
		});
		if (refreshed.ok && refreshed.token) {
			bearer = refreshed.token;
			({ res, parsed } = await executeOnce(bearer));
		}
	}

	const bodyObj =
		parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;

	if (!res.ok || bodyObj?.ok === false || bodyObj?.success === false) {
		const safeMessage =
			typeof bodyObj?.error === 'string' && bodyObj.error.trim()
				? bodyObj.error.trim()
				: typeof bodyObj?.message === 'string' && bodyObj.message.trim()
					? bodyObj.message.trim()
					: `cubi_sync_http_${res.status}`;
		throw new Error(`Creator Cubi sync API failed (${res.status}): ${safeMessage}`);
	}

	return { origin, rawBody: parsed };
}

/** List CubiSync contacts from the paired Creator Cubi workspace. */
export async function syncListContacts(options?: SyncRequestOptions): Promise<SyncContactsResult> {
	const { origin, rawBody } = await callPairedCubiSyncApi('GET', '/api/workspace/sync/contacts', options);
	const unwrapped = unwrapSyncPayload(rawBody);
	const listCandidate = Array.isArray(rawBody)
		? rawBody
		: Array.isArray(unwrapped.contacts)
			? unwrapped.contacts
			: Array.isArray(unwrapped.items)
				? unwrapped.items
				: [];
	const contacts = listCandidate.filter(
		(entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
	);
	return {
		ok: true,
		siteUrl: origin,
		contacts,
		count: contacts.length
	};
}

/** Create a CubiSync room on the paired Creator Cubi workspace. */
export async function syncCreateRoom(
	input: SyncCreateRoomInput,
	options?: SyncRequestOptions
): Promise<SyncCreateRoomResult> {
	const title = input.title.trim();
	if (!title || title.length > MAX_ROOM_TITLE_LEN) {
		throw new Error(
			`invalid_room_title: title must be 1-${MAX_ROOM_TITLE_LEN} non-whitespace characters.`
		);
	}
	const postId = validateOptionalEntityId(input.postId, 'postId');
	const gatingRuleId = validateOptionalEntityId(input.gatingRuleId, 'gatingRuleId');

	const rawAccessPolicy = input.accessPolicy ?? input.accessMode;
	let accessPolicy: SyncAccessPolicy = 'invite_only';
	if (rawAccessPolicy !== undefined) {
		const cleaned = rawAccessPolicy.trim();
		if (!SYNC_ACCESS_POLICY_SET.has(cleaned)) {
			throw new Error(
				`invalid_access_policy: accessPolicy must be one of ${SYNC_ACCESS_POLICIES.join(', ')}.`
			);
		}
		accessPolicy = cleaned as SyncAccessPolicy;
	}

	const rawRelayRequired = input.relayRequired ?? input.requireRelay;
	const relayRequired = Boolean(rawRelayRequired ?? false);

	const payload: Record<string, unknown> = {
		title,
		...(postId ? { postId } : {}),
		accessPolicy,
		relayRequired,
		...(gatingRuleId ? { gatingRuleId } : {})
	};

	const { origin, rawBody } = await callPairedCubiSyncApi('POST', '/api/workspace/sync/rooms', {
		...options,
		siteUrl: input.siteUrl ?? options?.siteUrl,
		body: payload
	});
	const unwrapped = unwrapSyncPayload(rawBody);
	const room =
		unwrapped.room && typeof unwrapped.room === 'object' && !Array.isArray(unwrapped.room)
			? (unwrapped.room as Record<string, unknown>)
			: unwrapped;

	return {
		ok: true,
		siteUrl: origin,
		room
	};
}

function resolveInviteTtlHours(ttlHours?: number, ttlSeconds?: number): number {
	if (ttlHours !== undefined) {
		if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > MAX_INVITE_TTL_HOURS) {
			throw new Error(
				`invalid_invite_ttl: ttlHours must be an integer between 1 and ${MAX_INVITE_TTL_HOURS}.`
			);
		}
		return ttlHours;
	}
	if (ttlSeconds !== undefined) {
		if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > MAX_INVITE_TTL_SECONDS) {
			throw new Error(
				`invalid_invite_ttl: ttlSeconds must be a positive number up to ${MAX_INVITE_TTL_SECONDS}.`
			);
		}
		return Math.min(MAX_INVITE_TTL_HOURS, Math.max(1, Math.ceil(ttlSeconds / 3600)));
	}
	return DEFAULT_INVITE_TTL_HOURS;
}

/** Create a CubiSync room invite on the paired Creator Cubi workspace. */
export async function syncCreateInvite(
	input: SyncCreateInviteInput,
	options?: SyncRequestOptions
): Promise<SyncCreateInviteResult> {
	const roomId = validateSyncRoomId(input.roomId);

	let role: SyncInviteRole = 'collaborator';
	if (input.role !== undefined) {
		const cleanedRole = String(input.role).trim();
		if (!SYNC_INVITE_ROLE_SET.has(cleanedRole)) {
			throw new Error(
				`invalid_invite_role: role must be one of ${SYNC_INVITE_ROLES.join(', ')}.`
			);
		}
		role = cleanedRole as SyncInviteRole;
	}

	const contactId = validateOptionalEntityId(input.contactId, 'contactId');

	let inviteeLabel: string;
	if (input.inviteeLabel !== undefined) {
		const cleanedLabel = input.inviteeLabel.trim();
		if (!cleanedLabel || cleanedLabel.length > MAX_INVITEE_LABEL_LEN) {
			throw new Error(
				`invalid_invitee_label: inviteeLabel must be 1-${MAX_INVITEE_LABEL_LEN} non-whitespace characters.`
			);
		}
		inviteeLabel = cleanedLabel;
	} else {
		inviteeLabel = (contactId ? `Contact ${contactId}` : `CubiSync ${role}`).slice(
			0,
			MAX_INVITEE_LABEL_LEN
		);
	}

	const ttlHours = resolveInviteTtlHours(input.ttlHours, input.ttlSeconds);

	const payload: Record<string, unknown> = {
		inviteeLabel,
		role,
		...(contactId ? { contactId } : {}),
		ttlHours
	};

	const path = `/api/workspace/sync/rooms/${encodeURIComponent(roomId)}/invites`;
	const { origin, rawBody } = await callPairedCubiSyncApi('POST', path, {
		...options,
		siteUrl: input.siteUrl ?? options?.siteUrl,
		body: payload
	});
	const unwrapped = unwrapSyncPayload(rawBody);
	const invite =
		unwrapped.invite && typeof unwrapped.invite === 'object' && !Array.isArray(unwrapped.invite)
			? (unwrapped.invite as Record<string, unknown>)
			: unwrapped;

	return {
		ok: true,
		siteUrl: origin,
		roomId,
		invite
	};
}

function hasTurnIceUrl(entry: unknown): boolean {
	if (!entry || typeof entry !== 'object') return false;
	const urls = (entry as { urls?: unknown }).urls;
	const list = Array.isArray(urls) ? urls : typeof urls === 'string' ? [urls] : [];
	return list.some((url) => typeof url === 'string' && /^turns?:/i.test(url.trim()));
}

/** Probe Kraken ICE/TURN readiness via Creator Cubi without ever returning raw credentials. */
export async function syncGetIceStatus(options?: SyncRequestOptions): Promise<SyncIceStatusResult> {
	const { origin, rawBody } = await callPairedCubiSyncApi('POST', '/api/kraken/ice', {
		...options,
		body: {}
	});
	const payload = unwrapSyncPayload(rawBody);
	const iceServers = Array.isArray(payload.iceServers)
		? payload.iceServers
		: Array.isArray(payload.ice_servers)
			? payload.ice_servers
			: [];

	const iceServerCount =
		iceServers.length > 0
			? iceServers.length
			: typeof payload.iceServerCount === 'number' &&
				  Number.isFinite(payload.iceServerCount) &&
				  payload.iceServerCount >= 0
				? payload.iceServerCount
				: 0;

	const relayAvailable =
		typeof payload.relayAvailable === 'boolean'
			? payload.relayAvailable
			: iceServers.some((srv) => hasTurnIceUrl(srv));

	const rawTtl = payload.ttlSeconds ?? payload.ttl_seconds ?? payload.ttl;
	const ttlSeconds = typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : null;

	return {
		ok: true,
		siteUrl: origin,
		relayAvailable,
		ttlSeconds,
		iceServerCount
	};
}

export const SYNC_STUDIO_ACTIONS: readonly StudioActionDefinition[] = [
	defineAction({
		name: 'studio_sync_list_contacts',
		description: 'List CubiSync workspace contacts from the paired Creator Cubi site.',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
		schema: z.object({
			siteUrl: z.string().optional()
		}),
		run: async (args, ctx) => syncListContacts({ siteUrl: args.siteUrl, signal: ctx.signal })
	}),
	defineAction({
		name: 'studio_sync_create_room',
		description: 'Create an authenticated CubiSync collaboration room on the paired Creator Cubi site.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		alwaysConfirm: true,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		schema: z.object({
			siteUrl: z.string().optional(),
			title: z.string().trim().min(1).max(MAX_ROOM_TITLE_LEN),
			postId: z.string().trim().min(1).max(128).optional(),
			accessPolicy: z.enum(SYNC_ACCESS_POLICIES).optional(),
			relayRequired: z.boolean().optional(),
			gatingRuleId: z.string().trim().min(1).max(128).optional(),
			accessMode: z
				.enum(SYNC_ACCESS_POLICIES)
				.optional()
				.describe('Deprecated alias for accessPolicy.'),
			requireRelay: z
				.boolean()
				.optional()
				.describe('Deprecated alias for relayRequired.')
		}),
		run: async (args, ctx) => syncCreateRoom(args, { signal: ctx.signal })
	}),
	defineAction({
		name: 'studio_sync_create_invite',
		description: 'Create an invite for an existing CubiSync room on the paired Creator Cubi site.',
		category: 'publish',
		mutates: true,
		authorityTier: 'operator_confirm',
		riskLevel: 'medium',
		alwaysConfirm: true,
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		schema: z.object({
			siteUrl: z.string().optional(),
			roomId: z.string().trim().min(1).max(128).regex(ROOM_ID_RE, 'Invalid sync roomId format'),
			inviteeLabel: z
				.string()
				.trim()
				.min(1)
				.max(MAX_INVITEE_LABEL_LEN)
				.optional()
				.describe('Display label for the invitee (1-100 chars).'),
			role: z.enum(SYNC_INVITE_ROLES).optional(),
			contactId: z.string().trim().min(1).max(128).optional(),
			ttlHours: z.number().int().min(1).max(MAX_INVITE_TTL_HOURS).optional(),
			ttlSeconds: z
				.number()
				.positive()
				.max(MAX_INVITE_TTL_SECONDS)
				.optional()
				.describe('Deprecated alias for ttlHours (converted to integer hours in 1..720).')
		}),
		run: async (args, ctx) => syncCreateInvite(args, { signal: ctx.signal })
	}),
	defineAction({
		name: 'studio_sync_get_ice_status',
		description:
			'Check Kraken WebRTC ICE/TURN relay readiness via the paired Creator Cubi site (returns non-secret summary only).',
		category: 'publish',
		mutates: false,
		authorityTier: 'observe',
		riskLevel: 'low',
		annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
		schema: z.object({
			siteUrl: z.string().optional()
		}),
		run: async (args, ctx) => syncGetIceStatus({ siteUrl: args.siteUrl, signal: ctx.signal })
	})
];

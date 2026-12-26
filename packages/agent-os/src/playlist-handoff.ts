// SPDX-License-Identifier: MIT
// Browser and Agent OS share a pathless review codec. It never resolves media or grants access.
import { z } from 'zod';
import { isCurrentStudioAgentId, STUDIO_AGENT_IDENTITY } from './agent-identity.ts';

export const PLAYLIST_HANDOFF_SCHEMA_V1 = 'omarchy.playlist-handoff/v1';
export const MAX_HANDOFF_BYTES = 65_536;
const encoder = new TextEncoder();
const app = z.enum(['squircle', 'open-creator-studio', 'showrunner-media-studio', 'omarchy-rocks']);
const verdict = z.enum(['approved', 'needs_fix', 'rejected', 'unreviewed']);
const identifier = (max: number) =>
	z
		.string()
		.max(max)
		.regex(/^[a-z0-9][a-z0-9._:-]*$/i);
const integer = z.int().nonnegative();
const cleanControls = (s: string) =>
	s.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu, '');
function printable(s: string, multiline = false) {
	return !/[\ud800-\udfff]/u.test(s) && !/\p{Cc}/u.test(multiline ? s.replace(/[\t\n\r]/g, '') : s);
}
function text(max: number, title = false) {
	return z
		.string()
		.max(max)
		.refine((s) => printable(s, !title))
		.transform((s) =>
			cleanControls(s)
				.replace(/<\s*(\/?)\s*untrusted\b([^<>]*)>/gi, '&lt;$1untrusted$2&gt;')
				.replace(/<\s*(\/?)\s*untrusted\b/gi, '&lt;$1untrusted')
		)
		.refine((s) => s.length <= max && (!title || s.trim().length > 0));
}
const marker = z
	.strictObject({
		marker_id: identifier(64),
		position_ms: integer,
		range_end_ms: integer.optional(),
		category: identifier(64),
		verdict,
		note: text(2000)
	})
	.refine((m) => m.range_end_ms === undefined || m.range_end_ms > m.position_ms);
const path = z
	.string()
	.max(1024)
	.refine(
		(p) =>
			printable(p) &&
			p.startsWith('/') &&
			!/[\\<>]/.test(p) &&
			cleanControls(p) === p &&
			p
				.slice(1)
				.split('/')
				.every((part) => part && part !== '.' && part !== '..')
	);
const item = z
	.strictObject({
		asset_sha256: z.string().regex(/^[0-9a-f]{64}$/),
		title: text(512, true),
		media_type: z.enum(['video', 'audio', 'image']),
		duration_sec: z.number().min(0).max(8640000),
		size_bytes: integer,
		resolution: z
			.string()
			.regex(/^\d{1,5}x\d{1,5}$/)
			.optional(),
		video_codec: identifier(64).optional(),
		audio_codec: identifier(64).optional(),
		local_path: path.optional(),
		sidecar_path: path.optional(),
		screening_verdict: verdict,
		in_ms: integer.optional(),
		out_ms: integer.optional(),
		screening_markers: z
			.array(marker)
			.max(20)
			.refine((ms) => new Set(ms.map((m) => m.marker_id)).size === ms.length)
			.optional()
	})
	.refine((i) => i.out_ms === undefined || i.out_ms >= (i.in_ms ?? 0));
const destination = z
	.string()
	.max(512)
	.refine((s) => {
		if (!/^https:\/\/[a-z0-9]/i.test(s) || /[\s\\<>@]/.test(s) || cleanControls(s) !== s || !printable(s))
			return false;
		try {
			const url = new URL(s);
			return Boolean(url.hostname && !url.username && !url.password);
		} catch {
			return false;
		}
	});
const envelope = z.strictObject({
	schema_version: z.literal(PLAYLIST_HANDOFF_SCHEMA_V1),
	handoff_id: z.string().regex(/^pho_[0-9a-f]{32}$/),
	idempotency_key: identifier(128),
	created_at_utc: z
		.string()
		.regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/)
		.refine(
			(s) => Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 19) === s.slice(0, 19)
		),
	source_app: app,
	source_agent: identifier(64),
	target_app: app,
	target_agent: identifier(64),
	specialist_intent: z.enum([
		'master_video_dj_set',
		'trim_and_bumper',
		'generate_visuals_and_covers',
		'prepare_creator_upload',
		'assemble_show_wheel',
		'custom_review'
	]),
	intent_brief: text(2048),
	target_destination: destination.optional(),
	cubicle_thread_id: z
		.string()
		.regex(/^thr_[\w-]{8,64}$/)
		.optional(),
	handover_uri: z
		.string()
		.regex(/^auris:\/\/handover\/ho_[0-9a-f]{32}$/)
		.optional(),
	playlist: z
		.strictObject({
			id: identifier(128),
			title: text(512, true),
			description: text(2048).optional(),
			item_count: integer.max(100),
			total_bytes: integer,
			items: z.array(item).max(100)
		})
		.refine(
			(p) =>
				p.items.length === p.item_count &&
				p.items.reduce((total, i) => total + i.size_bytes, 0) === p.total_bytes
		)
});

export type PlaylistHandoffV1 = z.infer<typeof envelope>;
type Result = { ok: true; value: PlaylistHandoffV1 } | { ok: false; error: string };

// JSON.parse keeps the last occurrence of a member. Check decoded names in each
// object before looking at any value, including names written with JSON escapes.
function readWire(raw: unknown) {
	const limit = MAX_HANDOFF_BYTES;
	if (raw instanceof Uint8Array && raw.byteLength > limit) throw new Error();
	let wire: string;
	if (raw instanceof Uint8Array) {
		const bomStripped =
			raw.byteLength >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
				? raw.subarray(3)
				: raw;
		wire = new TextDecoder('utf-8', { fatal: true }).decode(bomStripped);
	} else if (typeof raw === 'string') {
		if (encoder.encode(raw).length > limit) throw new Error();
		wire = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
	} else {
		wire = JSON.stringify(raw);
	}
	if (!wire || wire.length > limit || encoder.encode(wire).length > limit) throw new Error();
	const data: unknown = JSON.parse(wire);
	const scopes: Set<string>[] = [];
	for (const match of wire.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]/g)) {
		const token = match[0];
		if (token === '{' || token === '[') {
			if (scopes.length >= 6) throw new Error();
			scopes.push(new Set());
		} else if (token === '}' || token === ']') scopes.pop();
		else if (token.endsWith(':')) {
			const name: string = JSON.parse(token.slice(0, -1));
			const scope = scopes.at(-1);
			if (!scope || scope.has(name)) throw new Error();
			scope.add(name);
		}
	}
	return data;
}

/** sameHost is out-of-band host context. It never comes from a file or an agent argument. */
export function validatePlaylistHandoffV1(raw: unknown, host?: { sameHost: boolean }): Result {
	return parseHandoff(raw, 'wire', host);
}

// A decision must be recoverable from the original document, including when
// staged from UTF-8 bytes or a JSON string. Never bind a cleaned substitute.
export function validateLedgerHandoff(raw: unknown): Result {
	return parseHandoff(raw, 'ledger', { sameHost: true });
}

function parseHandoff(raw: unknown, purpose: 'wire' | 'review' | 'ledger', host?: { sameHost: boolean }): Result {
	try {
		const input = readWire(raw);
		const value = envelope.parse(input);
		if (
			purpose === 'ledger' &&
			canonicalPlaylistJson(input as PlaylistHandoffV1) !== canonicalPlaylistJson(value)
		) return { ok: false, error: 'invalid_playlist_handoff' };
		if (
			value.playlist.items.some((i) => i.local_path !== undefined || i.sidecar_path !== undefined) &&
			!(host && Object.hasOwn(host, 'sameHost') && host.sameHost === true)
		) {
			return { ok: false, error: 'local_paths_not_permitted' };
		}
		// Rocks compares the exact original item with the returned clip. Do not let
		// text cleanup turn a changed title into a matching single-clip revision.
		if (
			purpose === 'review' &&
			value.specialist_intent === 'custom_review' &&
			value.playlist.items.length === 1 &&
			value.playlist.items[0].title !== (input as z.input<typeof envelope>).playlist.items[0].title
		)
			return { ok: false, error: 'invalid_selection' };
		if (encoder.encode(JSON.stringify(value)).length <= MAX_HANDOFF_BYTES) return { ok: true, value };
	} catch {
		/* Never reflect peer-supplied text into diagnostics. */
	}
	return { ok: false, error: 'invalid_playlist_handoff' };
}

// Keys are fixed ASCII schema names. Preserve omission, array order and the
// distinction between an absent field and an explicitly empty one.
type Clip = PlaylistHandoffV1['playlist']['items'][number];
export function canonicalPlaylistJson(value: PlaylistHandoffV1 | Clip): string {
	return JSON.stringify(value, (_key, v) =>
		v && typeof v === 'object' && !Array.isArray(v)
			? Object.fromEntries(
					Object.keys(v)
						.sort()
						.map((k) => [k, v[k]])
				)
			: v
	);
}

/** A structurally valid document can still be addressed to a different studio. */
export function inspectBezzSelection(raw: unknown, host?: { sameHost: boolean }): Result {
	const checked = parseHandoff(raw, 'review', host);
	if (!checked.ok) return checked;
	const { source_app, source_agent, target_app, target_agent, playlist } = checked.value;
	if (
		source_app !== 'omarchy-rocks' ||
		source_agent !== 'bezz' ||
		target_app !== STUDIO_AGENT_IDENTITY.appId ||
		!isCurrentStudioAgentId(target_agent)
	)
		return { ok: false, error: 'wrong_destination' };
	if (
		!playlist.items.length ||
		playlist.items.some((i) => {
			const end = Math.round(i.duration_sec * 1000);
			return (
				i.size_bytes === 0 ||
				(i.out_ms ?? end) <= (i.in_ms ?? 0) ||
				(i.out_ms ?? end) > end ||
				i.screening_markers?.some((m) => (m.range_end_ms ?? m.position_ms) > end)
			);
		})
	)
		return { ok: false, error: 'invalid_selection' };
	return checked;
}

export async function playlistDigest(value: PlaylistHandoffV1 | Clip) {
	const wire = encoder.encode(canonicalPlaylistJson(value));
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', wire));
	return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}

// A review may be inspected without being eligible for an outbound note.
// Rebuild the sender's minimal item so a note never forwards incidental metadata.
// When `authenticatedLocalLedger: true` is passed by a trusted local ledger workflow,
// multi-clip review note drafting is permitted without exposing local paths.
export async function canDraftNote(
	source: PlaylistHandoffV1,
	options?: { authenticatedLocalLedger?: boolean; clipIndex?: number }
) {
	const { playlist } = source;
	if (options?.authenticatedLocalLedger === true) {
		const idx = options.clipIndex ?? 0;
		const clip = playlist.items[idx];
		if (!clip || clip.media_type === 'image') return false;
		const endMs = clip.out_ms ?? Math.round(clip.duration_sec * 1000);
		const startMs = clip.in_ms ?? 0;
		return endMs > startMs;
	}
	const clip = playlist.items[0];
	if (
		source.specialist_intent !== 'custom_review' ||
		source.target_destination ||
		source.cubicle_thread_id ||
		source.handover_uri ||
		playlist.items.length !== 1 ||
		playlist.description !== undefined ||
		playlist.title !== 'Local review' ||
		!clip ||
		clip.title !== 'Selection 1' ||
		clip.in_ms === undefined ||
		clip.out_ms === undefined ||
		clip.duration_sec !== Math.round(clip.duration_sec * 1000) / 1000 ||
		clip.media_type === 'image' ||
		!['needs_fix', 'unreviewed'].includes(clip.screening_verdict)
	)
		return false;
	const minimal: Clip = {
		asset_sha256: clip.asset_sha256,
		duration_sec: clip.duration_sec,
		media_type: clip.media_type,
		size_bytes: clip.size_bytes,
		title: 'Selection 1',
		screening_verdict: clip.screening_verdict,
		in_ms: clip.in_ms,
		out_ms: clip.out_ms
	};
	return (
		canonicalPlaylistJson(minimal) === canonicalPlaylistJson(clip) &&
		playlist.id === `pl_${await playlistDigest(minimal)}`
	);
}

/** Prepare a pathless file for manual review or authenticated local ledger reply. No tool, messaging or storage access. */
export async function draftScreeningNote(
	original: PlaylistHandoffV1,
	positionMs: number,
	note: string,
	options?: { authenticatedLocalLedger?: boolean; clipIndex?: number }
): Promise<PlaylistHandoffV1 | null> {
	const isLedger = options?.authenticatedLocalLedger === true;
	const checked = inspectBezzSelection(original, isLedger ? { sameHost: true } : undefined);
	if (!checked.ok || !(await canDraftNote(checked.value, options))) return null;
	const { playlist } = checked.value;
	const clipIdx = isLedger ? (options?.clipIndex ?? 0) : 0;
	const clip = playlist.items[clipIdx];
	if (!clip) return null;
	const startMs = clip.in_ms ?? 0;
	const endMs = clip.out_ms ?? Math.round(clip.duration_sec * 1000);
	if (
		(!isLedger && (clip.in_ms === undefined || clip.out_ms === undefined)) ||
		!Number.isSafeInteger(positionMs) ||
		positionMs < startMs ||
		positionMs >= endMs ||
		!note.trim() ||
		note.length > 2000
	)
		return null;
	const nonce = crypto.randomUUID().replaceAll('-', '');
	const stripPaths = (itemEntry: Clip): Clip => {
		const copy = { ...itemEntry };
		delete copy.local_path;
		delete copy.sidecar_path;
		return copy;
	};
	const replyItems = playlist.items.map((entry, idx) => {
		const clean = stripPaths(entry);
		if (idx !== clipIdx) return clean;
		const existingMarkers = isLedger ? (clean.screening_markers ?? []) : [];
		return {
			...clean,
			screening_markers: [
				...existingMarkers,
				{
					marker_id: `m_${nonce}`,
					position_ms: positionMs,
					category: 'review',
					verdict: 'unreviewed' as const,
					note: note.trim()
				}
			]
		};
	});
	const reply = validatePlaylistHandoffV1({
		schema_version: PLAYLIST_HANDOFF_SCHEMA_V1,
		handoff_id: `pho_${nonce}`,
		idempotency_key: `idem_${nonce}`,
		created_at_utc: new Date().toISOString(),
		source_app: STUDIO_AGENT_IDENTITY.appId,
		source_agent: STUDIO_AGENT_IDENTITY.id,
		target_app: 'omarchy-rocks',
		target_agent: 'bezz',
		specialist_intent: 'custom_review',
		intent_brief: 'Review note only. Rights pending. No transfer or execution.',
		playlist: {
			...playlist,
			items: replyItems
		}
	});
	if (!reply.ok || !reply.value.playlist.items[clipIdx].screening_markers?.at(-1)?.note.trim()) {
		return null;
	}
	return reply.value;
}

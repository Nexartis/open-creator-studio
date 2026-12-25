// SPDX-License-Identifier: MIT
// Playlist Handoff v1 wire contract (`omarchy.playlist-handoff/v1`) with strict size/item/marker
// caps, untrusted-tag sanitization, and relay local-path stripping. Pure browser/server safe.

import {
	COLLAB_LIMITS,
	escapeUntrustedTags,
	isSpecialistIntent,
	isTargetApp,
	PLAYLIST_MEDIA_TYPES,
	PLAYLIST_SCREENING_VERDICTS,
	type PlaylistMediaType,
	type PlaylistScreeningVerdict,
	type SpecialistIntent,
	type TargetApp,
	type ValidationResult
} from './collab-contracts.ts';

export { escapeUntrustedTags } from './collab-contracts.ts';

export const PLAYLIST_HANDOFF_SCHEMA_V1 = 'omarchy.playlist-handoff/v1' as const;

const SHA256_RE = /^[a-f0-9]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const MEDIA_TYPE_SET = new Set<string>(PLAYLIST_MEDIA_TYPES);
const VERDICT_SET = new Set<string>(PLAYLIST_SCREENING_VERDICTS);
const utf8Encoder = new TextEncoder();

export interface PlaylistScreeningMarkerV1 {
	marker_id: string;
	position_ms: number;
	range_end_ms?: number;
	category: string;
	verdict: PlaylistScreeningVerdict;
	note: string;
}

export interface PlaylistHandoffItemV1 {
	asset_sha256: string;
	title: string;
	media_type: PlaylistMediaType;
	duration_sec?: number;
	resolution?: string;
	video_codec?: string;
	audio_codec?: string;
	size_bytes?: number;
	local_path?: string;
	sidecar_path?: string;
	screening_verdict: PlaylistScreeningVerdict;
	in_ms?: number;
	out_ms?: number;
	screening_markers?: PlaylistScreeningMarkerV1[];
}

export interface PlaylistHandoffPlaylistV1 {
	id: string;
	title: string;
	description?: string;
	item_count: number;
	total_bytes: number;
	items: PlaylistHandoffItemV1[];
}

export interface PlaylistHandoffV1 {
	schema_version: typeof PLAYLIST_HANDOFF_SCHEMA_V1;
	handoff_id: string;
	idempotency_key: string;
	created_at_utc: string;
	source_app: TargetApp;
	source_agent: string;
	target_app: TargetApp;
	target_agent: string;
	specialist_intent: SpecialistIntent;
	intent_brief: string;
	target_destination?: string;
	cubicle_thread_id?: string;
	handover_uri?: string;
	playlist: PlaylistHandoffPlaylistV1;
}

export interface SanitizedPlaylistHandoffV1 extends PlaylistHandoffV1 {
	untrusted: true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isNonEmptyString(value: unknown, maxLen: number): value is string {
	return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

function isOptionalString(value: unknown, maxLen: number): value is string | undefined {
	return value === undefined || (typeof value === 'string' && value.length <= maxLen);
}

function utf8ByteLength(input: string): number {
	return utf8Encoder.encode(input).byteLength;
}

export function validatePlaylistHandoffV1(raw: unknown): ValidationResult<PlaylistHandoffV1> {
	if (!isPlainObject(raw)) return { ok: false, error: 'handoff_not_object' };

	let serializedBytes: number;
	try {
		serializedBytes = utf8ByteLength(JSON.stringify(raw));
	} catch {
		return { ok: false, error: 'handoff_not_serializable' };
	}
	if (serializedBytes > COLLAB_LIMITS.PLAYLIST_HANDOFF_MAX_BYTES) {
		return { ok: false, error: 'handoff_exceeds_64kib_limit' };
	}

	if (raw.schema_version !== PLAYLIST_HANDOFF_SCHEMA_V1) {
		return { ok: false, error: 'invalid_schema_version' };
	}
	if (!isNonEmptyString(raw.handoff_id, 128)) return { ok: false, error: 'invalid_handoff_id' };
	if (!isNonEmptyString(raw.idempotency_key, 128)) {
		return { ok: false, error: 'invalid_idempotency_key' };
	}
	if (
		typeof raw.created_at_utc !== 'string' ||
		!ISO_UTC_RE.test(raw.created_at_utc) ||
		Number.isNaN(Date.parse(raw.created_at_utc))
	) {
		return { ok: false, error: 'invalid_created_at_utc' };
	}
	if (!isTargetApp(raw.source_app)) return { ok: false, error: 'invalid_source_app' };
	if (!isNonEmptyString(raw.source_agent, 128)) return { ok: false, error: 'invalid_source_agent' };
	if (!isTargetApp(raw.target_app)) return { ok: false, error: 'invalid_target_app' };
	if (!isNonEmptyString(raw.target_agent, 128)) return { ok: false, error: 'invalid_target_agent' };
	if (!isSpecialistIntent(raw.specialist_intent)) {
		return { ok: false, error: 'invalid_specialist_intent' };
	}
	if (
		typeof raw.intent_brief !== 'string' ||
		raw.intent_brief.length > COLLAB_LIMITS.INTENT_BRIEF_MAX_CHARS
	) {
		return { ok: false, error: 'invalid_intent_brief' };
	}
	if (!isOptionalString(raw.target_destination, 512)) {
		return { ok: false, error: 'invalid_target_destination' };
	}
	if (!isOptionalString(raw.cubicle_thread_id, 128)) {
		return { ok: false, error: 'invalid_cubicle_thread_id' };
	}
	if (!isOptionalString(raw.handover_uri, 512)) {
		return { ok: false, error: 'invalid_handover_uri' };
	}

	if (!isPlainObject(raw.playlist)) return { ok: false, error: 'invalid_playlist' };
	const pl = raw.playlist;
	if (!isNonEmptyString(pl.id, 128)) return { ok: false, error: 'invalid_playlist_id' };
	if (!isNonEmptyString(pl.title, 256)) return { ok: false, error: 'invalid_playlist_title' };
	if (!isOptionalString(pl.description, 2048)) {
		return { ok: false, error: 'invalid_playlist_description' };
	}
	if (!Array.isArray(pl.items)) return { ok: false, error: 'invalid_playlist_items' };
	if (pl.items.length === 0) return { ok: false, error: 'playlist_items_empty' };
	if (pl.items.length > COLLAB_LIMITS.PLAYLIST_HANDOFF_MAX_ITEMS) {
		return { ok: false, error: 'playlist_items_exceed_max_100' };
	}
	if (
		typeof pl.item_count !== 'number' ||
		!Number.isSafeInteger(pl.item_count) ||
		pl.item_count !== pl.items.length
	) {
		return { ok: false, error: 'invalid_playlist_item_count' };
	}
	if (
		typeof pl.total_bytes !== 'number' ||
		!Number.isSafeInteger(pl.total_bytes) ||
		pl.total_bytes < 0
	) {
		return { ok: false, error: 'invalid_playlist_total_bytes' };
	}

	const items: PlaylistHandoffItemV1[] = [];
	for (let i = 0; i < pl.items.length; i++) {
		const rawItem = pl.items[i];
		if (!isPlainObject(rawItem)) return { ok: false, error: `invalid_item_${i}` };
		if (typeof rawItem.asset_sha256 !== 'string' || !SHA256_RE.test(rawItem.asset_sha256)) {
			return { ok: false, error: `invalid_item_sha256_${i}` };
		}
		if (!isNonEmptyString(rawItem.title, 256)) return { ok: false, error: `invalid_item_title_${i}` };
		if (typeof rawItem.media_type !== 'string' || !MEDIA_TYPE_SET.has(rawItem.media_type)) {
			return { ok: false, error: `invalid_item_media_type_${i}` };
		}
		if (
			typeof rawItem.screening_verdict !== 'string' ||
			!VERDICT_SET.has(rawItem.screening_verdict)
		) {
			return { ok: false, error: `invalid_item_verdict_${i}` };
		}
		if (
			rawItem.duration_sec !== undefined &&
			(typeof rawItem.duration_sec !== 'number' ||
				!Number.isFinite(rawItem.duration_sec) ||
				rawItem.duration_sec < 0)
		) {
			return { ok: false, error: `invalid_item_duration_${i}` };
		}
		if (
			rawItem.size_bytes !== undefined &&
			(typeof rawItem.size_bytes !== 'number' ||
				!Number.isSafeInteger(rawItem.size_bytes) ||
				rawItem.size_bytes < 0)
		) {
			return { ok: false, error: `invalid_item_size_bytes_${i}` };
		}
		if (
			!isOptionalString(rawItem.resolution, 64) ||
			!isOptionalString(rawItem.video_codec, 64) ||
			!isOptionalString(rawItem.audio_codec, 64) ||
			!isOptionalString(rawItem.local_path, 1024) ||
			!isOptionalString(rawItem.sidecar_path, 1024)
		) {
			return { ok: false, error: `invalid_item_metadata_${i}` };
		}
		if (
			rawItem.in_ms !== undefined &&
			(typeof rawItem.in_ms !== 'number' || !Number.isSafeInteger(rawItem.in_ms) || rawItem.in_ms < 0)
		) {
			return { ok: false, error: `invalid_item_in_ms_${i}` };
		}
		if (
			rawItem.out_ms !== undefined &&
			(typeof rawItem.out_ms !== 'number' ||
				!Number.isSafeInteger(rawItem.out_ms) ||
				rawItem.out_ms < 0 ||
				(rawItem.in_ms !== undefined && rawItem.out_ms < rawItem.in_ms))
		) {
			return { ok: false, error: `invalid_item_out_ms_${i}` };
		}

		let markers: PlaylistScreeningMarkerV1[] | undefined;
		if (rawItem.screening_markers !== undefined) {
			if (!Array.isArray(rawItem.screening_markers)) {
				return { ok: false, error: `invalid_item_markers_${i}` };
			}
			if (rawItem.screening_markers.length > COLLAB_LIMITS.PLAYLIST_HANDOFF_MAX_MARKERS_PER_ITEM) {
				return { ok: false, error: `item_markers_exceed_max_20_${i}` };
			}
			markers = [];
			for (let m = 0; m < rawItem.screening_markers.length; m++) {
				const rawMk = rawItem.screening_markers[m];
				if (!isPlainObject(rawMk)) return { ok: false, error: `invalid_marker_${i}_${m}` };
				if (!isNonEmptyString(rawMk.marker_id, 128)) {
					return { ok: false, error: `invalid_marker_id_${i}_${m}` };
				}
				if (
					typeof rawMk.position_ms !== 'number' ||
					!Number.isSafeInteger(rawMk.position_ms) ||
					rawMk.position_ms < 0
				) {
					return { ok: false, error: `invalid_marker_position_${i}_${m}` };
				}
				if (
					rawMk.range_end_ms !== undefined &&
					(typeof rawMk.range_end_ms !== 'number' ||
						!Number.isSafeInteger(rawMk.range_end_ms) ||
						rawMk.range_end_ms <= rawMk.position_ms)
				) {
					return { ok: false, error: `invalid_marker_range_end_${i}_${m}` };
				}
				if (!isNonEmptyString(rawMk.category, 64)) {
					return { ok: false, error: `invalid_marker_category_${i}_${m}` };
				}
				if (typeof rawMk.verdict !== 'string' || !VERDICT_SET.has(rawMk.verdict)) {
					return { ok: false, error: `invalid_marker_verdict_${i}_${m}` };
				}
				if (typeof rawMk.note !== 'string' || rawMk.note.length > 2000) {
					return { ok: false, error: `invalid_marker_note_${i}_${m}` };
				}
				markers.push({
					marker_id: rawMk.marker_id.trim(),
					position_ms: rawMk.position_ms,
					...(rawMk.range_end_ms !== undefined ? { range_end_ms: rawMk.range_end_ms } : {}),
					category: escapeUntrustedTags(rawMk.category.trim()),
					verdict: rawMk.verdict as PlaylistScreeningVerdict,
					note: escapeUntrustedTags(rawMk.note)
				});
			}
		}

		items.push({
			asset_sha256: rawItem.asset_sha256,
			title: escapeUntrustedTags(rawItem.title.trim()),
			media_type: rawItem.media_type as PlaylistMediaType,
			...(rawItem.duration_sec !== undefined ? { duration_sec: rawItem.duration_sec } : {}),
			...(rawItem.resolution !== undefined ? { resolution: rawItem.resolution } : {}),
			...(rawItem.video_codec !== undefined ? { video_codec: rawItem.video_codec } : {}),
			...(rawItem.audio_codec !== undefined ? { audio_codec: rawItem.audio_codec } : {}),
			...(rawItem.size_bytes !== undefined ? { size_bytes: rawItem.size_bytes } : {}),
			...(rawItem.local_path !== undefined ? { local_path: rawItem.local_path } : {}),
			...(rawItem.sidecar_path !== undefined ? { sidecar_path: rawItem.sidecar_path } : {}),
			screening_verdict: rawItem.screening_verdict as PlaylistScreeningVerdict,
			...(rawItem.in_ms !== undefined ? { in_ms: rawItem.in_ms } : {}),
			...(rawItem.out_ms !== undefined ? { out_ms: rawItem.out_ms } : {}),
			...(markers !== undefined ? { screening_markers: markers } : {})
		});
	}

	return {
		ok: true,
		value: {
			schema_version: PLAYLIST_HANDOFF_SCHEMA_V1,
			handoff_id: raw.handoff_id.trim(),
			idempotency_key: raw.idempotency_key.trim(),
			created_at_utc: raw.created_at_utc,
			source_app: raw.source_app,
			source_agent: escapeUntrustedTags(raw.source_agent.trim()),
			target_app: raw.target_app,
			target_agent: escapeUntrustedTags(raw.target_agent.trim()),
			specialist_intent: raw.specialist_intent,
			intent_brief: escapeUntrustedTags(raw.intent_brief),
			...(raw.target_destination !== undefined ? { target_destination: raw.target_destination } : {}),
			...(raw.cubicle_thread_id !== undefined ? { cubicle_thread_id: raw.cubicle_thread_id } : {}),
			...(raw.handover_uri !== undefined ? { handover_uri: raw.handover_uri } : {}),
			playlist: {
				id: pl.id.trim(),
				title: escapeUntrustedTags(pl.title.trim()),
				...(pl.description !== undefined ? { description: escapeUntrustedTags(pl.description) } : {}),
				item_count: pl.item_count,
				total_bytes: pl.total_bytes,
				items
			}
		}
	};
}

/**
 * Returns a display/prompt-safe copy of a PlaylistHandoffV1 with all free-text fields
 * escaped via `escapeUntrustedTags` and explicitly tagged `untrusted: true`.
 */
export function sanitizePlaylistHandoffForDisplay(handoff: PlaylistHandoffV1): SanitizedPlaylistHandoffV1 {
	return {
		...handoff,
		source_agent: escapeUntrustedTags(handoff.source_agent),
		target_agent: escapeUntrustedTags(handoff.target_agent),
		intent_brief: escapeUntrustedTags(handoff.intent_brief),
		playlist: {
			...handoff.playlist,
			title: escapeUntrustedTags(handoff.playlist.title),
			...(handoff.playlist.description !== undefined
				? { description: escapeUntrustedTags(handoff.playlist.description) }
				: {}),
			items: handoff.playlist.items.map((item) => ({
				...item,
				title: escapeUntrustedTags(item.title),
				...(item.screening_markers
					? {
							screening_markers: item.screening_markers.map((mk) => ({
								...mk,
								category: escapeUntrustedTags(mk.category),
								note: escapeUntrustedTags(mk.note)
							}))
						}
					: {})
			}))
		},
		untrusted: true
	};
}

/**
 * Strips `local_path` and `sidecar_path` from every playlist item before forwarding
 * an envelope across a non-local relay or cloud handoff channel.
 */
export function stripLocalPathsForRelay(handoff: PlaylistHandoffV1): PlaylistHandoffV1 {
	return {
		...handoff,
		playlist: {
			...handoff.playlist,
			items: handoff.playlist.items.map((item) => {
				const { local_path: _lp, sidecar_path: _sp, ...rest } = item;
				return {
					...rest,
					...(item.screening_markers
						? { screening_markers: item.screening_markers.map((mk) => ({ ...mk })) }
						: {})
				};
			})
		}
	};
}

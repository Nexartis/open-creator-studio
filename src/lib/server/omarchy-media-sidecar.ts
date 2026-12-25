// SPDX-License-Identifier: MIT
// Atomic `omarchy.media-sidecar/v1` writer alongside finished Open Creator Studio media exports.

import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { streamSha256File } from '$lib/server/process-guard';
import { STUDIO_VERSION } from '$lib/server/version';

export const OMARCHY_MEDIA_SIDECAR_SCHEMA_V1 = 'omarchy.media-sidecar/v1' as const;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SLUG_BAD_CHARS_RE = /[^a-z0-9._-]+/g;

export interface OmarchyMediaSidecarV1 {
	schema: typeof OMARCHY_MEDIA_SIDECAR_SCHEMA_V1;
	v: 1;
	asset: {
		sha256: string;
		size_bytes: number;
		duration_ms: number;
		mime_type: string;
		title: string;
		created_at: string;
	};
	lineage: {
		studio_app: 'open-creator-studio';
		studio_version: string;
		project_slug: string;
		take_group_id: string | null;
		take_number: number | null;
		parent_sha256: string | null;
		source_session_id: string | null;
		cubicle_thread_id: string | null;
	};
	technical: {
		width: number | null;
		height: number | null;
		fps_num: number | null;
		fps_den: number | null;
		video_codec: string | null;
		audio_codec: string | null;
		integrated_lufs: number | null;
		true_peak_dbtp: number | null;
		bpm: number | null;
		musical_key: string | null;
	};
	provenance: {
		c2pa_present: boolean;
		c2pa_manifest_sha256: string | null;
		ocme_status: 'not_uploaded' | 'queued' | 'uploaded';
		ocme_content_did: string | null;
		ocme_media_did: string | null;
		ocme_split_sheet_did: string | null;
		share_with_showrunners_default: boolean;
	};
	workflow: {
		triage_state: 'inbox' | 'needs_review' | 'screening' | 'approved' | 'needs_fix' | 'rejected' | 'archived';
		tags: string[];
		crate_hints: string[];
	};
}

export interface OmarchyMediaSidecarEmitInput {
	sha256?: string | null;
	/** Optional pre-verified file byte size (used with `verifiedDigest: true` to avoid duplicate full-file sync rehash). */
	sizeBytes?: number | null;
	/** Set true only when caller has already streamed & verified `sha256` against the same immutable output file. */
	verifiedDigest?: boolean;
	durationSeconds: number;
	mimeType?: string;
	title: string;
	createdAt?: string;
	projectSlug: string;
	takeGroupId?: string | null;
	takeNumber?: number | null;
	parentSha256?: string | null;
	sourceSessionId?: string | null;
	cubicleThreadId?: string | null;
	width?: number | null;
	height?: number | null;
	fpsNum?: number | null;
	fpsDen?: number | null;
	videoCodec?: string | null;
	audioCodec?: string | null;
	integratedLufs?: number | null;
	truePeakDbtp?: number | null;
	bpm?: number | null;
	musicalKey?: string | null;
	c2paPresent?: boolean;
	c2paManifestSha256?: string | null;
	triageState?: OmarchyMediaSidecarV1['workflow']['triage_state'];
	tags?: string[];
	crateHints?: string[];
}

export function omarchyMediaSidecarPathFor(mediaPath: string): string {
	const resolved = resolve(mediaPath);
	const dir = dirname(resolved);
	const ext = extname(resolved);
	const stem = ext ? basename(resolved, ext) : basename(resolved);
	return join(dir, `${stem}.omarchy-media.json`);
}

function normalizeProjectSlug(raw: string): string {
	const cleaned = raw.trim().toLowerCase().replace(SLUG_BAD_CHARS_RE, '-').replace(/^-+|-+$/g, '');
	const safe = cleaned || 'open-creator-project';
	return /^[a-z0-9]/.test(safe) ? safe.slice(0, 128) : `p-${safe}`.slice(0, 128);
}

function hashRegularFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
	const st = lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
		throw new Error(`Invalid media file for sidecar emission: ${filePath}`);
	}
	const fd = openSync(filePath, 'r');
	const hasher = createHash('sha256');
	const chunk = Buffer.allocUnsafe(1024 * 1024);
	let total = 0;
	try {
		for (;;) {
			const n = readSync(fd, chunk, 0, chunk.length, null);
			if (n === 0) break;
			hasher.update(n === chunk.length ? chunk : chunk.subarray(0, n));
			total += n;
		}
	} finally {
		closeSync(fd);
	}
	return { sha256: hasher.digest('hex'), sizeBytes: total };
}

function clampFinite(val: number | null | undefined, min: number, max: number): number | null {
	if (typeof val !== 'number' || !Number.isFinite(val)) return null;
	if (val < min || val > max) return null;
	return Number(val.toFixed(2));
}

function positiveIntOrNull(val: number | null | undefined): number | null {
	if (typeof val !== 'number' || !Number.isFinite(val) || val < 1) return null;
	return Math.round(val);
}

function buildAndWriteSidecar(
	resolvedMedia: string,
	actual: { sha256: string; sizeBytes: number },
	input: OmarchyMediaSidecarEmitInput
): { sidecarPath: string; sidecar: OmarchyMediaSidecarV1 } {
	const rawTg = input.takeGroupId?.trim().slice(0, 128) || null;
	const rawTn = rawTg ? (positiveIntOrNull(input.takeNumber ?? 1) ?? 1) : null;
	const fpsNum = positiveIntOrNull(input.fpsNum);
	const fpsDen = fpsNum !== null ? (positiveIntOrNull(input.fpsDen) ?? 1) : null;
	const c2paPresent = Boolean(input.c2paPresent);
	const rawC2paDigest = input.c2paManifestSha256?.trim().toLowerCase() ?? null;
	const c2paDigest = c2paPresent && rawC2paDigest && SHA256_RE.test(rawC2paDigest) ? rawC2paDigest : null;
	const rawParentSha = input.parentSha256?.trim().toLowerCase() ?? null;
	const parentSha = rawParentSha && SHA256_RE.test(rawParentSha) ? rawParentSha : null;

	const sidecar: OmarchyMediaSidecarV1 = {
		schema: OMARCHY_MEDIA_SIDECAR_SCHEMA_V1,
		v: 1,
		asset: {
			sha256: actual.sha256,
			size_bytes: actual.sizeBytes,
			duration_ms: Math.max(0, Math.round(Math.max(0, input.durationSeconds) * 1000)),
			mime_type: (input.mimeType ?? 'video/mp4').trim() || 'video/mp4',
			title: (input.title.trim() || basename(resolvedMedia)).slice(0, 256),
			created_at:
				input.createdAt && !Number.isNaN(Date.parse(input.createdAt))
					? new Date(input.createdAt).toISOString()
					: new Date().toISOString()
		},
		lineage: {
			studio_app: 'open-creator-studio',
			studio_version: STUDIO_VERSION,
			project_slug: normalizeProjectSlug(input.projectSlug),
			take_group_id: rawTg,
			take_number: rawTn,
			parent_sha256: parentSha,
			source_session_id: input.sourceSessionId?.trim().slice(0, 200) || null,
			cubicle_thread_id: input.cubicleThreadId?.trim().slice(0, 128) || null
		},
		technical: {
			width: positiveIntOrNull(input.width),
			height: positiveIntOrNull(input.height),
			fps_num: fpsNum,
			fps_den: fpsDen,
			video_codec: input.videoCodec?.trim().slice(0, 64) || null,
			audio_codec: input.audioCodec?.trim().slice(0, 64) || null,
			integrated_lufs: clampFinite(input.integratedLufs, -120, 6),
			true_peak_dbtp: clampFinite(input.truePeakDbtp, -120, 12),
			bpm: clampFinite(input.bpm, 1, 999),
			musical_key: input.musicalKey?.trim().slice(0, 24) || null
		},
		provenance: {
			c2pa_present: c2paPresent,
			c2pa_manifest_sha256: c2paDigest,
			ocme_status: 'not_uploaded',
			ocme_content_did: null,
			ocme_media_did: null,
			ocme_split_sheet_did: null,
			share_with_showrunners_default: false
		},
		workflow: {
			triage_state: input.triageState ?? 'needs_review',
			tags: (input.tags ?? []).map((t) => t.trim().slice(0, 64)).filter(Boolean).slice(0, 64),
			crate_hints: (input.crateHints ?? []).map((c) => c.trim().slice(0, 128)).filter(Boolean).slice(0, 32)
		}
	};

	const sidecarPath = omarchyMediaSidecarPathFor(resolvedMedia);
	writeFileAtomic(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`, {
		encoding: 'utf8',
		mode: 0o644
	});
	return { sidecarPath, sidecar };
}

export function writeOmarchyMediaSidecarAtomic(
	mediaPath: string,
	input: OmarchyMediaSidecarEmitInput
): { sidecarPath: string; sidecar: OmarchyMediaSidecarV1 } {
	const resolvedMedia = resolve(mediaPath);
	const suppliedSha = input.sha256?.trim().toLowerCase();
	if (input.verifiedDigest && suppliedSha && SHA256_RE.test(suppliedSha)) {
		const st = lstatSync(resolvedMedia);
		if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
			throw new Error(`Invalid media file for sidecar emission: ${resolvedMedia}`);
		}
		if (input.sizeBytes !== undefined && input.sizeBytes !== null && input.sizeBytes !== st.size) {
			throw new Error(`Sidecar size mismatch for ${resolvedMedia}`);
		}
		return buildAndWriteSidecar(resolvedMedia, { sha256: suppliedSha, sizeBytes: st.size }, input);
	}
	const actual = hashRegularFileSha256(resolvedMedia);
	if (suppliedSha) {
		if (!SHA256_RE.test(suppliedSha) || suppliedSha !== actual.sha256) {
			throw new Error(`Sidecar sha256 mismatch for ${resolvedMedia}`);
		}
	}
	return buildAndWriteSidecar(resolvedMedia, actual, input);
}

/**
 * Non-blocking async sidecar writer for multi-GB renders: skips synchronous full-file rehash when
 * `verifiedDigest: true` with verified `sha256` + `sizeBytes`, otherwise hashes via async stream.
 */
export async function writeOmarchyMediaSidecarAtomicAsync(
	mediaPath: string,
	input: OmarchyMediaSidecarEmitInput
): Promise<{ sidecarPath: string; sidecar: OmarchyMediaSidecarV1 }> {
	const resolvedMedia = resolve(mediaPath);
	const st = lstatSync(resolvedMedia);
	if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
		throw new Error(`Invalid media file for sidecar emission: ${resolvedMedia}`);
	}
	const suppliedSha = input.sha256?.trim().toLowerCase();
	if (input.verifiedDigest && suppliedSha && SHA256_RE.test(suppliedSha)) {
		if (input.sizeBytes !== undefined && input.sizeBytes !== null && input.sizeBytes !== st.size) {
			throw new Error(`Sidecar size mismatch for ${resolvedMedia}`);
		}
		return buildAndWriteSidecar(resolvedMedia, { sha256: suppliedSha, sizeBytes: st.size }, input);
	}
	const computedSha = await streamSha256File(resolvedMedia);
	if (suppliedSha && (!SHA256_RE.test(suppliedSha) || suppliedSha !== computedSha)) {
		throw new Error(`Sidecar sha256 mismatch for ${resolvedMedia}`);
	}
	return buildAndWriteSidecar(resolvedMedia, { sha256: computedSha, sizeBytes: st.size }, input);
}

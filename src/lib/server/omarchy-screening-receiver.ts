// SPDX-License-Identifier: MIT
// Inbound `omarchy.screening-marker/v1` receiver & verified master pull provenance ledger
// for Open Creator Studio. Byte-for-byte aligned with `omarchy-kit` v0.3.0 (`media_companion_wire`).

import { createHash } from 'node:crypto';
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	statSync,
	unlinkSync
} from 'node:fs';
import { dirname, join, normalize, resolve, sep } from 'node:path';
import { escapeUntrustedTags } from '@open-creator-studio/agent-os/collab-contracts';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';

export const OMARCHY_SCREENING_MARKER_SCHEMA_V1 = 'omarchy.screening-marker/v1' as const;
export const OMARCHY_VERIFIED_MASTER_PULL_SCHEMA_V1 = 'omarchy.verified-master-pull/v1' as const;

const SHA256_RE = /^[a-f0-9]{64}$/;
const MARKER_ID_RE = /^sm_[A-Za-z0-9_-]{8,64}$/;
const PLAYLIST_ID_RE = /^lp_[A-Za-z0-9_-]{8,64}$/;
const BUNDLE_ID_RE = /^[a-z0-9][a-z0-9_-]{7,95}$/;
const PULL_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;
const DID_RE = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/;
const ISO_UTC_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

function hasDisallowedControlChars(value: string, allowNoteWhitespace = false): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code === 0x7f) return true;
		if (code < 0x20) {
			if (allowNoteWhitespace && (code === 0x09 || code === 0x0a || code === 0x0d)) {
				continue;
			}
			return true;
		}
	}
	return false;
}

const SCREENING_MARKER_KEYS = new Set([
	'schema',
	'v',
	'marker_id',
	'created_at',
	'author_kid',
	'asset_sha256',
	'take_group_id',
	'linked_playlist_id',
	'timecode_ms',
	'range_end_ms',
	'category',
	'verdict',
	'note',
	'target_studio_app',
	'cubicle_thread_id'
]);

const VALID_CATEGORIES = new Set(['audio', 'visual', 'cut', 'pacing', 'metadata', 'legal', 'general']);
const VALID_VERDICTS = new Set(['approved', 'needs_fix', 'rejected', 'note']);
const VALID_TARGET_APPS = new Set(['open-creator-studio', 'showrunner-media-studio', 'squircle']);
const OPEN_CREATIVE_LICENSES = new Set([
	'US-GOV-PD',
	'PDM-1.0',
	'CC0-1.0',
	'CC-BY-4.0',
	'CC-BY-3.0',
	'CC-BY-2.0'
]);

const MAX_MARKERS_PER_ASSET = 500;
const MAX_PULL_RECORDS = 1000;
const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
const LOCK_STALE_MS = 30_000;

export type ScreeningMarkerCategory = 'audio' | 'visual' | 'cut' | 'pacing' | 'metadata' | 'legal' | 'general';
export type ScreeningMarkerVerdict = 'approved' | 'needs_fix' | 'rejected' | 'note';
export type ScreeningTargetStudioApp = 'open-creator-studio' | 'showrunner-media-studio' | 'squircle';

export interface OmarchyScreeningMarkerV1 {
	schema: typeof OMARCHY_SCREENING_MARKER_SCHEMA_V1;
	v: 1;
	marker_id: string;
	created_at: string;
	author_kid: string;
	asset_sha256: string;
	take_group_id: string | null;
	linked_playlist_id: string | null;
	timecode_ms: number;
	range_end_ms: number | null;
	category: ScreeningMarkerCategory;
	verdict: ScreeningMarkerVerdict;
	note: string;
	target_studio_app: ScreeningTargetStudioApp | null;
	cubicle_thread_id: string | null;
}

export interface StoredScreeningMarkerRecord {
	marker: OmarchyScreeningMarkerV1;
	marker_sha256: string;
	received_at: string;
}

export interface VerifiedMasterPullV1 {
	schema: typeof OMARCHY_VERIFIED_MASTER_PULL_SCHEMA_V1;
	v: 1;
	pull_id: string;
	pulled_at: string;
	source: 'voyager_vault' | 'ocme_registry';
	studio_app: 'open-creator-studio' | 'showrunner-media-studio';
	asset_sha256: string;
	local_rel_path: string;
	bundle_id: string | null;
	manifest_sha256: string | null;
	ciphertext_merkle_sha256: string | null;
	ocme_content_did: string | null;
	ocme_media_did: string | null;
	license_code: string | null;
	x402_receipt_hash: string | null;
	split_sheet_did: string | null;
}

function isWellFormedUnicode(value: string): boolean {
	if (typeof value.isWellFormed === 'function') {
		return value.isWellFormed();
	}
	return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

function canonicalJcs(value: unknown): string {
	if (value === null) return 'null';
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) throw new Error('non_finite_jcs_number');
		return JSON.stringify(value);
	}
	if (typeof value === 'string') {
		if (!isWellFormedUnicode(value)) throw new Error('ill_formed_unicode_string');
		return JSON.stringify(value);
	}
	if (typeof value !== 'object') {
		throw new Error('unsupported_jcs_value');
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJcs(item)).join(',')}]`;
	}
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`).join(',')}}`;
}

function isIsoUtcZ(value: unknown): value is string {
	return typeof value === 'string' && ISO_UTC_Z_RE.test(value) && !Number.isNaN(Date.parse(value));
}

function readNullableString(
	value: unknown,
	maxLen: number,
	fieldName: string
): { ok: true; value: string | null } | { ok: false; error: string } {
	if (value === null) return { ok: true, value: null };
	if (
		typeof value !== 'string' ||
		value.length === 0 ||
		value.length > maxLen ||
		!isWellFormedUnicode(value) ||
		hasDisallowedControlChars(value)
	) {
		return { ok: false, error: `invalid_${fieldName}` };
	}
	return { ok: true, value };
}

export function isSafeRelativeMediaPath(relPath: string): boolean {
	if (
		typeof relPath !== 'string' ||
		!relPath ||
		relPath.length > 512 ||
		!isWellFormedUnicode(relPath) ||
		hasDisallowedControlChars(relPath) ||
		relPath.startsWith('/') ||
		relPath.startsWith('\\')
	) {
		return false;
	}
	if (/^[A-Za-z]:/.test(relPath)) return false;
	const parts = relPath.split(/[\\/]+/);
	if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
	const norm = normalize(relPath);
	return !norm.startsWith('..') && !norm.startsWith('/');
}

function isWithinDirectory(parentReal: string, candidateReal: string): boolean {
	if (candidateReal === parentReal) return true;
	const prefix = parentReal.endsWith(sep) ? parentReal : `${parentReal}${sep}`;
	return candidateReal.startsWith(prefix);
}

function openFlagsNoFollowRead(): number {
	return (
		fsConstants.O_RDONLY |
		(fsConstants.O_NOFOLLOW ?? 0) |
		(fsConstants.O_NONBLOCK ?? 0)
	);
}

function hashRegularFileSha256NoFollow(filePath: string): string {
	// Windows lacks POSIX O_NOFOLLOW; check lstatSync first, then open with O_NOFOLLOW on POSIX.
	const preStat = lstatSync(filePath);
	if (preStat.isSymbolicLink() || !preStat.isFile()) {
		throw new Error('invalid_regular_media_file');
	}
	const fd = openSync(filePath, openFlagsNoFollowRead());
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size <= 0) {
			throw new Error('invalid_regular_media_file');
		}
		const hasher = createHash('sha256');
		const buf = Buffer.allocUnsafe(1024 * 1024);
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n === 0) break;
			hasher.update(n === buf.length ? buf : buf.subarray(0, n));
		}
		return hasher.digest('hex');
	} finally {
		closeSync(fd);
	}
}

function readRegularUtf8NoFollow(filePath: string): string | null {
	try {
		const preStat = lstatSync(filePath);
		if (preStat.isSymbolicLink() || !preStat.isFile()) {
			throw new Error('invalid_ledger_file');
		}
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === 'ENOENT') return null;
		throw err;
	}
	let fd: number;
	try {
		fd = openSync(filePath, openFlagsNoFollowRead());
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === 'ENOENT') return null;
		throw err;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > MAX_LEDGER_BYTES) {
			throw new Error('invalid_ledger_file');
		}
		const chunks: Buffer[] = [];
		const buf = Buffer.allocUnsafe(64 * 1024);
		let total = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n === 0) break;
			total += n;
			if (total > MAX_LEDGER_BYTES) throw new Error('ledger_file_too_large');
			chunks.push(Buffer.from(buf.subarray(0, n)));
		}
		return Buffer.concat(chunks, total).toString('utf8');
	} finally {
		closeSync(fd);
	}
}

function ensureNonSymlinkDir(dirPath: string): string {
	const resolved = resolve(dirPath);
	mkdirSync(resolved, { recursive: true });
	const lst = lstatSync(resolved);
	if (lst.isSymbolicLink() || !lst.isDirectory()) {
		throw new Error('symlink_dir_forbidden');
	}
	return realpathSync(resolved);
}

function withExclusiveLock<T>(lockPath: string, fn: () => T): T {
	const flags =
		fsConstants.O_CREAT |
		fsConstants.O_EXCL |
		fsConstants.O_WRONLY |
		(fsConstants.O_NOFOLLOW ?? 0);
	let acquired = false;
	for (let attempt = 0; attempt < 50; attempt++) {
		try {
			const fd = openSync(lockPath, flags, 0o600);
			closeSync(fd);
			acquired = true;
			break;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== 'EEXIST') throw err;
			try {
				const st = statSync(lockPath);
				if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
					unlinkSync(lockPath);
					continue;
				}
			} catch {
				// Lock removed concurrently; retry immediately.
			}
			const waitEnd = Date.now() + 5;
			while (Date.now() < waitEnd) {
				// Short bounded spin for intra-process/cross-process atomic ledger update
			}
		}
	}
	if (!acquired) throw new Error('ledger_lock_timeout');
	try {
		return fn();
	} finally {
		try {
			unlinkSync(lockPath);
		} catch {
			// Best-effort cleanup
		}
	}
}

export function computeScreeningMarkerSha256(marker: OmarchyScreeningMarkerV1): string {
	return createHash('sha256').update(canonicalJcs(marker), 'utf8').digest('hex');
}

export function parseScreeningMarkerV1(
	raw: unknown,
	options?: { expectedStudioApp?: ScreeningTargetStudioApp }
): { ok: true; marker: OmarchyScreeningMarkerV1; markerSha256: string } | { ok: false; error: string } {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, error: 'marker_not_object' };
	}
	const obj = raw as Record<string, unknown>;
	const keys = Object.keys(obj);
	if (keys.length !== SCREENING_MARKER_KEYS.size || !keys.every((k) => SCREENING_MARKER_KEYS.has(k))) {
		return { ok: false, error: 'marker_exact_keys_mismatch' };
	}
	if (obj.schema !== OMARCHY_SCREENING_MARKER_SCHEMA_V1 || obj.v !== 1) {
		return { ok: false, error: 'unsupported_marker_schema_or_version' };
	}
	if (typeof obj.marker_id !== 'string' || !MARKER_ID_RE.test(obj.marker_id)) {
		return { ok: false, error: 'invalid_marker_id' };
	}
	if (!isIsoUtcZ(obj.created_at)) {
		return { ok: false, error: 'invalid_created_at' };
	}
	if (
		typeof obj.author_kid !== 'string' ||
		obj.author_kid.length === 0 ||
		obj.author_kid.length > 128 ||
		!isWellFormedUnicode(obj.author_kid) ||
		hasDisallowedControlChars(obj.author_kid)
	) {
		return { ok: false, error: 'invalid_author_kid' };
	}
	if (typeof obj.asset_sha256 !== 'string' || !SHA256_RE.test(obj.asset_sha256)) {
		return { ok: false, error: 'invalid_asset_sha256' };
	}
	const takeGroup = readNullableString(obj.take_group_id, 128, 'take_group_id');
	if (!takeGroup.ok) return takeGroup;
	const linkedPlaylist = readNullableString(obj.linked_playlist_id, 128, 'linked_playlist_id');
	if (!linkedPlaylist.ok) return linkedPlaylist;
	if (linkedPlaylist.value !== null && !PLAYLIST_ID_RE.test(linkedPlaylist.value)) {
		return { ok: false, error: 'invalid_linked_playlist_id' };
	}
	if (typeof obj.timecode_ms !== 'number' || !Number.isSafeInteger(obj.timecode_ms) || obj.timecode_ms < 0) {
		return { ok: false, error: 'invalid_timecode_ms' };
	}
	let rangeEndMs: number | null = null;
	if (obj.range_end_ms !== null) {
		if (
			typeof obj.range_end_ms !== 'number' ||
			!Number.isSafeInteger(obj.range_end_ms) ||
			obj.range_end_ms <= obj.timecode_ms
		) {
			return { ok: false, error: 'invalid_range_end_ms' };
		}
		rangeEndMs = obj.range_end_ms;
	}
	if (typeof obj.category !== 'string' || !VALID_CATEGORIES.has(obj.category)) {
		return { ok: false, error: 'invalid_category' };
	}
	if (typeof obj.verdict !== 'string' || !VALID_VERDICTS.has(obj.verdict)) {
		return { ok: false, error: 'invalid_verdict' };
	}
	if (
		typeof obj.note !== 'string' ||
		obj.note.length > 2000 ||
		!isWellFormedUnicode(obj.note) ||
		hasDisallowedControlChars(obj.note, true)
	) {
		return { ok: false, error: 'invalid_note' };
	}
	const targetApp = readNullableString(obj.target_studio_app, 64, 'target_studio_app');
	if (!targetApp.ok) return targetApp;
	if (targetApp.value !== null && !VALID_TARGET_APPS.has(targetApp.value)) {
		return { ok: false, error: 'invalid_target_studio_app' };
	}
	if (options?.expectedStudioApp && targetApp.value !== null && targetApp.value !== options.expectedStudioApp) {
		return { ok: false, error: 'target_studio_app_mismatch' };
	}
	const threadId = readNullableString(obj.cubicle_thread_id, 128, 'cubicle_thread_id');
	if (!threadId.ok) return threadId;

	const sanitizedNote = escapeUntrustedTags(obj.note);
	const marker: OmarchyScreeningMarkerV1 = {
		schema: OMARCHY_SCREENING_MARKER_SCHEMA_V1,
		v: 1,
		marker_id: obj.marker_id,
		created_at: obj.created_at,
		author_kid: obj.author_kid,
		asset_sha256: obj.asset_sha256,
		take_group_id: takeGroup.value,
		linked_playlist_id: linkedPlaylist.value,
		timecode_ms: obj.timecode_ms,
		range_end_ms: rangeEndMs,
		category: obj.category as ScreeningMarkerCategory,
		verdict: obj.verdict as ScreeningMarkerVerdict,
		note: sanitizedNote,
		target_studio_app: targetApp.value as ScreeningTargetStudioApp | null,
		cubicle_thread_id: threadId.value
	};
	return { ok: true, marker, markerSha256: computeScreeningMarkerSha256(marker) };
}

function markerLedgerPathForAsset(markersDirReal: string, assetSha256: string): string {
	if (typeof assetSha256 !== 'string' || !SHA256_RE.test(assetSha256)) {
		throw new Error('invalid_asset_sha256');
	}
	return join(markersDirReal, `${assetSha256}.screening-markers.json`);
}

export function readScreeningMarkersForAsset(
	markersDir: string,
	assetSha256: string
): StoredScreeningMarkerRecord[] {
	const dirReal = realpathSync(resolve(markersDir));
	const filePath = markerLedgerPathForAsset(dirReal, assetSha256);
	const rawText = readRegularUtf8NoFollow(filePath);
	if (rawText === null) return [];
	const parsed = JSON.parse(rawText);
	if (!Array.isArray(parsed)) throw new Error('corrupt_marker_ledger');
	return parsed as StoredScreeningMarkerRecord[];
}

export function appendScreeningMarkerAtomic(
	markersDir: string,
	rawMarker: unknown,
	options?: { expectedStudioApp?: ScreeningTargetStudioApp }
): { ok: true; ledgerPath: string; record: StoredScreeningMarkerRecord; duplicate: boolean } | { ok: false; error: string } {
	const parsed = parseScreeningMarkerV1(rawMarker, {
		expectedStudioApp: options?.expectedStudioApp ?? 'open-creator-studio'
	});
	if (!parsed.ok) return parsed;

	let dirReal: string;
	try {
		dirReal = ensureNonSymlinkDir(markersDir);
	} catch {
		return { ok: false, error: 'invalid_markers_dir' };
	}

	const ledgerPath = markerLedgerPathForAsset(dirReal, parsed.marker.asset_sha256);
	const lockPath = `${ledgerPath}.lock`;
	try {
		return withExclusiveLock(lockPath, () => {
			const existing = readScreeningMarkersForAsset(dirReal, parsed.marker.asset_sha256);
			const prior = existing.find((entry) => entry?.marker?.marker_id === parsed.marker.marker_id);
			if (prior) {
				if (prior.marker_sha256 === parsed.markerSha256) {
					return { ok: true as const, ledgerPath, record: prior, duplicate: true };
				}
				return { ok: false as const, error: 'marker_id_conflict' };
			}
			if (existing.length >= MAX_MARKERS_PER_ASSET) {
				return { ok: false as const, error: 'marker_ledger_full' };
			}

			const record: StoredScreeningMarkerRecord = {
				marker: parsed.marker,
				marker_sha256: parsed.markerSha256,
				received_at: new Date().toISOString()
			};
			const next = [...existing, record].sort((a, b) => a.marker.timecode_ms - b.marker.timecode_ms);
			writeFileAtomic(ledgerPath, `${JSON.stringify(next, null, 2)}\n`, {
				encoding: 'utf8',
				mode: process.platform !== 'win32' ? 0o644 : undefined
			});
			return { ok: true as const, ledgerPath, record, duplicate: false };
		});
	} catch {
		return { ok: false, error: 'marker_ledger_io_or_parse_error' };
	}
}

export function recordVerifiedMasterPullAtomic(
	projectRootDir: string,
	input: Omit<VerifiedMasterPullV1, 'schema' | 'v' | 'studio_app'> & {
		studio_app?: 'open-creator-studio';
	}
): { ok: true; ledgerPath: string; record: VerifiedMasterPullV1 } | { ok: false; error: string } {
	if (input.studio_app !== undefined && input.studio_app !== 'open-creator-studio') {
		return { ok: false, error: 'invalid_studio_app' };
	}
	if (typeof input.pull_id !== 'string' || !PULL_ID_RE.test(input.pull_id)) {
		return { ok: false, error: 'invalid_pull_id' };
	}
	if (!isIsoUtcZ(input.pulled_at)) return { ok: false, error: 'invalid_pulled_at' };
	if (input.source !== 'voyager_vault' && input.source !== 'ocme_registry') {
		return { ok: false, error: 'invalid_pull_source' };
	}
	if (typeof input.asset_sha256 !== 'string' || !SHA256_RE.test(input.asset_sha256)) {
		return { ok: false, error: 'invalid_asset_sha256' };
	}
	if (!isSafeRelativeMediaPath(input.local_rel_path)) {
		return { ok: false, error: 'invalid_local_rel_path' };
	}

	if (input.source === 'voyager_vault') {
		if (
			typeof input.bundle_id !== 'string' ||
			!BUNDLE_ID_RE.test(input.bundle_id) ||
			typeof input.manifest_sha256 !== 'string' ||
			!SHA256_RE.test(input.manifest_sha256) ||
			typeof input.ciphertext_merkle_sha256 !== 'string' ||
			!SHA256_RE.test(input.ciphertext_merkle_sha256)
		) {
			return { ok: false, error: 'missing_voyager_vault_provenance' };
		}
		if (
			input.ocme_content_did !== null ||
			input.ocme_media_did !== null ||
			input.license_code !== null ||
			input.x402_receipt_hash !== null ||
			input.split_sheet_did !== null
		) {
			return { ok: false, error: 'unexpected_ocme_fields_on_vault_pull' };
		}
	} else {
		if (
			typeof input.ocme_content_did !== 'string' ||
			!DID_RE.test(input.ocme_content_did) ||
			typeof input.license_code !== 'string' ||
			input.license_code.trim().length === 0 ||
			input.license_code.length > 64 ||
			hasDisallowedControlChars(input.license_code)
		) {
			return { ok: false, error: 'missing_ocme_provenance' };
		}
		if (
			input.bundle_id !== null ||
			input.manifest_sha256 !== null ||
			input.ciphertext_merkle_sha256 !== null
		) {
			return { ok: false, error: 'unexpected_vault_fields_on_ocme_pull' };
		}
		const isOpen = OPEN_CREATIVE_LICENSES.has(input.license_code.trim().toUpperCase());
		if (
			!isOpen &&
			(typeof input.x402_receipt_hash !== 'string' || !SHA256_RE.test(input.x402_receipt_hash))
		) {
			return { ok: false, error: 'missing_paid_license_x402_receipt' };
		}
	}

	if (input.ocme_media_did !== null && (typeof input.ocme_media_did !== 'string' || !DID_RE.test(input.ocme_media_did))) {
		return { ok: false, error: 'invalid_ocme_media_did' };
	}
	if (input.split_sheet_did !== null && (typeof input.split_sheet_did !== 'string' || !DID_RE.test(input.split_sheet_did))) {
		return { ok: false, error: 'invalid_split_sheet_did' };
	}
	if (
		input.x402_receipt_hash !== null &&
		(typeof input.x402_receipt_hash !== 'string' || !SHA256_RE.test(input.x402_receipt_hash))
	) {
		return { ok: false, error: 'invalid_x402_receipt_hash' };
	}

	// Confine BOTH intermediate directories (via realpathSync) AND final file (via O_NOFOLLOW + fstatSync).
	let rootReal: string;
	let fileAbs: string;
	try {
		rootReal = realpathSync(resolve(projectRootDir));
		fileAbs = resolve(rootReal, input.local_rel_path);
		const parentReal = realpathSync(dirname(fileAbs));
		if (!isWithinDirectory(rootReal, parentReal) || !isWithinDirectory(rootReal, fileAbs)) {
			return { ok: false, error: 'local_path_escapes_project_root' };
		}
	} catch {
		return { ok: false, error: 'pulled_asset_missing_or_symlink' };
	}

	let actualSha: string;
	try {
		actualSha = hashRegularFileSha256NoFollow(fileAbs);
	} catch {
		return { ok: false, error: 'pulled_asset_missing_or_symlink' };
	}
	if (actualSha !== input.asset_sha256) {
		return { ok: false, error: 'pulled_asset_sha256_mismatch' };
	}

	let ledgerDirReal: string;
	try {
		ledgerDirReal = ensureNonSymlinkDir(join(rootReal, '.omarchy-provenance'));
		if (!isWithinDirectory(rootReal, ledgerDirReal)) {
			return { ok: false, error: 'invalid_pull_ledger_dir' };
		}
	} catch {
		return { ok: false, error: 'invalid_pull_ledger_dir' };
	}

	const ledgerPath = join(ledgerDirReal, 'verified-master-pulls.json');
	const lockPath = `${ledgerPath}.lock`;
	try {
		return withExclusiveLock(lockPath, () => {
			let existing: VerifiedMasterPullV1[] = [];
			const rawText = readRegularUtf8NoFollow(ledgerPath);
			if (rawText !== null) {
				const parsed = JSON.parse(rawText);
				if (!Array.isArray(parsed)) {
					return { ok: false as const, error: 'corrupt_pull_ledger_json' };
				}
				existing = parsed as VerifiedMasterPullV1[];
			}
			if (existing.some((r) => r?.pull_id === input.pull_id)) {
				return { ok: false as const, error: 'duplicate_pull_id' };
			}
			if (existing.length >= MAX_PULL_RECORDS) {
				return { ok: false as const, error: 'pull_ledger_full' };
			}

			const record: VerifiedMasterPullV1 = {
				schema: OMARCHY_VERIFIED_MASTER_PULL_SCHEMA_V1,
				v: 1,
				pull_id: input.pull_id,
				pulled_at: input.pulled_at,
				source: input.source,
				studio_app: 'open-creator-studio',
				asset_sha256: input.asset_sha256,
				local_rel_path: input.local_rel_path,
				bundle_id: input.bundle_id,
				manifest_sha256: input.manifest_sha256,
				ciphertext_merkle_sha256: input.ciphertext_merkle_sha256,
				ocme_content_did: input.ocme_content_did,
				ocme_media_did: input.ocme_media_did,
				license_code: input.license_code,
				x402_receipt_hash: input.x402_receipt_hash,
				split_sheet_did: input.split_sheet_did
			};

			writeFileAtomic(ledgerPath, `${JSON.stringify([...existing, record], null, 2)}\n`, {
				encoding: 'utf8',
				mode: process.platform !== 'win32' ? 0o644 : undefined
			});
			return { ok: true as const, ledgerPath, record };
		});
	} catch {
		return { ok: false, error: 'pull_ledger_io_or_parse_error' };
	}
}

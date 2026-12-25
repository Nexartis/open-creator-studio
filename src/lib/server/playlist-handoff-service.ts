// SPDX-License-Identifier: MIT
// Playlist Handoff inbox, staged storage, fd-verified local media ingestion, and mesh.sock ACK/send.
// Enforces Board H6 (O_NOFOLLOW + fstat + SHA-256 on exact fd) and Board H7 (untrusted tag escaping).

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	CUBICLE_THREAD_BANNER_SCHEMA_V1,
	escapeUntrustedTags,
	type CubicleThreadBannerV1,
	type PendingHandoffBannerItemV1,
	type PrivacyLevel
} from '@open-creator-studio/agent-os/collab-contracts';
import {
	sanitizePlaylistHandoffForDisplay,
	stripLocalPathsForRelay,
	validatePlaylistHandoffV1,
	type PlaylistHandoffV1,
	type SanitizedPlaylistHandoffV1
} from '@open-creator-studio/agent-os/playlist-handoff';
import { MediaRootError, openVerifiedHandoffMediaFd } from '@open-creator-studio/desktop-shell';
import { writeFileAtomic } from '$lib/server/db/atomic-fs';
import { resolveAllAuthorizedMediaRoots } from '$lib/server/linked-folders';
import { getOmarchyMeshClient, type OmarchyMeshClient } from '$lib/server/omarchy-mesh-client';
import { getStudioStore, resolveStudioDataDir } from '$lib/server/studio-store';
import type { CreatorProject, LocalAssetRecord, ProjectCategory } from '$lib/studio/types';

export interface PendingHandoffEnvelope {
	handoff: SanitizedPlaylistHandoffV1;
	source: 'mesh' | 'staged';
	meshMessageId?: string;
	stagedAt: string;
	untrusted: true;
}

interface HandoffResolutionRecord {
	handoffId: string;
	status: 'accepted' | 'rejected' | 'dismissed';
	decidedAt: string;
	projectId?: string;
	reason?: string;
}

interface StagedInboxFile {
	version: 1;
	staged: PendingHandoffEnvelope[];
	resolved: Record<string, HandoffResolutionRecord>;
}

const MAX_STAGED_HANDOFFS = 100;
const MAX_RESOLVED_HISTORY = 500;

function inboxFilePath(): string {
	const dir = resolveStudioDataDir();
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	return join(dir, 'playlist-handoff-inbox.json');
}

function readInboxFile(): StagedInboxFile {
	const file = inboxFilePath();
	if (!existsSync(file)) {
		return { version: 1, staged: [], resolved: {} };
	}
	try {
		const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StagedInboxFile>;
		return {
			version: 1,
			staged: Array.isArray(parsed?.staged) ? parsed.staged : [],
			resolved:
				parsed?.resolved && typeof parsed.resolved === 'object' && !Array.isArray(parsed.resolved)
					? parsed.resolved
					: {}
		};
	} catch {
		return { version: 1, staged: [], resolved: {} };
	}
}

function writeInboxFile(state: StagedInboxFile): void {
	const resolvedEntries = Object.entries(state.resolved);
	const trimmedResolved =
		resolvedEntries.length > MAX_RESOLVED_HISTORY
			? Object.fromEntries(resolvedEntries.slice(-MAX_RESOLVED_HISTORY))
			: state.resolved;
	const next: StagedInboxFile = {
		version: 1,
		staged: state.staged.slice(0, MAX_STAGED_HANDOFFS),
		resolved: trimmedResolved
	};
	writeFileAtomic(inboxFilePath(), `${JSON.stringify(next, null, 2)}\n`, {
		encoding: 'utf8',
		mode: process.platform !== 'win32' ? 0o600 : undefined
	});
}

function mapIntentToCategory(intent: PlaylistHandoffV1['specialist_intent']): ProjectCategory {
	switch (intent) {
		case 'master_video_dj_set':
			return 'dj-set';
		case 'trim_and_bumper':
		case 'assemble_show_wheel':
			return 'channel-promo';
		default:
			return 'music-video';
	}
}

function buildThreadBanner(
	handoffs: PendingHandoffEnvelope[],
	privacyTier: PrivacyLevel
): CubicleThreadBannerV1 | null {
	if (handoffs.length === 0) return null;
	const firstThreadId =
		handoffs.find((h) => h.handoff.cubicle_thread_id)?.handoff.cubicle_thread_id ??
		'thr_local_studio_inbox';
	const pending_handoffs: PendingHandoffBannerItemV1[] = handoffs.map((entry) => ({
		handoff_id: entry.handoff.handoff_id,
		source_app: entry.handoff.source_app,
		source_agent: escapeUntrustedTags(entry.handoff.source_agent),
		playlist_title: escapeUntrustedTags(entry.handoff.playlist.title),
		item_count: entry.handoff.playlist.item_count,
		total_bytes: entry.handoff.playlist.total_bytes,
		specialist_intent: entry.handoff.specialist_intent,
		untrusted: true,
		...(entry.handoff.handover_uri ? { handover_uri: entry.handoff.handover_uri } : {})
	}));
	return {
		schema_version: CUBICLE_THREAD_BANNER_SCHEMA_V1,
		thread_id: firstThreadId,
		context_slug: 'open-creator-studio',
		attention_level: 'T2',
		privacy_tier: privacyTier,
		pending_handoffs
	};
}

export async function listIncomingPlaylistHandoffs(options?: {
	meshClient?: OmarchyMeshClient;
}): Promise<{
	handoffs: PendingHandoffEnvelope[];
	meshOnline: boolean;
	privacyTier: PrivacyLevel;
	banner: CubicleThreadBannerV1 | null;
}> {
	const meshClient = options?.meshClient ?? getOmarchyMeshClient();
	const inbox = readInboxFile();
	const byId = new Map<string, PendingHandoffEnvelope>();

	// Load locally staged pending handoffs first (re-sanitized on read)
	for (const entry of inbox.staged) {
		const validated = validatePlaylistHandoffV1(entry.handoff);
		if (!validated.ok) continue;
		if (inbox.resolved[validated.value.handoff_id]) continue;
		byId.set(validated.value.handoff_id, {
			handoff: sanitizePlaylistHandoffForDisplay(validated.value),
			source: entry.source ?? 'staged',
			...(entry.meshMessageId ? { meshMessageId: entry.meshMessageId } : {}),
			stagedAt: entry.stagedAt,
			untrusted: true
		});
	}

	// Best-effort poll from local AF_UNIX omarchy mesh.sock
	let meshOnline = false;
	let privacyTier: PrivacyLevel = 'strict';
	const [pollRes, privacyRes] = await Promise.all([
		meshClient.poll({ appId: 'open-creator-studio', kinds: ['playlist_handoff'] }),
		meshClient.getPrivacyStatus()
	]);

	if (privacyRes.ok && privacyRes.result?.privacy_tier) {
		privacyTier = privacyRes.result.privacy_tier;
		meshOnline = true;
	}

	if (pollRes.ok && Array.isArray(pollRes.result?.messages)) {
		meshOnline = true;
		for (const msg of pollRes.result.messages) {
			if (msg.kind !== 'playlist_handoff') continue;
			const validated = validatePlaylistHandoffV1(msg.payload);
			if (!validated.ok) continue;
			if (inbox.resolved[validated.value.handoff_id]) continue;
			byId.set(validated.value.handoff_id, {
				handoff: sanitizePlaylistHandoffForDisplay(validated.value),
				source: 'mesh',
				meshMessageId: msg.message_id,
				stagedAt: msg.received_at ?? validated.value.created_at_utc,
				untrusted: true
			});
		}
	}

	const handoffs = [...byId.values()].sort((a, b) => b.stagedAt.localeCompare(a.stagedAt));
	return {
		handoffs,
		meshOnline,
		privacyTier,
		banner: buildThreadBanner(handoffs, privacyTier)
	};
}

/**
 * Stages a playlist handoff into the local review inbox.
 * Safe for MCP tools: NEVER auto-accepts, NEVER opens local files, NEVER creates projects.
 */
export function stagePlaylistHandoff(
	rawHandoff: unknown
): { ok: true; envelope: PendingHandoffEnvelope; duplicate: boolean } | { ok: false; error: string } {
	const validated = validatePlaylistHandoffV1(rawHandoff);
	if (!validated.ok) {
		return { ok: false, error: validated.error };
	}

	const sanitized = sanitizePlaylistHandoffForDisplay(validated.value);
	const inbox = readInboxFile();

	if (inbox.resolved[sanitized.handoff_id]) {
		return { ok: false, error: `handoff_already_${inbox.resolved[sanitized.handoff_id].status}` };
	}

	const existing = inbox.staged.find((e) => e.handoff.handoff_id === sanitized.handoff_id);
	if (existing) {
		return { ok: true, envelope: existing, duplicate: true };
	}

	if (inbox.staged.length >= MAX_STAGED_HANDOFFS) {
		return { ok: false, error: 'staged_handoff_inbox_full' };
	}

	const envelope: PendingHandoffEnvelope = {
		handoff: sanitized,
		source: 'staged',
		stagedAt: new Date().toISOString(),
		untrusted: true
	};
	inbox.staged = [envelope, ...inbox.staged];
	writeInboxFile(inbox);
	return { ok: true, envelope, duplicate: false };
}

/**
 * Operator-confirmed accept of a pending playlist handoff:
 * 1. Verifies EVERY item with `local_path` via `openVerifiedHandoffMediaFd` (O_NOFOLLOW + fstat + SHA-256 on exact fd).
 * 2. Creates an OCS project (or attaches to `projectId`) populated with the curated playlist items & screening markers.
 * 3. Persists resolution state and ACKs `mesh.sock` (best-effort if offline).
 */
export async function acceptPlaylistHandoff(
	handoffId: string,
	options?: { meshClient?: OmarchyMeshClient; projectId?: string }
): Promise<
	| {
			ok: true;
			project: CreatorProject;
			assets: LocalAssetRecord[];
			verifiedLocalCount: number;
			markerCount: number;
			meshAcked: boolean;
	  }
	| { ok: false; status: number; error: string }
> {
	const meshClient = options?.meshClient ?? getOmarchyMeshClient();
	const listed = await listIncomingPlaylistHandoffs({ meshClient });
	const pending = listed.handoffs.find((entry) => entry.handoff.handoff_id === handoffId);
	if (!pending) {
		return { ok: false, status: 404, error: 'handoff_not_found' };
	}

	const handoff = pending.handoff;
	const authorizedRoots = resolveAllAuthorizedMediaRoots();

	// Phase 1: Fail-closed fd + SHA-256 verification of EVERY local media path before any DB write
	const verifiedPaths = new Map<number, { realPath: string; sizeBytes: number; rootId: string }>();
	for (let i = 0; i < handoff.playlist.items.length; i++) {
		const item = handoff.playlist.items[i];
		if (!item.local_path) continue;
		try {
			const handle = openVerifiedHandoffMediaFd(item.local_path, item.asset_sha256, authorizedRoots);
			try {
				verifiedPaths.set(i, {
					realPath: handle.realPath,
					sizeBytes: handle.sizeBytes,
					rootId: handle.rootId
				});
			} finally {
				closeSync(handle.fd);
			}
		} catch (err) {
			if (err instanceof MediaRootError) {
				return { ok: false, status: err.httpStatus, error: `${err.code}: ${err.message}` };
			}
			return {
				ok: false,
				status: 403,
				error: `handoff_media_verification_failed: ${err instanceof Error ? err.message : String(err)}`
			};
		}
	}

	// Phase 2: Create or locate OCS project & populate take-bin items + screening markers
	const store = getStudioStore();
	let project: CreatorProject | null = null;
	if (options?.projectId) {
		project = store.getProject(options.projectId);
	}
	if (!project) {
		project = store.createProject({
			title: escapeUntrustedTags(handoff.playlist.title).slice(0, 120),
			category: mapIntentToCategory(handoff.specialist_intent),
			cubiSiteUrl: handoff.target_destination
		});
	}

	const primarySceneId = project.scenes[0]?.id ?? null;
	const createdAssets: LocalAssetRecord[] = [];
	let markerCount = 0;
	const nowIso = new Date().toISOString();

	for (let i = 0; i < handoff.playlist.items.length; i++) {
		const item = handoff.playlist.items[i];
		const verified = verifiedPaths.get(i);
		const markers = (item.screening_markers ?? []).map((mk) => ({
			...mk,
			category: escapeUntrustedTags(mk.category),
			note: escapeUntrustedTags(mk.note)
		}));
		markerCount += markers.length;

		const asset: LocalAssetRecord = {
			id: `ho_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
			projectId: project.id,
			sceneId: primarySceneId,
			engine: 'playlist-handoff',
			kind: item.media_type,
			prompt: escapeUntrustedTags(item.title),
			outputPath: verified?.realPath ?? '',
			sha256: item.asset_sha256,
			durationSeconds: item.duration_sec ?? 0,
			elapsedSeconds: 0,
			hearted: item.screening_verdict === 'approved',
			meta: {
				handoffId: handoff.handoff_id,
				playlistId: handoff.playlist.id,
				playlistTitle: escapeUntrustedTags(handoff.playlist.title),
				sourceApp: handoff.source_app,
				sourceAgent: escapeUntrustedTags(handoff.source_agent),
				specialistIntent: handoff.specialist_intent,
				intentBrief: escapeUntrustedTags(handoff.intent_brief),
				cubicleThreadId: handoff.cubicle_thread_id ?? null,
				handoverUri: handoff.handover_uri ?? null,
				screeningVerdict: item.screening_verdict,
				inMs: item.in_ms ?? null,
				outMs: item.out_ms ?? null,
				resolution: item.resolution ?? null,
				videoCodec: item.video_codec ?? null,
				audioCodec: item.audio_codec ?? null,
				sizeBytes: verified?.sizeBytes ?? item.size_bytes ?? null,
				verifiedRootId: verified?.rootId ?? null,
				verifiedLocalPath: Boolean(verified),
				screeningMarkers: markers,
				untrusted: true
			},
			createdAt: nowIso
		};
		store.saveLocalAsset(asset);
		createdAssets.push(asset);
	}

	// Phase 3: Mark resolved & ACK mesh.sock
	const inbox = readInboxFile();
	inbox.staged = inbox.staged.filter((e) => e.handoff.handoff_id !== handoffId);
	inbox.resolved[handoffId] = {
		handoffId,
		status: 'accepted',
		decidedAt: nowIso,
		projectId: project.id
	};
	writeInboxFile(inbox);

	const ackRes = await meshClient.ack({
		messageId: pending.meshMessageId,
		handoffId,
		status: 'accepted'
	});

	return {
		ok: true,
		project,
		assets: createdAssets,
		verifiedLocalCount: verifiedPaths.size,
		markerCount,
		meshAcked: ackRes.ok
	};
}

export async function resolvePlaylistHandoff(
	handoffId: string,
	action: 'reject' | 'dismiss',
	options?: { meshClient?: OmarchyMeshClient; reason?: string }
): Promise<{ ok: true; status: 'rejected' | 'dismissed'; meshAcked: boolean } | { ok: false; status: number; error: string }> {
	const meshClient = options?.meshClient ?? getOmarchyMeshClient();
	const listed = await listIncomingPlaylistHandoffs({ meshClient });
	const pending = listed.handoffs.find((entry) => entry.handoff.handoff_id === handoffId);
	if (!pending) {
		return { ok: false, status: 404, error: 'handoff_not_found' };
	}

	const status = action === 'reject' ? 'rejected' : 'dismissed';
	const inbox = readInboxFile();
	inbox.staged = inbox.staged.filter((e) => e.handoff.handoff_id !== handoffId);
	inbox.resolved[handoffId] = {
		handoffId,
		status,
		decidedAt: new Date().toISOString(),
		...(options?.reason ? { reason: escapeUntrustedTags(options.reason).slice(0, 256) } : {})
	};
	writeInboxFile(inbox);

	const ackRes = await meshClient.ack({
		messageId: pending.meshMessageId,
		handoffId,
		status
	});

	return { ok: true, status, meshAcked: ackRes.ok };
}

export async function sendPlaylistHandoff(
	rawHandoff: unknown,
	options?: { meshClient?: OmarchyMeshClient; stripLocalPaths?: boolean }
): Promise<
	| { ok: true; handoff: PlaylistHandoffV1; meshQueued: boolean; meshMessageId?: string }
	| { ok: false; status: number; error: string }
> {
	const validated = validatePlaylistHandoffV1(rawHandoff);
	if (!validated.ok) {
		return { ok: false, status: 400, error: validated.error };
	}

	const outbound = options?.stripLocalPaths
		? stripLocalPathsForRelay(validated.value)
		: validated.value;

	const meshClient = options?.meshClient ?? getOmarchyMeshClient();
	const res = await meshClient.send({
		targetApp: outbound.target_app,
		targetAgent: outbound.target_agent,
		kind: 'playlist_handoff',
		payload: outbound
	});

	if (!res.ok) {
		return {
			ok: false,
			status: res.offline ? 503 : 502,
			error: res.error
		};
	}

	return {
		ok: true,
		handoff: outbound,
		meshQueued: res.result?.queued !== false,
		...(res.result?.message_id ? { meshMessageId: res.result.message_id } : {})
	};
}

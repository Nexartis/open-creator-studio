// SPDX-License-Identifier: MIT
// Singleton server-side AgentOsSessionHub, AgentOsConsentStore, DoorRouter,
// and local PlaylistReviewLedger for Open Creator Studio (Vela).

import Database from 'better-sqlite3';
import { openPlaylistReviewDatabase } from '$lib/server/db/playlist-review';
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { getStudioStore, resolveStudioDataDir } from '$lib/server/studio-store';
import {
	AgentOsConsentStore,
	AgentOsSessionHub,
	DoorRouter,
	PlaylistReviewLedger,
	STUDIO_AGENT_IDENTITY,
	draftScreeningNote,
	inspectBezzSelection,
	type AgentOsPersistenceAdapter,
	type DelegatedApprovalSummary,
	type DoorPresenceSummary,
	type PersistedHubState,
	type PlaylistHandoffV1,
	type PlaylistPeerContext,
	type PlaylistReviewDecision,
	type PlaylistReviewReceipt,
	type ReviewPrivacyTier,
	type StagedPlaylistReviewSummary
} from '@open-creator-studio/agent-os';

const HUB_STATE_META_KEY = 'agent_os_hub_state_v2';

interface StagedPlaylistReviewEntry {
	summary: StagedPlaylistReviewSummary;
	handoff: PlaylistHandoffV1;
	receipt: PlaylistReviewReceipt;
	outboundReply: PlaylistHandoffV1 | null;
	hostPrincipal: string;
}

interface ReviewLedgerHostState {
	db: Database.Database;
	ledger: PlaylistReviewLedger;
	entries: Map<string, StagedPlaylistReviewEntry>;
	currentPeer: PlaylistPeerContext | null;
	authorizedDecision: { handoffId: string; decision: PlaylistReviewDecision } | null;
}

let singletonHub: AgentOsSessionHub | null = null;
let singletonConsent: AgentOsConsentStore | null = null;
let singletonDoorRouter: DoorRouter | null = null;
let singletonReviewHost: ReviewLedgerHostState | null = null;

function buildDelegatedApprovalSummaries(router: DoorRouter): DelegatedApprovalSummary[] {
	return router.listRequests().map((r) => ({
		id: r.id,
		peerApp: r.peerApp,
		peerAgent: r.peerAgent,
		gateTier: r.gateTier,
		actionName: r.actionName,
		summary: r.summary,
		requestedScopes: [...r.requestedScopes],
		narrowedScopes: [...r.narrowedScopes],
		chainDepth: r.chainDepth,
		maxOps: r.maxOps,
		status: r.status,
		createdAt: r.createdAt,
		expiresAt: r.expiresAt,
		decidedAt: r.decidedAt,
		mintedGrantId: r.mintedGrant?.grant_id ?? null
	}));
}

function buildDoorPresenceSummary(router: DoorRouter): DoorPresenceSummary {
	const status = router.getStatus();
	return {
		doorPrincipal: status.doorPrincipal,
		activeDoorId: status.activeDoor?.doorId ?? null,
		focused: Boolean(status.activeDoor?.focused),
		privacyTier: status.privacyTier,
		privacyBlocked: status.privacyBlocked,
		pendingCount: status.pendingCount,
		revokedGrantCount: status.revokedGrantCount
	};
}

function attachLiveProviders(hub: AgentOsSessionHub): void {
	hub.setLiveContextProviders({
		delegatedApprovals: () =>
			singletonDoorRouter ? buildDelegatedApprovalSummaries(singletonDoorRouter) : [],
		stagedPlaylistReviews: () =>
			singletonReviewHost
				? Array.from(singletonReviewHost.entries.values()).map((e) => ({
						...e.summary,
						items: e.summary.items.map((item) => ({ ...item }))
					}))
				: [],
		doorPresence: () =>
			singletonDoorRouter ? buildDoorPresenceSummary(singletonDoorRouter) : null
	});
}

function createReviewLedgerHost(dbPath: string): ReviewLedgerHostState {
	if (dbPath !== ':memory:') {
		mkdirSync(resolveStudioDataDir(), { recursive: true, mode: 0o700 });
	}
	const db = openPlaylistReviewDatabase(dbPath);
	const state: ReviewLedgerHostState = {
		db,
		ledger: null as unknown as PlaylistReviewLedger,
		entries: new Map(),
		currentPeer: null,
		authorizedDecision: null
	};
	state.ledger = new PlaylistReviewLedger(db, {
		currentPeer: () => state.currentPeer,
		consumeOperatorDecision: (receipt, decision) => {
			if (
				state.authorizedDecision &&
				state.authorizedDecision.handoffId === receipt.handoff_id &&
				state.authorizedDecision.decision === decision
			) {
				state.authorizedDecision = null;
				return true;
			}
			return false;
		}
	});
	return state;
}

function reviewLedgerPath(): string {
	return process.env.VITEST === 'true'
		? ':memory:'
		: join(resolveStudioDataDir(), 'playlist-review-ledger.sqlite');
}

function ensureReviewLedgerHost(): ReviewLedgerHostState {
	if (!singletonReviewHost) {
		singletonReviewHost = createReviewLedgerHost(reviewLedgerPath());
	}
	return singletonReviewHost;
}

export function createSqliteHubPersistence(): AgentOsPersistenceAdapter {
	return {
		load: () => {
			try {
				const raw = getStudioStore().getMeta(HUB_STATE_META_KEY);
				if (!raw) return null;
				return JSON.parse(raw) as PersistedHubState;
			} catch {
				return null;
			}
		},
		save: (state: PersistedHubState) => {
			try {
				getStudioStore().setMeta(HUB_STATE_META_KEY, JSON.stringify(state));
			} catch {
				// best effort
			}
		}
	};
}

// Snapshot the device's eligibility at creation. The launcher checks the same
// shield again before reading and before returning a summary.
function workReviewEnabled(): boolean {
	if (process.platform !== 'linux' || process.env.OPEN_CREATOR_DESKTOP_SHELL !== '1' ||
		process.env.OPEN_CREATOR_REVIEW_CONTEXT !== 'work' || !process.getuid) return false;
	try {
		const uid = process.getuid();
		const shield = '/run/user/' + uid + '/omarchy/privacy-shield.d';
		const info = lstatSync(shield);
		return info.isDirectory() && info.uid === uid && (info.mode & 0o777) === 0o700 &&
			realpathSync(shield) === shield && readdirSync(shield).length === 0;
	} catch {
		return false;
	}
}

export function getAgentOsDoorRouter(): DoorRouter {
	if (!singletonDoorRouter) {
		singletonDoorRouter = new DoorRouter({
			allowDesktopProjection: workReviewEnabled,
			doorPrincipal: `did:omarchy:door:${STUDIO_AGENT_IDENTITY.appId}:${STUDIO_AGENT_IDENTITY.id}`
		});
	}
	return singletonDoorRouter;
}

export function getAgentOsHub(): AgentOsSessionHub {
	if (!singletonHub) {
		singletonHub = new AgentOsSessionHub({
			agentName: STUDIO_AGENT_IDENTITY.fullName,
			initialMode: 'codrive',
			allowDesktopProjection: () => workReviewEnabled() && getAgentOsDoorRouter().getStatus().privacyTier === 'standard',
			persistence: createSqliteHubPersistence()
		});
		attachLiveProviders(singletonHub);
	}
	return singletonHub;
}

export function getAgentOsConsentStore(): AgentOsConsentStore {
	if (!singletonConsent) {
		const consentPath = join(resolveStudioDataDir(), 'agent-os-consent.json');
		singletonConsent = new AgentOsConsentStore(consentPath);
	}
	return singletonConsent;
}

const HOST_OPERATOR_PLAYLIST_PRINCIPAL = 'local:operator:omarchy-rocks:bezz';

function resolveHostPrivacyTierForReview(): ReviewPrivacyTier {
	const doorPrivacy = getAgentOsDoorRouter().getStatus().privacyTier;
	if (doorPrivacy === 'local_only' || doorPrivacy === 'existence_hidden') {
		return 'local_only';
	}
	return doorPrivacy === 'confidential' ? 'confidential' : 'standard';
}

function buildHostBoundRocksPeerContext(hostPrincipal: string): PlaylistPeerContext {
	const hostTier = resolveHostPrivacyTierForReview();
	return {
		authenticated: true,
		sameHost: true,
		admitted: true,
		principal: hostPrincipal,
		app: 'omarchy-rocks',
		agent: 'bezz',
		receiverApp: STUDIO_AGENT_IDENTITY.appId,
		receiverAgent: STUDIO_AGENT_IDENTITY.id,
		hostTier,
		threadTier: hostTier,
		messageTier: hostTier
	};
}

export function listStagedPlaylistReviews(): StagedPlaylistReviewSummary[] {
	const host = ensureReviewLedgerHost();
	return Array.from(host.entries.values()).map((entry) => ({
		...entry.summary,
		items: entry.summary.items.map((item) => ({ ...item }))
	}));
}

// A cold lookup must never initialize a ledger, migrate a database or reconstruct an inbox.
export function lookupLocalPlaylistReview(rawHandoff: unknown): PlaylistReviewReceipt | null {
	if (!rawHandoff || typeof rawHandoff !== 'object') return null;
	if (!inspectBezzSelection(rawHandoff, { sameHost: false }).ok) return null;
	let reader: Database.Database | undefined;
	try {
		const path = reviewLedgerPath();
		if (path !== ':memory:') {
			reader = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 });
		}
		const db = reader ?? singletonReviewHost?.db;
		if (!db) return null;
		const ledger = new PlaylistReviewLedger(db, {
			currentPeer: () => buildHostBoundRocksPeerContext(HOST_OPERATOR_PLAYLIST_PRINCIPAL),
			consumeOperatorDecision: () => false
		});
		return ledger.lookup(rawHandoff as PlaylistHandoffV1);
	} catch {
		// Missing records, inaccessible stores and privacy refusals share one public outcome.
		return null;
	} finally {
		reader?.close();
	}
}

export function stageLocalPlaylistReview(
	rawHandoff: unknown,
	options?: { allowSameHostLocalPaths?: boolean }
): { receipt: PlaylistReviewReceipt; summary: StagedPlaylistReviewSummary } {
	const host = ensureReviewLedgerHost();
	const allowSameHost = options?.allowSameHostLocalPaths === true;
	const inspected = inspectBezzSelection(rawHandoff, { sameHost: allowSameHost });
	if (!inspected.ok) {
		throw new Error(`playlist_review: ${inspected.error}`);
	}
	const hostPrincipal = HOST_OPERATOR_PLAYLIST_PRINCIPAL;
	const peer = buildHostBoundRocksPeerContext(hostPrincipal);
	host.currentPeer = peer;
	let receipt: PlaylistReviewReceipt;
	try {
		receipt = host.ledger.stage(rawHandoff, {
			resumePending: !host.entries.has(inspected.value.handoff_id)
		});
	} finally {
		host.currentPeer = null;
	}

	// Never store local_path or sidecar_path in the UI-facing staged summary.
	const handoff = inspected.value;
	const summary: StagedPlaylistReviewSummary = {
		handoffId: receipt.handoff_id,
		payloadSha256: receipt.payload_sha256,
		sourceApp: handoff.source_app,
		sourceAgent: handoff.source_agent,
		targetApp: handoff.target_app,
		targetAgent: handoff.target_agent,
		playlistTitle: handoff.playlist.title,
		itemCount: handoff.playlist.item_count,
		totalBytes: handoff.playlist.total_bytes,
		privacyTier: receipt.privacy_tier,
		status: receipt.status,
		stagedAt: new Date().toISOString(),
		decidedAt: null,
		items: handoff.playlist.items.map((clip) => ({
			title: clip.title,
			assetSha256: clip.asset_sha256,
			mediaType: clip.media_type,
			durationSec: clip.duration_sec,
			sizeBytes: clip.size_bytes,
			screeningVerdict: clip.screening_verdict,
			...(clip.in_ms !== undefined ? { inMs: clip.in_ms } : {}),
			...(clip.out_ms !== undefined ? { outMs: clip.out_ms } : {})
		}))
	};

	host.entries.set(receipt.handoff_id, {
		summary,
		handoff,
		receipt,
		outboundReply: null,
		hostPrincipal
	});
	getAgentOsHub().emitDoorEvent('PLAYLIST_REVIEW_UPDATED', {
		handoffId: receipt.handoff_id,
		status: receipt.status
	});
	return { receipt, summary };
}

export async function decideLocalPlaylistReview(
	handoffId: string,
	decision: PlaylistReviewDecision,
	options?: {
		note?: { clipIndex?: number; positionMs: number; text: string };
	}
): Promise<{
	receipt: PlaylistReviewReceipt;
	summary: StagedPlaylistReviewSummary;
	outboundReply: PlaylistHandoffV1 | null;
}> {
	const host = ensureReviewLedgerHost();
	const entry = host.entries.get(handoffId);
	if (!entry) {
		throw new Error('playlist_review: no matching pending review');
	}
	// Always bind decide strictly to the persisted host-derived principal and live host privacy tier.
	const peer = buildHostBoundRocksPeerContext(entry.hostPrincipal);
	host.currentPeer = peer;
	host.authorizedDecision = { handoffId, decision };
	let receipt: PlaylistReviewReceipt;
	try {
		receipt = host.ledger.decide(entry.handoff, decision);
	} finally {
		host.currentPeer = null;
		host.authorizedDecision = null;
	}

	let outboundReply: PlaylistHandoffV1 | null = null;
	if (options?.note && options.note.text.trim()) {
		outboundReply = await draftScreeningNote(
			entry.handoff,
			options.note.positionMs,
			options.note.text,
			{
				authenticatedLocalLedger: true,
				clipIndex: options.note.clipIndex ?? 0
			}
		);
	}

	entry.receipt = receipt;
	entry.outboundReply = outboundReply;
	entry.summary = {
		...entry.summary,
		status: receipt.status,
		decidedAt: new Date().toISOString()
	};

	getAgentOsHub().emitDoorEvent('PLAYLIST_REVIEW_UPDATED', {
		handoffId: receipt.handoff_id,
		status: receipt.status
	});
	return { receipt, summary: entry.summary, outboundReply };
}

export function resetAgentOsSingletons(options?: {
	consentPath?: string | null;
	persistence?: AgentOsPersistenceAdapter | 'sqlite' | null;
}): {
	hub: AgentOsSessionHub;
	consent: AgentOsConsentStore;
	doorRouter: DoorRouter;
} {
	const persistence =
		options?.persistence === 'sqlite'
			? createSqliteHubPersistence()
			: (options?.persistence ?? null);
	if (singletonReviewHost) {
		try {
			singletonReviewHost.db.close();
		} catch {
			// ignore close error
		}
		singletonReviewHost = null;
	}
	singletonDoorRouter = new DoorRouter({
		doorPrincipal: `did:omarchy:door:${STUDIO_AGENT_IDENTITY.appId}:${STUDIO_AGENT_IDENTITY.id}`
	});
	singletonHub = new AgentOsSessionHub({
		agentName: STUDIO_AGENT_IDENTITY.fullName,
		initialMode: 'codrive',
		persistence
	});
	attachLiveProviders(singletonHub);
	singletonConsent = new AgentOsConsentStore(options?.consentPath ?? null);
	return { hub: singletonHub, consent: singletonConsent, doorRouter: singletonDoorRouter };
}

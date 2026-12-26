// SPDX-License-Identifier: MIT
// Non-executing, local playlist review decision ledger (`omarchy.playlist-review/v1`).
// Clean MIT port of @nexartis/vault-wire PlaylistReviewLedger with Vela / legacy agent dual-accept.

import { createHash } from 'node:crypto';
import { isCurrentStudioAgentId } from './agent-identity.ts';
import {
	canonicalPlaylistJson,
	validateLedgerHandoff,
	type PlaylistHandoffV1
} from './playlist-handoff.ts';

// Structural subset of the host's synchronous SQLite connection (`better-sqlite3` or `node:sqlite`).
export interface ReviewDatabase {
	readonly isTransaction?: boolean;
	readonly inTransaction?: boolean;
	exec(sql: string): void;
	prepare(sql: string): {
		get(...values: string[]): unknown;
		run(...values: string[]): { changes: number | bigint };
		all?(...values: string[]): unknown[];
	};
}

export type ReviewTargetStudio = Exclude<PlaylistHandoffV1['target_app'], 'omarchy-rocks'>;
export type ReviewPrivacyTier = 'standard' | 'confidential' | 'local_only';
export type PlaylistReviewDecision = 'approved' | 'rejected' | 'cancelled';

/**
 * Trusted host input, obtained independently of the message. The host must authenticate
 * the local peer, resolve its stable principal, and apply admission policy before review.
 */
export interface PlaylistPeerContext {
	authenticated: true;
	sameHost: true;
	admitted: true;
	principal: string;
	app: 'omarchy-rocks';
	agent: string;
	receiverApp: ReviewTargetStudio;
	receiverAgent: string;
	hostTier: ReviewPrivacyTier;
	threadTier: ReviewPrivacyTier;
	messageTier: ReviewPrivacyTier;
}

export interface PlaylistReviewReceipt {
	readonly schema_version: 'omarchy.playlist-review/v1';
	readonly handoff_id: string;
	readonly payload_sha256: string;
	readonly source_app: 'omarchy-rocks';
	readonly target_app: ReviewTargetStudio;
	readonly privacy_tier: Exclude<ReviewPrivacyTier, 'local_only'>;
	readonly status: 'pending' | PlaylistReviewDecision;
	readonly untrusted: true;
	readonly executed: false;
}

export interface PlaylistReviewHost {
	/** Return the current authenticated transport and policy snapshot, or null on failure. */
	currentPeer(): PlaylistPeerContext | null;
	/** Consume explicit one-shot operator consent bound to this exact receipt and decision. */
	consumeOperatorDecision(receipt: PlaylistReviewReceipt, decision: PlaylistReviewDecision): boolean;
}

const PEER_FIELDS: (keyof PlaylistPeerContext)[] = [
	'authenticated',
	'sameHost',
	'admitted',
	'principal',
	'app',
	'agent',
	'receiverApp',
	'receiverAgent',
	'hostTier',
	'threadTier',
	'messageTier'
];

function canonicalizeGeneric(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalizeGeneric(item)).join(',')}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record)
		.filter((k) => record[k] !== undefined)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeGeneric(record[k])}`).join(',')}}`;
}

function sha256Hex(raw: string): string {
	return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function matchesReceiverAgent(
	receiverApp: ReviewTargetStudio,
	expectedAgent: string,
	actualAgent: string
): boolean {
	if (actualAgent === expectedAgent) return true;
	if (
		receiverApp === 'open-creator-studio' &&
		isCurrentStudioAgentId(expectedAgent) &&
		isCurrentStudioAgentId(actualAgent)
	) {
		return true;
	}
	return false;
}

function reviewInput(input: unknown, peer: PlaylistPeerContext | null) {
	if (
		!peer ||
		!PEER_FIELDS.every((field) => Object.hasOwn(peer, field)) ||
		peer.authenticated !== true ||
		peer.admitted !== true ||
		peer.sameHost !== true ||
		peer.app !== 'omarchy-rocks' ||
		typeof peer.principal !== 'string' ||
		!peer.principal.trim() ||
		peer.principal.length > 256
	) {
		throw new Error('playlist_review: authenticated local Rocks peer required');
	}
	const tiers = [peer.hostTier, peer.threadTier, peer.messageTier];
	if (!tiers.every((tier) => tier === 'standard' || tier === 'confidential')) {
		throw new Error('playlist_review: privacy policy denied');
	}
	const parsed = validateLedgerHandoff(input);
	if (!parsed.ok) {
		throw new Error(`playlist_review: ${parsed.error}`);
	}
	const handoff = parsed.value;
	if (
		peer.app !== handoff.source_app ||
		peer.agent !== handoff.source_agent ||
		handoff.target_app === 'omarchy-rocks' ||
		handoff.target_app !== peer.receiverApp ||
		!matchesReceiverAgent(peer.receiverApp, peer.receiverAgent, handoff.target_agent)
	) {
		throw new Error('playlist_review: identity mismatch');
	}
	const receipt: PlaylistReviewReceipt = Object.freeze({
		schema_version: 'omarchy.playlist-review/v1',
		handoff_id: handoff.handoff_id,
		payload_sha256: sha256Hex(canonicalPlaylistJson(handoff)),
		source_app: peer.app,
		target_app: handoff.target_app,
		privacy_tier: tiers.includes('confidential') ? 'confidential' : 'standard',
		status: 'pending',
		untrusted: true,
		executed: false
	});
	return {
		handoff,
		receipt,
		binding: sha256Hex(canonicalizeGeneric([peer.principal, receipt])),
		key: sha256Hex(handoff.idempotency_key)
	};
}

/**
 * Non-executing, local decision ledger. Supply a private, persistent, operator-scoped
 * database with the playlist-review migrations applied, shared by all reviewers. No paths, playlist contents or peer names are stored.
 * Keep terminal entries for the lifetime of the replay domain.
 */
export class PlaylistReviewLedger {
	readonly #db: ReviewDatabase;
	readonly #host: PlaylistReviewHost;

	constructor(db: ReviewDatabase, host: PlaylistReviewHost) {
		this.#db = db;
		this.#host = host;
		this.#assertAutocommit();
	}

	// Never issue a receipt for a transition that its caller can roll back.
	#assertAutocommit(): void {
		const txFlag =
			typeof this.#db.isTransaction === 'boolean'
				? this.#db.isTransaction
				: typeof this.#db.inTransaction === 'boolean'
					? this.#db.inTransaction
					: undefined;
		if (txFlag !== false) {
			throw new Error('playlist_review: autocommit required');
		}
	}

	stage(input: unknown, options?: { resumePending?: boolean }): PlaylistReviewReceipt {
		const { receipt, binding, key } = reviewInput(input, this.#host.currentPeer());
		this.#assertAutocommit();
		const result = this.#db
			.prepare(
				`INSERT INTO main.playlist_review_v1
			(handoff_id, key_hash, binding, status) VALUES (?, ?, ?, 'pending')
			ON CONFLICT DO NOTHING`
			)
			.run(receipt.handoff_id, key, binding);
		if (result.changes !== 1 && result.changes !== 1n) {
			// A restarted host can restore the in-memory review from the original input.
			// Reattachment never changes the durable decision or grants consent.
			const pending = options?.resumePending === true && this.#db
				.prepare(
					`SELECT 1 FROM main.playlist_review_v1
					WHERE handoff_id = ? AND key_hash = ? AND binding = ? AND status = 'pending'`
				)
				.get(receipt.handoff_id, key, binding);
			if (!pending) throw new Error('playlist_review: replay');
		}
		return receipt;
	}

	/** Read the exact bound receipt without staging, consuming consent or changing its state. */
	lookup(input: PlaylistHandoffV1): PlaylistReviewReceipt | null {
		const { receipt, binding, key } = reviewInput(input, this.#host.currentPeer());
		this.#assertAutocommit();
		const row = this.#db
			.prepare(
				`SELECT status FROM main.playlist_review_v1
				WHERE handoff_id = ? AND key_hash = ? AND binding = ?`
			)
			.get(receipt.handoff_id, key, binding);
		if (!row || typeof row !== 'object' || !('status' in row)) return null;
		const { status } = row;
		if (status !== 'pending' && status !== 'approved' && status !== 'rejected' && status !== 'cancelled') {
			return null;
		}
		return Object.freeze({ ...receipt, status });
	}

	decide(input: unknown, decision: PlaylistReviewDecision): PlaylistReviewReceipt {
		if (decision !== 'approved' && decision !== 'rejected' && decision !== 'cancelled') {
			throw new Error('playlist_review: invalid decision');
		}
		const { receipt, binding } = reviewInput(input, this.#host.currentPeer());
		this.#assertAutocommit();
		const pending = this.#db.prepare(
			`SELECT 1 FROM main.playlist_review_v1
			WHERE handoff_id = ? AND binding = ? AND status = 'pending'`
		);
		if (!pending.get(receipt.handoff_id, binding)) {
			throw new Error('playlist_review: no matching pending review');
		}
		if (this.#host.consumeOperatorDecision(receipt, decision) !== true) {
			throw new Error('playlist_review: explicit operator decision required');
		}
		// A concurrent cancel or a policy change during confirmation must win.
		if (reviewInput(input, this.#host.currentPeer()).binding !== binding) {
			throw new Error('playlist_review: review context changed');
		}
		this.#assertAutocommit();
		const result = this.#db
			.prepare(
				`UPDATE main.playlist_review_v1 SET status = ?
			WHERE handoff_id = ? AND binding = ? AND status = 'pending'`
			)
			.run(decision, receipt.handoff_id, binding);
		if (result.changes !== 1 && result.changes !== 1n) {
			throw new Error('playlist_review: already resolved');
		}
		return Object.freeze({ ...receipt, status: decision });
	}
}

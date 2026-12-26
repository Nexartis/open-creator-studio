// SPDX-License-Identifier: MIT
import { openPlaylistReviewDatabase } from '$lib/server/db/playlist-review';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
	PLAYLIST_HANDOFF_SCHEMA_V1,
	PlaylistReviewLedger,
	STUDIO_AGENT_IDENTITY,
	draftScreeningNote,
	inspectBezzSelection,
	isCurrentStudioAgentId,
	normalizeOutboundAgentId,
	validatePlaylistHandoffV1,
	type PlaylistHandoffV1,
	type PlaylistPeerContext
} from '@open-creator-studio/agent-os';

function makeMultiClipHandoff(targetAgent = 'vela'): PlaylistHandoffV1 {
	return {
		schema_version: PLAYLIST_HANDOFF_SCHEMA_V1,
		handoff_id: 'pho_0123456789abcdef0123456789abcdef',
		idempotency_key: 'idem_multi_clip_01',
		created_at_utc: '2026-12-25T02:00:00.000Z',
		source_app: 'omarchy-rocks',
		source_agent: 'bezz',
		target_app: 'open-creator-studio',
		target_agent: targetAgent,
		specialist_intent: 'master_video_dj_set',
		intent_brief: 'Prepare five 1-hour live DJ sets with pre/post-roll bumpers.',
		playlist: {
			id: 'pl_dj_batch_01',
			title: 'Night Club Live Sets Batch',
			item_count: 2,
			total_bytes: 3_000_000,
			items: [
				{
					asset_sha256: 'a'.repeat(64),
					title: 'Set 01 — Deep Tech',
					media_type: 'video',
					duration_sec: 3600,
					size_bytes: 1_500_000,
					screening_verdict: 'approved',
					in_ms: 0,
					out_ms: 3_600_000
				},
				{
					asset_sha256: 'b'.repeat(64),
					title: 'Set 02 — Midnight House',
					media_type: 'video',
					duration_sec: 3600,
					size_bytes: 1_500_000,
					screening_verdict: 'needs_fix',
					in_ms: 0,
					out_ms: 3_600_000
				}
			]
		}
	};
}

describe('Vela agent identity, BOM stripping & PlaylistReviewLedger', () => {
	it('centralizes Vela identity and dual-accepts legacy agent IDs', () => {
		expect(STUDIO_AGENT_IDENTITY.id).toBe('vela');
		expect(STUDIO_AGENT_IDENTITY.displayName).toBe('Vela');
		expect(isCurrentStudioAgentId('vela')).toBe(true);
		expect(isCurrentStudioAgentId('co-drive')).toBe(true);
		expect(isCurrentStudioAgentId('studio-codrive')).toBe(true);
		expect(isCurrentStudioAgentId('nabu')).toBe(false);
		expect(normalizeOutboundAgentId('co-drive')).toBe('vela');
		expect(normalizeOutboundAgentId('studio-codrive')).toBe('vela');
		expect(normalizeOutboundAgentId(undefined)).toBe('vela');
	});

	it('strips optional leading UTF-8 BOM and dual-accepts vela and co-drive', () => {
		const handoffVela = makeMultiClipHandoff('vela');
		const handoffLegacy = makeMultiClipHandoff('co-drive');

		const utf8WithBom = Buffer.concat([
			Buffer.from([0xef, 0xbb, 0xbf]),
			Buffer.from(JSON.stringify(handoffVela), 'utf8')
		]);
		const parsedBomBytes = validatePlaylistHandoffV1(utf8WithBom);
		expect(parsedBomBytes.ok).toBe(true);

		const parsedBomStr = inspectBezzSelection(`\uFEFF${JSON.stringify(handoffLegacy)}`);
		expect(parsedBomStr.ok).toBe(true);

		const inspectedVela = inspectBezzSelection(handoffVela);
		expect(inspectedVela.ok).toBe(true);
	});

	it('allows multi-clip review note drafting for authenticated local ledger handoffs emitting vela', async () => {
		const handoff = makeMultiClipHandoff('vela');
		// Unverified manual mode still rejects multi-clip note drafting
		const unverifiedReply = await draftScreeningNote(handoff, 15_000, 'Tighten transition');
		expect(unverifiedReply).toBeNull();

		// Authenticated local ledger mode permits multi-clip note drafting on clip 1
		const ledgerReply = await draftScreeningNote(handoff, 15_000, 'Tighten transition at 15s', {
			authenticatedLocalLedger: true,
			clipIndex: 1
		});
		expect(ledgerReply).not.toBeNull();
		expect(ledgerReply!.source_agent).toBe('vela');
		expect(ledgerReply!.target_agent).toBe('bezz');
		expect(ledgerReply!.playlist.items[1].screening_markers?.at(-1)?.note).toBe(
			'Tighten transition at 15s'
		);
	});

	it('stages and decides reviews in SQLite PlaylistReviewLedger with replay protection and privacy gate', () => {
		const db = openPlaylistReviewDatabase(':memory:');
		let peer: PlaylistPeerContext | null = {
			authenticated: true,
			sameHost: true,
			admitted: true,
			principal: 'local:rocks:bezz:uid1000',
			app: 'omarchy-rocks',
			agent: 'bezz',
			receiverApp: 'open-creator-studio',
			receiverAgent: 'vela',
			hostTier: 'standard',
			threadTier: 'standard',
			messageTier: 'standard'
		};
		let operatorApproved = false;

		const ledger = new PlaylistReviewLedger(db, {
			currentPeer: () => peer,
			consumeOperatorDecision: () => {
				if (!operatorApproved) return false;
				operatorApproved = false;
				return true;
			}
		});

		const handoff = makeMultiClipHandoff('co-drive'); // legacy agent dual-accepted!
		expect(ledger.lookup(handoff)).toBeNull();
		const changed = structuredClone(handoff);
		changed.playlist.title += '\u200b';
		for (const input of [changed, JSON.stringify(changed), new TextEncoder().encode(JSON.stringify(changed))]) {
			expect(() => ledger.stage(input)).toThrow(/invalid_playlist_handoff/);
			expect(ledger.lookup(handoff)).toBeNull();
		}
		const staged = ledger.stage(JSON.stringify(handoff));
		expect(ledger.lookup(handoff)).toEqual(staged);
		expect(staged.status).toBe('pending');
		expect(staged.target_app).toBe('open-creator-studio');
		expect(staged.untrusted).toBe(true);
		expect(staged.executed).toBe(false);

		// Replay must fail closed
		expect(() => ledger.stage(handoff)).toThrow(/replay/);

		const original = peer;
		peer = { ...original, principal: 'another-peer' };
		expect(ledger.lookup(handoff)).toBeNull();
		expect(() => ledger.stage(handoff, { resumePending: true })).toThrow(/replay/);
		peer = { ...original, hostTier: 'confidential' };
		expect(ledger.lookup(handoff)).toBeNull();
		expect(() => ledger.stage(handoff, { resumePending: true })).toThrow(/replay/);
		peer = original;

		// Deciding without operator consent must fail
		expect(() => ledger.decide(handoff, 'approved')).toThrow(/explicit operator decision required/);

		// Deciding with operator consent succeeds once
		operatorApproved = true;
		expect(ledger.lookup(handoff)).toEqual(staged);
		expect(operatorApproved).toBe(true);
		const approved = ledger.decide(handoff, 'approved');
		expect(approved.status).toBe('approved');
		expect(ledger.lookup(handoff)).toEqual(approved);
		db.exec('BEGIN');
		expect(() => ledger.lookup(handoff)).toThrow(/autocommit required/);
		db.exec('ROLLBACK');

		// Double decide fails
		operatorApproved = true;
		expect(() => ledger.decide(handoff, 'rejected')).toThrow(/no matching pending review/);

		// local_only privacy tier denies staging
		peer = { ...peer, hostTier: 'local_only' };
		const nextHandoff = {
			...handoff,
			handoff_id: 'pho_abcdef0123456789abcdef01234567',
			idempotency_key: 'idem_multi_clip_02'
		};
		expect(() => ledger.stage(nextHandoff)).toThrow(/privacy policy denied/);

		db.close();
	});

	it.each(['approved', 'rejected', 'cancelled'] as const)(
		'reads %s after restart without creating a ledger or reviving the review',
		async (decision) => {
			const {
				lookupLocalPlaylistReview,
				stageLocalPlaylistReview,
				decideLocalPlaylistReview,
				listStagedPlaylistReviews,
				resetAgentOsSingletons
			} = await import('$lib/server/agent-os/hub');
			const sandbox = mkdtempSync(join(tmpdir(), 'studio-status-'));
			vi.stubEnv('OPEN_CREATOR_DATA_DIR', sandbox);
			vi.stubEnv('VITEST', 'false');
			try {
				resetAgentOsSingletons();
				const doc = makeMultiClipHandoff();
				expect(lookupLocalPlaylistReview(doc)).toBeNull();
				expect(readdirSync(sandbox)).toEqual([]);
				const pending = stageLocalPlaylistReview(doc);
				expect(lookupLocalPlaylistReview(doc)).toEqual(pending.receipt);
				const result = await decideLocalPlaylistReview(doc.handoff_id, decision);
				const { doorRouter, hub } = resetAgentOsSingletons();
				const seq = hub.getLatestSeq();
				expect(lookupLocalPlaylistReview(doc)).toEqual(result.receipt);
				expect(lookupLocalPlaylistReview({ ...doc, intent_brief: 'changed' })).toBeNull();
				expect(lookupLocalPlaylistReview({ ...doc, idempotency_key: 'idem_other' })).toBeNull();
				const modified = structuredClone(doc);
				modified.playlist.title += '\u200b';
				expect(lookupLocalPlaylistReview(modified)).toBeNull();
				for (const tier of ['confidential', 'local_only', 'existence_hidden'] as const) {
					doorRouter.setHostPrivacyTier(tier);
					expect(lookupLocalPlaylistReview(doc)).toBeNull();
				}
				doorRouter.setHostPrivacyTier('standard');
				expect(lookupLocalPlaylistReview(doc)).toEqual(result.receipt);
				expect(hub.getLatestSeq()).toBe(seq);
				expect(listStagedPlaylistReviews()).toEqual([]);
				await expect(decideLocalPlaylistReview(doc.handoff_id, decision)).rejects.toThrow(/no matching pending/);
				expect(() => stageLocalPlaylistReview(doc)).toThrow(/replay/);
			} finally {
				resetAgentOsSingletons();
				vi.unstubAllEnvs();
				rmSync(sandbox, { recursive: true, force: true });
			}
		}
	);

	it('reconnects only the exact pending handoff after restarting, without extending approval', async () => {
		const { stageLocalPlaylistReview, decideLocalPlaylistReview, resetAgentOsSingletons } =
			await import('$lib/server/agent-os/hub');
		// Exercise the file-backed ledger inside a dedicated test directory.
		const sandbox = mkdtempSync(join(tmpdir(), 'studio-review-'));
		vi.stubEnv('OPEN_CREATOR_DATA_DIR', sandbox);
		vi.stubEnv('VITEST', 'false');
		try {
			resetAgentOsSingletons();
			const doc = makeMultiClipHandoff();
			const staged = stageLocalPlaylistReview(doc);
			expect(() => stageLocalPlaylistReview(doc)).toThrow(/replay/);
			resetAgentOsSingletons();
			expect(() => stageLocalPlaylistReview({ ...doc, intent_brief: 'different' })).toThrow(/replay/);
			expect(() => stageLocalPlaylistReview({ ...doc, idempotency_key: 'idem_new_request' })).toThrow(/replay/);
			expect(stageLocalPlaylistReview(doc).receipt).toEqual(staged.receipt);
			expect(() => stageLocalPlaylistReview(doc)).toThrow(/replay/);
			const result = await decideLocalPlaylistReview(doc.handoff_id, 'cancelled');
			expect(result.receipt).toMatchObject({ status: 'cancelled', executed: false });
			resetAgentOsSingletons();
			expect(() => stageLocalPlaylistReview(doc)).toThrow(/replay/);
		} finally {
			resetAgentOsSingletons();
			vi.unstubAllEnvs();
			rmSync(sandbox, { recursive: true, force: true });
		}
	});

	it('describes delegated approval signals as notifications without request or grant details', async () => {
		const { resetAgentOsSingletons } = await import('$lib/server/agent-os/hub');
		const { executeStudioAction, getStudioAction } = await import('$lib/server/agent-os/studio-actions');
		const { hub, consent } = resetAgentOsSingletons();
		try {
			const submitted = await executeStudioAction('studio_door_request_approval', {
				peer_app: 'omarchy-rocks',
				peer_agent: 'bezz',
				delegate_principal: 'did:key:bezz',
				audience: 'did:web:studio.example',
				gate_tier: 'SessionBatchGrant',
				action_name: 'studio_render_timeline',
				summary: 'Review a local request',
				requested_scopes: ['studio:render']
			}, { hub, consent });
			expect(submitted.ok).toBe(true);
			const { record, waitHint } = submitted.data as { record: { id: string }; waitHint: string };
			const event = hub.emitDoorEvent('DELEGATED_APPROVAL_UPDATED', {
				requestId: record.id, status: 'approved', grantId: 'operator-only'
			});
			const signal = await executeStudioAction('studio_codrive_wait_signal', {
				types: ['DELEGATED_APPROVAL_UPDATED'], sinceSeq: event.seq - 1, timeoutMs: 250
			}, { hub, consent });
			expect(signal.ok).toBe(true);
			expect((signal.data as { events: unknown[] }).events).toEqual([
				{ type: event.type, seq: event.seq, timestamp: event.timestamp }
			]);
			expect(waitHint).toContain('type, sequence number and timestamp only');
			expect(getStudioAction('studio_door_request_approval')?.description).toContain('notification only');
		} finally {
			resetAgentOsSingletons();
		}
	});

	it('blocks forbidden door/playlist decision tools in WebMCP and MCP and blocks studio_door_request_approval in observe mode', async () => {
		const { assertSafeWebMcpToolName } = await import('$lib/webmcp/register');
		const {
			assertNoForbiddenMcpTools,
			deriveMcpToolAnnotations,
			executeStudioAction,
			getStudioAction
		} = await import('$lib/server/agent-os/studio-actions');
		const { AgentOsConsentStore, AgentOsSessionHub } = await import('@open-creator-studio/agent-os');
		const { decodeOtioTargetUrl } = await import('@open-creator-studio/media-timeline/otio');

		for (const badTool of [
			'studio_decide_delegated',
			'studio_door_decide',
			'studio_revoke_grant',
			'studio_revoke_delegation',
			'studio_decide_playlist_review',
			'studio_playlist_review_decide',
			'studio_set_privacy_tier',
			'studio_mint_grant'
		]) {
			expect(() => assertSafeWebMcpToolName(badTool)).toThrow(/forbidden_webmcp_tool/);
			expect(() => assertNoForbiddenMcpTools([{ name: badTool }])).toThrow(/forbidden_mcp_tool_exposed/);
		}

		const doorReqDef = getStudioAction('studio_door_request_approval')!;
		expect(doorReqDef.description).toContain('Only the operator receives a signed grant');
		const ann = deriveMcpToolAnnotations(doorReqDef);
		expect(ann.readOnlyHint).toBe(false);
		expect(ann.idempotentHint).toBe(false);

		const observeHub = new AgentOsSessionHub({ initialMode: 'observe' });
		const consent = new AgentOsConsentStore(null);
		const blockedRes = await executeStudioAction(
			'studio_door_request_approval',
			{
				peer_app: 'omarchy-rocks',
				peer_agent: 'bezz',
				delegate_principal: 'did:key:nabu',
				audience: 'did:web:studio.example',
				gate_tier: 'SessionBatchGrant',
				action_name: 'studio_render_timeline',
				summary: 'Blocked in observe mode',
				requested_scopes: ['studio:render']
			},
			{ hub: observeHub, consent }
		);
		expect(blockedRes.ok).toBe(false);
		expect(blockedRes.blockedBy).toBe('observe_mode');

		// OTIO target URL rejects non-file URI schemes and control chars
		expect(decodeOtioTargetUrl('file:///tmp/my%20mix.mp4')).toBe('/tmp/my mix.mp4');
		expect(() => decodeOtioTargetUrl('https://evil.example/video.mp4')).toThrow(
			/unsupported_otio_uri_scheme/
		);
		expect(() => decodeOtioTargetUrl('/tmp/bad\npath.mp4')).toThrow(
			/invalid_otio_target_url_control_chars/
		);
	});
});

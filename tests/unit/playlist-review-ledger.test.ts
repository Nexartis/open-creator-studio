// SPDX-License-Identifier: MIT
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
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
		const db = new Database(':memory:');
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
		const staged = ledger.stage(handoff);
		expect(staged.status).toBe('pending');
		expect(staged.target_app).toBe('open-creator-studio');
		expect(staged.untrusted).toBe(true);
		expect(staged.executed).toBe(false);

		// Replay must fail closed
		expect(() => ledger.stage(handoff)).toThrow(/replay/);

		// Deciding without operator consent must fail
		expect(() => ledger.decide(handoff, 'approved')).toThrow(/explicit operator decision required/);

		// Deciding with operator consent succeeds once
		operatorApproved = true;
		const approved = ledger.decide(handoff, 'approved');
		expect(approved.status).toBe('approved');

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
				audience: 'did:web:studio.local',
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

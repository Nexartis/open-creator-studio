// SPDX-License-Identifier: MIT
import { AgentOsSessionHub, type PersistedHubState } from '@open-creator-studio/agent-os/session-hub';
import { describe, expect, it, vi } from 'vitest';
import { notifyMcpApprovalRequested, type ExecFileLike } from '$lib/server/agent-os/desktop-notify';
import { DELEGATED_APPROVAL_REQUEST_SCHEMA_V1, DoorRouter } from '@open-creator-studio/agent-os';
import { desktopReviewRef, DesktopReviews } from '$lib/server/agent-os/desktop-review';

const target = { sessionId: 'test-session', id: 'individual-prompt', createdAt: '2026-12-26T02:00:00Z' };
const options = { platform: 'linux' as const, env: { WAYLAND_DISPLAY: 'display' }, allowInTest: true };

describe('desktop review navigation', () => {
	it('keeps production-built test fixtures off the live notification bus', () => {
		const runner = vi.fn<ExecFileLike>();
		const env = { ...options.env, NODE_ENV: 'production', OPEN_CREATOR_CLOUD_SANDBOX: '/fixture' };
		expect(
			notifyMcpApprovalRequested(
				{ kind: 'scope', target },
				{
					platform: 'linux',
					env,
					execFileImpl: runner
				}
			)
		).toBe(false);
		expect(runner).not.toHaveBeenCalled();
	});

	it('sends a fixed Omarchy history action without request details, credentials, or a URI', () => {
		const runner = vi.fn<ExecFileLike>();
		notifyMcpApprovalRequested(
			{ kind: 'scope', label: 'private title', deployment: true, target },
			{
				...options,
				execFileImpl: runner,
				exists: () => true,
				env: {
					...options.env,
					HOME: '/user',
					OPEN_CREATOR_DESKTOP_SHELL: '1',
					HYPRLAND_INSTANCE_SIGNATURE: 'test',
					OPEN_CREATOR_RUNTIME_ROOT: '/user/.local/share/open-creator-studio/StudioRuntime'
				}
			}
		);
		const [file, argv] = runner.mock.calls[0]!;
		expect(file).toBe('/usr/share/omarchy/bin/omarchy-notification-send');
		expect(argv).toContain('Review deployment access');
		expect(argv.slice(-4)).toEqual([
			'--action',
			'Review request',
			'/user/.local/bin/open-creator-studio',
			'--approvals=' + desktopReviewRef(target.sessionId, target)
		]);
		expect(argv.join(' ')).not.toMatch(/private title|individual-prompt|test-session|https?:|[;$]/);
	});

	it.each(['default', 'review', '', 'approve', 'review\nother', 'dismiss'])(
		'only routes explicit review clicks (%s)',
		(action) => {
			const onReview = vi.fn();
			notifyMcpApprovalRequested(
				{ kind: 'delegated', target },
				{
					...options,
					onReview,
					execFileImpl: (file, args, _opts, done) => {
						expect(file).toBe('notify-send');
						expect(args).toContain('--action=review=Review request');
						expect(args).toContain('--action=default=Review request');
						done(null, action + '\n');
					}
				}
			);
			if (['default', 'review'].includes(action)) {
				expect(onReview).toHaveBeenCalledExactlyOnceWith(desktopReviewRef(target.sessionId, target));
			} else expect(onReview).not.toHaveBeenCalled();
		}
	);

	it.each([
		{ label: 'missing tier', tier: {}, eligible: true, share: false },
		{ label: 'omitted MCP argument', tier: { privacy_tier: undefined }, eligible: true, share: false },
		{ label: 'confidential', tier: { privacy_tier: 'confidential' as const }, eligible: true, share: false },
		{ label: 'ineligible host', tier: { privacy_tier: 'standard' as const }, eligible: false, share: false },
		{ label: 'explicit standard', tier: { privacy_tier: 'standard' as const }, eligible: true, share: true }
	])('keeps delegated review local unless sharing is explicit at creation ($label)', ({ tier, eligible, share }) => {
		const hub = new AgentOsSessionHub();
		let work = eligible;
		const router = new DoorRouter({ allowDesktopProjection: () => work });
		hub.setLiveContextProviders({ delegatedApprovals: () => router.listRequests() });
		const reviews = new DesktopReviews();
		reviews.connect(hub, router, 'one');
		reviews.presence('one', 1, true);
		const result = router.submitDelegatedApproval({
			schema: DELEGATED_APPROVAL_REQUEST_SCHEMA_V1,
			peer_app: 'studio-test',
			peer_agent: 'example',
			delegate_principal: 'did:key:example',
			audience: 'did:web:studio.local',
			gate_tier: 'ExceptionGate',
			action_name: 'studio_test',
			summary: 'Review synthetic request',
			requested_scopes: ['studio:test'],
			...tier
		});
		if (!result.ok) throw new Error(result.errorCode);
		work = true;
		expect(hub.getSnapshot().delegatedApprovals).toMatchObject([{ id: result.record.id, status: 'pending' }]);
		if (share) {
			expect(reviews.summary()).toEqual({
				schema: 'studio.approval-inbox/v1', context: 'work', pendingCount: 1,
				items: [{ ref: desktopReviewRef(hub.sessionId, result.record) }]
			});
		} else expect(reviews.summary()).toBeNull();
	});

	it.each(['prompt', 'scope'])('withholds a private or unclassified %s after a privacy change or restore', (kind) => {
		let saved: PersistedHubState | null = null;
		const persistence = {
			load: () => saved,
			save: (state: PersistedHubState) => { saved = structuredClone(state); }
		};
		const router = new DoorRouter();
		const reviews = new DesktopReviews();
		function submit(hub: AgentOsSessionHub) {
			if (kind === 'prompt') hub.requestApproval({ actionName: 'studio_test', args: {}, summary: 'private' });
			else hub.requestApprovalScope({
				label: 'private', summary: 'private', allowedActions: ['studio_test'],
				maxRiskLevel: 'medium', includesHighRisk: false
			});
		}
		const hub = new AgentOsSessionHub({
			allowDesktopProjection: () => router.getStatus().privacyTier === 'standard'
		});
		router.setHostPrivacyTier('confidential');
		submit(hub);
		router.setHostPrivacyTier('standard');
		reviews.connect(hub, router, 'one');
		reviews.presence('one', 1, true);
		expect(reviews.summary()).toBeNull();

		const unknown = new AgentOsSessionHub();
		submit(unknown);
		reviews.connect(unknown, router, 'one');
		expect(reviews.summary()).toBeNull();

		const options = { persistence, allowDesktopProjection: () => true };
		const live = new AgentOsSessionHub(options);
		submit(live);
		reviews.connect(live, router, 'one');
		expect(reviews.summary()?.pendingCount).toBe(1);
		const restored = new AgentOsSessionHub(options);
		const snapshot = restored.getSnapshot();
		expect(kind === 'prompt' ? snapshot.pendingApprovals : snapshot.approvalScopes).toHaveLength(1);
		reviews.connect(restored, router, 'one');
		expect(reviews.summary()).toBeNull();
	});

	it('exposes only session-bound live references and fails closed on missing presence or privacy', () => {
		const hub = new AgentOsSessionHub({ allowDesktopProjection: () => true });
		const router = new DoorRouter();
		const reviews = new DesktopReviews();
		const request = hub.requestApproval({ actionName: 'studio_test', args: {}, summary: 'must remain private' });
		const detach = reviews.connect(hub, router, 'one');
		expect(reviews.summary()).toBeNull();
		reviews.presence('one', 1, true);
		expect(reviews.summary()).toEqual({
			schema: 'studio.approval-inbox/v1', context: 'work', pendingCount: 1,
			items: [{ref: desktopReviewRef(hub.sessionId, request)}]
		});
		router.setHostPrivacyTier('confidential');
		expect(reviews.summary()).toBeNull();
		router.setHostPrivacyTier('local_only');
		expect(reviews.summary()).toBeNull();
		router.setHostPrivacyTier('standard');
		const detachTwo = reviews.connect(hub, router, 'two');
		reviews.presence('two', 1, false);
		expect(router.getActiveDoor()?.doorId).toBe('one');
		reviews.presence('one', 3, null);
		expect(reviews.presence('one', 2, true)).toBeNull();
		expect(router.getActiveDoor()?.doorId).toBe('two');
		const detachNew = reviews.connect(hub, router, 'two');
		reviews.presence('two', 1, true);
		detachTwo();
		expect(router.getActiveDoor()?.doorId).toBe('two');
		detach();
		detachNew();
		expect(reviews.summary()).toBeNull();
		expect(reviews.presence('one', 4, true)).toBeNull();
	});

	it('routes a queued click once to the right card without deciding or using another session', () => {
		const hub = new AgentOsSessionHub();
		const first = hub.requestApproval({ actionName: 'studio_test', args: {}, summary: 'first' });
		const second = hub.requestApproval({ actionName: 'studio_test', args: {}, summary: 'second' });
		const send = vi.spyOn(hub, 'emitUiCommand');
		const reviews = new DesktopReviews();
		const type = 'studio:approvals';
		reviews.receive({ type, ref: desktopReviewRef(hub.sessionId, second) });
		expect(send).not.toHaveBeenCalled();
		const router = new DoorRouter();
		const windowId = 'test-window';
		const disconnect = reviews.connect(hub, router, windowId);
		reviews.presence(windowId, 1, true);
		expect(send).toHaveBeenCalledExactlyOnceWith('studio.reviewApproval', { windowId, approvalId: second.id });
		disconnect();
		reviews.connect(hub, router, windowId);
		reviews.presence(windowId, 1, true);
		reviews.receive({ type, ref: first.id });
		reviews.receive({ type: 'approve' });
		expect(send).toHaveBeenCalledTimes(1);
		reviews.receive({ type, ref: desktopReviewRef('other', first) });
		expect(send).toHaveBeenLastCalledWith('studio.reviewApproval', { windowId, approvalId: 'missing_request' });
		// An expired history entry must not match a newer request reusing its identifier.
		const old = { id: first.id, createdAt: '2025-01-01T00:00:00.000Z' };
		reviews.receive({ type, ref: desktopReviewRef(hub.sessionId, old) });
		expect(send).toHaveBeenCalledTimes(3);
		expect(send).toHaveBeenLastCalledWith('studio.reviewApproval', { windowId, approvalId: 'missing_request' });
		reviews.receive({ type });
		expect(send).toHaveBeenLastCalledWith('studio.openApprovals', { windowId });
		expect(hub.getSnapshot().pendingApprovals.map((p) => p.status)).toEqual(['pending', 'pending']);
	});
});

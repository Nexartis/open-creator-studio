// SPDX-License-Identifier: MIT
import { AgentOsSessionHub } from '@open-creator-studio/agent-os/session-hub';
import { describe, expect, it, vi } from 'vitest';
import { notifyMcpApprovalRequested, type ExecFileLike } from '$lib/server/agent-os/desktop-notify';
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

	it('routes a queued click once to the right card without deciding or using another session', () => {
		const hub = new AgentOsSessionHub();
		const first = hub.requestApproval({ actionName: 'studio_test', args: {}, summary: 'first' });
		const second = hub.requestApproval({ actionName: 'studio_test', args: {}, summary: 'second' });
		const send = vi.spyOn(hub, 'emitUiCommand');
		const reviews = new DesktopReviews();
		const type = 'studio:approvals';
		reviews.receive({ type, ref: desktopReviewRef(hub.sessionId, second) });
		expect(send).not.toHaveBeenCalled();
		const disconnect = reviews.connect(hub);
		expect(send).toHaveBeenCalledExactlyOnceWith('studio.reviewApproval', { approvalId: second.id });
		disconnect();
		reviews.connect(hub);
		reviews.receive({ type, ref: first.id });
		reviews.receive({ type: 'approve' });
		expect(send).toHaveBeenCalledTimes(1);
		reviews.receive({ type, ref: desktopReviewRef('other', first) });
		expect(send).toHaveBeenLastCalledWith('studio.reviewApproval', { approvalId: 'missing_request' });
		// An expired history entry must not match a newer request reusing its identifier.
		const old = { id: first.id, createdAt: '2025-01-01T00:00:00.000Z' };
		reviews.receive({ type, ref: desktopReviewRef(hub.sessionId, old) });
		expect(send).toHaveBeenCalledTimes(3);
		expect(send).toHaveBeenLastCalledWith('studio.reviewApproval', { approvalId: 'missing_request' });
		reviews.receive({ type });
		expect(send).toHaveBeenLastCalledWith('studio.openApprovals');
		expect(hub.getSnapshot().pendingApprovals.map((p) => p.status)).toEqual(['pending', 'pending']);
	});
});

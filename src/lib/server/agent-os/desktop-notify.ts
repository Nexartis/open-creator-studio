// SPDX-License-Identifier: MIT
// Notification text is visible outside Studio. Keep labels, request IDs,
// deployment targets, permission arguments and operator data out of it.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path/posix';
import { desktopReviewRef, desktopReviews } from './desktop-review';

export type ExecFileLike = (
	file: string,
	args: readonly string[],
	options: { timeout?: number; windowsHide?: boolean },
	callback: (err: Error | null, stdout?: string) => void
) => unknown;

interface ApprovalNotification {
	kind: 'approval' | 'scope' | 'delegated';
	actionName?: string;
	label?: string;
	actionCount?: number;
	deployment?: boolean;
	target?: { sessionId: string; id: string; createdAt: string };
}

export function formatApprovalNotification(input: ApprovalNotification): { title: string; body: string } {
	if (input.kind === 'delegated') {
		return { title: 'Review a delegated request', body: 'Check the requested permissions in Co-Drive.' };
	}
	if (input.kind === 'scope') {
		if (input.deployment) {
			return {
				title: 'Review deployment access',
				body: 'Check the sites, environment and time limit in Co-Drive.'
			};
		}
		const count = Math.min(99, Math.max(1, Math.trunc(input.actionCount ?? 1) || 1));
		return {
			title: 'Review workflow access',
			body: `An agent requested access to ${count} action${count === 1 ? '' : 's'}. Review in Co-Drive.`
		};
	}
	const action = input.actionName?.match(/^[a-zA-Z0-9_.:-]{1,64}/)?.[0] ?? 'a Studio action';
	return {
		title: 'Review a Co-Drive request',
		body: `An agent requested ${action}. Open Approvals to review.`
	};
}

const OMARCHY_SEND = '/usr/share/omarchy/bin/omarchy-notification-send';

function installedLauncher(env: NodeJS.ProcessEnv, exists: (file: string) => boolean) {
	if (
		env.OPEN_CREATOR_DESKTOP_SHELL !== '1' ||
		!env.HYPRLAND_INSTANCE_SIGNATURE ||
		!env.HOME ||
		!isAbsolute(env.HOME)
	)
		return;
	const root = join(
		env.XDG_DATA_HOME || join(env.HOME, '.local', 'share'),
		'open-creator-studio',
		'StudioRuntime'
	);
	const launcher = join(env.HOME, '.local', 'bin', 'open-creator-studio');
	if (env.OPEN_CREATOR_RUNTIME_ROOT === root && exists(launcher) && exists(OMARCHY_SEND)) return launcher;
}

export function notifyMcpApprovalRequested(
	input: ApprovalNotification,
	options?: {
		platform?: NodeJS.Platform;
		env?: NodeJS.ProcessEnv;
		execFileImpl?: ExecFileLike;
		exists?: (file: string) => boolean;
		allowInTest?: boolean;
		onReview?: (ref: string) => void;
	}
): boolean {
	const env = options?.env ?? process.env;
	if ((options?.platform ?? process.platform) !== 'linux') return false;
	// Packaged Playwright uses a production build with a disposable cloud sandbox.
	// Never send simulated requests from that runtime to the operator's desktop.
	if (env.OPEN_CREATOR_CLOUD_SANDBOX) return false;
	if (!options?.allowInTest && (env.NODE_ENV === 'test' || env.VITEST === 'true')) return false;
	if (!env.DISPLAY && !env.WAYLAND_DISPLAY && !env.DBUS_SESSION_BUS_ADDRESS) return false;

	const { title, body } = formatApprovalNotification(input);
	const ref = input.target && desktopReviewRef(input.target.sessionId, input.target);
	const launcher = ref && installedLauncher(env, options?.exists ?? existsSync);
	const runner: ExecFileLike =
		options?.execFileImpl ??
		((file, args, opts, cb) => {
			execFile(file, [...args], opts, (err, stdout) => cb(err, stdout));
		});
	const flags = ['--app-name=Human Creativity Studio', '--urgency=normal', '--expire-time=15000'];
	try {
		if (launcher) {
			// Omarchy persists the first action for both card and history clicks.
			// Use the fixed installed binary. No shell strings or caller-supplied URLs.
			runner(
				OMARCHY_SEND,
				[...flags, title, body, '--action', 'Review request', launcher, `--approvals=${ref}`],
				{ timeout: 3000, windowsHide: true },
				() => {}
			);
		} else {
			const actions = ref ? ['--action=default=Review request', '--action=review=Review request'] : [];
			runner(
				'notify-send',
				[...flags, ...actions, '--', title, body],
				{ timeout: 60_000, windowsHide: true },
				(err, stdout) => {
					const action = stdout?.trim();
					if (err || !ref || (action !== 'default' && action !== 'review')) return;
					if (options?.onReview) return options.onReview(ref);
					desktopReviews.receive({ type: 'studio:approvals', ref });
					if (env.OPEN_CREATOR_DESKTOP_SHELL === '1' && process.connected) {
						process.send?.({ type: 'studio:focus' }, () => {});
					}
				}
			);
		}
		return true;
	} catch {
		// A missing desktop service must never fail the pending request.
		return false;
	}
}

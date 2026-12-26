// SPDX-License-Identifier: MIT
// Fail-silent, sanitized Linux desktop notification helper for MCP Co-Drive approvals.
// Strictly uses `execFile('notify-send', [...])` with an explicit argv array (never shell interpolation)
// and emits ONLY the sanitized action name and a non-sensitive label — zero secrets, tokens, args, or PII.

import { execFile } from 'node:child_process';

export type ExecFileLike = (
	file: string,
	args: readonly string[],
	options: { timeout?: number; windowsHide?: boolean },
	callback: (err: Error | null) => void
) => unknown;

const SAFE_ACTION_RE = /[^a-zA-Z0-9_.:-]/g;
const MAX_ACTION_CHARS = 64;
const MAX_LABEL_CHARS = 80;

export function sanitizeNotificationAction(actionName: string): string {
	const cleaned = String(actionName ?? '')
		.replace(SAFE_ACTION_RE, '')
		.slice(0, MAX_ACTION_CHARS);
	return cleaned || 'studio_action';
}

export function sanitizeNotificationLabel(rawLabel?: string): string {
	if (typeof rawLabel !== 'string') return '';
	// Strip ASCII control chars, whitespace runs, URLs, JWTs, and common token/secret patterns.
	const stripped = rawLabel
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/https?:\/\/\S+/gi, '')
		.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '')
		.replace(/\b(?:ghp_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '')
		.replace(/\b(?:sk-[a-zA-Z0-9_-]+|AIza[a-zA-Z0-9_-]+|Bearer\s+\S+)\b/gi, '')
		.replace(/[^a-zA-Z0-9 _.:/()-]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, MAX_LABEL_CHARS);
	return stripped;
}

export function formatApprovalNotification(input: {
	kind: 'approval' | 'scope';
	actionName?: string;
	label?: string;
	actionCount?: number;
}): { title: string; body: string } {
	if (input.kind === 'scope') {
		const count =
			typeof input.actionCount === 'number' && Number.isFinite(input.actionCount) && input.actionCount > 0
				? Math.min(99, Math.trunc(input.actionCount))
				: 1;
		const safeLabel = sanitizeNotificationLabel(input.label);
		return {
			title: 'Human Creativity Studio · Scope Approval',
			body: safeLabel
				? `MCP agent requested "${safeLabel}" (${count} action${count === 1 ? '' : 's'}). Review in Co-Drive.`
				: `MCP agent requested a workflow scope (${count} action${count === 1 ? '' : 's'}). Review in Co-Drive.`
		};
	}
	const safeAction = sanitizeNotificationAction(input.actionName ?? 'studio_action');
	return {
		title: 'Human Creativity Studio · Approval Needed',
		body: `MCP agent requested ${safeAction}. Review in Studio Co-Drive.`
	};
}

export function notifyMcpApprovalRequested(
	input: {
		kind: 'approval' | 'scope';
		actionName?: string;
		label?: string;
		actionCount?: number;
	},
	options?: {
		platform?: NodeJS.Platform;
		env?: NodeJS.ProcessEnv;
		execFileImpl?: ExecFileLike;
		allowInTest?: boolean;
	}
): boolean {
	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;
	if (platform !== 'linux') return false;
	if (!options?.allowInTest && (env.NODE_ENV === 'test' || env.VITEST === 'true')) {
		return false;
	}
	if (!env.DISPLAY && !env.WAYLAND_DISPLAY && !env.DBUS_SESSION_BUS_ADDRESS) {
		return false;
	}

	const { title, body } = formatApprovalNotification(input);
	const argv = [
		'--app-name=Human Creativity Studio',
		'--urgency=normal',
		'--expire-time=10000',
		'--',
		title,
		body
	];
	const runner: ExecFileLike =
		options?.execFileImpl ??
		((file, args, execOpts, cb) => {
			execFile(file, [...args], execOpts, (err) => cb(err));
		});
	try {
		runner('notify-send', argv, { timeout: 3000, windowsHide: true }, () => {
			// Fail-silent: missing notify-send or D-Bus session must never fail MCP tool calls.
		});
		return true;
	} catch {
		return false;
	}
}

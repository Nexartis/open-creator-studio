// SPDX-License-Identifier: MIT
// Shared pure formatting, media URL, scope-preview, and DOM keyboard helpers for Open Creator Studio.

import type {
	ApprovalPrompt,
	ApprovalScopeGrant,
	ApprovalScopeTarget
} from '@open-creator-studio/agent-os/types';

import { INDIVIDUAL_APPROVAL_ACTIONS } from './individual-approval';

export const NON_BUNDLEABLE_STUDIO_ACTIONS = new Set(INDIVIDUAL_APPROVAL_ACTIONS);

function isValidHttpUrl(raw: unknown): boolean {
	if (typeof raw !== 'string' || !raw.trim()) return false;
	try {
		const parsed = new URL(raw.trim());
		return (
			(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
			!parsed.username &&
			!parsed.password
		);
	} catch {
		return false;
	}
}

/** Determine whether a single approval card may safely offer a 45m scoped-bundle upgrade. */
export function canOfferApprovalBundle(prompt: ApprovalPrompt): boolean {
	if (NON_BUNDLEABLE_STUDIO_ACTIONS.has(prompt.actionName)) return false;
	if (prompt.actionName === 'cubicube_deploy_stack') {
		const args = prompt.argsPreview ?? {};
		if (args.replaceConfirmed === true || args.subdomainName || args.parentDomainId || args.parentDomainName) {
			return false;
		}
	}
	if (prompt.riskLevel === 'high' || prompt.riskLevel === 'critical') {
		const args = prompt.argsPreview ?? {};
		const hasValidSiteUrl = isValidHttpUrl(args.siteUrl);
		return Boolean(args.domainId || args.domainName || hasValidSiteUrl || args.projectId || args.workspaceDir);
	}
	return true;
}

/** Format remaining time until an ISO timestamp as concise minutes/hours. */
export function formatRemainingMinutes(iso: string | null | undefined, now = Date.now()): string {
	if (!iso) return '—';
	const diffMs = Date.parse(iso) - now;
	if (!Number.isFinite(diffMs) || diffMs <= 0) return 'expired';
	const mins = Math.ceil(diffMs / 60_000);
	return mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
}

/** Format an approval scope's bound domain/project/workspace target into a readable summary. */
export function formatScopeTarget(
	target?: ApprovalScopeTarget,
	fallback = 'Any project/domain in Studio'
): string {
	if (!target) return fallback;
	const parts: string[] = [];
	if (target.domainName) parts.push(target.domainName);
	else if (target.domainId) parts.push(`domainId:${target.domainId}`);
	if (target.siteUrl) parts.push(target.siteUrl);
	if (target.controlPlaneUrl) parts.push(`cp:${target.controlPlaneUrl}`);
	if (target.projectId) parts.push(`project:${target.projectId}`);
	if (target.workspaceDir) parts.push(`dir:${target.workspaceDir}`);
	return parts.join(' · ') || fallback;
}

export function mediaUrl(filePath: string): string {
	return `/api/media?path=${encodeURIComponent(filePath)}`;
}

export function shortHash(hash: string | null | undefined, length = 12): string {
	if (!hash) return '';
	return hash.slice(0, length);
}

export function formatDuration(seconds: number | null | undefined): string {
	if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '0:00';
	const total = Math.round(seconds);
	const mins = Math.floor(total / 60);
	const secs = total % 60;
	return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function slugify(input: string, maxLength = 48): string {
	return (
		input
			.toLowerCase()
			.trim()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, maxLength) || 'release'
	);
}

export function isTypingTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function isInteractiveControlTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (isTypingTarget(target)) return true;
	const tag = target.tagName;
	if (tag === 'BUTTON' || tag === 'A') return true;
	const role = target.getAttribute('role');
	return role === 'button' || role === 'slider' || role === 'separator' || role === 'radio';
}

export function scopeMinutes(scope: ApprovalScopeGrant): number {
	return Math.round(scope.ttlMs / 60_000);
}

export function durationOptions(scope: ApprovalScopeGrant): number[] {
	const requested = scopeMinutes(scope);
	const presets = scope.deploymentWindow ? [15, 30, 60, 120, 240, 480] : [15, 30, 45, 60, 120];
	return [...new Set([...presets, requested])].filter((m) => m <= requested).sort((a, b) => a - b);
}

export function durationLabel(mins: number): string {
	return mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
}

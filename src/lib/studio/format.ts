// SPDX-License-Identifier: MIT
// Shared pure formatting, media URL, and DOM keyboard helpers for Open Creator Studio.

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

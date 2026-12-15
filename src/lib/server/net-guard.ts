// SPDX-License-Identifier: MIT
// Shared SSRF, outbound URL, local service URL, and XML/SVG escaping guards.

import {
	assertSafeOutboundUrl,
	type DnsLookupFn,
	isPrivateOrMetadataHostname,
	isPrivateOrMetadataIp
} from '@open-creator-studio/plugin-sdk';

export { assertSafeOutboundUrl, type DnsLookupFn, isPrivateOrMetadataHostname, isPrivateOrMetadataIp };

export function isLoopbackHostname(hostname: string): boolean {
	const norm = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
	return norm === 'localhost' || norm === '127.0.0.1' || norm === '::1';
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

export function escapeXml(value: string): string {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

export function sanitizeHexColor(value: string | undefined, fallback: string): string {
	const trimmed = typeof value === 'string' ? value.trim() : '';
	return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

/**
 * Validates local-only service URLs (e.g., OLLAMA_HOST, COMFYUI_URL) so env overrides
 * can never redirect local daemon probes to metadata endpoints or arbitrary remote hosts.
 */
export function assertSafeLocalServiceUrl(rawUrl: string, label = 'local_service'): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new Error(`invalid_${label}_url`);
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		throw new Error(`invalid_${label}_protocol`);
	}
	if (parsed.username || parsed.password) {
		throw new Error(`${label}_credentials_refused`);
	}
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
		throw new Error(`${label}_non_loopback_refused`);
	}
	return parsed;
}

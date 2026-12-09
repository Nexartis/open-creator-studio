// SPDX-License-Identifier: MIT
// Shared SSRF, outbound URL, local service URL, and XML/SVG escaping guards.

import { lookup } from 'node:dns/promises';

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

export function isPrivateOrMetadataIp(ip: string): boolean {
	const host = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
	if (!host) return true;
	if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
		return true;
	}
	if (host.startsWith('::ffff:')) {
		return isPrivateOrMetadataIp(host.slice('::ffff:'.length));
	}
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!ipv4) return false;
	const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

export function isPrivateOrMetadataHostname(hostname: string): boolean {
	const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
	if (!host) return true;
	if (
		host === 'localhost' ||
		host.endsWith('.localhost') ||
		host.endsWith('.local') ||
		host.endsWith('.internal') ||
		host === 'metadata.google.internal' ||
		host === 'metadata'
	) {
		return true;
	}
	return isPrivateOrMetadataIp(host);
}

/**
 * Validates an external HTTPS (or optionally loopback HTTP) URL against SSRF,
 * embedded credentials, private/RFC1918/metadata IPs, and optional DNS resolution.
 */
export async function assertSafeOutboundUrl(
	rawUrl: string,
	options: {
		allowLoopbackHttp?: boolean;
		resolveDns?: boolean;
	} = {}
): Promise<URL> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new Error('invalid_outbound_url');
	}
	if (parsed.username || parsed.password) {
		throw new Error('outbound_url_credentials_refused');
	}
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
	const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';

	if (isLoopback) {
		if (!options.allowLoopbackHttp) {
			throw new Error('outbound_url_loopback_refused');
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			throw new Error('outbound_url_protocol_refused');
		}
		return parsed;
	}

	if (parsed.protocol !== 'https:') {
		throw new Error('outbound_url_https_required');
	}
	if (isPrivateOrMetadataHostname(host)) {
		throw new Error('outbound_url_private_host_refused');
	}
	if (options.resolveDns) {
		try {
			const records = await lookup(host, { all: true });
			for (const rec of records) {
				if (isPrivateOrMetadataIp(rec.address)) {
					throw new Error('outbound_url_dns_private_ip_refused');
				}
			}
		} catch (err) {
			if (err instanceof Error && err.message === 'outbound_url_dns_private_ip_refused') {
				throw err;
			}
			// DNS resolution failure will be handled by fetch; do not mask offline errors.
		}
	}
	return parsed;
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

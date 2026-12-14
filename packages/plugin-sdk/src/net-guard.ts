// SPDX-License-Identifier: MIT
// Shared SSRF, DNS-rebinding, and plugin domain-allowlist enforcement guards.

import { lookup } from 'node:dns/promises';

export type DnsLookupFn = (
	hostname: string,
	options: { all: true }
) => Promise<Array<{ address: string; family?: number }>>;

function stripBrackets(value: string): string {
	const trimmed = value.trim().toLowerCase();
	if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function stripTrailingDots(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 46) {
		end -= 1;
	}
	return end === value.length ? value : value.slice(0, end);
}

export function isLoopbackHostname(hostname: string): boolean {
	const host = stripBrackets(hostname);
	return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function isPrivateOrMetadataIp(ip: string): boolean {
	const host = ip
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '');
	if (!host) return true;
	if (
		host === '::1' ||
		host === '::' ||
		host.startsWith('fc') ||
		host.startsWith('fd') ||
		host.startsWith('fe80')
	) {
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
	const host = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '');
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
		lookupImpl?: DnsLookupFn;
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
	const isLoopback = isLoopbackHostname(host);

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
		const lookupFn: DnsLookupFn = options.lookupImpl ?? (lookup as unknown as DnsLookupFn);
		try {
			const records = await lookupFn(host, { all: true });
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

function matchesAllowedDomainPattern(hostname: string, pattern: string): boolean {
	const host = stripTrailingDots(stripBrackets(hostname));
	const pat = stripTrailingDots(pattern.trim().toLowerCase());
	if (!host || !pat || pat === '*') return false;
	if (!pat.startsWith('*.')) {
		return host === pat;
	}
	const suffix = pat.slice(2);
	if (!suffix || suffix.includes('*') || !suffix.includes('.')) {
		return false;
	}
	return host.length > suffix.length + 1 && host.endsWith(`.${suffix}`);
}

/**
 * Checks whether a target URL's host matches a plugin's declared `allowedDomains`
 * (exact domain, `*.domain` wildcard, or local dev loopback when `allowLoopback` is enabled).
 */
export function isAllowedPluginDomain(
	rawUrlOrOrigin: string | URL,
	allowedDomains: readonly string[],
	options: { allowLoopback?: boolean } = {}
): boolean {
	let parsed: URL;
	try {
		parsed = rawUrlOrOrigin instanceof URL ? rawUrlOrOrigin : new URL(rawUrlOrOrigin.trim());
	} catch {
		return false;
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		return false;
	}
	const host = stripTrailingDots(stripBrackets(parsed.hostname));
	if (!host) return false;
	if (isLoopbackHostname(host)) {
		return options.allowLoopback !== false;
	}
	if (parsed.protocol !== 'https:') {
		return false;
	}
	return allowedDomains.some((pattern) => matchesAllowedDomainPattern(host, pattern));
}

/**
 * Asserts that `rawUrlOrOrigin` is permitted by the plugin's declared `allowedDomains`.
 */
export function assertAllowedPluginDomain(
	rawUrlOrOrigin: string | URL,
	allowedDomains: readonly string[],
	options: { allowLoopback?: boolean; pluginId?: string } = {}
): URL {
	let parsed: URL;
	try {
		parsed = rawUrlOrOrigin instanceof URL ? rawUrlOrOrigin : new URL(rawUrlOrOrigin.trim());
	} catch {
		throw new Error('invalid_outbound_url');
	}
	if (!isAllowedPluginDomain(parsed, allowedDomains, { allowLoopback: options.allowLoopback })) {
		throw new Error(
			`plugin_domain_not_allowed:${options.pluginId ?? 'plugin'}:${parsed.hostname || parsed.toString()}`
		);
	}
	return parsed;
}

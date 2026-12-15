// SPDX-License-Identifier: MIT
// Shared SSRF, DNS-rebinding, and plugin domain-allowlist enforcement guards.

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type DnsLookupFn = (
	hostname: string,
	options: { all: true }
) => Promise<Array<{ address: string; family?: number }>>;

const TRANSIENT_DNS_ERROR_CODES = new Set([
	'ENOTFOUND',
	'EAI_AGAIN',
	'ENODATA',
	'EAI_NODATA',
	'EAI_NONAME',
	'ETIMEDOUT',
	'ECONNREFUSED',
	'ENETUNREACH',
	'EHOSTUNREACH'
]);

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
	const host = stripTrailingDots(stripBrackets(hostname));
	return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (!match) return null;
	const a = Number(match[1]);
	const b = Number(match[2]);
	const c = Number(match[3]);
	const d = Number(match[4]);
	if (a > 255 || b > 255 || c > 255 || d > 255) return null;
	return [a, b, c, d];
}

function isPrivateOrMetadataIpv4Octets(a: number, b: number, c: number, d: number): boolean {
	if (
		!Number.isInteger(a) ||
		!Number.isInteger(b) ||
		!Number.isInteger(c) ||
		!Number.isInteger(d) ||
		a < 0 ||
		a > 255 ||
		b < 0 ||
		b > 255 ||
		c < 0 ||
		c > 255 ||
		d < 0 ||
		d > 255
	) {
		return true;
	}
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 0 && c === 0) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 198 && (b === 18 || b === 19)) return true;
	if (a >= 224) return true;
	return false;
}

function isPrivateOrMetadataIpv4Words(hi: number, lo: number): boolean {
	return isPrivateOrMetadataIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
}

function parseIpv6Groups(raw: string): number[] | null {
	const zoneIdx = raw.indexOf('%');
	let addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;
	if (!addr) return null;

	if (addr.includes('.')) {
		const mixedMatch = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
		if (!mixedMatch) return null;
		const octets = parseIpv4Octets(mixedMatch[2]);
		if (!octets) return null;
		const w6 = ((octets[0] << 8) | octets[1]).toString(16);
		const w7 = ((octets[2] << 8) | octets[3]).toString(16);
		addr = `${mixedMatch[1]}${w6}:${w7}`;
	}

	const parts = addr.split('::');
	if (parts.length > 2) return null;

	let hexGroups: string[];
	if (parts.length === 1) {
		hexGroups = parts[0].split(':');
		if (hexGroups.length !== 8) return null;
	} else {
		const left = parts[0] === '' ? [] : parts[0].split(':');
		const right = parts[1] === '' ? [] : parts[1].split(':');
		const missing = 8 - (left.length + right.length);
		if (missing < 1) return null;
		hexGroups = [...left, ...Array<string>(missing).fill('0'), ...right];
	}

	const groups: number[] = [];
	for (const g of hexGroups) {
		if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
		groups.push(Number.parseInt(g, 16));
	}
	return groups;
}

export function isPrivateOrMetadataIp(ip: string): boolean {
	const host = stripBrackets(ip);
	if (!host) return true;

	if (host.includes(':')) {
		const groups = parseIpv6Groups(host);
		if (!groups) return true;

		const firstFourZero = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0;
		const firstFiveZero = firstFourZero && groups[4] === 0;

		// ::/128 (unspecified) and ::1/128 (loopback)
		if (firstFiveZero && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
			return true;
		}
		// ::/96 (IPv4-compatible IPv6, e.g. ::127.0.0.1 / ::7f00:1)
		if (firstFiveZero && groups[5] === 0) {
			return isPrivateOrMetadataIpv4Words(groups[6], groups[7]);
		}
		// ::ffff:0:0/96 (IPv4-mapped IPv6, e.g. ::ffff:169.254.169.254 / ::ffff:a9fe:a9fe)
		if (firstFiveZero && groups[5] === 0xffff) {
			return isPrivateOrMetadataIpv4Words(groups[6], groups[7]);
		}
		// ::ffff:0:0:0/96 (SIIT IPv4-translated IPv6)
		if (firstFourZero && groups[4] === 0xffff && groups[5] === 0) {
			return isPrivateOrMetadataIpv4Words(groups[6], groups[7]);
		}
		// NAT64 well-known 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
		if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
			if (groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
				return isPrivateOrMetadataIpv4Words(groups[6], groups[7]);
			}
			if (groups[2] === 0x0001) {
				return true;
			}
		}
		// 6to4 2002::/16 carrying private/loopback/link-local/metadata IPv4
		if (groups[0] === 0x2002) {
			return isPrivateOrMetadataIpv4Words(groups[1], groups[2]);
		}
		// Teredo 2001::/32 tunneling arbitrary IPv4
		if (groups[0] === 0x2001 && groups[1] === 0x0000) {
			return true;
		}
		// Discard-only 100::/64 (RFC 6666)
		if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
			return true;
		}
		// ULA fc00::/7
		if ((groups[0] & 0xfe00) === 0xfc00) return true;
		// Link-local fe80::/10 and deprecated site-local fec0::/10
		if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xffc0) === 0xfec0) return true;
		// Multicast ff00::/8
		if ((groups[0] & 0xff00) === 0xff00) return true;

		return false;
	}

	const ipv4 = parseIpv4Octets(host);
	if (!ipv4) return false;
	return isPrivateOrMetadataIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
}

export function isPrivateOrMetadataHostname(hostname: string): boolean {
	const host = stripTrailingDots(stripBrackets(hostname));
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
		allowOfflineDnsFailure?: boolean;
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
	const host = stripTrailingDots(stripBrackets(parsed.hostname));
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
	if (options.resolveDns && isIP(host) === 0) {
		const lookupFn: DnsLookupFn = options.lookupImpl ?? (lookup as unknown as DnsLookupFn);
		let records: Array<{ address: string; family?: number }>;
		try {
			records = await lookupFn(host, { all: true });
			if (!Array.isArray(records) || records.length === 0) {
				throw new Error('outbound_url_dns_lookup_failed');
			}
		} catch (err) {
			if (err instanceof Error && err.message === 'outbound_url_dns_lookup_failed') {
				throw err;
			}
			const code =
				err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '';
			const allowOffline = options.allowOfflineDnsFailure ?? !options.lookupImpl;
			if (!allowOffline || !TRANSIENT_DNS_ERROR_CODES.has(code)) {
				throw new Error('outbound_url_dns_lookup_failed', { cause: err });
			}
			records = [];
		}
		for (const rec of records) {
			if (isPrivateOrMetadataIp(rec.address)) {
				throw new Error('outbound_url_dns_private_ip_refused');
			}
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

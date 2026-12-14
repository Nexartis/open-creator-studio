// SPDX-License-Identifier: MIT
// Unit tests for @open-creator-studio/plugin-sdk/net-guard SSRF, IPv6, trailing-dot, and DNS guards.

import {
	assertSafeOutboundUrl,
	isLoopbackHostname,
	isPrivateOrMetadataHostname,
	isPrivateOrMetadataIp
} from '@open-creator-studio/plugin-sdk';
import { describe, expect, it, vi } from 'vitest';

describe('net-guard IPv6, trailing-dot, and DNS failure hardening', () => {
	it('blocks private, loopback, link-local, CGNAT, unspecified, multicast, and embedded IPv4-in-IPv6 ranges', () => {
		const blockedIps = [
			'0.0.0.0',
			'10.0.0.1',
			'100.64.0.1',
			'127.0.0.1',
			'169.254.169.254',
			'172.16.0.1',
			'192.168.1.1',
			'224.0.0.1',
			'255.255.255.255',
			'::',
			'::1',
			'0:0:0:0:0:0:0:1',
			'[0:0:0:0:0:0:0:1]',
			'::7f00:1',
			'::127.0.0.1',
			'::ffff:169.254.169.254',
			'::ffff:a9fe:a9fe',
			'::ffff:7f00:1',
			'0:0:0:0:0:ffff:a9fe:a9fe',
			'0:0:0:0:0:ffff:127.0.0.1',
			'::ffff:0:169.254.169.254',
			'64:ff9b::a9fe:a9fe',
			'64:ff9b::7f00:1',
			'64:ff9b::10.0.0.1',
			'64:ff9b:1::1',
			'2002:a9fe:a9fe::',
			'2002:7f00:1::',
			'fc00::1',
			'fd12:3456::1',
			'fe80::1',
			'fe8a:1234::1',
			'fe80::1%eth0',
			'ff02::1',
			'malformed:::ipv6'
		];

		for (const ip of blockedIps) {
			expect(isPrivateOrMetadataIp(ip), `expected blocked IP: ${ip}`).toBe(true);
		}

		const publicIps = [
			'93.184.216.34',
			'1.1.1.1',
			'2606:4700:4700::1111',
			'::ffff:93.184.216.34',
			'::ffff:5db8:d822',
			'64:ff9b::5db8:d822'
		];

		for (const ip of publicIps) {
			expect(isPrivateOrMetadataIp(ip), `expected public IP: ${ip}`).toBe(false);
		}
	});

	it('normalizes trailing dots in isLoopbackHostname and isPrivateOrMetadataHostname', () => {
		expect(isLoopbackHostname('localhost.')).toBe(true);
		expect(isLoopbackHostname('localhost..')).toBe(true);
		expect(isLoopbackHostname('[::1]')).toBe(true);
		expect(isLoopbackHostname('example.com.')).toBe(false);

		expect(isPrivateOrMetadataHostname('localhost.')).toBe(true);
		expect(isPrivateOrMetadataHostname('sub.localhost.')).toBe(true);
		expect(isPrivateOrMetadataHostname('metadata.google.internal.')).toBe(true);
		expect(isPrivateOrMetadataHostname('metadata.')).toBe(true);
		expect(isPrivateOrMetadataHostname('printer.local.')).toBe(true);
		expect(isPrivateOrMetadataHostname('service.internal.')).toBe(true);
		expect(isPrivateOrMetadataHostname('cdn.example.com.')).toBe(false);
	});

	it('blocks IPv6 mapped/NAT64 SSRF targets and trailing-dot metadata/loopback URLs in assertSafeOutboundUrl', async () => {
		const blockedUrls = [
			'https://[::ffff:169.254.169.254]/latest/meta-data',
			'https://[::ffff:7f00:1]/secret',
			'https://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data',
			'https://[64:ff9b::a9fe:a9fe]/latest/meta-data',
			'https://[0:0:0:0:0:0:0:1]/admin',
			'https://metadata.google.internal./computeMetadata/v1/',
			'https://localhost./secret',
			'http://localhost./secret'
		];

		for (const url of blockedUrls) {
			await expect(assertSafeOutboundUrl(url), `expected rejection for ${url}`).rejects.toThrow();
		}

		const allowedLoopback = await assertSafeOutboundUrl('http://localhost.:5173/api/health', {
			allowLoopbackHttp: true
		});
		expect(allowedLoopback.hostname).toBe('localhost.');
	});

	it('skips DNS lookup for public IP literals and fails closed on lookupImpl failures', async () => {
		const neverLookup = vi.fn(async () => {
			throw new Error('must_not_call_lookup_for_ip_literal');
		});

		const publicIpv4 = await assertSafeOutboundUrl('https://93.184.216.34/media.mp4', {
			resolveDns: true,
			lookupImpl: neverLookup
		});
		expect(publicIpv4.hostname).toBe('93.184.216.34');

		const publicIpv6 = await assertSafeOutboundUrl('https://[2606:4700:4700::1111]/media.mp4', {
			resolveDns: true,
			lookupImpl: neverLookup
		});
		expect(publicIpv6.hostname).toBe('[2606:4700:4700::1111]');
		expect(neverLookup).not.toHaveBeenCalled();

		await expect(
			assertSafeOutboundUrl('https://cdn.example.com/media.mp4', {
				resolveDns: true,
				lookupImpl: async () => {
					throw new Error('dns_resolver_crashed');
				}
			})
		).rejects.toThrow(/outbound_url_dns_lookup_failed/);

		await expect(
			assertSafeOutboundUrl('https://cdn.example.com/media.mp4', {
				resolveDns: true,
				lookupImpl: async () => {
					throw Object.assign(new Error('getaddrinfo EACCES'), { code: 'EACCES' });
				}
			})
		).rejects.toThrow(/outbound_url_dns_lookup_failed/);

		await expect(
			assertSafeOutboundUrl('https://cdn.example.com/media.mp4', {
				resolveDns: true,
				lookupImpl: async () => {
					throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
				}
			})
		).rejects.toThrow(/outbound_url_dns_lookup_failed/);

		await expect(
			assertSafeOutboundUrl('https://cdn.example.com/media.mp4', {
				resolveDns: true,
				lookupImpl: async () => []
			})
		).rejects.toThrow(/outbound_url_dns_lookup_failed/);

		const optedOutOffline = await assertSafeOutboundUrl('https://cdn.example.com/media.mp4', {
			resolveDns: true,
			allowOfflineDnsFailure: true,
			lookupImpl: async () => {
				throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
			}
		});
		expect(optedOutOffline.hostname).toBe('cdn.example.com');

		for (const rebindIp of ['::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', 'fe80::1']) {
			await expect(
				assertSafeOutboundUrl('https://rebind.example.com/media.mp4', {
					resolveDns: true,
					lookupImpl: async () => [{ address: rebindIp, family: 6 }]
				})
			).rejects.toThrow(/outbound_url_dns_private_ip_refused/);
		}
	});
});

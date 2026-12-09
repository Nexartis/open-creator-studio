// SPDX-License-Identifier: MIT
import { afterEach, describe, expect, it } from 'vitest';
import { assertSafePathSegment } from '@open-creator-studio/desktop-shell';
import { validateLoopbackRequest } from '$lib/server/loopback-guard';
import {
	assertSafeLocalServiceUrl,
	assertSafeOutboundUrl,
	escapeXml,
	sanitizeHexColor
} from '$lib/server/net-guard';
import { callCubiMcpTool, refreshSentinelToken } from '$lib/server/creator-cubi-client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOTAL_BASIS_POINTS } from '@open-creator-studio/platform-ports';
import { escapeFfmpegFilterValue } from '../../src/lib/server/visual-engines';
import { resolveToolboxRoot } from '../../src/lib/server/open-toolbox';
import { DEFAULT_CUBI_SITE_URL, resolveDefaultCubiSiteUrl } from '../../src/lib/studio/config';
import {
	applySplitPreset,
	resolveOcmePublishAllocations,
	SPLIT_PRESETS,
	splitDraftsEvenly,
	validateExplicitOcmeAllocations
} from '../../src/lib/studio/split-validation';
import type { SplitCollaborator } from '../../src/lib/studio/types';

const savedEnv: Record<string, string | undefined> = {};

function setTempEnv(key: string, value: string | undefined) {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

afterEach(() => {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
		delete savedEnv[k];
	}
});

describe('Phase 3.1 security, CodeQL, split-sheet & config hardening', () => {
	describe('escapeFfmpegFilterValue (CodeQL js/incomplete-sanitization)', () => {
		it('escapes backslashes FIRST and neutralizes all FFmpeg filtergraph metacharacters', () => {
			// Verify backslash-before-quote cannot break out of escaping
			expect(escapeFfmpegFilterValue("\\'")).toBe("\\\\\\\\\\\\\\'");
			expect(escapeFfmpegFilterValue('\\:')).toBe('\\\\\\\\\\\\:');

			// Verify all filtergraph metacharacters are escaped
			const dangerous = `C:\\media\\show:1,2;3[in][out]'quoted'"dbl"%exp%\r\nline2\0tail`;
			const escaped = escapeFfmpegFilterValue(dangerous);

			expect(escaped).not.toContain('\0');
			expect(escaped).not.toContain('\r');
			expect(escaped).not.toContain('\n');
			expect(escaped).toContain('\\\\:');
			expect(escaped).toContain("\\'");
			expect(escaped).toContain('\\"');
			expect(escaped).toContain('\\,');
			expect(escaped).toContain('\\;');
			expect(escaped).toContain('\\[');
			expect(escaped).toContain('\\]');
			expect(escaped).toContain('\\%');
		});

		it('prevents filtergraph option/filter injection payloads', () => {
			const payload = "/tmp/a:force_style='FontSize=99',nullsrc=s=1x1[x];[x]null";
			const escaped = escapeFfmpegFilterValue(payload);
			// No unescaped ':', ',', ';', '[', ']', or "'" remains
			expect(escaped).not.toMatch(/(?<!\\):/);
			expect(escaped).not.toMatch(/(?<!\\),/);
			expect(escaped).not.toMatch(/(?<!\\);/);
			expect(escaped).not.toMatch(/(?<!\\)\[/);
			expect(escaped).not.toMatch(/(?<!\\)\]/);
			expect(escaped).not.toMatch(/(?<!\\)'/);
		});
	});

	describe('R2-P0-2 fail-closed multi-party split resolution & P2-4 preset scale', () => {
		const multiPartyDrafts: SplitCollaborator[] = [
			{
				id: 'lead',
				label: 'Lead Creator',
				email: 'lead@example.com',
				role: 'Producer',
				ocmeRole: 'primary',
				weight: 70
			},
			{
				id: 'vocalist',
				label: 'Featured Vocalist',
				email: '',
				role: 'Vocals',
				ocmeRole: 'collaborator',
				weight: 30
			}
		];

		it('NEVER silently overwrites a multi-party split sheet to 100% solo when a collaborator email is missing', () => {
			const res = resolveOcmePublishAllocations({
				splitDrafts: multiPartyDrafts,
				fallbackEmail: 'lead@example.com'
			});

			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error).toContain('Featured Vocalist');
				expect(res.invalidCollaborators).toHaveLength(1);
				expect(res.invalidCollaborators[0]).toMatchObject({
					id: 'vocalist',
					label: 'Featured Vocalist',
					reason: 'missing_email',
					basisPoints: 3000
				});
			}
		});

		it('fails closed when a collaborator email is malformed or duplicated', () => {
			const malformed = resolveOcmePublishAllocations({
				splitDrafts: [
					multiPartyDrafts[0],
					{ ...multiPartyDrafts[1], email: 'not-an-email' }
				],
				fallbackEmail: 'lead@example.com'
			});
			expect(malformed.ok).toBe(false);
			if (!malformed.ok) {
				expect(malformed.invalidCollaborators[0]?.reason).toBe('invalid_email');
			}

			const duplicate = resolveOcmePublishAllocations({
				splitDrafts: [
					multiPartyDrafts[0],
					{ ...multiPartyDrafts[1], email: 'LEAD@example.com' }
				],
				fallbackEmail: 'lead@example.com'
			});
			expect(duplicate.ok).toBe(false);
			if (!duplicate.ok) {
				expect(duplicate.invalidCollaborators[0]?.reason).toBe('duplicate_email');
			}
		});

		it('resolves valid multi-party split sheets with exact 10,000-bps allocations', () => {
			const res = resolveOcmePublishAllocations({
				splitDrafts: [
					multiPartyDrafts[0],
					{ ...multiPartyDrafts[1], email: 'vocalist@example.com' }
				],
				fallbackEmail: 'lead@example.com'
			});

			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.usedSoloFallback).toBe(false);
				expect(res.totalBasisPoints).toBe(TOTAL_BASIS_POINTS);
				expect(res.allocations).toEqual([
					{
						creatorEmail: 'lead@example.com',
						creatorName: 'Lead Creator',
						percentage: 70,
						basisPoints: 7000,
						shares: 7000,
						role: 'primary'
					},
					{
						creatorEmail: 'vocalist@example.com',
						creatorName: 'Featured Vocalist',
						percentage: 30,
						basisPoints: 3000,
						shares: 3000,
						role: 'collaborator'
					}
				]);
			}
		});

		it('uses 100% solo fallback ONLY when no split-sheet rows exist', () => {
			const soloOk = resolveOcmePublishAllocations({
				splitDrafts: [],
				fallbackEmail: 'solo@example.com',
				primaryLabel: 'Solo Artist'
			});
			expect(soloOk.ok).toBe(true);
			if (soloOk.ok) {
				expect(soloOk.usedSoloFallback).toBe(true);
				expect(soloOk.allocations).toHaveLength(1);
				expect(soloOk.allocations[0]?.basisPoints).toBe(TOTAL_BASIS_POINTS);
			}

			const soloMissing = resolveOcmePublishAllocations({
				splitDrafts: [],
				fallbackEmail: ''
			});
			expect(soloMissing.ok).toBe(false);
		});

		it('enforces exact 10,000-bps totals for Solo and all multi-party presets (P2-4)', () => {
			const threeRows: SplitCollaborator[] = [
				{ id: 'a', label: 'A', role: 'Lead', weight: 50 },
				{ id: 'b', label: 'B', role: 'Collab', weight: 30 },
				{ id: 'c', label: 'C', role: 'Featured', weight: 20 }
			];

			// Solo preset on 3 rows must give [10000, 0, 0] — never [100, 0, 10]!
			const solo3 = applySplitPreset(threeRows, SPLIT_PRESETS.solo);
			expect(solo3.map((r) => r.weight)).toEqual([10000, 0, 0]);
			expect(solo3.reduce((s, r) => s + r.weight, 0)).toBe(TOTAL_BASIS_POINTS);

			const even2of3 = applySplitPreset(threeRows, SPLIT_PRESETS.even_50_50);
			expect(even2of3.map((r) => r.weight)).toEqual([5000, 5000, 0]);
			expect(even2of3.reduce((s, r) => s + r.weight, 0)).toBe(TOTAL_BASIS_POINTS);

			const lead7030 = applySplitPreset(threeRows, SPLIT_PRESETS.lead_70_30);
			expect(lead7030.map((r) => r.weight)).toEqual([7000, 3000, 0]);
			expect(lead7030.reduce((s, r) => s + r.weight, 0)).toBe(TOTAL_BASIS_POINTS);

			const trio = applySplitPreset(threeRows, SPLIT_PRESETS.trio_60_25_15);
			expect(trio.map((r) => r.weight)).toEqual([6000, 2500, 1500]);
			expect(trio.reduce((s, r) => s + r.weight, 0)).toBe(TOTAL_BASIS_POINTS);

			// Trio preset applied to only 2 rows still normalizes strictly to 10,000 bps
			const trioOn2 = applySplitPreset(threeRows.slice(0, 2), SPLIT_PRESETS.trio_60_25_15);
			expect(trioOn2.reduce((s, r) => s + r.weight, 0)).toBe(TOTAL_BASIS_POINTS);

			// Even split across 3 rows sums to 10,000 bps exactly
			const evenly3 = splitDraftsEvenly(threeRows);
			expect(evenly3.map((r) => r.weight)).toEqual([3334, 3333, 3333]);
			expect(evenly3.reduce((s, r) => s + r.weight, 0)).toBe(TOTAL_BASIS_POINTS);
		});

		it('validates explicit MCP/API allocations (10,000-bps shares or 100% percentages) and fails closed on invalid totals', () => {
			const validBps = validateExplicitOcmeAllocations([
				{ creatorEmail: 'a@example.com', basisPoints: 6667, role: 'primary' },
				{ creatorEmail: 'b@example.com', basisPoints: 3333, role: 'collaborator' }
			]);
			expect(validBps.ok).toBe(true);
			if (validBps.ok) {
				expect(validBps.totalBasisPoints).toBe(TOTAL_BASIS_POINTS);
				expect(validBps.allocations.map((a) => a.shares)).toEqual([6667, 3333]);
			}

			const unbalancedBps = validateExplicitOcmeAllocations([
				{ creatorEmail: 'a@example.com', basisPoints: 6000 },
				{ creatorEmail: 'b@example.com', basisPoints: 3000 }
			]);
			expect(unbalancedBps.ok).toBe(false);

			const validPct = validateExplicitOcmeAllocations([
				{ creatorEmail: 'a@example.com', percentage: 75, role: 'primary' },
				{ creatorEmail: 'b@example.com', percentage: 25, role: 'featured' }
			]);
			expect(validPct.ok).toBe(true);
			if (validPct.ok) {
				expect(validPct.allocations.map((a) => a.basisPoints)).toEqual([7500, 2500]);
			}

			const unbalancedPct = validateExplicitOcmeAllocations([
				{ creatorEmail: 'a@example.com', percentage: 80 },
				{ creatorEmail: 'b@example.com', percentage: 10 }
			]);
			expect(unbalancedPct.ok).toBe(false);
		});
	});

	describe('Keychain argv hygiene, toolbox path hygiene & centralized Cubi URL config', () => {
		it('never passes macOS Keychain secret in argv in aethr-client.ts', () => {
			const src = readFileSync(
				resolve(process.cwd(), 'src/lib/server/aethr-client.ts'),
				'utf8'
			);
			expect(src).toContain("spawnSync('/usr/bin/security', ['-i']");
			expect(src).not.toMatch(/['"]add-generic-password['"][\s\S]{0,120}['"]-w['"],\s*cleaned/);
		});

		it('resolves toolbox root cleanly via OPEN_CREATOR_TOOLBOX_DIR / XDG_DATA_HOME without personal path fallbacks', () => {
			setTempEnv('OPEN_CREATOR_TOOLBOX_DIR', '/tmp/custom-ocs-toolbox');
			setTempEnv('OPEN_CREATOR_TOOLBOX_ROOT', undefined);
			expect(resolveToolboxRoot()).toBe(resolve('/tmp/custom-ocs-toolbox'));

			setTempEnv('OPEN_CREATOR_TOOLBOX_DIR', undefined);
			setTempEnv('OPEN_CREATOR_TOOLBOX_ROOT', undefined);
			setTempEnv('XDG_DATA_HOME', '/tmp/xdg-ocs-data');
			const root = resolveToolboxRoot();
			expect(root).not.toContain('video-dj-studio');
		});

		it('centralizes DEFAULT_CUBI_SITE_URL and honors OPEN_CREATOR_STUDIO_CUBI_URL / PUBLIC_CUBI_SITE_URL', () => {
			expect(DEFAULT_CUBI_SITE_URL).toMatch(/^https?:\/\//);

			setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', undefined);
			setTempEnv('PUBLIC_CUBI_SITE_URL', undefined);
			expect(resolveDefaultCubiSiteUrl()).toBe('https://creatorcubi.link');

			setTempEnv('PUBLIC_CUBI_SITE_URL', 'https://staging.creatorcubi.link');
			expect(resolveDefaultCubiSiteUrl()).toBe('https://staging.creatorcubi.link');

			setTempEnv('OPEN_CREATOR_STUDIO_CUBI_URL', 'https://custom.cubicube.com');
			expect(resolveDefaultCubiSiteUrl()).toBe('https://custom.cubicube.com');
		});
	});

	describe('Phase 1 P0 Hardening: Path Segments, SSRF/XML Guards, Token Origin Binding & MCP Origin Host Match', () => {
		it('rejects path traversal and slashes in assertSafePathSegment', () => {
			expect(assertSafePathSegment('sc-01-opener', 'sceneId')).toBe('sc-01-opener');
			expect(() => assertSafePathSegment('../../etc/passwd', 'sceneId')).toThrow();
			expect(() => assertSafePathSegment('foo/bar', 'sceneId')).toThrow();
			expect(() => assertSafePathSegment('', 'sceneId')).toThrow();
		});

		it('blocks private/metadata/credentialed URLs in assertSafeOutboundUrl and remote hosts in assertSafeLocalServiceUrl', async () => {
			await expect(assertSafeOutboundUrl('https://169.254.169.254/latest/meta-data')).rejects.toThrow(
				/private_host/
			);
			await expect(assertSafeOutboundUrl('https://user:pass@example.com/a.mp3')).rejects.toThrow(
				/credentials/
			);
			await expect(assertSafeOutboundUrl('http://127.0.0.1:9999/secret')).rejects.toThrow(
				/loopback/
			);
			const okUrl = await assertSafeOutboundUrl('https://cdn.example.com/track.wav');
			expect(okUrl.hostname).toBe('cdn.example.com');

			expect(assertSafeLocalServiceUrl('http://127.0.0.1:11434', 'ollama').origin).toBe(
				'http://127.0.0.1:11434'
			);
			expect(() => assertSafeLocalServiceUrl('https://169.254.169.254', 'ollama')).toThrow(
				/non_loopback/
			);
		});

		it('escapes XML/SVG text and sanitizes palette hex colors', () => {
			expect(escapeXml('<script>"&\'</script>')).toBe('&lt;script&gt;&quot;&amp;&apos;&lt;/script&gt;');
			expect(sanitizeHexColor('#468be8', '#000000')).toBe('#468be8');
			expect(sanitizeHexColor('red"/><script>', '#000000')).toBe('#000000');
		});

		it('refuses to send stored Sentinel Bearer/refresh tokens to untrusted origins', async () => {
			setTempEnv('CUBI_BEARER_TOKEN', 'secret-bearer-token-1234567890');
			setTempEnv('CUBI_REFRESH_TOKEN', 'secret-refresh-token-1234567890');
			const refreshRes = await refreshSentinelToken('https://attacker.example', {
				fetchImpl: async () => {
					throw new Error('must_not_fetch_untrusted_origin');
				}
			});
			expect(refreshRes.ok).toBe(false);
			expect(refreshRes.error).toBe('untrusted_cubi_token_origin');

			const mcpRes = await callCubiMcpTool('https://attacker.example', 'studio_health', {}, {
				fetchImpl: async () => {
					throw new Error('must_not_fetch_untrusted_origin');
				}
			});
			expect(mcpRes.ok).toBe(false);
			expect(mcpRes.status).toBe(403);
			expect(mcpRes.error).toBe('untrusted_cubi_token_origin');
		});

		it('requires Origin host to match Host header on /api/mcp when Origin is present', () => {
			const crossPort = validateLoopbackRequest(
				new Request('http://127.0.0.1:5195/api/mcp', {
					method: 'POST',
					headers: { host: '127.0.0.1:5195', origin: 'http://127.0.0.1:3000' }
				}),
				{ pathname: '/api/mcp', isMcp: true }
			);
			expect(crossPort.ok).toBe(false);

			const noOriginCli = validateLoopbackRequest(
				new Request('http://127.0.0.1:5195/api/mcp', {
					method: 'POST',
					headers: { host: '127.0.0.1:5195' }
				}),
				{ pathname: '/api/mcp', isMcp: true }
			);
			expect(noOriginCli.ok).toBe(true);
		});
	});
});

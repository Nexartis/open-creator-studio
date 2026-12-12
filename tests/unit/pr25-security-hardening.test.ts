// SPDX-License-Identifier: MIT
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	detectProviderFromApiKey,
	discoverProviderModels
} from '../../src/lib/server/agent-os/agent-backend';
import { fetchWithSafeRedirects } from '../../src/lib/server/cloud-clip-service';
import { consumeAutoConnectBootstrapFile } from '../../src/lib/server/studio-pairing-client';

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'ocs-pr25-sec-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe('PR #25 security hardening', () => {
	describe('discoverProviderModels key-spraying prevention', () => {
		it('only auto-detects unambiguous key prefixes', () => {
			expect(detectProviderFromApiKey('sk-ant-api03-123456')).toBe('anthropic');
			expect(detectProviderFromApiKey('AIzaSyTestKey123456')).toBe('gemini');
			expect(detectProviderFromApiKey('sk-or-v1-123456')).toBe('openrouter');
			expect(detectProviderFromApiKey('sk-proj-123456')).toBe('openai');
			// Generic sk- is shared across OpenAI, DeepSeek, Moonshot, etc.
			expect(detectProviderFromApiKey('sk-generic-123456')).toBeNull();
			expect(detectProviderFromApiKey('unprefixed-secret-key')).toBeNull();
		});

		it('refuses to probe third-party providers for ambiguous/unprefixed keys without explicit provider', async () => {
			const calls: string[] = [];
			const mockFetch: typeof fetch = async (input) => {
				calls.push(String(input));
				return new Response('{}', { status: 200 });
			};

			const resGeneric = await discoverProviderModels({
				apiKey: 'sk-ambiguous-1234567890',
				fetchImpl: mockFetch
			});
			expect(resGeneric.ok).toBe(false);
			expect(resGeneric.error).toContain('Select your provider');
			expect(calls).toHaveLength(0);

			const resUnprefixed = await discoverProviderModels({
				apiKey: 'plain-secret-key-123456',
				fetchImpl: mockFetch
			});
			expect(resUnprefixed.ok).toBe(false);
			expect(calls).toHaveLength(0);
		});

		it('probes only the explicitly chosen provider for generic sk- keys and auto-detects unambiguous prefixes', async () => {
			const calls: string[] = [];
			const mockFetch: typeof fetch = async (input) => {
				calls.push(String(input));
				return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }), { status: 200 });
			};

			const explicitRes = await discoverProviderModels({
				provider: 'deepseek',
				apiKey: 'sk-deepseek-key-123456',
				fetchImpl: mockFetch
			});
			expect(explicitRes.ok).toBe(true);
			expect(explicitRes.provider).toBe('deepseek');
			expect(calls).toEqual(['https://api.deepseek.com/v1/models']);

			calls.length = 0;
			const antRes = await discoverProviderModels({
				apiKey: 'sk-ant-api03-key-123456',
				fetchImpl: async (input) => {
					calls.push(String(input));
					return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4' }] }), {
						status: 200
					});
				}
			});
			expect(antRes.ok).toBe(true);
			expect(antRes.provider).toBe('anthropic');
			expect(antRes.autoDetected).toBe(true);
			expect(calls).toEqual(['https://api.anthropic.com/v1/models?limit=100']);
		});
	});

	describe('consumeAutoConnectBootstrapFile symlink & size guards', () => {
		it('refuses symlinks without following or unlinking them', async () => {
			const dir = makeTempDir();
			const target = join(dir, 'secret.json');
			const link = join(dir, 'auto-pair.json');
			writeFileSync(target, JSON.stringify({ siteUrl: 'https://creatorcubi.link', pairCode: 'pair_123', ephemeralKey: 'abc' }));
			symlinkSync(target, link);

			const res = await consumeAutoConnectBootstrapFile({ candidatePaths: [link] });
			expect(res.found).toBe(true);
			expect(res.connected).toBe(false);
			expect(res.error).toBe('unsafe_auto_pair_file');
		});

		it('refuses oversized bootstrap files (> 64 KiB)', async () => {
			const dir = makeTempDir();
			const bigFile = join(dir, 'auto-pair.json');
			writeFileSync(bigFile, 'x'.repeat(70_000));

			const res = await consumeAutoConnectBootstrapFile({ candidatePaths: [bigFile] });
			expect(res.found).toBe(true);
			expect(res.connected).toBe(false);
			expect(res.error).toBe('auto_pair_file_too_large');
		});
	});

	describe('fetchWithSafeRedirects SSRF redirect protection', () => {
		it('blocks redirects to loopback or metadata endpoints', async () => {
			await expect(
				fetchWithSafeRedirects('https://cdn.example.com/clip.mp4', {
					fetchImpl: async () =>
						new Response(null, {
							status: 302,
							headers: { location: 'http://127.0.0.1:8080/internal' }
						})
				})
			).rejects.toThrow(/loopback/);

			await expect(
				fetchWithSafeRedirects('https://cdn.example.com/clip.mp4', {
					fetchImpl: async () =>
						new Response(null, {
							status: 302,
							headers: { location: 'https://169.254.169.254/latest/meta-data' }
						})
				})
			).rejects.toThrow(/private_host/);
		});

		it('enforces maximum redirect hop limit', async () => {
			await expect(
				fetchWithSafeRedirects('https://cdn.example.com/clip.mp4', {
					maxRedirects: 2,
					fetchImpl: async () =>
						new Response(null, {
							status: 302,
							headers: { location: 'https://cdn.example.com/next.mp4' }
						})
				})
			).rejects.toThrow(/Too many redirects/);
		});
	});
});

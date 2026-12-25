// SPDX-License-Identifier: MIT
import { afterEach, expect, it, vi } from 'vitest';
import { runStudioOwnedMediaUpload } from '$lib/server/owned-media-upload';
import { assertSafeOutboundUrl } from '$lib/server/net-guard';

vi.mock('$lib/server/net-guard', () => ({ assertSafeOutboundUrl: vi.fn() }));
vi.mock('$lib/server/studio-store', () => ({
	getStudioStore: () => ({}),
	resolveStudioDataDir: () => process.cwd()
}));
vi.mock('$lib/server/job-runner', () => ({ studioJobRunner: {} }));
vi.mock('$lib/server/creator-cubi-client', () => ({
	resolveTrustedCubiSiteOrigin: (origin: string) => ({ ok: true, origin }),
	resolveCubiBearerToken: () => ({ token: 'fixture', status: { configured: true } })
}));
vi.mock('$lib/server/timeline-render', () => ({ assertSafeMediaPath: (p: string) => p }));
vi.mock('$lib/server/process-guard', () => ({ streamSha256File: async () => 'a'.repeat(64) }));
vi.mock('@open-creator-studio/agent-os/creator-owned-upload', async (importOriginal) => ({
	...await importOriginal<typeof import('@open-creator-studio/agent-os/creator-owned-upload')>(),
	normalizeOwnedMediaOrigin: (origin: string) => origin,
	selectOwnedMediaPartSize: () => 8388608,
	uploadOwnedMedia: async (input: { fetch: typeof fetch }) => {
		await input.fetch('/init', { method: 'POST' });
		await input.fetch('/part', { method: 'PUT' });
	}
}));

afterEach(() => vi.unstubAllGlobals());

it('checks the destination on every request and stops before dispatch on refusal', async () => {
	const siteUrl = 'https://studio.example.org';
	const transport = vi.fn(async () => new Response());
	vi.stubGlobal('fetch', transport);
	vi.mocked(assertSafeOutboundUrl)
		.mockResolvedValueOnce(new URL(siteUrl + '/init'))
		.mockRejectedValueOnce(new Error('refused'));
	await expect(runStudioOwnedMediaUpload({
		siteUrl, localFilePath: 'package.json', async: false
	})).rejects.toMatchObject({ code: 'DISPATCH_REFUSED' });
	expect(assertSafeOutboundUrl).toHaveBeenLastCalledWith(siteUrl + '/part', {
		resolveDns: true, allowOfflineDnsFailure: false
	});
	expect(transport).toHaveBeenCalledTimes(1);
	expect(transport).toHaveBeenCalledWith(siteUrl + '/init', expect.objectContaining({ redirect: 'error' }));
});

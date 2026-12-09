// SPDX-License-Identifier: MIT

import { describe, expect, it } from 'vitest';
import {
	computeStudioToolSurfaceFingerprint,
	executeStudioAction,
	listMcpToolDefinitions
} from '../../src/lib/server/agent-os/studio-actions';
import { POST as mcpPost } from '../../src/routes/api/mcp/+server';
import { GET as wellKnownMcpGet } from '../../src/routes/.well-known/mcp.json/+server';
import { POST as publishCubiPost } from '../../src/routes/api/publish/cubi/+server';
import { STUDIO_VERSION } from '../../src/lib/server/version';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';

describe('OAEI / Creator Cubi V2 integration clear wins', () => {
	it('emits MCP 2025-06-18 annotations and deterministic ozzydev-tool-fingerprint/v1 on /api/mcp and /.well-known/mcp.json', async () => {
		const tools = listMcpToolDefinitions();
		expect(tools.length).toBeGreaterThanOrEqual(45);

		const healthTool = tools.find((t) => t.name === 'studio_health');
		expect(healthTool?.annotations).toMatchObject({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true
		});

		const publishTool = tools.find((t) => t.name === 'studio_ocme_upload_publish');
		expect(publishTool?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: true,
			openWorldHint: true
		});

		const fp1 = computeStudioToolSurfaceFingerprint(tools);
		const fp2 = computeStudioToolSurfaceFingerprint(tools);
		expect(fp1).toEqual(fp2);
		expect(fp1.spec).toBe('ozzydev-tool-fingerprint/v1');
		expect(fp1.toolCount).toBe(tools.length);
		expect(fp1.surfaceSha256).toMatch(/^[a-f0-9]{64}$/);

		const initReq = new Request('http://127.0.0.1:5185/api/mcp', {
			method: 'POST',
			headers: {
				host: '127.0.0.1:5185',
				'content-type': 'application/json'
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
		});
		const initRes = await mcpPost({ request: initReq } as never);
		const initBody = (await initRes.json()) as {
			result: { serverInfo: { version: string; toolSurfaceFingerprint: { spec: string } } };
		};
		expect(initBody.result.serverInfo.version).toBe(STUDIO_VERSION);
		expect(initBody.result.serverInfo.toolSurfaceFingerprint.spec).toBe('ozzydev-tool-fingerprint/v1');

		const discoveryReq = new Request('http://127.0.0.1:5185/.well-known/mcp.json', {
			headers: { host: '127.0.0.1:5185' }
		});
		const discoveryRes = await wellKnownMcpGet({
			request: discoveryReq,
			url: new URL('http://127.0.0.1:5185/.well-known/mcp.json')
		} as never);
		expect(discoveryRes.status).toBe(200);
		const discoveryBody = (await discoveryRes.json()) as {
			schema: string;
			version: string;
			endpoint: string;
			toolCount: number;
		};
		expect(discoveryBody.schema).toBe('oaei-mcp-discovery/v1');
		expect(discoveryBody.version).toBe(STUDIO_VERSION);
		expect(discoveryBody.endpoint).toBe('http://127.0.0.1:5185/api/mcp');
		expect(discoveryBody.toolCount).toBe(tools.length);
	});

	it('rejects set_visibility without valid 64-char fileHash instead of sending invalid schema to Cubi V2', async () => {
		const req = new Request('http://127.0.0.1:5185/api/publish/cubi', {
			method: 'POST',
			headers: {
				host: '127.0.0.1:5185',
				origin: 'http://127.0.0.1:5185',
				'content-type': 'application/json'
			},
			body: JSON.stringify({
				action: 'set_visibility',
				siteUrl: 'https://creatorcubi.link',
				contentDid: 'did:ocme:test-1',
				visibility: 'public'
			})
		});
		const res = await publishCubiPost({ request: req } as never);
		expect(res.status).toBe(400);
		const body = (await res.json()) as { ok: boolean; error: string };
		expect(body.ok).toBe(false);
		expect(body.error).toContain('fileHash');
	});

	it('fails closed in studio_ocme_upload_publish when 10,000-bps split allocations are invalid', async () => {
		const hub = new AgentOsSessionHub();
		hub.setMode('autopilot');
		const consent = new AgentOsConsentStore();
		consent.setConsent('safe_local_writes', true);

		// First call creates an approval prompt; confirm it, then execute to hit split validation
		const first = await executeStudioAction(
			'studio_ocme_upload_publish',
			{
				projectId: 'proj_test',
				filePath: '/tmp/nonexistent.mp4',
				title: 'Broken Splits Release',
				collectionSlug: 'neon-nights',
				allocations: [
					{
						creatorEmail: 'artist@example.com',
						shares: 6000,
						role: 'primary'
					}
				]
			},
			{ hub, consent }
		);
		expect(first.blockedBy).toBe('approval_required');
		const promptId = first.approvalPrompt?.id;
		expect(promptId).toBeTruthy();
		hub.decideApproval(promptId!, 'approved');

		const second = await executeStudioAction(
			'studio_ocme_upload_publish',
			{
				projectId: 'proj_test',
				filePath: '/tmp/nonexistent.mp4',
				title: 'Broken Splits Release',
				collectionSlug: 'neon-nights',
				allocations: [
					{
						creatorEmail: 'artist@example.com',
						shares: 6000,
						role: 'primary'
					}
				]
			},
			{ hub, consent, approvalPromptId: promptId }
		);
		expect(second.ok).toBe(false);
		expect(second.error).toContain('10000');
	});
});

// SPDX-License-Identifier: MIT
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { pollCubiCubeDeployment } from '@open-creator-studio/addon-cubicube-manager';
import { resetAgentOsSingletons } from '$lib/server/agent-os/hub';
import { executeStudioAction, getStudioAction } from '$lib/server/agent-os/studio-actions';
import { cubiCodeRollback } from '$lib/server/cubicube-workspace-client';
import { STUDIO_MCP_SERVER } from '../../mcp/server';
import { POST as chat } from '../../src/routes/api/local/agent-os/chat/+server';
import { POST as mcp } from '../../src/routes/api/mcp/+server';

const statusTool = 'cubicube_get_deployment_status';
const rollbackTool = 'cubi_code_rollback';
const controlPlaneUrl = 'https://dev.cubicube.com';
const deploymentId = 'deploy-journal';
const args = { deploymentId, controlPlaneUrl };
const rollbackArgs = {
	controlPlaneUrl,
	domainId: 'domain-journal',
	targetReleaseId: 'rel_previous',
	targetArtifactSha256: 'A'.repeat(64)
};
const queued = {
	ok: true,
	queued: true,
	status: 'rolling_back',
	domainId: rollbackArgs.domainId,
	domainName: 'journal.example',
	releaseKey: `workspaces/releases/domain-journal/${'a'.repeat(64)}.tar.gz`,
	targetReleaseId: rollbackArgs.targetReleaseId,
	targetArtifactSha256: 'a'.repeat(64),
	rollbackReleaseId: 'rel_restore',
	deploymentId: 'dep_ws_restore'
};

function statusResponse(body: unknown, status = 200) {
	// Use the real status parser and a local fixture in place of the network.
	vi.spyOn(getStudioAction(statusTool)!, 'run').mockImplementation(() =>
		pollCubiCubeDeployment(
			controlPlaneUrl,
			{ token: 'fixture', hasRefreshToken: false, source: 'keyring' },
			deploymentId,
			{ fetchImpl: async () => Response.json(body, { status }) }
		)
	);
}

async function native(actionName: string, input: object, approvalPromptId?: string) {
	const request = new Request('http://127.0.0.1:5185/api/local/agent-os/chat', {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:5185' },
		body: JSON.stringify({ actionName, args: input, approvalPromptId })
	});
	const response = await chat({ request, url: new URL(request.url) } as Parameters<typeof chat>[0]);
	expect(response.status).toBe(200);
	return response.json();
}

async function httpStatus() {
	const request = new Request('http://127.0.0.1:5185/api/mcp', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: statusTool, arguments: args }
		})
	});
	const response = await mcp({ request } as Parameters<typeof mcp>[0]);
	expect(response.status).toBe(200);
	return (await response.json()).result;
}

const client = new Client({ name: 'receipt-test', version: '1' });
beforeAll(async () => {
	const [caller, transport] = InMemoryTransport.createLinkedPair();
	await STUDIO_MCP_SERVER.connect(transport);
	await client.connect(caller);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});
afterAll(async () => {
	await client.close();
	await STUDIO_MCP_SERVER.close();
});

describe('CubiCube status receipts', () => {
	it.each([
		{ status: 'queued', message: /deployment queued/i, ok: true },
		{ status: 'in_progress', message: /in progress/i, ok: true },
		{ status: 'completed', message: /verify domain readiness/i, ok: true },
		{ status: 'failed', message: /deployment failed/i, ok: false },
		{ status: 'queue_failed', message: /could not queue/i, ok: false },
		{ status: 'partial_success', message: /partial success/i, ok: false }
	])('reports $status in native chat, HTTP and the SDK', async ({ status, message, ok }) => {
		vi.stubEnv('OPEN_CREATOR_MCP_FORCE_EMBEDDED', '1');
		resetAgentOsSingletons();
		statusResponse({ deployment_id: deploymentId, status, retry_count: 1 });
		const desktop = await native(statusTool, args);
		expect(desktop).toMatchObject({
			ok,
			receipt: { ok, summary: expect.stringMatching(message) },
			data: { ok, deployment: { deploymentId, status, retryCount: 1 } }
		});
		expect(desktop.snapshot.messages.at(-1).text).toBe(desktop.receipt.summary);
		for (const result of [await httpStatus(), await client.callTool({ name: statusTool, arguments: args })]) {
			expect(result).toMatchObject({
				isError: !ok,
				structuredContent: { ok, receipt: { ok, summary: desktop.receipt.summary } }
			});
		}
	});

	it('distinguishes domain readiness, finalization and terminal failure from build completion', async () => {
		for (const [patch, ok, summary] of [
			[{ domain_ready: true, domain_status: 'active', domain_readiness_kind: 'ready', domain_ssl_status: null }, true, /domain ready/],
			[{ domain_ready: true, domain_status: null, domain_readiness_kind: null, domain_ssl_status: null }, true, /verify domain readiness/i],
			[{ domain_ready: false, status: 'in_progress' }, true, /in progress/],
			[{ domain_ready: false, status: 'in_progress', domain_terminal: false, domain_readiness_kind: 'ssl_failed', domain_ssl_status: 'failed' }, true, /in progress/],
			[{ domain_terminal: true, domain_ready: false }, false, /domain setup failure/]
		] as const) {
			statusResponse({
				deployment_id: deploymentId,
				status: 'completed',
				deployment_status: 'completed',
				...patch
			});
			const result = await executeStudioAction(statusTool, args);
			expect(result.ok).toBe(ok);
			expect(result.receipt?.summary).toMatch(summary);
		}
	});

	it.each([
		{ deployment_id: undefined },
		{ deployment_id: 'different' },
		{ status: undefined },
		{ status: 'unknown' },
		{ ok: false },
		{ success: false },
		{ deployment_status: 'failed' },
		{ domain_ready: 'yes' },
		{ domain_ready: true, domain_status: 'active', domain_readiness_kind: 'ssl_failed' },
		{ domain_ready: true, domain_status: 'active', domain_ssl_status: 'failed' },
		{ domain_ready: true, domain_status: 'active', domain_terminal: true },
		{ domain_ready: false, domain_readiness_kind: 'ready' }
	])('rejects an ambiguous status response %j', async (patch) => {
		statusResponse({ deployment_id: deploymentId, status: 'completed', ...patch });
		expect(await executeStudioAction(statusTool, args)).toMatchObject({
			ok: false,
			error: 'deployment_status_unconfirmed',
			receipt: { ok: false }
		});
	});

	it('propagates lookup errors without echoing the upstream body', async () => {
		statusResponse({ error: 'private diagnostic' }, 503);
		const result = await httpStatus();
		expect(result).toMatchObject({
			isError: true,
			structuredContent: { ok: false, error: 'deployment_status_http_503', receipt: { ok: false } }
		});
		expect(JSON.stringify(result)).not.toContain('private diagnostic');
	});

	it('keeps unexpected status exceptions out of native messages and receipts', async () => {
		vi.spyOn(getStudioAction(statusTool)!, 'run').mockRejectedValue(new Error('private diagnostic'));
		const result = await native(statusTool, args);
		expect(result.ok).toBe(false);
		expect(result.snapshot.messages.at(-1).text).toContain('Could not confirm');
		expect(JSON.stringify(result)).not.toContain('private diagnostic');
	});

	it.each(['in_progress', 'completed', 'failed'])('retains only safe retry evidence for a %s job', async (status) => {
		const phase = { phase_name: 'build', status: status === 'in_progress' ? 'running' : status };
		statusResponse({
			deployment_id: deploymentId,
			status,
			retry_count: 2,
			error_message: 'private diagnostic',
			phases: [
				{ ...phase, output: 'private diagnostic', error: 'private diagnostic', error_code: 'private diagnostic' },
				{ phase_name: 'private diagnostic', status: 'failed' },
				{ phase_name: 'verify', status: 'private diagnostic' },
				null
			]
		});
		const result = await httpStatus();
		expect(result.structuredContent.data.deployment).toMatchObject({
			deploymentId,
			status,
			retryCount: 2
		});
		expect(result.structuredContent.data.deployment.phases).toEqual([phase]);
		expect(JSON.stringify(result)).not.toContain('private diagnostic');
	});
});

describe('CubiCube rollback receipts', () => {
	async function approvedRollback(body: object, status = 202) {
		const { hub, consent } = resetAgentOsSingletons();
		consent.setConsent('safe_local_writes', true, 'operator');
		const send = vi.fn(async () => Response.json(body, { status }));
		vi.spyOn(getStudioAction(rollbackTool)!, 'run').mockImplementation(() =>
			cubiCodeRollback({ ...rollbackArgs, agentToken: 'fixture', fetchFn: send })
		);
		const proposal = await native(rollbackTool, rollbackArgs);
		expect(proposal.blockedBy).toBe('approval_required');
		expect(send).not.toHaveBeenCalled();
		const id = proposal.approvalPrompt.id;
		hub.decideApproval(id, 'approved');
		const result = await native(rollbackTool, rollbackArgs, id);
		expect(send).toHaveBeenCalledOnce();
		expect((await native(rollbackTool, rollbackArgs, id)).blockedBy).toBe('approval_invalid');
		expect(send).toHaveBeenCalledOnce();
		return result;
	}

	it('reports queue acceptance and asks for verification of the live artifact', async () => {
		const result = await approvedRollback(queued);
		expect(result).toMatchObject({
			ok: true,
			data: queued,
			receipt: { ok: true, summary: expect.stringMatching(/Rollback queued.*cubi_code_status/) }
		});
		expect(result.snapshot.messages.at(-1).text).toBe(result.receipt.summary);
	});

	it('accepts the matching durable bundle when the release object is unavailable', async () => {
		const result = await approvedRollback({
			...queued,
			releaseKey: queued.releaseKey.replace('/releases/', '/bundles/')
		});
		expect(result.ok).toBe(true);
	});

	it('forwards SDK approval to HTTP in the same session and returns only the queued outcome', async () => {
		const { hub, consent } = resetAgentOsSingletons();
		consent.setConsent('safe_local_writes', true, 'operator');
		vi.stubEnv('OPEN_CREATOR_MCP_FORCE_EMBEDDED', '0');
		vi.stubEnv('OPEN_CREATOR_STUDIO_URL', 'http://127.0.0.1:5198');
		vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
			mcp({ request: new Request(url, init) } as Parameters<typeof mcp>[0])
		);
		const run = vi.spyOn(getStudioAction(rollbackTool)!, 'run').mockResolvedValue(queued);
		const proposal = await client.callTool({ name: rollbackTool, arguments: rollbackArgs });
		expect(proposal.structuredContent).toMatchObject({ blockedBy: 'approval_required' });
		expect(run).not.toHaveBeenCalled();
		const pending = (proposal.structuredContent as { approvalPrompt: { id: string } }).approvalPrompt;
		hub.decideApproval(pending.id, 'approved');
		const result = await client.callTool({
			name: rollbackTool,
			arguments: { ...rollbackArgs, _approvalPromptId: pending.id }
		});
		expect(run).toHaveBeenCalledOnce();
		expect(result).toMatchObject({
			isError: false,
			structuredContent: {
				ok: true,
				data: queued,
				receipt: { summary: expect.stringMatching(/Rollback queued/) }
			}
		});
	});

	it.each([
		{ ok: 'true' },
		{ ok: false },
		{ success: false },
		{ error: 'private diagnostic' },
		{ releaseKey: '' },
		{ releaseKey: queued.releaseKey.replace('domain-journal', 'different') },
		{ domainName: undefined },
		{ queued: false },
		{ status: 'completed' },
		{ domainId: 'other' },
		{ targetReleaseId: 'rel_other' },
		{ targetArtifactSha256: 'b'.repeat(64) },
		{ rollbackReleaseId: undefined },
		{ rollbackReleaseId: rollbackArgs.targetReleaseId },
		{ deploymentId: '' }
	])('does not confirm an ambiguous or mismatched acknowledgment %j', async (patch) => {
		const result = await approvedRollback({ ...queued, ...patch });
		expect(result).toMatchObject({ ok: false, receipt: { ok: false } });
		expect(result.snapshot.messages.at(-1).text).toMatch(/not confirmed.*cubi_code_status/);
		expect(JSON.stringify(result)).not.toContain('private diagnostic');
	});

	it.each([200, 201, 409, 503])('requires HTTP 202 even with a valid body (got %i)', async (status) => {
		const result = await approvedRollback(queued, status);
		expect(result.ok).toBe(false);
		expect(result.receipt.summary).toMatch(/not confirmed.*cubi_code_status/);
	});
});

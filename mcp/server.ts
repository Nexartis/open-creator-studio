#!/usr/bin/env tsx
// SPDX-License-Identifier: MIT
// Stdio MCP server for Open Creator Studio (`open-creator-studio`).
// Dynamically mounts the EXACT same unified StudioActionRegistry as Streamable HTTP `/api/mcp`.
// When the local Open Creator Studio HTTP daemon (`127.0.0.1:5185`) is running, forwards `tools/call`
// over Streamable HTTP so Stdio agents share live Co-Drive UI approvals (zero approval deadlocks!),
// Human Priority Law state, SQLite OAEI receipts, and GPU/FFmpeg job semaphores.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { AgentOsConsentStore, AgentOsSessionHub } from '@open-creator-studio/agent-os';
import {
	executeStudioAction,
	listAllStudioActions,
	STUDIO_ACTIONS
} from '../src/lib/server/agent-os/studio-actions';
import { STUDIO_VERSION } from '../src/lib/server/version';

const server = new McpServer({
	name: 'open-creator-studio',
	version: STUDIO_VERSION
});

// Fallback embedded hub when the Studio desktop daemon is not running locally.
const stdioHub = new AgentOsSessionHub({ initialMode: 'autopilot' });
const stdioConsent = new AgentOsConsentStore(null);
stdioConsent.setConsent('safe_local_writes', true);

function resolveLoopbackStudioBaseUrl(): string | null {
	if (process.env.OPEN_CREATOR_MCP_FORCE_EMBEDDED === '1') return null;
	const raw = (process.env.OPEN_CREATOR_STUDIO_URL || 'http://127.0.0.1:5185').trim();
	try {
		const parsed = new URL(raw);
		if (
			(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
			(parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
		) {
			return parsed.origin;
		}
	} catch {
		// ignore malformed override
	}
	return null;
}

export async function forwardStdioCallToDaemon(
	toolName: string,
	args: Record<string, unknown>,
	options?: { baseUrl?: string | null; fetchImpl?: typeof fetch }
): Promise<{
	forwarded: boolean;
	isError?: boolean;
	text?: string;
}> {
	const baseUrl = options?.baseUrl !== undefined ? options.baseUrl : resolveLoopbackStudioBaseUrl();
	if (!baseUrl) return { forwarded: false };
	const fetchFn = options?.fetchImpl ?? fetch;

	try {
		const res = await fetchFn(`${baseUrl}/api/mcp`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: baseUrl
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: `stdio_${Date.now()}`,
				method: 'tools/call',
				params: { name: toolName, arguments: args }
			}),
			signal: AbortSignal.timeout(15_000)
		});
		if (!res.ok) return { forwarded: false };
		const json = (await res.json()) as {
			result?: {
				isError?: boolean;
				content?: Array<{ type: string; text?: string }>;
				structuredContent?: unknown;
			};
		};
		if (!json.result) return { forwarded: false };
		const firstText = json.result.content?.find((c) => typeof c.text === 'string')?.text;
		return {
			forwarded: true,
			isError: Boolean(json.result.isError),
			text: firstText ?? JSON.stringify(json.result.structuredContent ?? json.result, null, 2)
		};
	} catch {
		return { forwarded: false };
	}
}

for (const action of listAllStudioActions()) {
	const shape =
		action.schema instanceof z.ZodObject
			? (action.schema.shape as Record<string, z.ZodTypeAny>)
			: {};

	server.tool(action.name, action.description, shape, async (args) => {
		const rawArgs = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;

		// Prefer forwarding to the running Studio daemon so operator approvals appear live in UI.
		const proxied = await forwardStdioCallToDaemon(action.name, rawArgs);
		if (proxied.forwarded && proxied.text !== undefined) {
			return {
				isError: Boolean(proxied.isError),
				content: [{ type: 'text' as const, text: proxied.text }]
			};
		}

		const approvalPromptId =
			typeof rawArgs._approvalPromptId === 'string' ? rawArgs._approvalPromptId : undefined;
		const cleanedArgs = { ...rawArgs };
		delete cleanedArgs._approvalPromptId;

		const res = await executeStudioAction(action.name, cleanedArgs, {
			hub: stdioHub,
			consent: stdioConsent,
			approvalPromptId
		});

		const enriched =
			res.blockedBy === 'approval_required'
				? {
						...res,
						hint: 'Start Open Creator Studio (`http://127.0.0.1:5185`) so approval cards appear interactively in the Co-Drive rail and can be confirmed in 1 click.'
					}
				: res;

		return {
			isError: !res.ok,
			content: [
				{
					type: 'text' as const,
					text: JSON.stringify(enriched, null, 2)
				}
			]
		};
	});
}

export const STUDIO_MCP_SERVER = server;
export const STUDIO_MCP_TOOL_NAMES: readonly string[] = STUDIO_ACTIONS.map((a) => a.name);

const isDirectEntry =
	typeof process !== 'undefined' &&
	process.env.VITEST !== 'true' &&
	Boolean(process.argv[1]) &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

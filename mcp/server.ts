#!/usr/bin/env tsx
// SPDX-License-Identifier: MIT
// Stdio MCP server for Open Creator Studio (`open-creator-studio`).
// Dynamically mounts the EXACT same unified StudioActionRegistry as Streamable HTTP `/api/mcp`,
// ensuring 100% schema/tool parity and SQLite-persisted OAEI audit receipts across both transports.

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

// Stdio MCP is spawned directly by the operator's local CLI/IDE harness.
// Default to autopilot for local stdio invocation while still validating via Zod and recording OAEI receipts.
const stdioHub = new AgentOsSessionHub({ initialMode: 'autopilot' });
const stdioConsent = new AgentOsConsentStore(null);
stdioConsent.setConsent('safe_local_writes', true);

for (const action of listAllStudioActions()) {
	const shape =
		action.schema instanceof z.ZodObject
			? (action.schema.shape as Record<string, z.ZodTypeAny>)
			: {};

	server.tool(action.name, action.description, shape, async (args) => {
		const rawArgs = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
		const approvalPromptId =
			typeof rawArgs._approvalPromptId === 'string' ? rawArgs._approvalPromptId : undefined;
		const cleanedArgs = { ...rawArgs };
		delete cleanedArgs._approvalPromptId;

		const res = await executeStudioAction(action.name, cleanedArgs, {
			hub: stdioHub,
			consent: stdioConsent,
			approvalPromptId
		});

		return {
			isError: !res.ok,
			content: [
				{
					type: 'text' as const,
					text: JSON.stringify(res, null, 2)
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

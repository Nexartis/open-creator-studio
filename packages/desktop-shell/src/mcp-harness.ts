// SPDX-License-Identifier: MIT
// Typed MCP tool result and refusal envelope builders shared by aimvs-media-studio
// and dj-video-studio MCP servers.

export type McpEnvelope<T = unknown> =
	| { ok: true; data: T; meta?: Record<string, unknown> }
	| { ok: false; code: string; message: string; details?: Record<string, unknown> };

export function mcpOk<T>(data: T, meta?: Record<string, unknown>): McpEnvelope<T> {
	return meta ? { ok: true, data, meta } : { ok: true, data };
}

export function mcpRefusal(
	code: string,
	message: string,
	details?: Record<string, unknown>
): McpEnvelope<never> {
	return details ? { ok: false, code, message, details } : { ok: false, code, message };
}

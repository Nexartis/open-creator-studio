// SPDX-License-Identifier: MIT
// Centralized studio copilot agent identity (`Vela`) for Human Creativity Studio.
// Dual-accepts legacy agent identifiers (`co-drive`, `studio-codrive`) on inbound handoffs
// while emitting canonical `vela` outbound across MCP, A2A, well-known discovery, and UI.

export const STUDIO_AGENT_IDENTITY = Object.freeze({
	id: 'vela',
	displayName: 'Vela',
	fullName: 'Vela — Human Creativity Studio',
	legacyAgentIds: Object.freeze(['co-drive', 'studio-codrive'] as const),
	appId: 'open-creator-studio',
	mcpServerName: 'open-creator-studio',
	role: 'creator-studio-copilot'
} as const);

export type StudioAgentId = typeof STUDIO_AGENT_IDENTITY.id;
export type LegacyStudioAgentId = (typeof STUDIO_AGENT_IDENTITY.legacyAgentIds)[number];

const ACCEPTED_STUDIO_AGENT_IDS = new Set<string>([
	STUDIO_AGENT_IDENTITY.id,
	...STUDIO_AGENT_IDENTITY.legacyAgentIds
]);

export const RESERVED_STUDIO_AGENT_IDS: ReadonlySet<string> = new Set<string>([
	STUDIO_AGENT_IDENTITY.id,
	...STUDIO_AGENT_IDENTITY.legacyAgentIds,
	'ui',
	'operator'
]);

/**
 * Returns true if `agentId` refers to this Human Creativity Studio copilot (`vela`)
 * or any of its legacy identifiers (`co-drive`, `studio-codrive`).
 */
export function isCurrentStudioAgentId(agentId: unknown): boolean {
	if (typeof agentId !== 'string') return false;
	const normalized = agentId.trim().toLowerCase();
	return normalized.length > 0 && ACCEPTED_STUDIO_AGENT_IDS.has(normalized);
}

/**
 * Normalizes an outbound agent identifier: empty or legacy identifiers (`co-drive`, `studio-codrive`)
 * map to canonical `'vela'`; explicit third-party agent IDs are preserved trimmed.
 */
export function normalizeOutboundAgentId(agentId?: string | null): string {
	if (typeof agentId !== 'string') return STUDIO_AGENT_IDENTITY.id;
	const trimmed = agentId.trim();
	if (!trimmed || isCurrentStudioAgentId(trimmed)) {
		return STUDIO_AGENT_IDENTITY.id;
	}
	return trimmed;
}

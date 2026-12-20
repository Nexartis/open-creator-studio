// SPDX-License-Identifier: MIT
// Shared action definition factory with automatic Zod v4 JSON Schema derivation.

import { z } from 'zod';
import type {
	AgentOsConsentStore,
	AgentOsSessionHub,
	ApprovalRiskLevel,
	ConsentCapability
} from '@open-creator-studio/agent-os';
import type { ScopedToolDescriptor } from '$lib/server/agent-os/agent-backend';

export type ActionAuthorityTier = 'observe' | 'codrive_safe' | 'operator_confirm';
export type ActionConfirmationClass = 'none' | 'contextual' | 'explicit' | 'two-party';

export interface StudioActionAnnotations {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

export interface ActionRunContext {
	hub: AgentOsSessionHub;
	consent: AgentOsConsentStore;
	agentId?: string;
	approvalSource?: 'ui' | 'mcp';
	signal?: AbortSignal;
}

export interface StudioActionSpec<T extends z.ZodTypeAny = z.ZodTypeAny> extends ScopedToolDescriptor {
	schema: T;
	jsonSchema?: Record<string, unknown>;
	authorityTier?: ActionAuthorityTier;
	riskLevel: ApprovalRiskLevel;
	requiredConsent?: ConsentCapability;
	alwaysConfirm?: boolean;
	spotlightTarget?: string;
	defaultTimeoutMs?: number;
	maxTimeoutMs?: number;
	confirmationClass?: ActionConfirmationClass;
	annotations?: StudioActionAnnotations;
	run: (args: z.infer<T>, ctx: ActionRunContext) => Promise<unknown> | unknown;
}

export interface StudioActionDefinition<T extends z.ZodTypeAny = z.ZodTypeAny>
	extends StudioActionSpec<T> {
	jsonSchema: Record<string, unknown>;
}

function deriveJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
	try {
		const raw = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
		const cleaned = { ...raw };
		delete cleaned.$schema;
		return cleaned;
	} catch {
		return { type: 'object', properties: {} };
	}
}

export function defineAction<T extends z.ZodTypeAny>(
	def: StudioActionSpec<T>
): StudioActionDefinition<T> {
	return {
		...def,
		jsonSchema: def.jsonSchema ?? deriveJsonSchema(def.schema)
	};
}

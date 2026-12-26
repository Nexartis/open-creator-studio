// SPDX-License-Identifier: MIT
// Runtime plugin module lifecycle, host context, and transport-neutral HTTP/MCP contribution contracts.

import type { z } from 'zod';
import type { PluginManifest } from './manifest.ts';
import type { CopilotSkillPlugin, StationPlugin } from './registries.ts';

export type PluginActionAuthorityTier = 'observe' | 'codrive_safe' | 'operator_confirm';
export type PluginActionRiskLevel = 'low' | 'medium' | 'high';

export interface PluginActionSpec<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
	name: string;
	description: string;
	category: string;
	mutates: boolean;
	authorityTier: PluginActionAuthorityTier;
	riskLevel: PluginActionRiskLevel;
	alwaysConfirm?: boolean;
	requiredConsent?:
		| 'os_agent_acp'
		| 'external_mcp_register'
		| 'live_telemetry_spotlight'
		| 'safe_local_writes';
	spotlightTarget?: string;
	defaultTimeoutMs?: number;
	maxTimeoutMs?: number;
	schema: TSchema;
	// A plugin-scoped correlation id and optional abort signal. Never exposes the MCP transport session.
	run: (
		args: z.infer<TSchema>,
		caller?: Readonly<{ agentId?: string; signal?: AbortSignal }>
	) => unknown | Promise<unknown>;
}

export interface PluginHttpRequest {
	method: string;
	path: string;
	query: Record<string, string>;
	body: unknown;
	headers: Record<string, string>;
}

export interface PluginHttpResponse {
	status: number;
	body: unknown;
}

export type PluginHttpHandler = (req: PluginHttpRequest) => Promise<PluginHttpResponse>;

export interface PluginCubiAuthContext {
	token: string | null;
	refreshToken?: string | null;
	email?: string;
	hasRefreshToken: boolean;
	source: 'env' | 'keyring' | 'cubi-bridge-session' | 'none';
	onTokenRotated?: (next: { token: string; refreshToken?: string | null }) => void;
}

export interface PluginHostContext {
	pluginId: string;
	allowedDomains?: readonly string[];
	configuredCubiSiteOrigins?: readonly string[];
	assertAllowedDomain?: (
		targetUrl: string,
		options?: { allowLoopback?: boolean; resolveDns?: boolean; allowConfiguredCubiSite?: boolean }
	) => Promise<URL>;
	fetchSafe?: (
		targetUrl: string,
		init?: RequestInit,
		options?: { allowLoopback?: boolean; resolveDns?: boolean }
	) => Promise<Response>;
	getConfig: <T extends Record<string, unknown> = Record<string, unknown>>() => T;
	setConfig: (next: Record<string, unknown>) => void;
	getMeta: (key: string) => string | null;
	setMeta: (key: string, value: string) => void;
	getCubiAuth: (siteUrl?: string) => PluginCubiAuthContext;
	saveCubiAuth?: (next: { token: string; refreshToken?: string | null; siteUrl?: string }) => void;
	getActiveCubiSiteUrl: () => string;
	registerStation: (station: Omit<StationPlugin, 'source' | 'pluginId'>) => void;
	registerSkill: (skill: Omit<CopilotSkillPlugin, 'source' | 'pluginId'>) => void;
	registerAction: <TSchema extends z.ZodTypeAny>(spec: PluginActionSpec<TSchema>) => void;
	registerHttpHandler: (handler: PluginHttpHandler) => void;
}

export interface StudioPluginModule {
	manifest: PluginManifest;
	activate: (host: PluginHostContext) => void | Promise<void>;
	deactivate?: (host: PluginHostContext) => void | Promise<void>;
}

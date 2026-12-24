// SPDX-License-Identifier: MIT
// BYOK & Local Agent Backend (13 Provider Modes):
// Local Offline Router, loopback-only Ollama, OpenRouter, Anthropic, OpenAI, Gemini,
// Fireworks, xAI, Groq, Mistral, DeepSeek, Nexartis Gateway and External MCP.
// Enforces OS Keyring secret storage, secret scrubbing, redirect: 'error' on loopback Ollama,
// exponential backoff with AbortController, and native multi-step tool-calling loops.

import { gatewayModel, gatewayRequest } from './gateway';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { requiresAgentSession } from '$lib/studio/cubi-approval';
import { resolveStudioDataDir } from '$lib/server/studio-store';
import {
	deleteKeyringSecret,
	getKeyringSecret,
	resolveSecretWithEnv,
	setKeyringSecret,
	type KeyringStoreKind
} from '$lib/server/keyring';
import type { ApprovalPrompt, AutonomyMode } from '@open-creator-studio/agent-os/types';
import type { AgentBackendPublicStatus, AgentProviderId } from '$lib/studio/dto';
import {
	compactToolResultForLlm,
	sanitizeSchemaForGemini,
	type BuiltCoDrivePrompt,
	type NormalizedChatTurn
} from '$lib/server/agent-os/context-builder';

export type { AgentBackendPublicStatus, AgentProviderId };

export interface AgentBackendConfig {
	provider: AgentProviderId;
	model: string;
	ollamaBaseUrl: string;
	updatedAt: string;
}

const KEYRING_SERVICE = 'open-creator-studio-agent-backend';

interface ProviderMetaEntry {
	label: string;
	envVar: string | null;
	requiresKey: boolean;
	defaultModel: string;
	presets: string[];
	openaiCompatUrl?: string;
}

const gatewayPlaceholder = 'Server profile required';
const PROVIDER_META: Record<AgentProviderId, ProviderMetaEntry> = {
	'local-offline': {
		label: 'Deterministic Local Router ($0)',
		envVar: null,
		requiresKey: false,
		defaultModel: 'local-router-v1',
		presets: ['local-router-v1']
	},
	'nexartis-gateway': {
		label: 'Nexartis AI Gateway',
		envVar: null,
		requiresKey: false,
		defaultModel: gatewayPlaceholder,
		presets: []
	},
	ollama: {
		label: 'Ollama (Local Loopback Only)',
		envVar: null,
		requiresKey: false,
		defaultModel: 'qwen2.5-coder:7b',
		presets: ['qwen2.5-coder:7b', 'qwen3:8b', 'llama3.3:latest', 'mistral-small:latest']
	},
	openrouter: {
		label: 'OpenRouter (BYOK)',
		envVar: 'OPENROUTER_API_KEY',
		requiresKey: true,
		defaultModel: 'anthropic/claude-sonnet-4',
		presets: [
			'anthropic/claude-sonnet-4',
			'google/gemini-2.5-flash',
			'openai/gpt-4.1-mini',
			'deepseek/deepseek-chat-v3-0324'
		],
		openaiCompatUrl: 'https://openrouter.ai/api/v1/chat/completions'
	},
	anthropic: {
		label: 'Anthropic (BYOK)',
		envVar: 'ANTHROPIC_API_KEY',
		requiresKey: true,
		defaultModel: 'claude-sonnet-4-20250514',
		presets: [
			'claude-sonnet-4-20250514',
			'claude-3-7-sonnet-latest',
			'claude-3-5-haiku-latest'
		]
	},
	openai: {
		label: 'OpenAI (BYOK)',
		envVar: 'OPENAI_API_KEY',
		requiresKey: true,
		defaultModel: 'gpt-4.1-mini',
		presets: ['gpt-4.1-mini', 'gpt-4.1', 'gpt-4o-mini', 'o4-mini'],
		openaiCompatUrl: 'https://api.openai.com/v1/chat/completions'
	},
	gemini: {
		label: 'Google Gemini (BYOK)',
		envVar: 'GEMINI_API_KEY',
		requiresKey: true,
		defaultModel: 'gemini-2.5-flash',
		presets: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash']
	},
	fireworks: {
		label: 'Fireworks AI (BYOK)',
		envVar: 'FIREWORKS_API_KEY',
		requiresKey: true,
		defaultModel: 'accounts/fireworks/models/deepseek-v3',
		presets: [
			'accounts/fireworks/models/deepseek-v3',
			'accounts/fireworks/models/llama-v3p3-70b-instruct',
			'accounts/fireworks/models/qwen2p5-72b-instruct'
		],
		openaiCompatUrl: 'https://api.fireworks.ai/inference/v1/chat/completions'
	},
	xai: {
		label: 'xAI Grok (BYOK)',
		envVar: 'XAI_API_KEY',
		requiresKey: true,
		defaultModel: 'grok-3-mini',
		presets: ['grok-3-mini', 'grok-3', 'grok-2-latest'],
		openaiCompatUrl: 'https://api.x.ai/v1/chat/completions'
	},
	groq: {
		label: 'Groq (BYOK)',
		envVar: 'GROQ_API_KEY',
		requiresKey: true,
		defaultModel: 'llama-3.3-70b-versatile',
		presets: ['llama-3.3-70b-versatile', 'qwen-qwq-32b', 'llama-3.1-8b-instant'],
		openaiCompatUrl: 'https://api.groq.com/openai/v1/chat/completions'
	},
	mistral: {
		label: 'Mistral (BYOK)',
		envVar: 'MISTRAL_API_KEY',
		requiresKey: true,
		defaultModel: 'mistral-small-latest',
		presets: ['mistral-small-latest', 'mistral-large-latest', 'codestral-latest'],
		openaiCompatUrl: 'https://api.mistral.ai/v1/chat/completions'
	},
	deepseek: {
		label: 'DeepSeek (BYOK)',
		envVar: 'DEEPSEEK_API_KEY',
		requiresKey: true,
		defaultModel: 'deepseek-chat',
		presets: ['deepseek-chat', 'deepseek-reasoner'],
		openaiCompatUrl: 'https://api.deepseek.com/v1/chat/completions'
	},
	'external-mcp': {
		label: 'External MCP Agent Only',
		envVar: null,
		requiresKey: false,
		defaultModel: 'external-mcp-client',
		presets: ['external-mcp-client']
	}
};

export const ALL_AGENT_PROVIDER_IDS: readonly AgentProviderId[] = Object.keys(
	PROVIDER_META
) as AgentProviderId[];

export function isAgentProviderId(value: unknown): value is AgentProviderId {
	return typeof value === 'string' && Object.hasOwn(PROVIDER_META, value);
}

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Strictly validates that an Ollama endpoint is loopback-only (`127.0.0.1`, `localhost`, or `::1`)
 * over plain `http:` with no embedded credentials, preventing SSRF to LAN/cloud metadata hosts.
 */
export function validateOllamaBaseUrl(rawUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new Error('invalid_ollama_url');
	}
	if (parsed.protocol !== 'http:') {
		throw new Error('ollama_must_use_http_loopback');
	}
	if (parsed.username || parsed.password) {
		throw new Error('ollama_credentials_disallowed');
	}
	const host = parsed.hostname.toLowerCase();
	if (!LOOPBACK_HOSTS.has(host)) {
		throw new Error(`ollama_non_loopback_host_rejected:${host}`);
	}
	return `${parsed.protocol}//${parsed.host}`;
}

function configPath(customPath?: string): string {
	return customPath ?? join(resolveStudioDataDir(), 'agent-backend.json');
}

export function loadAgentBackendConfig(customPath?: string): AgentBackendConfig {
	const path = configPath(customPath);
	const defaults: AgentBackendConfig = {
		provider: 'local-offline',
		model: PROVIDER_META['local-offline'].defaultModel,
		ollamaBaseUrl: DEFAULT_OLLAMA_URL,
		updatedAt: new Date().toISOString()
	};
	if (!existsSync(path)) return defaults;
	try {
		const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<AgentBackendConfig>;
		const provider: AgentProviderId = isAgentProviderId(raw.provider) ? raw.provider : 'local-offline';
		let ollamaBaseUrl = DEFAULT_OLLAMA_URL;
		if (typeof raw.ollamaBaseUrl === 'string') {
			try {
				ollamaBaseUrl = validateOllamaBaseUrl(raw.ollamaBaseUrl);
			} catch {
				ollamaBaseUrl = DEFAULT_OLLAMA_URL;
			}
		}
		return {
			provider,
			model:
				provider === 'nexartis-gateway'
					? (gatewayModel() ?? gatewayPlaceholder)
					: typeof raw.model === 'string' && raw.model.trim()
						? raw.model.trim()
						: PROVIDER_META[provider].defaultModel,
			ollamaBaseUrl,
			updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : defaults.updatedAt
		};
	} catch {
		return defaults;
	}
}

export function saveAgentBackendConfig(
	patch: Partial<{ provider: AgentProviderId; model: string; ollamaBaseUrl: string }>,
	customPath?: string
): AgentBackendConfig {
	const current = loadAgentBackendConfig(customPath);
	const provider: AgentProviderId = isAgentProviderId(patch.provider) ? patch.provider : current.provider;
	const ollamaBaseUrl = patch.ollamaBaseUrl
		? validateOllamaBaseUrl(patch.ollamaBaseUrl)
		: current.ollamaBaseUrl;
	const next: AgentBackendConfig = {
		provider,
		model:
			provider === 'nexartis-gateway'
				? (gatewayModel() ?? gatewayPlaceholder)
				: patch.model?.trim() ||
					(patch.provider && patch.provider !== current.provider
						? PROVIDER_META[provider].defaultModel
						: current.model),
		ollamaBaseUrl,
		updatedAt: new Date().toISOString()
	};
	const path = configPath(customPath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
	try {
		chmodSync(path, 0o600);
	} catch {
		// ignore
	}
	return next;
}

export function saveProviderApiKey(
	provider: AgentProviderId,
	apiKey: string,
	options?: { fallbackPath?: string; disableOsKeyring?: boolean }
) {
	if (!PROVIDER_META[provider].requiresKey) {
		return { ok: true, store: 'none' as KeyringStoreKind };
	}
	return setKeyringSecret(KEYRING_SERVICE, provider, apiKey, {
		label: `Open Creator Studio (${PROVIDER_META[provider].label})`,
		fallbackPath: options?.fallbackPath,
		disableOsKeyring: options?.disableOsKeyring
	});
}

export function clearProviderApiKey(
	provider: AgentProviderId,
	options?: { fallbackPath?: string; disableOsKeyring?: boolean }
) {
	return deleteKeyringSecret(KEYRING_SERVICE, provider, options);
}

export function resolveProviderApiKey(
	provider: AgentProviderId,
	options?: { fallbackPath?: string; disableOsKeyring?: boolean }
): { secret: string | null; store: KeyringStoreKind } {
	const meta = PROVIDER_META[provider];
	if (!meta.requiresKey) return { secret: null, store: 'none' };
	if (meta.envVar) {
		return resolveSecretWithEnv(meta.envVar, KEYRING_SERVICE, provider, options);
	}
	return getKeyringSecret(KEYRING_SERVICE, provider, options);
}

export function getAgentBackendStatus(options?: {
	configPath?: string;
	fallbackPath?: string;
	disableOsKeyring?: boolean;
}): AgentBackendPublicStatus {
	const cfg = loadAgentBackendConfig(options?.configPath);
	const providers = (Object.keys(PROVIDER_META) as AgentProviderId[]).map((id) => {
		const meta = PROVIDER_META[id];
		if (id === 'nexartis-gateway') {
			const model = gatewayModel();
			return {
				id,
				label: meta.label,
				requiresKey: false,
				configured: !!model,
				store: (model ? 'env' : 'none') as KeyringStoreKind,
				defaultModel: model ?? gatewayPlaceholder,
				presets: model ? [model] : []
			};
		}
		const resolved = meta.requiresKey
			? resolveProviderApiKey(id, {
					fallbackPath: options?.fallbackPath,
					disableOsKeyring: options?.disableOsKeyring
				})
			: { secret: null, store: 'none' as KeyringStoreKind };
		return {
			id,
			label: meta.label,
			requiresKey: meta.requiresKey,
			configured: meta.requiresKey ? Boolean(resolved.secret) : true,
			store: resolved.store,
			defaultModel: meta.defaultModel,
			presets: [...meta.presets]
		};
	});
	return {
		provider: cfg.provider,
		model: cfg.model,
		ollamaBaseUrl: cfg.ollamaBaseUrl,
		providers,
		updatedAt: cfg.updatedAt
	};
}

/**
 * Redacts API keys, bearer tokens, GitHub tokens, and PEM private keys before logging or broadcasting.
 */
export function scrubSecrets(text: string, extraSecrets: string[] = []): string {
	let out = text
		.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
		.replace(/\b(sk-(?:ant-|or-v1-|proj-|live-|test-)?[A-Za-z0-9_-]{14,})\b/g, '[REDACTED_API_KEY]')
		.replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_GEMINI_KEY]')
		.replace(/\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_GH_TOKEN]')
		.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_BEARER]');

	for (const raw of extraSecrets) {
		const token = raw?.trim();
		if (token && token.length >= 8) {
			out = out.split(token).join('[REDACTED_SECRET]');
		}
	}
	return out;
}

export interface ScopedToolDescriptor {
	name: string;
	description: string;
	category:
		| 'navigation'
		| 'project'
		| 'timeline'
		| 'render'
		| 'media'
		| 'splits'
		| 'publish'
		| 'cubicubes'
		| 'plugin'
		| 'self-dev'
		| 'connectors';
	mutates: boolean;
}

/**
 * Per-turn dynamic tool scoping:
 * - Never exposes mutating tools in `observe` mode.
 * - Includes `self-dev` tools only when prompt explicitly references code/dev/worktree/patch/verify/commit.
 * - Includes `connectors` tools only when prompt mentions mcp/connect/install/claude/codex/cursor/vscode.
 * - Keeps active tool surface lean to reduce latency and prompt-injection blast radius.
 */
export function selectScopedToolsForTurn<T extends ScopedToolDescriptor>(
	prompt: string,
	allTools: readonly T[],
	options?: { mode?: AutonomyMode; station?: string }
): T[] {
	const mode = options?.mode ?? 'codrive';
	const lower = prompt.toLowerCase();

	const wantsSelfDev =
		/\b(code|patch|diff|worktree|branch|commit|verify|audit|self[- ]?dev|refactor|svelte|typescript|bug|fix)\b/i.test(
			lower
		);
	const wantsConnectors = /\b(mcp|connect|connector|claude|codex|cursor|windsurf|vscode|gemini)\b/i.test(lower);
	const wantsRender = /\b(render|master|export|lufs|loudnorm|qc|ffmpeg|shader|timeline|clip|mix)\b/i.test(lower);
	const wantsCubiCubes =
		/\b(cubicube|cubicubes|cubi|stack|full[- ]?stack|fleet|hydrate|deploy|archetype|showrunner|broadcaster|template|evolve?ables?|storefront|buyer fork|failed fork|retry (?:my |the )?fork|fork starter|platform subdomain|fork destination)\b/i.test(
			lower
		);

	return allTools.filter((tool) => {
		// Local chat cannot redeem an external agent's pairing.
		if (requiresAgentSession(tool.name)) return false;
		if (mode === 'observe' && tool.mutates) return false;
		// The legacy clip update has no revision guard. Editor chat uses the reviewed batch action.
		if (options?.station === 'editor' && tool.name === 'studio_update_timeline_clip') return false;
		if (tool.category === 'self-dev' && !wantsSelfDev) return false;
		if (tool.category === 'connectors' && !wantsConnectors) return false;
		if (
			tool.category === 'render' &&
			!wantsRender &&
			options?.station !== 'editor' &&
			options?.station !== 'audio'
		) {
			return false;
		}
		if (
			tool.category === 'cubicubes' &&
			!wantsCubiCubes &&
			options?.station !== 'cubicubes' &&
			options?.station !== 'publish'
		) {
			return false;
		}
		return true;
	});
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? new Error('aborted'));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error('aborted'));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function combineAbortSignals(callerSignal?: AbortSignal, timeoutMs = 30_000): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	if (!callerSignal) return timeoutSignal;
	if (typeof AbortSignal.any === 'function') {
		return AbortSignal.any([callerSignal, timeoutSignal]);
	}
	return callerSignal;
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

export async function fetchLlmWithRetry(
	fetchFn: typeof fetch,
	url: string,
	init: RequestInit,
	options?: {
		signal?: AbortSignal;
		timeoutMs?: number;
		maxAttempts?: number;
		baseBackoffMs?: number;
		onRetry?: (attempt: number, reason: string) => void;
	}
): Promise<Response> {
	const maxAttempts = Math.max(1, Math.min(4, options?.maxAttempts ?? 3));
	const timeoutMs = options?.timeoutMs ?? 30_000;
	const baseBackoffMs = options?.baseBackoffMs ?? 450;

	let lastErr: unknown = null;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		if (options?.signal?.aborted) {
			throw options.signal.reason ?? new Error('turn_aborted');
		}
		try {
			const res = await fetchFn(url, {
				...init,
				redirect: 'error',
				signal: combineAbortSignals(options?.signal, timeoutMs)
			});

			if (!RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === maxAttempts) {
				return res;
			}

			const retryAfterHeader = res.headers?.get?.('retry-after');
			const retryAfterSec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : Number.NaN;
			const delayMs = Number.isFinite(retryAfterSec)
				? Math.min(4_000, Math.max(100, Math.round(retryAfterSec * 1_000)))
				: Math.min(4_000, baseBackoffMs * 2 ** (attempt - 1));

			options?.onRetry?.(attempt, `http_${res.status}`);
			await sleepWithAbort(delayMs, options?.signal);
		} catch (err) {
			lastErr = err;
			if (options?.signal?.aborted || attempt === maxAttempts) {
				throw err;
			}
			const delayMs = Math.min(4_000, baseBackoffMs * 2 ** (attempt - 1));
			options?.onRetry?.(attempt, err instanceof Error ? err.message : 'network_error');
			await sleepWithAbort(delayMs, options?.signal);
		}
	}
	throw lastErr ?? new Error('llm_retry_exhausted');
}

export interface AgentToolSpec {
	name: string;
	description: string;
	jsonSchema: Record<string, unknown>;
}

export interface AgentToolExecutionResult {
	ok: boolean;
	actionName: string;
	data?: unknown;
	error?: string;
	blockedBy?: string;
	approvalPrompt?: ApprovalPrompt;
	receiptId?: string;
	summary?: string;
}

export interface AgentTurnToolTrace {
	name: string;
	ok: boolean;
	summary: string;
	receiptId?: string;
	blockedBy?: string;
}

export interface AgenticTurnResult {
	ok: boolean;
	reply: string;
	provider: AgentProviderId;
	model: string;
	aborted?: boolean;
	toolTraces: AgentTurnToolTrace[];
	pendingApproval?: ApprovalPrompt;
	error?: string;
}

function summarizeToolOutcome(name: string, res: AgentToolExecutionResult): string {
	if (res.summary) return res.summary;
	if (res.blockedBy === 'approval_required') return `Awaiting operator approval for ${name}`;
	if (!res.ok) return res.error ?? `${name} failed`;
	return `${name} completed`;
}

function parseStrictJsonObjectArgs(raw: unknown): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
	if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
		return { ok: true, args: raw as Record<string, unknown> };
	}
	if (typeof raw !== 'string') {
		return { ok: false, error: 'malformed_tool_arguments: expected JSON object string' };
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: true, args: {} };
	}
	try {
		const parsed = JSON.parse(trimmed);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { ok: false, error: 'malformed_tool_arguments: JSON value must be an object' };
		}
		return { ok: true, args: parsed as Record<string, unknown> };
	} catch (err) {
		return {
			ok: false,
			error: `malformed_tool_arguments: ${err instanceof Error ? err.message : 'invalid JSON'}`
		};
	}
}

/**
 * Native multi-step tool-calling loop across:
 * - OpenAI-compatible APIs (OpenAI, OpenRouter, Fireworks, xAI, Groq, Mistral, DeepSeek, and Ollama `/v1/chat/completions`)
 * - Anthropic Messages API (`/v1/messages`) with ephemeral prompt caching on `staticPrefix`
 * - Google Gemini `:generateContent` with `sanitizeSchemaForGemini()` + `thoughtSignature` preservation
 */
export async function runAgenticCoDriveTurn(options: {
	prompt: string;
	editorRange?: { startSeconds: number; endSeconds: number };
	systemPrompt: BuiltCoDrivePrompt | string;
	history?: readonly NormalizedChatTurn[];
	tools: readonly AgentToolSpec[];
	refreshTools?: () => readonly AgentToolSpec[];
	executeTool: (name: string, args: Record<string, unknown>) => Promise<AgentToolExecutionResult>;
	config?: AgentBackendConfig;
	apiKeyOverride?: string;
	maxToolSteps?: number;
	signal?: AbortSignal;
	fetchImpl?: typeof fetch;
	baseBackoffMs?: number;
	onPhase?: (phase: 'thinking' | 'calling_tool' | 'synthesizing' | 'retrying', detail: string) => void;
}): Promise<AgenticTurnResult> {
	const cfg = options.config ?? loadAgentBackendConfig();
	const fetchFn = options.fetchImpl ?? fetch;
	const maxSteps = Math.max(1, Math.min(10, options.maxToolSteps ?? 5));
	const toolTraces: AgentTurnToolTrace[] = [];

	const builtPrompt: BuiltCoDrivePrompt =
		typeof options.systemPrompt === 'string'
			? { staticPrefix: options.systemPrompt, dynamicContext: '', full: options.systemPrompt }
			: options.systemPrompt;

	if (cfg.provider === 'nexartis-gateway') {
		// Text-only contract. Never forward tool schemas, project files, identity, prior turns or other providers' credentials.
		const span = options.editorRange;
		const message =
			(span ? 'Selected timeline range ' + span.startSeconds + 's to ' + span.endSeconds + 's.\n' : '') +
			scrubSecrets(options.prompt);
		const result = await gatewayRequest({ message, signal: options.signal, fetchImpl: fetchFn });
		const base = { provider: cfg.provider, model: gatewayModel() ?? gatewayPlaceholder, toolTraces };
		if (options.signal?.aborted) return { ...base, ok: false, aborted: true, reply: '' };
		return result.ok
			? { ...base, ok: true, reply: scrubSecrets(result.reply) }
			: { ...base, ok: false, reply: '', error: result.error };
	}

	if (cfg.provider === 'local-offline') {
		return {
			ok: true,
			provider: 'local-offline',
			model: cfg.model,
			toolTraces,
			reply: options.editorRange
				? 'Try “inspect timeline”, “sketch storyboard” or “show generators”. Attach an audio clip to propose “mute selected audio”. For free-form advice, open Connect Agent.'
				: 'Running in $0 Deterministic Local Router mode. Configure Ollama (loopback) or a BYOK provider in Connect Agent for multi-step natural-language Co-Drive turns.'
		};
	}

	if (cfg.provider === 'external-mcp') {
		return {
			ok: true,
			provider: 'external-mcp',
			model: cfg.model,
			toolTraces,
			reply:
				'External MCP mode is active. Connect Claude Desktop, Codex, Cursor, Antigravity, or Gemini CLI via Connect Agent to drive Open Creator Studio over MCP, or select a local/BYOK model for in-rail Co-Drive.'
		};
	}

	const meta = PROVIDER_META[cfg.provider];
	let apiKey = '';
	if (meta.requiresKey) {
		const resolved = options.apiKeyOverride
			? { secret: options.apiKeyOverride }
			: resolveProviderApiKey(cfg.provider);
		if (!resolved.secret) {
			return {
				ok: false,
				provider: cfg.provider,
				model: cfg.model,
				toolTraces,
				reply: '',
				error: `provider_key_missing:${cfg.provider}`
			};
		}
		apiKey = resolved.secret;
	}

	const extraSecrets = apiKey ? [apiKey] : [];
	const normalizedHistory = [...(options.history ?? [])];
	// Ensure current user prompt is the final user message
	const lastHist = normalizedHistory[normalizedHistory.length - 1];
	if (lastHist?.role !== 'user' || lastHist.content.trim() !== options.prompt.trim()) {
		normalizedHistory.push({ role: 'user', content: options.prompt });
	}

	let activeTools: readonly AgentToolSpec[] = [...options.tools].sort((a, b) =>
		a.name.localeCompare(b.name)
	);

	const maybeRefreshTools = () => {
		if (!options.refreshTools) return;
		activeTools = [...options.refreshTools()].sort((a, b) => a.name.localeCompare(b.name));
	};

	const retryOpts = {
		signal: options.signal,
		baseBackoffMs: options.baseBackoffMs,
		onRetry: (attempt: number, reason: string) => {
			options.onPhase?.('retrying', `Retrying ${cfg.provider} (attempt ${attempt + 1}: ${reason})`);
		}
	};

	try {
		// ─── 1. Anthropic Messages API (with ephemeral prompt cache on staticPrefix) ───
		if (cfg.provider === 'anthropic') {
			const systemBlocks: Array<Record<string, unknown>> = [
				{
					type: 'text',
					text: builtPrompt.staticPrefix,
					cache_control: { type: 'ephemeral' }
				}
			];
			if (builtPrompt.dynamicContext) {
				systemBlocks.push({ type: 'text', text: builtPrompt.dynamicContext });
			}

			const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = normalizedHistory.map(
				(m) => ({ role: m.role, content: m.content })
			);

			let lastText = '';
			let executedToolOnLastStep = false;

			for (let step = 0; step < maxSteps; step++) {
				if (options.signal?.aborted) {
					return { ok: false, provider: cfg.provider, model: cfg.model, reply: '', aborted: true, toolTraces };
				}
				options.onPhase?.('thinking', `Thinking (${cfg.model}, step ${step + 1}/${maxSteps})`);

				const anthropicTools = activeTools.map((t) => ({
					name: t.name,
					description: t.description,
					input_schema: t.jsonSchema
				}));

				const res = await fetchLlmWithRetry(
					fetchFn,
					'https://api.anthropic.com/v1/messages',
					{
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'x-api-key': apiKey,
							'anthropic-version': '2023-06-01'
						},
						body: JSON.stringify({
							model: cfg.model,
							max_tokens: 1536,
							system: systemBlocks,
							messages,
							...(anthropicTools.length > 0 ? { tools: anthropicTools } : {})
						})
					},
					retryOpts
				);

				if (!res.ok) {
					let detail = '';
					try {
						const errBody = (await res.json()) as { error?: { message?: string } };
						if (typeof errBody?.error?.message === 'string' && errBody.error.message.trim()) {
							detail = `: ${scrubSecrets(errBody.error.message.trim().slice(0, 180))}`;
						}
					} catch {
						// ignore non-json error body
					}
					return {
						ok: false,
						provider: 'anthropic',
						model: cfg.model,
						toolTraces,
						reply: '',
						error: `anthropic_http_${res.status}${detail}`
					};
				}

				const data = (await res.json()) as {
					content?: Array<{
						type: string;
						text?: string;
						id?: string;
						name?: string;
						input?: Record<string, unknown>;
					}>;
				};
				const blocks = data.content ?? [];
				const textParts = blocks
					.filter((b) => b.type === 'text' && typeof b.text === 'string')
					.map((b) => b.text!)
					.join('\n')
					.trim();
				if (textParts) lastText = textParts;

				const toolUses = blocks.filter((b) => b.type === 'tool_use' && b.name && b.id);
				if (toolUses.length === 0) {
					executedToolOnLastStep = false;
					break;
				}

				messages.push({ role: 'assistant', content: blocks });
				const toolResultBlocks: Array<Record<string, unknown>> = [];
				let pendingApproval: ApprovalPrompt | undefined;

				for (const use of toolUses) {
					if (options.signal?.aborted) {
						return { ok: false, provider: cfg.provider, model: cfg.model, reply: '', aborted: true, toolTraces };
					}
					const toolName = use.name!;
					const parsedArgs = parseStrictJsonObjectArgs(use.input ?? {});
					if (!parsedArgs.ok) {
						toolTraces.push({ name: toolName, ok: false, summary: parsedArgs.error });
						toolResultBlocks.push({
							type: 'tool_result',
							tool_use_id: use.id!,
							is_error: true,
							content: compactToolResultForLlm({ ok: false, error: parsedArgs.error })
						});
						continue;
					}

					options.onPhase?.('calling_tool', `Running ${toolName}`);
					const execRes = await options.executeTool(toolName, parsedArgs.args);
					const summary = summarizeToolOutcome(toolName, execRes);
					toolTraces.push({
						name: toolName,
						ok: execRes.ok,
						summary,
						receiptId: execRes.receiptId,
						blockedBy: execRes.blockedBy
					});

					toolResultBlocks.push({
						type: 'tool_result',
						tool_use_id: use.id!,
						is_error: !execRes.ok,
						content: compactToolResultForLlm(execRes)
					});

					if (execRes.blockedBy === 'approval_required' && execRes.approvalPrompt) {
						pendingApproval = execRes.approvalPrompt;
						break;
					}
				}

				messages.push({ role: 'user', content: toolResultBlocks });
				executedToolOnLastStep = true;
				maybeRefreshTools();

				if (pendingApproval) {
					return {
						ok: true,
						provider: 'anthropic',
						model: cfg.model,
						toolTraces,
						pendingApproval,
						reply: scrubSecrets(
							lastText ||
								`Paused for operator confirmation on \`${pendingApproval.actionName}\` (${pendingApproval.riskLevel} risk). Review and approve or reject the card in Co-Drive.`,
							extraSecrets
						)
					};
				}
			}

			// Final synthesis pass if last step ended on tool calls
			if (executedToolOnLastStep && !options.signal?.aborted) {
				options.onPhase?.('synthesizing', 'Synthesizing final summary');
				const synthRes = await fetchLlmWithRetry(
					fetchFn,
					'https://api.anthropic.com/v1/messages',
					{
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'x-api-key': apiKey,
							'anthropic-version': '2023-06-01'
						},
						body: JSON.stringify({
							model: cfg.model,
							max_tokens: 1024,
							system: systemBlocks,
							messages
						})
					},
					retryOpts
				);
				if (synthRes.ok) {
					const synthData = (await synthRes.json()) as {
						content?: Array<{ type: string; text?: string }>;
					};
					const synthText = (synthData.content ?? [])
						.filter((b) => b.type === 'text')
						.map((b) => b.text ?? '')
						.join('\n')
						.trim();
					if (synthText) lastText = synthText;
				}
			}

			return {
				ok: true,
				provider: 'anthropic',
				model: cfg.model,
				toolTraces,
				reply: scrubSecrets(
					lastText ||
						(toolTraces.length > 0
							? `Completed ${toolTraces.length} tool step(s): ${toolTraces.map((t) => t.name).join(', ')}.`
							: 'No response returned from Anthropic.'),
					extraSecrets
				)
			};
		}

		// ─── 2. Google Gemini API (with sanitizeSchemaForGemini + thoughtSignature) ───
		if (cfg.provider === 'gemini') {
			const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
			const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> =
				normalizedHistory.map((m) => ({
					role: m.role === 'assistant' ? 'model' : 'user',
					parts: [{ text: m.content }]
				}));

			let lastText = '';
			let executedToolOnLastStep = false;

			for (let step = 0; step < maxSteps; step++) {
				if (options.signal?.aborted) {
					return { ok: false, provider: 'gemini', model: cfg.model, reply: '', aborted: true, toolTraces };
				}
				options.onPhase?.('thinking', `Thinking (${cfg.model}, step ${step + 1}/${maxSteps})`);

				const functionDeclarations = activeTools.map((t) => ({
					name: t.name,
					description: t.description,
					parameters: sanitizeSchemaForGemini(t.jsonSchema)
				}));

				const res = await fetchLlmWithRetry(
					fetchFn,
					endpoint,
					{
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'x-goog-api-key': apiKey
						},
						body: JSON.stringify({
							systemInstruction: { parts: [{ text: builtPrompt.full }] },
							contents,
							...(functionDeclarations.length > 0
								? { tools: [{ functionDeclarations }] }
								: {})
						})
					},
					retryOpts
				);

				if (!res.ok) {
					return {
						ok: false,
						provider: 'gemini',
						model: cfg.model,
						toolTraces,
						reply: '',
						error: `gemini_http_${res.status}`
					};
				}

				const data = (await res.json()) as {
					candidates?: Array<{
						content?: {
							parts?: Array<{
								text?: string;
								thought?: boolean;
								thoughtSignature?: string;
								functionCall?: { name: string; args?: Record<string, unknown> };
							}>;
						};
					}>;
				};

				const parts = data.candidates?.[0]?.content?.parts ?? [];
				const visibleText = parts
					.filter((p) => typeof p.text === 'string' && !p.thought)
					.map((p) => p.text!)
					.join('\n')
					.trim();
				if (visibleText) lastText = visibleText;

				const fnCalls = parts.filter((p) => p.functionCall && typeof p.functionCall.name === 'string');
				if (fnCalls.length === 0) {
					executedToolOnLastStep = false;
					break;
				}

				// Preserve full model parts including `thoughtSignature` for Gemini 2.5 thinking models
				contents.push({
					role: 'model',
					parts: parts.map((p) => ({ ...p }))
				});

				const responseParts: Array<Record<string, unknown>> = [];
				let pendingApproval: ApprovalPrompt | undefined;

				for (const callPart of fnCalls) {
					if (options.signal?.aborted) {
						return { ok: false, provider: 'gemini', model: cfg.model, reply: '', aborted: true, toolTraces };
					}
					const call = callPart.functionCall!;
					const parsedArgs = parseStrictJsonObjectArgs(call.args ?? {});
					if (!parsedArgs.ok) {
						toolTraces.push({ name: call.name, ok: false, summary: parsedArgs.error });
						responseParts.push({
							functionResponse: {
								name: call.name,
								response: { ok: false, error: parsedArgs.error }
							}
						});
						continue;
					}

					options.onPhase?.('calling_tool', `Running ${call.name}`);
					const execRes = await options.executeTool(call.name, parsedArgs.args);
					const summary = summarizeToolOutcome(call.name, execRes);
					toolTraces.push({
						name: call.name,
						ok: execRes.ok,
						summary,
						receiptId: execRes.receiptId,
						blockedBy: execRes.blockedBy
					});

					const compacted = JSON.parse(compactToolResultForLlm(execRes)) as Record<string, unknown>;
					responseParts.push({
						functionResponse: {
							name: call.name,
							response: compacted
						}
					});

					if (execRes.blockedBy === 'approval_required' && execRes.approvalPrompt) {
						pendingApproval = execRes.approvalPrompt;
						break;
					}
				}

				contents.push({ role: 'user', parts: responseParts });
				executedToolOnLastStep = true;
				maybeRefreshTools();

				if (pendingApproval) {
					return {
						ok: true,
						provider: 'gemini',
						model: cfg.model,
						toolTraces,
						pendingApproval,
						reply: scrubSecrets(
							lastText ||
								`Paused for operator confirmation on \`${pendingApproval.actionName}\` (${pendingApproval.riskLevel} risk). Review the approval card in Co-Drive.`,
							extraSecrets
						)
					};
				}
			}

			if (executedToolOnLastStep && !options.signal?.aborted) {
				options.onPhase?.('synthesizing', 'Synthesizing final summary');
				const synthRes = await fetchLlmWithRetry(
					fetchFn,
					endpoint,
					{
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'x-goog-api-key': apiKey
						},
						body: JSON.stringify({
							systemInstruction: { parts: [{ text: builtPrompt.full }] },
							contents
						})
					},
					retryOpts
				);
				if (synthRes.ok) {
					const synthData = (await synthRes.json()) as {
						candidates?: Array<{
							content?: { parts?: Array<{ text?: string; thought?: boolean }> };
						}>;
					};
					const synthText = (synthData.candidates?.[0]?.content?.parts ?? [])
						.filter((p) => typeof p.text === 'string' && !p.thought)
						.map((p) => p.text!)
						.join('\n')
						.trim();
					if (synthText) lastText = synthText;
				}
			}

			return {
				ok: true,
				provider: 'gemini',
				model: cfg.model,
				toolTraces,
				reply: scrubSecrets(
					lastText ||
						(toolTraces.length > 0
							? `Completed ${toolTraces.length} tool step(s): ${toolTraces.map((t) => t.name).join(', ')}.`
							: 'No response returned from Gemini.'),
					extraSecrets
				)
			};
		}

		// ─── 3. OpenAI-Compatible API (OpenAI, OpenRouter, Fireworks, xAI, Groq, Mistral, DeepSeek, Ollama /v1) ───
		const endpoint =
			cfg.provider === 'ollama'
				? `${validateOllamaBaseUrl(cfg.ollamaBaseUrl)}/v1/chat/completions`
				: meta.openaiCompatUrl!;

		const headers: Record<string, string> = {
			'content-type': 'application/json'
		};
		if (apiKey) {
			headers.authorization = `Bearer ${apiKey}`;
		}
		if (cfg.provider === 'openrouter') {
			headers['HTTP-Referer'] = 'https://open-creator-studio.local';
			headers['X-Title'] = 'Open Creator Studio Co-Drive';
		}

		const messages: Array<Record<string, unknown>> = [
			{ role: 'system', content: builtPrompt.full },
			...normalizedHistory.map((m) => ({ role: m.role, content: m.content }))
		];

		let lastText = '';
		let executedToolOnLastStep = false;

		for (let step = 0; step < maxSteps; step++) {
			if (options.signal?.aborted) {
				return { ok: false, provider: cfg.provider, model: cfg.model, reply: '', aborted: true, toolTraces };
			}
			options.onPhase?.('thinking', `Thinking (${cfg.model}, step ${step + 1}/${maxSteps})`);

			const openaiTools = activeTools.map((t) => ({
				type: 'function',
				function: {
					name: t.name,
					description: t.description,
					parameters: t.jsonSchema
				}
			}));

			const res = await fetchLlmWithRetry(
				fetchFn,
				endpoint,
				{
					method: 'POST',
					headers,
					body: JSON.stringify({
						model: cfg.model,
						messages,
						...(openaiTools.length > 0 ? { tools: openaiTools, tool_choice: 'auto' } : {})
					})
				},
				retryOpts
			);

			if (!res.ok) {
				return {
					ok: false,
					provider: cfg.provider,
					model: cfg.model,
					toolTraces,
					reply: '',
					error: `${cfg.provider}_http_${res.status}`
				};
			}

			const data = (await res.json()) as {
				choices?: Array<{
					message?: {
						role?: string;
						content?: string | null;
						tool_calls?: Array<{
							id: string;
							type: 'function';
							function: { name: string; arguments: string | Record<string, unknown> };
						}>;
					};
				}>;
			};

			const msg = data.choices?.[0]?.message;
			const contentText = typeof msg?.content === 'string' ? msg.content.trim() : '';
			if (contentText) lastText = contentText;

			const toolCalls = msg?.tool_calls ?? [];
			if (toolCalls.length === 0) {
				executedToolOnLastStep = false;
				break;
			}

			messages.push({
				role: 'assistant',
				content: msg?.content ?? null,
				tool_calls: toolCalls
			});

			let pendingApproval: ApprovalPrompt | undefined;

			for (const tc of toolCalls) {
				if (options.signal?.aborted) {
					return { ok: false, provider: cfg.provider, model: cfg.model, reply: '', aborted: true, toolTraces };
				}
				const toolName = tc.function.name;
				const parsedArgs = parseStrictJsonObjectArgs(tc.function.arguments);
				if (!parsedArgs.ok) {
					toolTraces.push({ name: toolName, ok: false, summary: parsedArgs.error });
					messages.push({
						role: 'tool',
						tool_call_id: tc.id,
						name: toolName,
						content: compactToolResultForLlm({ ok: false, error: parsedArgs.error })
					});
					continue;
				}

				options.onPhase?.('calling_tool', `Running ${toolName}`);
				const execRes = await options.executeTool(toolName, parsedArgs.args);
				const summary = summarizeToolOutcome(toolName, execRes);
				toolTraces.push({
					name: toolName,
					ok: execRes.ok,
					summary,
					receiptId: execRes.receiptId,
					blockedBy: execRes.blockedBy
				});

				messages.push({
					role: 'tool',
					tool_call_id: tc.id,
					name: toolName,
					content: compactToolResultForLlm(execRes)
				});

				if (execRes.blockedBy === 'approval_required' && execRes.approvalPrompt) {
					pendingApproval = execRes.approvalPrompt;
					break;
				}
			}

			executedToolOnLastStep = true;
			maybeRefreshTools();

			if (pendingApproval) {
				return {
					ok: true,
					provider: cfg.provider,
					model: cfg.model,
					toolTraces,
					pendingApproval,
					reply: scrubSecrets(
						lastText ||
							`Paused for operator confirmation on \`${pendingApproval.actionName}\` (${pendingApproval.riskLevel} risk). Review and approve or reject the card in Co-Drive.`,
						extraSecrets
					)
				};
			}
		}

		// Final synthesis pass with `tool_choice: 'none'` when the last step ran tool calls
		if (executedToolOnLastStep && !options.signal?.aborted) {
			options.onPhase?.('synthesizing', 'Synthesizing final summary');
			const synthRes = await fetchLlmWithRetry(
				fetchFn,
				endpoint,
				{
					method: 'POST',
					headers,
					body: JSON.stringify({
						model: cfg.model,
						messages,
						tool_choice: 'none'
					})
				},
				retryOpts
			);
			if (synthRes.ok) {
				const synthData = (await synthRes.json()) as {
					choices?: Array<{ message?: { content?: string | null } }>;
				};
				const synthText = synthData.choices?.[0]?.message?.content?.trim() ?? '';
				if (synthText) lastText = synthText;
			}
		}

		return {
			ok: true,
			provider: cfg.provider,
			model: cfg.model,
			toolTraces,
			reply: scrubSecrets(
				lastText ||
					(toolTraces.length > 0
						? `Completed ${toolTraces.length} tool step(s): ${toolTraces.map((t) => t.name).join(', ')}.`
						: `No response returned from ${cfg.provider}.`),
				extraSecrets
			)
		};
	} catch (err) {
		if (options.signal?.aborted) {
			return {
				ok: false,
				provider: cfg.provider,
				model: cfg.model,
				toolTraces,
				aborted: true,
				reply: '',
				error: 'turn_aborted'
			};
		}
		return {
			ok: false,
			provider: cfg.provider,
			model: cfg.model,
			toolTraces,
			reply: '',
			error: scrubSecrets(err instanceof Error ? err.message : 'provider_call_failed', extraSecrets)
		};
	}
}

/**
 * Single-turn provider call helper (backwards-compatible wrapper over `runAgenticCoDriveTurn`
 * with no tools).
 */
export async function callConfiguredProvider(options: {
	prompt: string;
	systemPrompt: string;
	config?: AgentBackendConfig;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
}): Promise<{ ok: boolean; reply: string; provider: AgentProviderId; model: string; error?: string }> {
	const result = await runAgenticCoDriveTurn({
		prompt: options.prompt,
		systemPrompt: options.systemPrompt,
		tools: [],
		executeTool: async (name) => ({ ok: false, actionName: name, error: 'tools_disabled' }),
		config: options.config,
		fetchImpl: options.fetchImpl,
		signal: options.signal,
		maxToolSteps: 1
	});
	return {
		ok: result.ok,
		reply: result.reply,
		provider: result.provider,
		model: result.model,
		...(result.error ? { error: result.error } : {})
	};
}

export interface OllamaModelInfo {
	name: string;
	size: number;
	modifiedAt: string | null;
}

/**
 * Probes local loopback Ollama `/api/tags` to discover installed models safely (`redirect: 'error'`).
 */
export async function probeOllamaModels(
	rawBaseUrl?: string,
	fetchImpl?: typeof fetch
): Promise<{
	ok: boolean;
	baseUrl: string;
	models: OllamaModelInfo[];
	latencyMs: number;
	error?: string;
}> {
	const t0 = performance.now();
	const cfg = loadAgentBackendConfig();
	let baseUrl: string;
	try {
		baseUrl = validateOllamaBaseUrl(rawBaseUrl || cfg.ollamaBaseUrl);
	} catch (err) {
		return {
			ok: false,
			baseUrl: rawBaseUrl || cfg.ollamaBaseUrl,
			models: [],
			latencyMs: Math.round(performance.now() - t0),
			error: err instanceof Error ? err.message : 'invalid_ollama_url'
		};
	}

	const fetchFn = fetchImpl ?? fetch;
	try {
		const res = await fetchFn(`${baseUrl}/api/tags`, {
			method: 'GET',
			redirect: 'error',
			signal: AbortSignal.timeout(5_000)
		});
		const latencyMs = Math.round(performance.now() - t0);
		if (!res.ok) {
			return { ok: false, baseUrl, models: [], latencyMs, error: `ollama_http_${res.status}` };
		}
		const data = (await res.json()) as {
			models?: Array<{ name?: string; size?: number; modified_at?: string }>;
		};
		const models: OllamaModelInfo[] = (data.models ?? [])
			.filter((m) => typeof m.name === 'string' && m.name.trim().length > 0)
			.map((m) => ({
				name: m.name!.trim(),
				size: typeof m.size === 'number' ? m.size : 0,
				modifiedAt: typeof m.modified_at === 'string' ? m.modified_at : null
			}));
		return { ok: true, baseUrl, models, latencyMs };
	} catch (err) {
		return {
			ok: false,
			baseUrl,
			models: [],
			latencyMs: Math.round(performance.now() - t0),
			error: scrubSecrets(err instanceof Error ? err.message : 'ollama_unreachable')
		};
	}
}

/**
 * Live connection & latency test for the active or requested agent backend provider.
 */
export async function testAgentBackendConnection(options?: {
	config?: AgentBackendConfig;
	fetchImpl?: typeof fetch;
}): Promise<{
	ok: boolean;
	provider: AgentProviderId;
	model: string;
	latencyMs: number;
	reply?: string;
	modelsDetected?: number;
	error?: string;
}> {
	const t0 = performance.now();
	const cfg = options?.config ?? loadAgentBackendConfig();

	if (cfg.provider === 'nexartis-gateway') {
		const result = await gatewayRequest({ fetchImpl: options?.fetchImpl });
		return {
			...result,
			provider: cfg.provider,
			model: gatewayModel() ?? gatewayPlaceholder,
			latencyMs: Math.round(performance.now() - t0)
		};
	}

	if (cfg.provider === 'local-offline') {
		return {
			ok: true,
			provider: 'local-offline',
			model: cfg.model,
			latencyMs: Math.round(performance.now() - t0),
			reply: 'Deterministic Local Router ready ($0, zero external network calls).'
		};
	}

	if (cfg.provider === 'external-mcp') {
		return {
			ok: true,
			provider: 'external-mcp',
			model: cfg.model,
			latencyMs: Math.round(performance.now() - t0),
			reply: 'External MCP mode ready. Connect any MCP client via /api/mcp or stdio.'
		};
	}

	if (cfg.provider === 'ollama') {
		const probe = await probeOllamaModels(cfg.ollamaBaseUrl, options?.fetchImpl);
		return {
			ok: probe.ok,
			provider: 'ollama',
			model: cfg.model,
			latencyMs: probe.latencyMs,
			modelsDetected: probe.models.length,
			...(probe.ok
				? {
						reply:
							probe.models.length > 0
								? `Connected to Ollama (${probe.models.length} local model(s) detected).`
								: 'Connected to Ollama (no models pulled yet).'
					}
				: { error: probe.error })
		};
	}

	const ping = await runAgenticCoDriveTurn({
		prompt: 'Reply with exactly: OK',
		systemPrompt: 'Health check probe. Respond concisely with OK.',
		tools: [],
		executeTool: async (name) => ({ ok: false, actionName: name, error: 'tools_disabled' }),
		config: cfg,
		fetchImpl: options?.fetchImpl,
		maxToolSteps: 1,
		baseBackoffMs: 200
	});

	return {
		ok: ping.ok,
		provider: cfg.provider,
		model: cfg.model,
		latencyMs: Math.round(performance.now() - t0),
		...(ping.ok ? { reply: ping.reply } : { error: ping.error })
	};
}

export interface DiscoveredProviderModel {
	id: string;
	label: string;
}

export interface ProviderModelDiscoveryResult {
	ok: boolean;
	provider: AgentProviderId;
	providerLabel: string;
	autoDetected: boolean;
	models: DiscoveredProviderModel[];
	latencyMs: number;
	error?: string;
}

/**
 * Unambiguously identifies a cloud LLM provider from distinct API key prefixes.
 * Returns null when the key format is shared across providers (e.g. generic `sk-`) or unprefixed.
 */
export function detectProviderFromApiKey(rawKey: string): AgentProviderId | null {
	const key = rawKey.trim();
	if (!key) return null;
	if (key.startsWith('sk-ant-')) return 'anthropic';
	if (key.startsWith('AIza')) return 'gemini';
	if (key.startsWith('sk-or-')) return 'openrouter';
	if (key.startsWith('xai-')) return 'xai';
	if (key.startsWith('gsk_')) return 'groq';
	if (key.startsWith('fw_')) return 'fireworks';
	if (key.startsWith('sk-proj-')) return 'openai';
	return null;
}

function candidateProvidersForKey(
	rawKey: string,
	explicitProvider?: AgentProviderId
): { candidates: AgentProviderId[]; autoDetected: boolean } {
	const detected = detectProviderFromApiKey(rawKey);
	if (explicitProvider && PROVIDER_META[explicitProvider].requiresKey) {
		if (detected && detected !== explicitProvider) {
			return { candidates: [detected], autoDetected: true };
		}
		return { candidates: [explicitProvider], autoDetected: false };
	}
	if (detected) {
		return { candidates: [detected], autoDetected: true };
	}
	// Never spray an ambiguous or unprefixed key across unrelated third-party endpoints.
	return { candidates: [], autoDetected: false };
}

function modelsEndpointForProvider(provider: AgentProviderId): string | null {
	if (provider === 'gemini') {
		return 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200';
	}
	if (provider === 'anthropic') {
		return 'https://api.anthropic.com/v1/models?limit=100';
	}
	const compat = PROVIDER_META[provider].openaiCompatUrl;
	if (!compat) return null;
	return compat.replace(/\/chat\/completions$/u, '/models');
}

const NON_CHAT_MODEL_RE =
	/(?:^|\/)(?:text-embedding|embedding|whisper|tts-|dall-e|omni-moderation|moderation|babbage|davinci|aqa|imagen|veo|lyria)/iu;

async function fetchModelsForSingleProvider(
	provider: AgentProviderId,
	apiKey: string,
	fetchImpl: typeof fetch
): Promise<{ ok: true; models: DiscoveredProviderModel[] } | { ok: false; status: number; error: string }> {
	const url = modelsEndpointForProvider(provider);
	if (!url) {
		return { ok: false, status: 400, error: `model_discovery_unsupported:${provider}` };
	}

	const headers: Record<string, string> = { accept: 'application/json' };
	if (provider === 'gemini') {
		headers['x-goog-api-key'] = apiKey;
	} else if (provider === 'anthropic') {
		headers['x-api-key'] = apiKey;
		headers['anthropic-version'] = '2023-06-01';
	} else {
		headers.authorization = `Bearer ${apiKey}`;
	}

	const res = await fetchImpl(url, {
		method: 'GET',
		headers,
		signal: AbortSignal.timeout(10_000)
	});
	if (!res.ok) {
		const errText = await res.text().catch(() => '');
		return {
			ok: false,
			status: res.status,
			error: scrubSecrets(errText.slice(0, 180) || `${provider}_http_${res.status}`)
		};
	}

	const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	const models: DiscoveredProviderModel[] = [];

	if (provider === 'gemini') {
		const rawList = Array.isArray(payload.models) ? payload.models : [];
		for (const item of rawList) {
			if (!item || typeof item !== 'object') continue;
			const rec = item as {
				name?: string;
				displayName?: string;
				supportedGenerationMethods?: string[];
			};
			const methods = Array.isArray(rec.supportedGenerationMethods)
				? rec.supportedGenerationMethods
				: [];
			if (methods.length > 0 && !methods.includes('generateContent')) continue;
			const id = String(rec.name ?? '').replace(/^models\//u, '').trim();
			if (!id || NON_CHAT_MODEL_RE.test(id)) continue;
			const label = String(rec.displayName ?? id).trim() || id;
			models.push({ id, label });
		}
	} else {
		const rawList = Array.isArray(payload.data)
			? payload.data
			: Array.isArray(payload.models)
				? payload.models
				: [];
		for (const item of rawList) {
			if (!item || typeof item !== 'object') continue;
			const rec = item as { id?: string; display_name?: string; name?: string };
			const id = String(rec.id ?? rec.name ?? '').trim();
			if (!id || NON_CHAT_MODEL_RE.test(id)) continue;
			const label = String(rec.display_name ?? rec.name ?? id).trim() || id;
			models.push({ id, label });
		}
	}

	const deduped = new Map<string, DiscoveredProviderModel>();
	for (const m of models) {
		if (!deduped.has(m.id)) deduped.set(m.id, m);
	}
	const sorted = [...deduped.values()].sort((a, b) => b.id.localeCompare(a.id));
	return { ok: true, models: sorted };
}

/**
 * Auto-detects (or validates) a provider using a pasted or stored API key,
 * then fetches its live catalog of available models from `/models`.
 */
export async function discoverProviderModels(options: {
	provider?: AgentProviderId;
	apiKey?: string;
	ollamaBaseUrl?: string;
	fetchImpl?: typeof fetch;
}): Promise<ProviderModelDiscoveryResult> {
	const t0 = performance.now();
	const fetchImpl = options.fetchImpl ?? fetch;
	const pastedKey = options.apiKey?.trim() ?? '';

	if (options.provider === 'nexartis-gateway') {
		const model = gatewayModel();
		const result = pastedKey
			? { ok: false as const, error: 'The Nexartis gateway requires a server profile.' }
			: await gatewayRequest({ fetchImpl });
		return {
			provider: options.provider,
			providerLabel: PROVIDER_META[options.provider].label,
			ok: result.ok,
			autoDetected: false,
			models: model && result.ok ? [{ id: model, label: model }] : [],
			latencyMs: Math.round(performance.now() - t0),
			...(result.ok ? {} : { error: result.error })
		};
	}
	if (options.provider === 'ollama' && !pastedKey) {
		const probe = await probeOllamaModels(options.ollamaBaseUrl, fetchImpl);
		return {
			ok: probe.ok,
			provider: 'ollama',
			providerLabel: PROVIDER_META.ollama.label,
			autoDetected: false,
			models: probe.models.map((m) => ({ id: m.name, label: m.name })),
			latencyMs: probe.latencyMs,
			...(probe.ok ? {} : { error: probe.error })
		};
	}

	if (options.provider && !PROVIDER_META[options.provider].requiresKey && !pastedKey) {
		const meta = PROVIDER_META[options.provider];
		return {
			ok: true,
			provider: options.provider,
			providerLabel: meta.label,
			autoDetected: false,
			models: meta.presets.map((id) => ({ id, label: id })),
			latencyMs: Math.round(performance.now() - t0)
		};
	}

	// If no key was pasted, try the stored keyring secret for the selected provider.
	if (!pastedKey) {
		const targetProvider: AgentProviderId = options.provider ?? loadAgentBackendConfig().provider;
		const resolved = resolveProviderApiKey(targetProvider);
		if (!resolved.secret) {
			return {
				ok: false,
				provider: targetProvider,
				providerLabel: PROVIDER_META[targetProvider].label,
				autoDetected: false,
				models: [],
				latencyMs: Math.round(performance.now() - t0),
				error: 'Paste an API key first so Studio can verify the provider and fetch live models.'
			};
		}
		try {
			const res = await fetchModelsForSingleProvider(targetProvider, resolved.secret, fetchImpl);
			const latencyMs = Math.round(performance.now() - t0);
			if (res.ok) {
				return {
					ok: true,
					provider: targetProvider,
					providerLabel: PROVIDER_META[targetProvider].label,
					autoDetected: false,
					models: res.models,
					latencyMs
				};
			}
			return {
				ok: false,
				provider: targetProvider,
				providerLabel: PROVIDER_META[targetProvider].label,
				autoDetected: false,
				models: [],
				latencyMs,
				error: res.error
			};
		} catch (err) {
			return {
				ok: false,
				provider: targetProvider,
				providerLabel: PROVIDER_META[targetProvider].label,
				autoDetected: false,
				models: [],
				latencyMs: Math.round(performance.now() - t0),
				error: scrubSecrets(err instanceof Error ? err.message : 'model_discovery_failed')
			};
		}
	}

	const { candidates, autoDetected } = candidateProvidersForKey(pastedKey, options.provider);
	if (candidates.length === 0) {
		const fallbackProvider = options.provider ?? loadAgentBackendConfig().provider;
		return {
			ok: false,
			provider: fallbackProvider,
			providerLabel: PROVIDER_META[fallbackProvider].label,
			autoDetected: false,
			models: [],
			latencyMs: Math.round(performance.now() - t0),
			error: 'Select your provider to verify this key (prefix is shared across providers).'
		};
	}
	let lastError = 'Unable to verify API key with any supported provider.';
	let lastProvider: AgentProviderId = candidates[0];

	for (const candidate of candidates) {
		lastProvider = candidate;
		try {
			const res = await fetchModelsForSingleProvider(candidate, pastedKey, fetchImpl);
			if (res.ok) {
				return {
					ok: true,
					provider: candidate,
					providerLabel: PROVIDER_META[candidate].label,
					autoDetected,
					models: res.models,
					latencyMs: Math.round(performance.now() - t0)
				};
			}
			lastError = res.error;
		} catch (err) {
			lastError = scrubSecrets(err instanceof Error ? err.message : 'model_discovery_failed');
		}
	}

	return {
		ok: false,
		provider: lastProvider,
		providerLabel: PROVIDER_META[lastProvider].label,
		autoDetected,
		models: [],
		latencyMs: Math.round(performance.now() - t0),
		error: lastError
	};
}

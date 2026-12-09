// SPDX-License-Identifier: MIT
// BYOK Agent Backend: OpenRouter, Anthropic, OpenAI, Gemini, and loopback-only Ollama.
// Enforces keyring secret storage, secret scrubbing, redirect: 'error' on loopback Ollama,
// and per-turn dynamic tool scoping.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveStudioDataDir } from '$lib/server/studio-store';
import {
	deleteKeyringSecret,
	getKeyringSecret,
	resolveSecretWithEnv,
	setKeyringSecret,
	type KeyringStoreKind
} from '$lib/server/keyring';
import type { AutonomyMode } from '@open-creator-studio/agent-os/types';
import type { AgentBackendPublicStatus, AgentProviderId } from '$lib/studio/dto';

export type { AgentBackendPublicStatus, AgentProviderId };

export interface AgentBackendConfig {
	provider: AgentProviderId;
	model: string;
	ollamaBaseUrl: string;
	updatedAt: string;
}

const KEYRING_SERVICE = 'open-creator-studio-agent-backend';

const PROVIDER_META: Record<
	AgentProviderId,
	{ label: string; envVar: string | null; requiresKey: boolean; defaultModel: string }
> = {
	'local-offline': {
		label: 'Deterministic Local Router ($0)',
		envVar: null,
		requiresKey: false,
		defaultModel: 'local-router-v1'
	},
	ollama: {
		label: 'Ollama (Local Loopback Only)',
		envVar: null,
		requiresKey: false,
		defaultModel: 'qwen2.5-coder:7b'
	},
	openrouter: {
		label: 'OpenRouter (BYOK)',
		envVar: 'OPENROUTER_API_KEY',
		requiresKey: true,
		defaultModel: 'anthropic/claude-sonnet-4'
	},
	anthropic: {
		label: 'Anthropic (BYOK)',
		envVar: 'ANTHROPIC_API_KEY',
		requiresKey: true,
		defaultModel: 'claude-sonnet-4-20250514'
	},
	openai: {
		label: 'OpenAI (BYOK)',
		envVar: 'OPENAI_API_KEY',
		requiresKey: true,
		defaultModel: 'gpt-4o-mini'
	},
	gemini: {
		label: 'Google Gemini (BYOK)',
		envVar: 'GEMINI_API_KEY',
		requiresKey: true,
		defaultModel: 'gemini-2.5-flash'
	}
};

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
		const provider: AgentProviderId =
			raw.provider && raw.provider in PROVIDER_META ? raw.provider : 'local-offline';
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
				typeof raw.model === 'string' && raw.model.trim()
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
	const provider: AgentProviderId =
		patch.provider && patch.provider in PROVIDER_META ? patch.provider : current.provider;
	const ollamaBaseUrl = patch.ollamaBaseUrl
		? validateOllamaBaseUrl(patch.ollamaBaseUrl)
		: current.ollamaBaseUrl;
	const next: AgentBackendConfig = {
		provider,
		model:
			patch.model?.trim() ||
			(patch.provider && patch.provider !== current.provider
				? PROVIDER_META[provider].defaultModel
				: current.model),
		ollamaBaseUrl,
		updatedAt: new Date().toISOString()
	};
	const path = configPath(customPath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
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
			defaultModel: meta.defaultModel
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
	const wantsCubiCubes = /\b(cubicube|cubicubes|cubi|stack|full[- ]?stack|fleet|hydrate|deploy|archetype|showrunner|broadcaster|template)\b/i.test(lower);

	return allTools.filter((tool) => {
		if (mode === 'observe' && tool.mutates) return false;
		if (tool.category === 'self-dev' && !wantsSelfDev) return false;
		if (tool.category === 'connectors' && !wantsConnectors) return false;
		if (tool.category === 'render' && !wantsRender && options?.station !== 'editor' && options?.station !== 'audio') {
			return false;
		}
		if (tool.category === 'cubicubes' && !wantsCubiCubes && options?.station !== 'cubicubes' && options?.station !== 'publish') {
			return false;
		}
		return true;
	});
}

export async function callConfiguredProvider(options: {
	prompt: string;
	systemPrompt: string;
	config?: AgentBackendConfig;
	fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; reply: string; provider: AgentProviderId; model: string; error?: string }> {
	const cfg = options.config ?? loadAgentBackendConfig();
	const fetchFn = options.fetchImpl ?? fetch;

	if (cfg.provider === 'local-offline') {
		return {
			ok: true,
			provider: 'local-offline',
			model: cfg.model,
			reply:
				'Running in $0 Deterministic Local Router mode. Configure Ollama (loopback) or a BYOK key in Connect Agent for natural-language Co-Drive turns.'
		};
	}

	if (cfg.provider === 'ollama') {
		const baseUrl = validateOllamaBaseUrl(cfg.ollamaBaseUrl);
		try {
			const res = await fetchFn(`${baseUrl}/api/chat`, {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					model: cfg.model,
					stream: false,
					messages: [
						{ role: 'system', content: options.systemPrompt },
						{ role: 'user', content: options.prompt }
					]
				}),
				signal: AbortSignal.timeout(25_000)
			});
			if (!res.ok) {
				return {
					ok: false,
					provider: 'ollama',
					model: cfg.model,
					reply: '',
					error: `ollama_http_${res.status}`
				};
			}
			const data = (await res.json()) as { message?: { content?: string } };
			return {
				ok: true,
				provider: 'ollama',
				model: cfg.model,
				reply: scrubSecrets(data.message?.content?.trim() || 'Ollama returned an empty response.')
			};
		} catch (err) {
			return {
				ok: false,
				provider: 'ollama',
				model: cfg.model,
				reply: '',
				error: scrubSecrets(err instanceof Error ? err.message : 'ollama_request_failed')
			};
		}
	}

	const keyRes = resolveProviderApiKey(cfg.provider);
	if (!keyRes.secret) {
		return {
			ok: false,
			provider: cfg.provider,
			model: cfg.model,
			reply: '',
			error: `provider_key_missing:${cfg.provider}`
		};
	}

	const apiKey = keyRes.secret;
	try {
		if (cfg.provider === 'openrouter' || cfg.provider === 'openai') {
			const endpoint =
				cfg.provider === 'openrouter'
					? 'https://openrouter.ai/api/v1/chat/completions'
					: 'https://api.openai.com/v1/chat/completions';
			const res = await fetchFn(endpoint, {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${apiKey}`
				},
				body: JSON.stringify({
					model: cfg.model,
					messages: [
						{ role: 'system', content: options.systemPrompt },
						{ role: 'user', content: options.prompt }
					]
				}),
				signal: AbortSignal.timeout(30_000)
			});
			if (!res.ok) {
				return {
					ok: false,
					provider: cfg.provider,
					model: cfg.model,
					reply: '',
					error: `${cfg.provider}_http_${res.status}`
				};
			}
			const data = (await res.json()) as {
				choices?: Array<{ message?: { content?: string } }>;
			};
			return {
				ok: true,
				provider: cfg.provider,
				model: cfg.model,
				reply: scrubSecrets(data.choices?.[0]?.message?.content?.trim() || '', [apiKey])
			};
		}

		if (cfg.provider === 'anthropic') {
			const res = await fetchFn('https://api.anthropic.com/v1/messages', {
				method: 'POST',
				redirect: 'error',
				headers: {
					'content-type': 'application/json',
					'x-api-key': apiKey,
					'anthropic-version': '2023-06-01'
				},
				body: JSON.stringify({
					model: cfg.model,
					max_tokens: 1024,
					system: options.systemPrompt,
					messages: [{ role: 'user', content: options.prompt }]
				}),
				signal: AbortSignal.timeout(30_000)
			});
			if (!res.ok) {
				return {
					ok: false,
					provider: 'anthropic',
					model: cfg.model,
					reply: '',
					error: `anthropic_http_${res.status}`
				};
			}
			const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
			const text = (data.content ?? [])
				.filter((c) => c.type === 'text')
				.map((c) => c.text ?? '')
				.join('\n')
				.trim();
			return {
				ok: true,
				provider: 'anthropic',
				model: cfg.model,
				reply: scrubSecrets(text, [apiKey])
			};
		}

		// Gemini
		const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
		const res = await fetchFn(endpoint, {
			method: 'POST',
			redirect: 'error',
			headers: {
				'content-type': 'application/json',
				'x-goog-api-key': apiKey
			},
			body: JSON.stringify({
				systemInstruction: { parts: [{ text: options.systemPrompt }] },
				contents: [{ role: 'user', parts: [{ text: options.prompt }] }]
			}),
			signal: AbortSignal.timeout(30_000)
		});
		if (!res.ok) {
			return {
				ok: false,
				provider: 'gemini',
				model: cfg.model,
				reply: '',
				error: `gemini_http_${res.status}`
			};
		}
		const data = (await res.json()) as {
			candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
		};
		const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('\n').trim() || '';
		return {
			ok: true,
			provider: 'gemini',
			model: cfg.model,
			reply: scrubSecrets(text, [apiKey])
		};
	} catch (err) {
		return {
			ok: false,
			provider: cfg.provider,
			model: cfg.model,
			reply: '',
			error: scrubSecrets(err instanceof Error ? err.message : 'provider_call_failed', [apiKey])
		};
	}
}

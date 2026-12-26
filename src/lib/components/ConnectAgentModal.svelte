<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import {
		buildDesktopAgentHandoffPrompt,
		buildDesktopAgentSkillMarkdown
	} from '$lib/studio/agent-skill';
	import { STUDIO_AGENT_IDENTITY } from '@open-creator-studio/agent-os/agent-identity';
	import type { ConsentCapability, ConsentState } from '@open-creator-studio/agent-os/types';
	import type {
		AgentBackendPublicStatus,
		AgentProviderId,
		ExternalConnectorId,
		ExternalConnectorStatus
	} from '$lib/studio/dto';

	interface DiscoveredModel {
		id: string;
		label: string;
	}

	let {
		open = false,
		cubiDomain = null,
		cubiEmail = null,
		projectTitle = null,
		onClose
	}: {
		open: boolean;
		cubiDomain?: string | null;
		cubiEmail?: string | null;
		projectTitle?: string | null;
		onClose: () => void;
	} = $props();

	let copiedAgentPrompt = $state(false);

	function downloadStudioSkillFile() {
		const content = buildDesktopAgentSkillMarkdown({
			mcpEndpointUrl: endpointUrl,
			cubiDomain,
			cubiEmail,
			projectTitle
		});
		const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = 'open-creator-studio-skill.md';
		document.body.appendChild(a);
		a.click();
		a.remove();
		URL.revokeObjectURL(url);
		statusNotice =
			'Downloaded open-creator-studio-skill.md — hand it to Claude, ChatGPT, Antigravity, Cursor, or Codex.';
	}

	async function copyStudioAgentPrompt() {
		try {
			const text = buildDesktopAgentHandoffPrompt({
				mcpEndpointUrl: endpointUrl,
				cubiDomain,
				cubiEmail,
				projectTitle
			});
			await navigator.clipboard.writeText(text);
			copiedAgentPrompt = true;
			statusNotice = 'Copied ready-to-paste AI agent prompt.';
			setTimeout(() => (copiedAgentPrompt = false), 2200);
		} catch {
			statusNotice = 'Could not access clipboard — download open-creator-studio-skill.md instead.';
		}
	}

	let activeTab = $state<'connectors' | 'backend' | 'consent'>('connectors');
	let loading = $state(false);
	let statusNotice = $state<string | null>(null);
	let connectors = $state<ExternalConnectorStatus[]>([]);
	let endpointUrl = $state('http://127.0.0.1:5185/api/mcp');
	let backend = $state<AgentBackendPublicStatus | null>(null);
	let consent = $state<ConsentState | null>(null);

	let selectedProvider = $state<AgentProviderId>('local-offline');
	let gateway = $derived(selectedProvider === 'nexartis-gateway');
	let modelInput = $state('local-router-v1');
	let ollamaUrlInput = $state('http://127.0.0.1:11434');
	let apiKeyInput = $state('');
	let dialogEl = $state<HTMLDivElement | null>(null);

	let testingConnection = $state(false);
	let testResult = $state<{ ok: boolean; latencyMs: number; detail: string } | null>(null);
	let probingOllama = $state(false);
	let ollamaModels = $state<Array<{ name: string; size: number }>>([]);
	let discoveringModels = $state(false);
	let discoveredModels = $state<DiscoveredModel[]>([]);
	let modelFilter = $state('');
	let discoveryBanner = $state<{
		ok: boolean;
		providerLabel: string;
		autoDetected: boolean;
		count: number;
		latencyMs: number;
		error?: string;
	} | null>(null);

	const CONSENT_LABELS: Record<ConsentCapability, { title: string; detail: string }> = {
		os_agent_acp: {
			title: 'OS Agent ACP Bridge',
			detail: 'Allow spawning scoped `agy acp` restricted exclusively to studio_* MCP calls and read-only lookups.'
		},
		external_mcp_register: {
			title: 'External MCP Auto-Registration',
			detail: 'Allow writing open-creator-studio into local desktop/CLI MCP configs with automatic .bak backups.'
		},
		live_telemetry_spotlight: {
			title: 'Live Telemetry & Spotlight',
			detail: `Share active studio station and focused element target so ${STUDIO_AGENT_IDENTITY.displayName} can highlight UI controls.`
		},
		safe_local_writes: {
			title: 'Safe Local Studio & Worktree Writes',
			detail: 'Permit approval-gated scene updates and isolated git worktree self-dev edits.'
		}
	};

	let selectedProviderMeta = $derived(
		backend?.providers.find((p) => p.id === selectedProvider) ?? null
	);

	let filteredDiscoveredModels = $derived.by(() => {
		const q = modelFilter.trim().toLowerCase();
		if (!q) return discoveredModels;
		return discoveredModels.filter(
			(m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)
		);
	});

	let datalistPresets = $derived<string[]>(
		discoveredModels.length > 0
			? discoveredModels.map((m) => m.id)
			: (selectedProviderMeta?.presets ?? [])
	);

	async function loadAll() {
		loading = true;
		statusNotice = null;
		testResult = null;
		discoveryBanner = null;
		try {
			const [connRes, backRes, consRes] = await Promise.all([
				fetch('/api/local/agent-os/connectors'),
				fetch('/api/local/agent-os/backend'),
				fetch('/api/local/agent-os/consent')
			]);
			if (connRes.ok) {
				const d = (await connRes.json()) as {
					connectors?: ExternalConnectorStatus[];
					endpointUrl?: string;
				};
				connectors = d.connectors ?? [];
				if (d.endpointUrl) endpointUrl = d.endpointUrl;
			}
			if (backRes.ok) {
				const d = (await backRes.json()) as { backend?: AgentBackendPublicStatus };
				if (d.backend) {
					backend = d.backend;
					selectedProvider = d.backend.provider;
					modelInput = d.backend.model;
					ollamaUrlInput = d.backend.ollamaBaseUrl;
				}
			}
			if (consRes.ok) {
				const d = (await consRes.json()) as { consent?: ConsentState };
				if (d.consent) consent = d.consent;
			}
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		if (!open) {
			apiKeyInput = '';
			discoveredModels = [];
		} else {
			void loadAll();
			queueMicrotask(() => dialogEl?.focus());
		}
	});

	let busyConnectorId = $state<ExternalConnectorId | null>(null);

	async function mutateConnector(id: ExternalConnectorId, action: 'install' | 'uninstall') {
		if (busyConnectorId) return;
		busyConnectorId = id;
		statusNotice = null;
		try {
			// Only grant external_mcp_register consent when installing; NEVER grant consent on uninstall.
			if (action === 'install' && !consent?.external_mcp_register?.granted) {
				const granted = await toggleConsent('external_mcp_register', true);
				if (!granted) {
					statusNotice = 'Failed: Could not record external_mcp_register capability consent.';
					return;
				}
			}
			const res = await fetch('/api/local/agent-os/connectors', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ connectorId: id, action })
			});
			const d = (await res.json()) as {
				ok?: boolean;
				error?: string;
				configPath?: string;
				backupPath?: string | null;
				connectors?: ExternalConnectorStatus[];
			};
			if (d.connectors) connectors = d.connectors;
			statusNotice = d.ok
				? `${action === 'install' ? 'Connected' : 'Disconnected'} ${id} (${d.configPath ?? 'config updated'}${d.backupPath ? ', .bak saved' : ''}).`
				: `Connector action failed: ${d.error ?? 'unknown_error'}`;
		} finally {
			busyConnectorId = null;
		}
	}

	async function toggleConsent(capability: ConsentCapability, granted: boolean): Promise<boolean> {
		statusNotice = null;
		try {
			const res = await fetch('/api/local/agent-os/consent', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ capability, granted })
			});
			const d = (await res.json()) as { ok?: boolean; consent?: ConsentState; error?: string };
			if (d.consent) consent = d.consent;
			statusNotice = d.ok
				? `Updated ${CONSENT_LABELS[capability].title}: ${granted ? 'Granted' : 'Revoked'}.`
				: `Consent update failed: ${d.error ?? 'unknown_error'}`;
			return Boolean(d.ok);
		} catch {
			statusNotice = 'Consent update failed: network error.';
			return false;
		}
	}

	async function discoverModels(autoDetect = true) {
		discoveringModels = true;
		statusNotice = null;
		discoveryBanner = null;
		modelFilter = '';
		try {
			const hasPastedKey = apiKeyInput.trim().length > 0;
			const res = await fetch('/api/local/agent-os/backend', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'discover_models',
					autoDetect: autoDetect && hasPastedKey,
					provider: selectedProvider,
					apiKey: hasPastedKey ? apiKeyInput.trim() : undefined,
					ollamaBaseUrl: selectedProvider === 'ollama' ? ollamaUrlInput : undefined
				})
			});
			const d = (await res.json()) as {
				ok?: boolean;
				provider?: AgentProviderId;
				providerLabel?: string;
				autoDetected?: boolean;
				models?: DiscoveredModel[];
				latencyMs?: number;
				error?: string;
			};
			if (d.ok && d.provider) {
				selectedProvider = d.provider;
				discoveredModels = d.models ?? [];
				if (discoveredModels.length > 0 && !discoveredModels.some((m) => m.id === modelInput)) {
					modelInput = discoveredModels[0].id;
				}
				discoveryBanner = {
					ok: true,
					providerLabel: d.providerLabel ?? d.provider,
					autoDetected: Boolean(d.autoDetected),
					count: discoveredModels.length,
					latencyMs: d.latencyMs ?? 0
				};
			} else {
				discoveredModels = [];
				discoveryBanner = {
					ok: false,
					providerLabel: d.providerLabel ?? selectedProvider,
					autoDetected: Boolean(d.autoDetected),
					count: 0,
					latencyMs: d.latencyMs ?? 0,
					error: d.error ?? 'Unable to verify API key or fetch models.'
				};
			}
		} finally {
			discoveringModels = false;
		}
	}

	async function saveBackend() {
		statusNotice = null;
		testResult = null;
		const res = await fetch('/api/local/agent-os/backend', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				provider: selectedProvider,
				model: modelInput,
				ollamaBaseUrl: ollamaUrlInput,
				apiKey: gateway ? undefined : apiKeyInput.trim() || undefined
			})
		});
		const d = (await res.json()) as { ok?: boolean; error?: string; backend?: AgentBackendPublicStatus };
		if (d.backend) backend = d.backend;
		apiKeyInput = '';
		statusNotice = d.ok
			? `Saved ${selectedProviderMeta?.label ?? selectedProvider} · ${d.backend?.model ?? modelInput}.`
			: `Backend update failed: ${d.error ?? 'unknown_error'}`;
	}

	async function testConnection() {
		testingConnection = true;
		testResult = null;
		statusNotice = null;
		try {
			if (!gateway && apiKeyInput.trim()) {
				await fetch('/api/local/agent-os/backend', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						provider: selectedProvider,
						model: modelInput,
						ollamaBaseUrl: ollamaUrlInput,
						apiKey: apiKeyInput.trim()
					})
				});
				apiKeyInput = '';
			}
			const res = await fetch('/api/local/agent-os/backend', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'test',
					provider: selectedProvider,
					model: modelInput,
					ollamaBaseUrl: ollamaUrlInput
				})
			});
			const d = (await res.json()) as {
				ok?: boolean;
				latencyMs?: number;
				reply?: string;
				error?: string;
			};
			testResult = {
				ok: Boolean(d.ok),
				latencyMs: d.latencyMs ?? 0,
				detail: d.ok ? (d.reply || 'Connection succeeded.') : (d.error || 'Connection test failed.')
			};
		} finally {
			testingConnection = false;
		}
	}

	async function probeOllama() {
		if (probingOllama) return;
		probingOllama = true;
		statusNotice = null;
		try {
			const res = await fetch('/api/local/agent-os/backend', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'probe_ollama', ollamaBaseUrl: ollamaUrlInput })
			});
			const d = (await res.json()) as {
				ok?: boolean;
				models?: Array<{ name: string; size: number }>;
				latencyMs?: number;
				error?: string;
			};
			if (d.ok) {
				ollamaModels = d.models ?? [];
				statusNotice =
					ollamaModels.length > 0
						? `Discovered ${ollamaModels.length} local Ollama model(s) in ${d.latencyMs ?? 0}ms.`
						: 'Ollama reachable, but no local models are pulled yet.';
			} else {
				ollamaModels = [];
				statusNotice = `Ollama probe failed: ${d.error ?? 'unreachable'}`;
			}
		} finally {
			probingOllama = false;
		}
	}

	function handleWindowKeydown(e: KeyboardEvent) {
		if (open && e.key === 'Escape') {
			e.preventDefault();
			onClose();
		}
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#if open}
	<div
		bind:this={dialogEl}
		data-oaei-ignore="true"
		data-testid="connect-agent-modal"
		role="dialog"
		aria-modal="true"
		aria-label="Connect external agents and AI backends"
		tabindex="-1"
		class="fixed inset-0 z-50 flex items-center justify-center bg-[#060606]/85 p-4"
	>
		<button
			type="button"
			aria-label="Close connect modal"
			onclick={onClose}
			class="fixed inset-0 cursor-default"
		></button>

		<div class="relative z-10 flex max-h-[88vh] w-[680px] max-w-[94vw] flex-col overflow-hidden border border-[#222222] bg-[#0e0e0e] text-white">
			<!-- Header -->
			<div class="flex items-start justify-between border-b border-[#1e1e1e] px-6 py-5">
				<div class="space-y-1">
					<p class="bc-caption">Agent &amp; MCP Configuration</p>
					<h2 class="font-[var(--font-display)] text-[22px] font-medium tracking-[-0.02em] text-white">
						Connect Your Agent
					</h2>
					<p class="font-mono text-[11px] text-[#737373]">
						MCP Endpoint · {endpointUrl}
					</p>
				</div>
				<button
					type="button"
					onclick={onClose}
					aria-label="Close"
					class="border border-[#222222] px-2.5 py-1 font-mono text-[12px] text-[#9a9a9a] transition-colors hover:border-white hover:text-white"
				>
					×
				</button>
			</div>

			<!-- Minimal Hairline Tabs -->
			<div class="flex items-center gap-6 border-b border-[#1e1e1e] px-6">
				{#each [
					{ id: 'connectors', label: '1-Click CLI & MCP' },
					{ id: 'backend', label: 'AI Providers' },
					{ id: 'consent', label: 'Permissions' }
				] as tab (tab.id)}
					<button
						type="button"
						data-testid={`connect-tab-${tab.id}`}
						onclick={() => (activeTab = tab.id as 'connectors' | 'backend' | 'consent')}
						class="border-b-2 py-3 font-mono text-[11px] uppercase tracking-[0.08em] transition-colors {activeTab === tab.id
							? 'border-white text-white'
							: 'border-transparent text-[#737373] hover:text-white'}"
					>
						{tab.label}
					</button>
				{/each}
			</div>

			<!-- Body -->
			<div class="flex-1 overflow-y-auto px-6 py-6">
				{#if statusNotice}
					<div
						role="status"
						class="mb-5 border border-[#2e2e2e] bg-[#060606] px-4 py-3 font-mono text-[11px] text-white"
					>
						{statusNotice}
					</div>
				{/if}

				{#if loading}
					<div class="py-12 text-center font-mono text-[11px] uppercase tracking-[0.08em] text-[#737373]">
						Inspecting local agent configuration…
					</div>
				{:else if activeTab === 'backend'}
					<div class="flex flex-col gap-6">
						{#if gateway}
						<section data-testid="gateway-setup" class="space-y-2 rounded-xl border border-teal-400/25 bg-teal-400/5 p-4 text-sm leading-relaxed text-zinc-300">
							<h3 class="font-semibold text-teal-200">Nexartis AI Gateway · {selectedProviderMeta?.configured ? 'Profile loaded' : 'Setup required'}</h3>
							<p>Use your team’s managed model for chat. The gateway receives your message and edit timing. Media files stay on this computer. Tool execution through this connection is unavailable.</p>
							{#if selectedProviderMeta?.configured}
								<p>Test Connection checks the gateway capabilities without sending a prompt.</p>
							{:else}
								<details><summary class="cursor-pointer text-white">How to connect</summary>
									<p class="mt-2">Ask your administrator to set all five values together in the Studio server environment and restart Studio. Keep the API token out of chat.</p>
									<code class="mt-2 block break-words text-xs">GEN_AI_GATEWAY_URL · GEN_AI_GATEWAY_MODEL · GEN_AI_GATEWAY_ID · GEN_AI_TENANT_ID · GEN_AI_API_TOKEN</code>
								</details>
							{/if}
						</section>
						{:else}
						<div class="space-y-3 border border-[#1e1e1e] bg-[#060606] p-5">
							<div class="flex items-center justify-between gap-2">
								<span class="bc-caption text-white">Use your own provider key</span>
								<span class="font-mono text-[10px] text-[#525252]">Optional</span>
							</div>
							<p class="text-[13px] leading-relaxed text-[#9a9a9a]">
								Paste an API key from Claude, Google Gemini, OpenAI, OpenRouter, xAI, Groq, or Fireworks —
								we'll detect the provider and fetch your live available models.
							</p>
							<div class="flex flex-col gap-2.5 sm:flex-row">
								<input
									data-testid="backend-apikey-input"
									bind:value={apiKeyInput}
									type="password"
									autocomplete="off"
									placeholder={selectedProviderMeta?.configured
										? 'Key saved · paste a new key or click Fetch Live Models'
										: 'Paste API key (sk-ant-..., AIza..., sk-or-..., sk-...)'}
									class="min-w-0 flex-1 border border-[#222222] bg-[#0e0e0e] px-3.5 py-2.5 font-mono text-[12px] text-white placeholder-[#525252] focus:border-white focus:outline-none"
								/>
								<button
									type="button"
									data-testid="discover-models-btn"
									disabled={discoveringModels}
									onclick={() => void discoverModels(true)}
									class="bc-pill-cta shrink-0 py-2 text-[12px]"
								>
									{#if discoveringModels}
										Checking…
									{:else if apiKeyInput.trim()}
										Detect &amp; Fetch Models
									{:else}
										Fetch Live Models
									{/if}
								</button>
							</div>

							{#if discoveryBanner}
								<div
									data-testid="provider-discovery-banner"
									role="status"
									class="border px-4 py-3 font-mono text-[11px] {discoveryBanner.ok
										? 'border-white/40 bg-[#0e0e0e] text-white'
										: 'border-[#525252] bg-[#0e0e0e] text-[#a3a3a3]'}"
								>
									{#if discoveryBanner.ok}
										<div class="flex items-center justify-between gap-2">
											<span>
												VERIFIED · {discoveryBanner.providerLabel.toUpperCase()}
												{#if discoveryBanner.autoDetected}
													(AUTO-DETECTED)
												{/if}
											</span>
											<span class="text-[#737373]">{discoveryBanner.count} models · {discoveryBanner.latencyMs}ms</span>
										</div>
										<p class="mt-1 font-sans text-[12px] text-[#9a9a9a]">
											Pick a live model below and click Save Backend to confirm.
										</p>
									{:else}
										<div>Could not verify key: {discoveryBanner.error}</div>
									{/if}
								</div>
							{/if}
						</div>

						{/if}
						<div class="space-y-4">
							<span class="bc-caption text-white">Choose your AI connection</span>

							<label class="flex flex-col gap-1.5 text-[12px] text-[#9a9a9a]">
								<span class="bc-caption">Provider ({backend?.providers.length ?? 13} modes)</span>
								<select
									data-testid="backend-provider-select"
									value={selectedProvider}
									disabled={discoveringModels || testingConnection}
									onchange={(event) => {
										selectedProvider = event.currentTarget.value as AgentProviderId;
										apiKeyInput = '';
										statusNotice = null;
										const match = backend?.providers.find((p) => p.id === selectedProvider);
										if (match) modelInput = match.defaultModel;
										discoveredModels = [];
										discoveryBanner = null;
										testResult = null;
									}}
									class="border border-[#222222] bg-[#060606] px-3.5 py-2.5 text-[13px] text-white focus:border-white focus:outline-none"
								>
									{#each backend?.providers ?? [] as p (p.id)}
										<option value={p.id}>
											{p.label}{p.requiresKey ? (p.configured ? ' · Key saved' : '') : ''}
										</option>
									{/each}
								</select>
							</label>

							{#if discoveredModels.length > 0}
								<div class="space-y-2 border border-[#1e1e1e] bg-[#060606] p-4">
									<div class="flex items-center justify-between gap-2">
										<span class="bc-caption text-white">Live Models ({filteredDiscoveredModels.length})</span>
										<input
											bind:value={modelFilter}
											type="search"
											placeholder="Filter models (e.g. neon, sonnet, flash)…"
											class="w-56 border border-[#222222] bg-[#0e0e0e] px-2.5 py-1 font-mono text-[11px] text-white placeholder-[#525252] focus:border-white focus:outline-none"
										/>
									</div>
									<div class="max-h-44 overflow-y-auto divide-y divide-[#161616] border border-[#1a1a1a]">
										{#each filteredDiscoveredModels.slice(0, 80) as m (m.id)}
											<button
												type="button"
												onclick={() => (modelInput = m.id)}
												class="flex w-full items-center justify-between px-3 py-2 text-left transition-colors {modelInput === m.id
													? 'bg-[#1a1a1a] text-white'
													: 'bg-transparent text-[#9a9a9a] hover:bg-[#111111] hover:text-white'}"
											>
												<span class="truncate font-mono text-[11px]">{m.id}</span>
												{#if m.label !== m.id}
													<span class="ml-3 truncate text-[11px] text-[#737373]">{m.label}</span>
												{/if}
											</button>
										{/each}
									</div>
								</div>
							{/if}

							<div class="space-y-2">
								<label class="flex flex-col gap-1.5">
									<span class="bc-caption">{gateway ? 'Model set by your team' : 'Model ID (select above or type any ID)'}</span>
									<input
										data-testid="backend-model-input"
										readonly={gateway}
										bind:value={modelInput}
										list="provider-model-presets"
										type="text"
										class="border border-[#222222] bg-[#060606] px-3.5 py-2.5 font-mono text-[12px] text-white focus:border-white focus:outline-none"
									/>
								</label>
								<datalist id="provider-model-presets">
									{#each datalistPresets as preset (preset)}
										<option value={preset}></option>
									{/each}
								</datalist>
								{#if discoveredModels.length === 0 && (selectedProviderMeta?.presets.length ?? 0) > 1}
									<div class="flex flex-wrap gap-1.5">
										{#each selectedProviderMeta?.presets ?? [] as preset (preset)}
											<button
												type="button"
												onclick={() => (modelInput = preset)}
												class="border px-2.5 py-1 font-mono text-[10px] transition-colors {modelInput === preset
													? 'border-white bg-[#1a1a1a] text-white'
													: 'border-[#222222] bg-[#060606] text-[#737373] hover:text-white'}"
											>
												{preset}
											</button>
										{/each}
									</div>
								{/if}
							</div>

							{#if selectedProvider === 'ollama'}
								<div class="space-y-2 border border-[#1e1e1e] bg-[#060606] p-4">
									<span class="bc-caption">Ollama Loopback URL</span>
									<div class="flex gap-2">
										<input
											bind:value={ollamaUrlInput}
											type="url"
											class="min-w-0 flex-1 border border-[#222222] bg-[#0e0e0e] px-3 py-2 font-mono text-[12px] text-white focus:border-white focus:outline-none"
										/>
										<button
											type="button"
											data-testid="probe-ollama-btn"
											disabled={probingOllama}
											onclick={probeOllama}
											class="bc-pill-ghost shrink-0 py-1.5 text-[11px]"
										>
											{probingOllama ? 'Probing…' : 'Discover Local'}
										</button>
									</div>
									{#if ollamaModels.length > 0}
										<div class="flex flex-wrap gap-1.5 pt-1">
											{#each ollamaModels as om (om.name)}
												<button
													type="button"
													onclick={() => (modelInput = om.name)}
													class="border border-[#2e2e2e] bg-[#0e0e0e] px-2.5 py-1 font-mono text-[10px] text-white"
												>
													{om.name}
												</button>
											{/each}
										</div>
									{/if}
								</div>
							{/if}
						</div>

						{#if testResult}
							<div
								data-testid="backend-test-result"
								role="status"
								class="border px-4 py-3 font-mono text-[11px] {testResult.ok
									? 'border-white/50 bg-[#060606] text-white'
									: 'border-[#525252] bg-[#060606] text-[#a3a3a3]'}"
							>
								<div class="flex items-center justify-between">
									<span>{testResult.ok ? 'CONNECTION OK' : 'CONNECTION FAILED'}</span>
									<span class="text-[#737373]">{testResult.latencyMs}ms</span>
								</div>
								<div class="mt-1 font-sans text-[12px] text-[#a3a3a3]">{testResult.detail}</div>
							</div>
						{/if}

						<div class="flex items-center justify-end gap-3 border-t border-[#1e1e1e] pt-5">
							<button
								type="button"
								data-testid="test-connection-btn"
								disabled={testingConnection || discoveringModels || (gateway && !selectedProviderMeta?.configured)}
								onclick={testConnection}
								class="bc-pill-ghost py-2 text-[12px]"
							>
								{testingConnection ? 'Testing…' : 'Test Connection'}
							</button>
							<button
								type="button"
								disabled={testingConnection || discoveringModels || (gateway && !selectedProviderMeta?.configured)}
								onclick={saveBackend}
								class="bc-pill-cta py-2 text-[12px]"
							>
								Save Backend
							</button>
						</div>
					</div>
				{:else if activeTab === 'connectors'}
					<div class="space-y-4">
						<div
							class="space-y-3 border border-[#242424] bg-[#060606] p-4"
							data-testid="desktop-agent-handoff-card"
						>
							<div class="flex items-center justify-between gap-2">
								<span class="bc-caption text-white">Hand Off to Your AI Agent (One Motion)</span>
								<span class="font-mono text-[10px] text-[#737373]">Local MCP · {cubiDomain || 'Any Cubi'}</span>
							</div>
							<p class="text-[12.5px] leading-relaxed text-[#a1a1aa]">
								Give this skill to Claude, ChatGPT, Antigravity, Cursor, or Codex so your agent can upload
								CapCut/desktop folders as OCME series, stitch &amp; enhance videos, and publish straight to
								Showrunner channels for you.
							</p>
							<div class="flex flex-wrap items-center gap-2">
								<button
									type="button"
									data-testid="download-studio-skill-btn"
									onclick={downloadStudioSkillFile}
									class="bc-pill-cta py-1.5 text-[12px]"
								>
									Download studio-skill.md
								</button>
								<button
									type="button"
									data-testid="copy-studio-agent-prompt-btn"
									onclick={() => void copyStudioAgentPrompt()}
									class="bc-pill-ghost py-1.5 text-[12px]"
								>
									{copiedAgentPrompt ? '✓ Copied Prompt' : 'Copy Prompt for Any AI Agent'}
								</button>
							</div>
						</div>

						<p class="text-[13px] leading-relaxed text-[#9a9a9a]">
							Or auto-register {STUDIO_DISPLAY_NAME} directly in your local terminal/IDE MCP configs:
						</p>
						<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
							{#each connectors as conn (conn.id)}
								<div class="flex flex-col justify-between gap-3 border border-[#1e1e1e] bg-[#060606] p-4">
									<div>
										<div class="flex items-center justify-between gap-2">
											<span class="text-[13px] font-medium text-white">{conn.name}</span>
											<span
												class="font-mono text-[10px] uppercase {conn.installed
													? 'text-white'
													: conn.detected
														? 'text-[#9a9a9a]'
														: 'text-[#525252]'}"
											>
												{conn.installed ? 'Connected' : conn.detected ? 'Detected' : 'Available'}
											</span>
										</div>
										<div class="mt-1 truncate font-mono text-[10px] text-[#525252]" title={conn.configPath}>
											{conn.configPath}
										</div>
									</div>

									<div class="flex items-center justify-end gap-2">
										{#if conn.deepLinkUrl}
											<a
												href={conn.deepLinkUrl}
												class="bc-pill-ghost py-1 text-[11px]"
												title="Open Cursor MCP install deep link"
											>
												Deep Link
											</a>
										{/if}
										{#if conn.installed}
											<button
												type="button"
												disabled={busyConnectorId !== null}
												onclick={() => mutateConnector(conn.id, 'uninstall')}
												class="bc-pill-ghost py-1 text-[11px]"
											>
												{busyConnectorId === conn.id ? 'Removing…' : 'Disconnect'}
											</button>
										{:else}
											<button
												type="button"
												disabled={busyConnectorId !== null}
												onclick={() => mutateConnector(conn.id, 'install')}
												class="bc-pill-cta py-1 text-[11px]"
											>
												{busyConnectorId === conn.id ? 'Connecting…' : 'Connect'}
											</button>
										{/if}
									</div>
								</div>
							{/each}
						</div>
					</div>
				{:else if activeTab === 'consent' && consent}
					<div class="divide-y divide-[#1a1a1a] border border-[#1e1e1e] bg-[#060606]">
						{#each Object.keys(CONSENT_LABELS) as key (key)}
							{const cap = $derived(key as ConsentCapability)}
							{const entry = $derived(consent[cap])}
							<div class="flex items-start justify-between gap-4 p-4">
								<div>
									<div class="text-[13px] font-medium text-white">
										{CONSENT_LABELS[cap].title}
									</div>
									<p class="mt-1 text-[12px] text-[#737373]">
										{CONSENT_LABELS[cap].detail}
									</p>
								</div>
								<button
									type="button"
									role="switch"
									aria-checked={entry.granted}
									onclick={() => toggleConsent(cap, !entry.granted)}
									class="{entry.granted ? 'bc-pill-cta' : 'bc-pill-ghost'} shrink-0 py-1 text-[11px]"
								>
									{entry.granted ? 'Granted' : 'Denied'}
								</button>
							</div>
						{/each}
					</div>
				{/if}
			</div>
		</div>
	</div>
{/if}

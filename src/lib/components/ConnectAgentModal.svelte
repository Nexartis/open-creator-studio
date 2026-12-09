<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { ConsentCapability, ConsentState } from '@open-creator-studio/agent-os/types';
	import type {
		AgentBackendPublicStatus,
		AgentProviderId,
		ExternalConnectorId,
		ExternalConnectorStatus
	} from '$lib/studio/dto';

	let {
		open = false,
		onClose
	}: {
		open: boolean;
		onClose: () => void;
	} = $props();

	let activeTab = $state<'connectors' | 'backend' | 'consent'>('connectors');
	let loading = $state(false);
	let statusNotice = $state<string | null>(null);
	let connectors = $state<ExternalConnectorStatus[]>([]);
	let endpointUrl = $state('http://127.0.0.1:5185/api/mcp');
	let backend = $state<AgentBackendPublicStatus | null>(null);
	let consent = $state<ConsentState | null>(null);

	let selectedProvider = $state<AgentProviderId>('local-offline');
	let modelInput = $state('local-router-v1');
	let ollamaUrlInput = $state('http://127.0.0.1:11434');
	let apiKeyInput = $state('');
	let dialogEl = $state<HTMLDivElement | null>(null);

	let testingConnection = $state(false);
	let testResult = $state<{ ok: boolean; latencyMs: number; detail: string } | null>(null);
	let probingOllama = $state(false);
	let ollamaModels = $state<Array<{ name: string; size: number }>>([]);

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
			detail: 'Share active studio station and focused element target so Co-Drive can highlight UI controls.'
		},
		safe_local_writes: {
			title: 'Safe Local Studio & Worktree Writes',
			detail: 'Permit approval-gated scene updates and isolated git worktree self-dev edits.'
		}
	};

	let selectedProviderMeta = $derived(
		backend?.providers.find((p) => p.id === selectedProvider) ?? null
	);

	async function loadAll() {
		loading = true;
		statusNotice = null;
		testResult = null;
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
		if (open) {
			void loadAll();
			queueMicrotask(() => {
				dialogEl?.focus();
			});
		}
	});

	let busyConnectorId = $state<ExternalConnectorId | null>(null);

	async function toggleConsent(capability: ConsentCapability, granted: boolean): Promise<boolean> {
		try {
			const res = await fetch('/api/local/agent-os/consent', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ capability, granted })
			});
			if (!res.ok) return false;
			const d = (await res.json()) as { ok?: boolean; consent?: ConsentState };
			if (d.consent) consent = d.consent;
			return d.ok !== false;
		} catch {
			return false;
		}
	}

	async function mutateConnector(connectorId: ExternalConnectorId, action: 'install' | 'uninstall') {
		if (busyConnectorId) return;
		busyConnectorId = connectorId;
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
				body: JSON.stringify({ connectorId, action })
			});
			const d = (await res.json()) as {
				ok?: boolean;
				error?: string;
				backupPath?: string | null;
				connectors?: ExternalConnectorStatus[];
			};
			if (d.connectors) connectors = d.connectors;
			statusNotice = d.ok
				? `${action === 'install' ? 'Connected' : 'Removed'} ${connectorId}${d.backupPath ? ' (.bak saved)' : ''}.`
				: `Failed: ${d.error ?? 'unknown_error'}`;
		} finally {
			busyConnectorId = null;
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
				...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {})
			})
		});
		const d = (await res.json()) as { ok?: boolean; error?: string; backend?: AgentBackendPublicStatus };
		if (d.backend) backend = d.backend;
		apiKeyInput = '';
		statusNotice = d.ok ? 'Saved AI backend configuration cleanly.' : `Error: ${d.error ?? 'save_failed'}`;
	}

	async function testConnection() {
		if (testingConnection) return;
		testingConnection = true;
		testResult = null;
		statusNotice = null;
		try {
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
		class="fixed inset-0 z-50 flex items-center justify-center bg-[#050505]/80 p-4"
	>
		<button
			type="button"
			aria-label="Close connect modal"
			onclick={onClose}
			class="fixed inset-0 cursor-default"
		></button>

		<div class="relative z-10 flex max-h-[86vh] w-[660px] max-w-[94vw] flex-col overflow-hidden rounded-[8px] border border-[var(--border-panel)] bg-[var(--bg-titlebar)] text-[var(--ink-bright)] shadow-2xl">
			<!-- Header -->
			<div class="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-4 py-3">
				<div>
					<h2 class="text-[13px] font-semibold text-[var(--ink-bright)]">Connect Agent &amp; MCP Ecosystem</h2>
					<p class="mt-0.5 font-mono text-[10px] text-[var(--ink-muted)]">
						Streamable HTTP MCP: {endpointUrl}
					</p>
				</div>
				<button
					type="button"
					onclick={onClose}
					aria-label="Close"
					class="rounded border border-[var(--border-panel)] p-1 text-[var(--ink-muted)] hover:bg-[var(--state-hover)] hover:text-[var(--ink-bright)]"
				>
					<svg class="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
			</div>

			<!-- Tabs -->
			<div class="flex items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-4 py-2">
				{#each [
					{ id: 'connectors', label: '1-Click MCP Clients' },
					{ id: 'backend', label: 'AI Providers (12)' },
					{ id: 'consent', label: 'Capability Consent' }
				] as tab (tab.id)}
					<button
						type="button"
						data-testid={`connect-tab-${tab.id}`}
						onclick={() => (activeTab = tab.id as 'connectors' | 'backend' | 'consent')}
						class="rounded-[5px] px-3 py-1 text-[11px] font-medium transition-colors {activeTab === tab.id
							? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
							: 'text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
					>
						{tab.label}
					</button>
				{/each}
			</div>

			<!-- Body -->
			<div class="flex-1 overflow-y-auto p-4">
				{#if statusNotice}
					<div
						role="status"
						class="mb-3 rounded border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-3 py-2 text-[11px] text-[var(--accent-primary-ink)]"
					>
						{statusNotice}
					</div>
				{/if}

				{#if loading}
					<div class="py-8 text-center text-[11px] text-[var(--ink-muted)]">Inspecting local agent clients…</div>
				{:else if activeTab === 'connectors'}
					<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
						{#each connectors as conn (conn.id)}
							<div class="flex flex-col justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3">
								<div>
									<div class="flex items-center justify-between gap-2">
										<span class="text-[12px] font-medium text-[var(--ink-bright)]">{conn.name}</span>
										<span
											class="rounded px-1.5 py-0.5 font-mono text-[9px] {conn.installed
												? 'bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
												: conn.detected
													? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
													: 'bg-[var(--bg-inspector)] text-[var(--ink-label)]'}"
										>
											{conn.installed ? 'Connected' : conn.detected ? 'Detected' : 'Manual'}
										</span>
									</div>
									<div class="mt-1 truncate font-mono text-[9px] text-[var(--ink-label)]" title={conn.configPath}>
										{conn.configPath}
									</div>
								</div>

								<div class="flex items-center justify-end gap-1.5">
									{#if conn.deepLinkUrl}
										<a
											href={conn.deepLinkUrl}
											class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2 py-1 text-[10px] text-[var(--ink-main)] hover:text-[var(--ink-bright)]"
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
											class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] text-[var(--ink-muted)] hover:text-[var(--ink-bright)] disabled:opacity-50"
										>
											{busyConnectorId === conn.id ? 'Disconnecting…' : 'Disconnect'}
										</button>
									{:else}
										<button
											type="button"
											disabled={busyConnectorId !== null}
											onclick={() => mutateConnector(conn.id, 'install')}
											class="rounded border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-2.5 py-1 text-[10px] font-medium text-[var(--accent-primary-ink)] hover:brightness-110 disabled:opacity-50"
										>
											{busyConnectorId === conn.id ? 'Connecting…' : '1-Click Connect'}
										</button>
									{/if}
								</div>
							</div>
						{/each}
					</div>
				{:else if activeTab === 'backend'}
					<div class="flex flex-col gap-3">
						<label class="flex flex-col gap-1 text-[11px] text-[var(--ink-main)]">
							<span>Provider ({backend?.providers.length ?? 12} supported modes)</span>
							<select
								data-testid="backend-provider-select"
								bind:value={selectedProvider}
								onchange={() => {
									const match = backend?.providers.find((p) => p.id === selectedProvider);
									if (match) modelInput = match.defaultModel;
									testResult = null;
								}}
								class="rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-2.5 py-1.5 text-[11px] text-[var(--ink-bright)]"
							>
								{#each backend?.providers ?? [] as p (p.id)}
									<option value={p.id}>
										{p.label}{p.requiresKey ? (p.configured ? ' (Key saved)' : ' (Key required)') : ''}
									</option>
								{/each}
							</select>
						</label>

						<div class="flex flex-col gap-1.5">
							<label class="flex flex-col gap-1 text-[11px] text-[var(--ink-main)]">
								<span>Model ID</span>
								<input
									data-testid="backend-model-input"
									bind:value={modelInput}
									list="provider-model-presets"
									type="text"
									class="rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-bright)]"
								/>
							</label>
							<datalist id="provider-model-presets">
								{#each selectedProviderMeta?.presets ?? [] as preset (preset)}
									<option value={preset}></option>
								{/each}
							</datalist>
							{#if (selectedProviderMeta?.presets.length ?? 0) > 1}
								<div class="flex flex-wrap gap-1">
									{#each selectedProviderMeta?.presets ?? [] as preset (preset)}
										<button
											type="button"
											onclick={() => (modelInput = preset)}
											class="rounded border px-2 py-0.5 font-mono text-[9px] transition-colors {modelInput === preset
												? 'border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
												: 'border-[var(--border-subtle)] bg-[var(--bg-inspector)] text-[var(--ink-muted)] hover:text-[var(--ink-bright)]'}"
										>
											{preset}
										</button>
									{/each}
								</div>
							{/if}
						</div>

						{#if selectedProvider === 'ollama'}
							<div class="flex flex-col gap-2">
								<label class="flex flex-col gap-1 text-[11px] text-[var(--ink-main)]">
									<span>Ollama Loopback URL (127.0.0.1 / localhost / ::1 only)</span>
									<div class="flex gap-1.5">
										<input
											bind:value={ollamaUrlInput}
											type="url"
											class="min-w-0 flex-1 rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-bright)]"
										/>
										<button
											type="button"
											data-testid="probe-ollama-btn"
											disabled={probingOllama}
											onclick={probeOllama}
											class="shrink-0 rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2.5 py-1 text-[10px] font-medium text-[var(--ink-active)] hover:bg-[var(--state-hover)] disabled:opacity-50"
										>
											{probingOllama ? 'Probing…' : 'Discover Models'}
										</button>
									</div>
								</label>
								{#if ollamaModels.length > 0}
									<div class="flex flex-wrap gap-1">
										{#each ollamaModels as om (om.name)}
											<button
												type="button"
												onclick={() => (modelInput = om.name)}
												class="rounded border border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] px-2 py-0.5 font-mono text-[9px] text-[var(--accent-ready-ink)]"
											>
												{om.name}
											</button>
										{/each}
									</div>
								{/if}
							</div>
						{:else if selectedProvider !== 'local-offline' && selectedProvider !== 'external-mcp'}
							<label class="flex flex-col gap-1 text-[11px] text-[var(--ink-main)]">
								<span>API Key (stored in OS keyring, never returned to browser)</span>
								<input
									bind:value={apiKeyInput}
									type="password"
									autocomplete="off"
									placeholder="Leave blank to keep existing stored key"
									class="rounded border border-[var(--border-panel)] bg-[var(--bg-body)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-bright)]"
								/>
							</label>
						{/if}

						{#if testResult}
							<div
								data-testid="backend-test-result"
								role="status"
								class="rounded border px-3 py-2 text-[11px] {testResult.ok
									? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
									: 'border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] text-[var(--accent-danger-ink)]'}"
							>
								<div class="flex items-center justify-between font-mono text-[10px] font-semibold">
									<span>{testResult.ok ? 'Connection OK' : 'Connection Failed'}</span>
									<span>{testResult.latencyMs}ms</span>
								</div>
								<div class="mt-0.5">{testResult.detail}</div>
							</div>
						{/if}

						<div class="flex items-center justify-end gap-2">
							<button
								type="button"
								data-testid="test-connection-btn"
								disabled={testingConnection}
								onclick={testConnection}
								class="rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-3 py-1.5 text-[11px] font-medium text-[var(--ink-active)] hover:bg-[var(--state-hover)] disabled:opacity-50"
							>
								{testingConnection ? 'Testing…' : 'Test Connection'}
							</button>
							<button
								type="button"
								onclick={saveBackend}
								class="rounded border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--accent-primary-ink)] hover:brightness-110"
							>
								Save Backend
							</button>
						</div>
					</div>
				{:else if activeTab === 'consent' && consent}
					<div class="flex flex-col gap-2">
						{#each Object.keys(CONSENT_LABELS) as key (key)}
							{@const cap = key as ConsentCapability}
							{@const entry = consent[cap]}
							<div class="flex items-start justify-between gap-3 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3">
								<div>
									<div class="text-[12px] font-medium text-[var(--ink-bright)]">
										{CONSENT_LABELS[cap].title}
									</div>
									<p class="mt-0.5 text-[11px] text-[var(--ink-muted)]">
										{CONSENT_LABELS[cap].detail}
									</p>
								</div>
								<button
									type="button"
									role="switch"
									aria-checked={entry.granted}
									onclick={() => toggleConsent(cap, !entry.granted)}
									class="shrink-0 rounded-full border px-2.5 py-1 font-mono text-[10px] font-medium transition-colors {entry.granted
										? 'border-[var(--accent-ready-border)] bg-[var(--accent-ready-soft)] text-[var(--accent-ready-ink)]'
										: 'border-[var(--border-panel)] bg-[var(--bg-inspector)] text-[var(--ink-muted)]'}"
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

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	export interface InstalledAddonItem {
		id: string;
		name: string;
		version: string;
		license: string;
		description: string;
		author?: string;
		packageName?: string;
		defaultEnabled: boolean;
		source: 'bundled' | 'user';
		capabilities: string[];
		allowedDomains: string[];
		contributes: {
			stations: string[];
			mcpTools: string[];
			skills: string[];
			engines: string[];
			shaders: string[];
			skins: string[];
			exporters: string[];
		};
		enabled: boolean;
		status: 'active' | 'inactive' | 'error';
		error?: string;
		activeStations: string[];
		activeMcpTools: string[];
		activeSkills: string[];
	}

	let {
		open = false,
		onClose,
		onPluginsUpdated,
		onNavigateStation
	}: {
		open: boolean;
		onClose: () => void;
		onPluginsUpdated: () => Promise<void> | void;
		onNavigateStation: (stationId: string) => void;
	} = $props();

	let dialogEl = $state<HTMLDivElement | null>(null);
	let loading = $state(false);
	let busyPluginId = $state<string | null>(null);
	let installing = $state(false);
	let plugins = $state<InstalledAddonItem[]>([]);
	let userPluginsDir = $state('');
	let installPath = $state('');
	let notice = $state<{ tone: 'info' | 'error'; text: string } | null>(null);

	async function loadPlugins() {
		loading = true;
		notice = null;
		try {
			const res = await fetch('/api/plugins');
			if (!res.ok) {
				notice = { tone: 'error', text: `Failed to load add-ons (HTTP ${res.status}).` };
				return;
			}
			const data = (await res.json()) as {
				installedPlugins?: InstalledAddonItem[];
				userPluginsDir?: string;
			};
			plugins = data.installedPlugins ?? [];
			userPluginsDir = data.userPluginsDir ?? '';
		} catch (err) {
			notice = {
				tone: 'error',
				text: err instanceof Error ? err.message : 'Unable to reach /api/plugins.'
			};
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		if (open) {
			void loadPlugins();
			queueMicrotask(() => dialogEl?.focus());
		}
	});

	async function togglePlugin(item: InstalledAddonItem) {
		if (busyPluginId) return;
		busyPluginId = item.id;
		notice = null;
		try {
			const action = item.enabled ? 'deactivate' : 'activate';
			const res = await fetch('/api/plugins', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action, pluginId: item.id })
			});
			const data = (await res.json()) as {
				ok?: boolean;
				installedPlugins?: InstalledAddonItem[];
				error?: string;
			};
			if (data.installedPlugins) plugins = data.installedPlugins;
			if (!res.ok || !data.ok) {
				notice = { tone: 'error', text: data.error || `Could not ${action} ${item.name}.` };
				return;
			}
			notice = {
				tone: 'info',
				text: item.enabled
					? `Deactivated ${item.name} — unmounted station, MCP tools, and copilot skills.`
					: `Activated ${item.name} — mounted station, MCP tools, and copilot skills live.`
			};
			await onPluginsUpdated();
		} finally {
			busyPluginId = null;
		}
	}

	async function installLocalPackage() {
		const path = installPath.trim();
		if (!path || installing) return;
		installing = true;
		notice = null;
		try {
			const res = await fetch('/api/plugins', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'install_local', sourcePath: path })
			});
			const data = (await res.json()) as {
				ok?: boolean;
				installedPlugins?: InstalledAddonItem[];
				plugin?: InstalledAddonItem;
				error?: string;
			};
			if (data.installedPlugins) plugins = data.installedPlugins;
			if (!res.ok || !data.ok) {
				notice = { tone: 'error', text: data.error || 'Install failed.' };
				return;
			}
			installPath = '';
			notice = {
				tone: 'info',
				text: `Installed and activated external add-on "${data.plugin?.name ?? path}".`
			};
			await onPluginsUpdated();
		} finally {
			installing = false;
		}
	}

	async function uninstallPlugin(item: InstalledAddonItem) {
		if (busyPluginId || item.source === 'bundled') return;
		busyPluginId = item.id;
		notice = null;
		try {
			const res = await fetch('/api/plugins', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'uninstall', pluginId: item.id })
			});
			const data = (await res.json()) as {
				ok?: boolean;
				installedPlugins?: InstalledAddonItem[];
				error?: string;
			};
			if (data.installedPlugins) plugins = data.installedPlugins;
			if (!res.ok || !data.ok) {
				notice = { tone: 'error', text: data.error || 'Uninstall failed.' };
				return;
			}
			notice = { tone: 'info', text: `Removed external add-on "${item.name}".` };
			await onPluginsUpdated();
		} finally {
			busyPluginId = null;
		}
	}
</script>

<svelte:window
	onkeydown={(e) => {
		if (open && e.key === 'Escape') {
			e.preventDefault();
			onClose();
		}
	}}
/>

{#if open}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
		role="presentation"
		onclick={(e) => {
			if (e.target === e.currentTarget) onClose();
		}}
	>
		<div
			bind:this={dialogEl}
			role="dialog"
			aria-modal="true"
			aria-labelledby="plugin-manager-title"
			tabindex="-1"
			data-testid="plugin-manager-modal"
			class="flex max-h-[85vh] w-full max-w-[760px] flex-col overflow-hidden rounded-[8px] border border-[var(--border-panel)] bg-[var(--bg-toolbar)] text-[var(--ink-main)] shadow-2xl outline-none"
		>
			<!-- Header -->
			<div class="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
				<div>
					<h2 id="plugin-manager-title" class="text-[14px] font-semibold text-[var(--ink-bright)]">
						External Add-On Packages
					</h2>
					<p class="mt-0.5 text-[11px] text-[var(--ink-muted)]">
						Activate, deactivate, or install modular add-ons that contribute stations, MCP tools, and Copilot skills.
					</p>
				</div>
				<button
					type="button"
					onclick={onClose}
					aria-label="Close Add-Ons Manager"
					class="rounded border border-[var(--border-panel)] p-1.5 text-[var(--ink-muted)] hover:bg-[var(--state-hover)] hover:text-[var(--ink-bright)]"
				>
					<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
						<path d="M4 4l8 8M12 4l-8 8" />
					</svg>
				</button>
			</div>

			<!-- Body -->
			<div class="flex-1 space-y-4 overflow-y-auto p-4">
				{#if notice}
					<div
						role="status"
						class="studio-alert {notice.tone === 'error' ? 'studio-alert-danger' : 'studio-alert-ready'}"
					>
						{notice.text}
					</div>
				{/if}

				{#if loading}
					<div class="py-8 text-center text-[11px] text-[var(--ink-muted)]">Loading installed add-on packages…</div>
				{:else if plugins.length === 0}
					<div class="studio-empty py-8 text-center text-[12px] text-[var(--ink-muted)]">
						No add-on packages discovered yet. Install an external package folder below.
					</div>
				{:else}
					<div class="space-y-2.5">
						{#each plugins as item (item.id)}
							<div
								data-testid={`addon-row-${item.id}`}
								class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-card)] p-3.5"
							>
								<div class="flex flex-wrap items-start justify-between gap-3">
									<div class="min-w-0 flex-1 space-y-1">
										<div class="flex flex-wrap items-center gap-2">
											<span class="text-[13px] font-semibold text-[var(--ink-bright)]">{item.name}</span>
											<span class="font-mono text-[10px] text-[var(--ink-label)]">v{item.version}</span>
											<span
												class="studio-pill {item.enabled ? 'studio-pill-ready' : ''}"
											>
												{item.enabled ? 'Active' : 'Inactive'}
											</span>
											<span class="studio-pill">
												{item.source === 'bundled' ? 'Default Installed' : 'User Installed'}
											</span>
											<span class="font-mono text-[10px] text-[var(--ink-label)]">{item.license}</span>
										</div>
										{#if item.packageName}
											<div class="font-mono text-[10px] text-[var(--ink-label)]">{item.packageName}</div>
										{/if}
										<p class="text-[11px] leading-relaxed text-[var(--ink-muted)]">{item.description}</p>
										{#if item.error}
											<p class="text-[11px] text-[var(--accent-danger-ink)]">Activation error: {item.error}</p>
										{/if}

										<div class="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1.5 text-[10px] text-[var(--ink-label)]">
											<span>
												Stations: <strong class="font-mono text-[var(--ink-main)]">{item.contributes.stations.length}</strong>
											</span>
											<span>
												MCP Tools: <strong class="font-mono text-[var(--ink-main)]">{item.contributes.mcpTools.length}</strong>
											</span>
											<span>
												Copilot Skills: <strong class="font-mono text-[var(--ink-main)]">{item.contributes.skills.length}</strong>
											</span>
											<span>
												Capabilities: <span class="font-mono text-[var(--ink-main)]">{item.capabilities.join(', ')}</span>
											</span>
										</div>
									</div>

									<div class="flex shrink-0 items-center gap-1.5">
										{#if item.enabled && item.activeStations.length > 0}
											<button
												type="button"
												onclick={() => {
													onNavigateStation(item.activeStations[0]);
													onClose();
												}}
												class="studio-btn studio-btn-sm studio-btn-accent"
											>
												Open Page
											</button>
										{/if}
										<button
											type="button"
											data-testid={`addon-toggle-${item.id}`}
											disabled={busyPluginId !== null}
											onclick={() => togglePlugin(item)}
											class="studio-btn studio-btn-sm {item.enabled ? '' : 'studio-btn-primary'}"
										>
											{#if busyPluginId === item.id}
												Updating…
											{:else if item.enabled}
												Deactivate
											{:else}
												Activate
											{/if}
										</button>
										{#if item.source === 'user'}
											<button
												type="button"
												disabled={busyPluginId !== null}
												onclick={() => uninstallPlugin(item)}
												class="studio-btn studio-btn-sm"
											>
												Uninstall
											</button>
										{/if}
									</div>
								</div>
							</div>
						{/each}
					</div>
				{/if}

				<!-- Install Local External Add-On Package -->
				<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-body)] p-3.5">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div>
							<h3 class="text-[12px] font-semibold text-[var(--ink-bright)]">
								Install External Add-On Package
							</h3>
							<p class="mt-0.5 text-[11px] text-[var(--ink-muted)]">
								Point to a local directory containing a validated <code class="font-mono text-[10px]">plugin.json</code> manifest. Installed into <code class="font-mono text-[10px]">{userPluginsDir || '~/.local/share/open-creator-studio/plugins'}</code>.
							</p>
						</div>
					</div>
					<form
						class="mt-2.5 flex flex-wrap items-center gap-2"
						onsubmit={(e) => {
							e.preventDefault();
							void installLocalPackage();
						}}
					>
						<input
							type="text"
							bind:value={installPath}
							placeholder="/path/to/my-studio-addon"
							aria-label="Local add-on folder path"
							class="studio-input min-w-[260px] flex-1 font-mono text-[11px]"
						/>
						<button
							type="submit"
							disabled={!installPath.trim() || installing}
							class="studio-btn studio-btn-sm studio-btn-primary"
						>
							{installing ? 'Installing…' : 'Install & Activate'}
						</button>
					</form>
				</div>
			</div>
		</div>
	</div>
{/if}

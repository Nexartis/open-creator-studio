<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { HOT_STUDIO_SKINS } from '$lib/skins/registry';
	import type { HotSkinId } from '$lib/skins/types';
	import {
		STATIONS,
		type CreatorProject,
		type StationId,
		type StationMeta
	} from '$lib/studio/types';

	let {
		stations = STATIONS,
		activeStation,
		onSelectStation,
		skinId,
		onSelectSkin,
		activeProject,
		focusMode = false,
		leftRailOpen = true,
		coDriveOpen = false,
		wheelHeld = false,
		pendingApprovalsCount = 0,
		activeAddonsCount = 0,
		onToggleLeftRail,
		onToggleFocus,
		onToggleCoDrive,
		onOpenConnectAgent,
		onOpenPlugins,
		onOpenPalette
	}: {
		stations?: StationMeta[];
		activeStation: StationId;
		onSelectStation: (id: StationId) => void;
		skinId: HotSkinId;
		onSelectSkin: (id: HotSkinId) => void;
		activeProject: CreatorProject | null;
		focusMode?: boolean;
		leftRailOpen?: boolean;
		coDriveOpen?: boolean;
		wheelHeld?: boolean;
		pendingApprovalsCount?: number;
		activeAddonsCount?: number;
		onToggleLeftRail: () => void;
		onToggleFocus: () => void;
		onToggleCoDrive: () => void;
		onOpenConnectAgent: () => void;
		onOpenPlugins?: () => void;
		onOpenPalette: () => void;
	} = $props();

	let activeIndex = $derived(Math.max(0, stations.findIndex((s) => s.id === activeStation)));
	let prevStation = $derived(stations[(activeIndex - 1 + stations.length) % stations.length] ?? STATIONS[0]);
	let nextStation = $derived(stations[(activeIndex + 1) % stations.length] ?? STATIONS[0]);
</script>

<header
	data-testid="studio-header"
	class="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-panel)] bg-[var(--bg-toolbar)] px-2.5"
>
	<!-- Left: Sidebar rail toggle + Brand mark + project metadata -->
	<div class="flex min-w-0 shrink-0 items-center gap-1.5">
		<button
			type="button"
			data-testid="toggle-left-rail-btn"
			aria-label={leftRailOpen ? 'Hide projects rail' : 'Show projects rail'}
			aria-pressed={leftRailOpen}
			aria-expanded={leftRailOpen}
			onclick={onToggleLeftRail}
			class="studio-btn studio-btn-sm studio-btn-ghost px-1.5 {leftRailOpen ? 'text-[var(--ink-bright)]' : ''}"
			title="Toggle Projects & Scenes rail (Ctrl+B)"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<rect x="2" y="2.5" width="12" height="11" rx="1.5" />
				<path d="M5.75 2.5v11" />
			</svg>
		</button>

		<img
			src="/brand/open-creator-mark.svg"
			alt="Open Creator Studio"
			class="h-6 w-6 shrink-0 rounded-[5px]"
		/>
		<div class="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
			<span class="hidden text-[12px] font-bold tracking-[-0.02em] text-[var(--ink-bright)] xl:inline">
				Open Creator Studio
			</span>
			<span class="hidden border-l border-[var(--border-panel)] pl-2 text-[10px] text-[var(--ink-label)] 2xl:inline">
				{activeProject ? `${activeProject.title} · rev ${activeProject.revision}` : 'MIT Open Source'}
			</span>
		</div>
	</div>

	<!-- Center: Prev/Next steppers + Monolithic 5-station segmented switcher -->
	<div class="flex min-w-0 items-center justify-center gap-1">
		<button
			type="button"
			data-testid="station-prev"
			aria-label="Previous station"
			onclick={() => onSelectStation(prevStation.id)}
			class="hidden h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--state-active)] hover:text-[var(--ink-bright)] xl:flex"
			title={`Previous: ${prevStation.label}`}
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M10 3.5L5.5 8 10 12.5" />
			</svg>
		</button>

		<nav
			data-oaei-target="station-nav"
			class="studio-seg min-w-0 overflow-x-auto"
			aria-label="Studio stations"
		>
			{#each stations as st, idx (st.id)}
				<button
					type="button"
					data-testid={`station-tab-${st.id}`}
					data-oaei-target={`station-${st.id}`}
					aria-current={activeStation === st.id ? 'page' : undefined}
					onclick={() => onSelectStation(st.id)}
					class="studio-seg-btn px-2 lg:px-2.5 {activeStation === st.id ? 'active' : ''}"
					title={`${st.label} — ${st.hint} (Alt+${idx + 1})`}
				>
					<span class="font-mono text-[9px] text-[var(--ink-label)]">{idx + 1}</span>
					<span>{st.shortLabel}</span>
				</button>
			{/each}
		</nav>

		<button
			type="button"
			data-testid="station-next"
			aria-label="Next station"
			onclick={() => onSelectStation(nextStation.id)}
			class="hidden h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--state-active)] hover:text-[var(--ink-bright)] xl:flex"
			title={`Next: ${nextStation.label}`}
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M6 3.5L10.5 8 6 12.5" />
			</svg>
		</button>
	</div>

	<!-- Right: Command Palette, Focus Stage, Co-Drive (with Approval Badge), Connect Agent, Skin Switcher -->
	<div class="flex shrink-0 items-center gap-1">
		<button
			type="button"
			data-testid="command-palette-btn"
			data-oaei-target="command-palette"
			onclick={onOpenPalette}
			aria-label="Open Command Palette"
			class="studio-btn studio-btn-sm studio-btn-ghost px-1.5 xl:px-2"
			title="Command Palette (Ctrl+K / Cmd+K)"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<circle cx="7" cy="7" r="4.5" />
				<path d="M10.5 10.5L14 14" />
			</svg>
			<span class="hidden font-mono xl:inline">Ctrl+K</span>
		</button>

		<button
			type="button"
			data-testid="focus-mode-btn"
			data-oaei-target="focus-mode"
			aria-pressed={focusMode}
			onclick={onToggleFocus}
			aria-label={focusMode ? 'Exit Focus Stage' : 'Enter Focus Stage'}
			class="studio-btn studio-btn-sm studio-btn-ghost px-1.5 xl:px-2"
			title="Focus Stage — hide all chrome (F)"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
			</svg>
			<span class="hidden xl:inline">{focusMode ? 'Exit Focus' : 'Focus'}</span>
		</button>

		<button
			type="button"
			data-testid="codrive-toggle-btn"
			data-oaei-ignore="true"
			onclick={onToggleCoDrive}
			aria-pressed={coDriveOpen}
			aria-expanded={coDriveOpen}
			aria-label={pendingApprovalsCount > 0 ? `Toggle Co-Drive (${pendingApprovalsCount} pending approvals)` : 'Toggle Co-Drive'}
			class="studio-btn studio-btn-sm {coDriveOpen ? 'studio-btn-accent' : ''}"
			title="Toggle OAEI Co-Drive HUD rail (Ctrl+J)"
		>
			<span
				class="h-1.5 w-1.5 shrink-0 rounded-full {wheelHeld || pendingApprovalsCount > 0
					? 'bg-[var(--accent-warn)]'
					: coDriveOpen
						? 'bg-[var(--accent-ready)]'
						: 'bg-[var(--ink-dim)]'}"
			></span>
			<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<circle cx="8" cy="8" r="5.5" />
				<circle cx="8" cy="8" r="1.5" />
				<path d="M8 2.5v4M3.5 10.5L6.7 8.8M12.5 10.5L9.3 8.8" />
			</svg>
			<span class="hidden lg:inline">Co-Drive</span>
			{#if pendingApprovalsCount > 0}
				<span
					data-testid="pending-approvals-badge"
					class="rounded-full bg-[var(--accent-warn)] px-1.5 font-mono text-[9px] font-bold text-[#050505]"
				>
					{pendingApprovalsCount}
				</span>
			{/if}
		</button>

		{#if onOpenPlugins}
			<button
				type="button"
				data-testid="open-plugins-btn"
				data-oaei-ignore="true"
				onclick={onOpenPlugins}
				aria-label="Manage Add-Ons"
				class="studio-btn studio-btn-sm studio-btn-ghost px-1.5 2xl:px-2"
				title={`Add-On Packages (${activeAddonsCount} active)`}
			>
				<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
					<path d="M8 2l5.5 3v6L8 14 2.5 11V5L8 2z" />
					<path d="M8 8l5.5-3M8 8v6M8 8L2.5 5" />
				</svg>
				<span class="hidden 2xl:inline">Add-Ons</span>
			</button>
		{/if}

		<button
			type="button"
			data-testid="connect-agent-btn"
			data-oaei-ignore="true"
			onclick={onOpenConnectAgent}
			aria-label="Connect Agent"
			class="studio-btn studio-btn-sm px-1.5 2xl:px-2.5"
			title="Connect external MCP agents, Ollama, or BYOK providers"
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M6.5 9.5l3-3M5 7.5l-1.5 1.5a2.12 2.12 0 003 3L8 10.5M11 8.5l1.5-1.5a2.12 2.12 0 00-3-3L8 5.5" />
			</svg>
			<span class="hidden 2xl:inline">Connect Agent</span>
		</button>

		<select
			aria-label="Studio theme skin"
			data-testid="skin-switcher"
			data-oaei-target="skin-picker"
			value={skinId}
			onchange={(e) => onSelectSkin((e.currentTarget as HTMLSelectElement).value as HotSkinId)}
			class="studio-select max-w-[92px] xl:max-w-none"
			title="Switch hot-reloadable studio skin"
		>
			{#each HOT_STUDIO_SKINS as s (s.id)}
				<option value={s.id}>{s.name}</option>
			{/each}
		</select>
	</div>
</header>

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { HOT_STUDIO_SKINS } from '$lib/skins/registry';
	import type { HotSkinId } from '$lib/skins/types';
	import {
		STATIONS,
		type CreatorProject,
		type OpenToolboxStatus,
		type StationId
	} from '$lib/studio/types';

	let {
		activeStation,
		onSelectStation,
		skinId,
		onSelectSkin,
		activeProject,
		toolbox,
		focusMode = false,
		coDriveOpen = false,
		wheelHeld = false,
		onToggleFocus,
		onToggleCoDrive,
		onOpenConnectAgent,
		onOpenPalette
	}: {
		activeStation: StationId;
		onSelectStation: (id: StationId) => void;
		skinId: HotSkinId;
		onSelectSkin: (id: HotSkinId) => void;
		activeProject: CreatorProject | null;
		toolbox: OpenToolboxStatus | null;
		focusMode?: boolean;
		coDriveOpen?: boolean;
		wheelHeld?: boolean;
		onToggleFocus: () => void;
		onToggleCoDrive: () => void;
		onOpenConnectAgent: () => void;
		onOpenPalette: () => void;
	} = $props();

	let activeIndex = $derived(Math.max(0, STATIONS.findIndex((s) => s.id === activeStation)));
	let prevStation = $derived(STATIONS[(activeIndex - 1 + STATIONS.length) % STATIONS.length]);
	let nextStation = $derived(STATIONS[(activeIndex + 1) % STATIONS.length]);
</script>

<header
	data-testid="studio-header"
	class="flex h-[44px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-panel)] bg-[var(--bg-toolbar)] px-3"
>
	<!-- Left: Brand mark + project metadata -->
	<div class="flex min-w-0 shrink-0 items-center gap-2">
		<img
			src="/brand/open-creator-mark.svg"
			alt="Open Creator Studio"
			class="h-6 w-6 shrink-0 rounded-[5px]"
		/>
		<div class="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
			<span class="hidden text-[12px] font-bold tracking-[-0.02em] text-[var(--ink-bright)] md:inline">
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
			class="hidden h-6 w-5 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--state-active)] hover:text-[var(--ink-bright)] lg:flex"
			title={`Previous: ${prevStation.label} (Alt+Left)`}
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
			{#each STATIONS as st, idx (st.id)}
				<button
					type="button"
					data-testid={`station-tab-${st.id}`}
					data-oaei-target={`station-${st.id}`}
					aria-current={activeStation === st.id ? 'page' : undefined}
					onclick={() => onSelectStation(st.id)}
					class="studio-seg-btn {activeStation === st.id ? 'active' : ''}"
					title={`${st.label} — ${st.hint} (${st.key} or Ctrl+${idx + 1})`}
				>
					<span class="font-mono text-[9px] opacity-60">{idx + 1}</span>
					<span>{st.shortLabel}</span>
				</button>
			{/each}
		</nav>

		<button
			type="button"
			data-testid="station-next"
			aria-label="Next station"
			onclick={() => onSelectStation(nextStation.id)}
			class="hidden h-6 w-5 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-muted)] hover:bg-[var(--state-active)] hover:text-[var(--ink-bright)] lg:flex"
			title={`Next: ${nextStation.label} (Alt+Right)`}
		>
			<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M6 3.5L10.5 8 6 12.5" />
			</svg>
		</button>
	</div>

	<!-- Right: Open Tools, Command Palette, Focus Stage, Co-Drive, Connect Agent, Skin Switcher -->
	<div class="flex shrink-0 items-center gap-1.5">
		{#if toolbox}
			<button
				type="button"
				onclick={() => onSelectStation('lab')}
				class="studio-pill studio-pill-ready hidden 2xl:inline-flex cursor-pointer"
				title="Open local AI & media tools readiness"
			>
				<span class="h-[5px] w-[5px] rounded-full bg-[var(--accent-ready)]"></span>
				<span>{toolbox.readyCount}/{toolbox.totalCount} Open Tools</span>
			</button>
		{/if}

		<button
			type="button"
			data-testid="command-palette-btn"
			data-oaei-target="command-palette"
			onclick={onOpenPalette}
			aria-label="Open Command Palette"
			class="studio-btn studio-btn-sm studio-btn-ghost hidden sm:inline-flex"
			title="Command Palette (Ctrl+K / Cmd+K)"
		>
			<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<circle cx="7" cy="7" r="4.5" />
				<path d="M10.5 10.5L14 14" />
			</svg>
			<span class="font-mono">Ctrl+K</span>
		</button>

		<button
			type="button"
			data-testid="focus-mode-btn"
			data-oaei-target="focus-mode"
			onclick={onToggleFocus}
			aria-label="Toggle Focus Stage"
			class="studio-btn studio-btn-sm studio-btn-ghost hidden xl:inline-flex"
			title="Focus Stage — hide chrome (F)"
		>
			<span>{focusMode ? 'Exit Focus' : 'Focus'}</span>
		</button>

		<button
			type="button"
			data-testid="codrive-toggle-btn"
			data-oaei-ignore="true"
			onclick={onToggleCoDrive}
			aria-pressed={coDriveOpen}
			aria-expanded={coDriveOpen}
			aria-label="Toggle Co-Drive"
			class="studio-btn studio-btn-sm {coDriveOpen ? 'studio-btn-accent' : ''}"
			title="Toggle OAEI Co-Drive HUD rail"
		>
			<span
				class="h-1.5 w-1.5 shrink-0 rounded-full {wheelHeld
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
			<span>Co-Drive</span>
		</button>

		<button
			type="button"
			data-testid="connect-agent-btn"
			data-oaei-ignore="true"
			onclick={onOpenConnectAgent}
			aria-label="Connect Agent"
			class="studio-btn studio-btn-sm"
			title="Connect external MCP agents, Ollama, or BYOK providers"
		>
			<svg class="h-3 w-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<path d="M6.5 9.5l3-3M5 7.5l-1.5 1.5a2.12 2.12 0 003 3L8 10.5M11 8.5l1.5-1.5a2.12 2.12 0 00-3-3L8 5.5" />
			</svg>
			<span class="hidden sm:inline">Connect Agent</span>
		</button>

		<select
			aria-label="Studio theme skin"
			data-testid="skin-switcher"
			data-oaei-target="skin-picker"
			value={skinId}
			onchange={(e) => onSelectSkin((e.currentTarget as HTMLSelectElement).value as HotSkinId)}
			class="studio-select hidden sm:inline-block"
			title="Switch hot-reloadable studio skin"
		>
			{#each HOT_STUDIO_SKINS as s (s.id)}
				<option value={s.id}>{s.name}</option>
			{/each}
		</select>
	</div>
</header>

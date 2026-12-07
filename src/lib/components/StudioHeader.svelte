<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import {
		STATIONS,
		STUDIO_SKINS,
		type CreatorProject,
		type OpenToolboxStatus,
		type StationId,
		type StudioSkinId
	} from '$lib/studio/types';

	let {
		activeStation,
		onSelectStation,
		skinId,
		onSelectSkin,
		activeProject,
		toolbox,
		focusMode = false,
		onToggleFocus,
		onOpenPalette
	}: {
		activeStation: StationId;
		onSelectStation: (id: StationId) => void;
		skinId: StudioSkinId;
		onSelectSkin: (id: StudioSkinId) => void;
		activeProject: CreatorProject | null;
		toolbox: OpenToolboxStatus | null;
		focusMode?: boolean;
		onToggleFocus: () => void;
		onOpenPalette: () => void;
	} = $props();

	let activeIndex = $derived(Math.max(0, STATIONS.findIndex((s) => s.id === activeStation)));
	let prevStation = $derived(STATIONS[(activeIndex - 1 + STATIONS.length) % STATIONS.length]);
	let nextStation = $derived(STATIONS[(activeIndex + 1) % STATIONS.length]);
</script>

<header
	data-testid="studio-header"
	class="flex h-[44px] shrink-0 items-center justify-between gap-2.5 border-b border-[var(--border-panel)] bg-[var(--bg-toolbar)] px-3"
>
	<!-- Left: Brand mark + project metadata -->
	<div class="flex min-w-0 shrink-0 items-center gap-2">
		<div
			class="flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] border border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] font-mono text-[10px] font-bold text-[var(--accent-primary-ink)]"
		>
			OC
		</div>
		<div class="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
			<span class="text-[12px] font-bold tracking-[-0.02em] text-[var(--ink-bright)]">
				Open Creator Studio
			</span>
			<span class="hidden border-l border-[var(--border-panel)] pl-2 text-[10px] text-[var(--ink-label)] xl:inline">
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
			class="hidden h-6 w-5 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-dim)] hover:bg-[var(--state-active)] hover:text-[var(--ink-bright)] sm:flex"
			title={`Previous: ${prevStation.label} (Alt+Left)`}
		>
			‹
		</button>

		<nav class="studio-seg min-w-0 overflow-x-auto" aria-label="Studio stations">
			{#each STATIONS as st, idx (st.id)}
				<button
					type="button"
					data-testid={`station-tab-${st.id}`}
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
			class="hidden h-6 w-5 shrink-0 items-center justify-center rounded-[4px] text-[var(--ink-dim)] hover:bg-[var(--state-active)] hover:text-[var(--ink-bright)] sm:flex"
			title={`Next: ${nextStation.label} (Alt+Right)`}
		>
			›
		</button>
	</div>

	<!-- Right: Open-Model Ready pill, Command Palette, Focus Stage, Skin Switcher -->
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
			onclick={onOpenPalette}
			aria-label="Open Command Palette"
			class="studio-btn studio-btn-sm studio-btn-ghost hidden sm:inline-flex"
			title="Command Palette (Ctrl+K / Cmd+K)"
		>
			<span class="font-mono">⌘K</span>
		</button>

		<button
			type="button"
			data-testid="focus-mode-btn"
			onclick={onToggleFocus}
			aria-label="Toggle Focus Stage"
			class="studio-btn studio-btn-sm studio-btn-ghost hidden md:inline-flex"
			title="Focus Stage — hide chrome (F)"
		>
			<span>{focusMode ? 'Exit Focus' : 'Focus'}</span>
		</button>

		<select
			aria-label="Studio theme skin"
			data-testid="skin-switcher"
			value={skinId}
			onchange={(e) => onSelectSkin((e.currentTarget as HTMLSelectElement).value as StudioSkinId)}
			class="studio-select hidden sm:inline-block"
			title="Switch studio skin"
		>
			{#each STUDIO_SKINS as s (s.id)}
				<option value={s.id}>{s.name}</option>
			{/each}
		</select>
	</div>
</header>

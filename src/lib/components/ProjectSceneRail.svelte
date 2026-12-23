<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { CreatorProject, ProjectCategory, StationId } from '$lib/studio/types';

	let {
		projects,
		activeProject,
		selectedProjectId,
		selectedSceneId,
		activeStation,
		projectAssetCount,
		projectReceiptCount,
		hostPlatform,
		hostArch,
		hwEncoder,
		newProjectOpen = $bindable(false),
		newProjectTitle = $bindable(''),
		newProjectCategory = $bindable<ProjectCategory>('music-video'),
		newProjectBpm = $bindable(122),
		creatingProject = false,
		isDrawer = false,
		widthPx = 240,
		onSwitchProject,
		onCreateProject,
		onSelectScene,
		onClose
	}: {
		projects: CreatorProject[];
		activeProject: CreatorProject | null;
		selectedProjectId: string;
		selectedSceneId: string;
		activeStation: StationId;
		projectAssetCount: number;
		projectReceiptCount: number;
		hostPlatform: string;
		hostArch: string;
		hwEncoder: string;
		newProjectOpen: boolean;
		newProjectTitle: string;
		newProjectCategory: ProjectCategory;
		newProjectBpm: number;
		creatingProject: boolean;
		isDrawer?: boolean;
		widthPx?: number;
		onSwitchProject: (id: string) => void;
		onCreateProject: () => void;
		onSelectScene: (sceneId: string) => void;
		onClose?: () => void;
	} = $props();

	let isProjectScopedStation = $derived(activeStation === 'splits' || activeStation === 'publish');
</script>

<aside
	aria-label="Projects and scenes"
	style={isDrawer ? undefined : `width: ${widthPx}px;`}
	class="flex shrink-0 flex-col border-r border-[var(--border-window)] bg-[var(--bg-sidebar)] {isDrawer
		? 'fixed inset-y-[44px] left-0 z-40 w-[min(288px,85vw)] shadow-2xl'
		: 'h-full'}"
	data-testid="project-scene-rail"
>
	<div class="space-y-2 border-b border-[var(--border-subtle)] p-2.5">
		<div class="flex items-center justify-between gap-1.5">
			<span class="font-mono text-[10px] font-semibold tracking-wider text-[var(--ink-label)] uppercase">
				Projects ({projects.length})
			</span>
			<div class="flex items-center gap-1">
				<button
					type="button"
					onclick={() => (newProjectOpen = !newProjectOpen)}
					data-testid="new-project-toggle"
					class="studio-btn studio-btn-sm studio-btn-accent"
				>
					{newProjectOpen ? 'Cancel' : '+ New'}
				</button>
				{#if onClose}
					<button
						type="button"
						onclick={onClose}
						aria-label="Hide projects rail"
						title="Hide projects rail (Ctrl+B)"
						class="studio-btn studio-btn-sm studio-btn-ghost px-1.5"
					>
						×
					</button>
				{/if}
			</div>
		</div>

		{#if newProjectOpen}
			<div class="space-y-1.5 rounded-[5px] border border-[var(--border-panel)] bg-[var(--bg-inspector)] p-2">
				<input
					type="text"
					aria-label="New project title"
					bind:value={newProjectTitle}
					data-testid="new-project-title"
					placeholder="Project title…"
					class="studio-input"
				/>
				<div class="flex gap-1">
					<select
						aria-label="New project template"
						bind:value={newProjectCategory}
						class="studio-select flex-1"
					>
						<option value="music-video">Music Video</option>
						<option value="dj-set">DJ / Live Set</option>
						<option value="short-film">Short Film</option>
						<option value="audio-release">Audio Single</option>
						<option value="action-sports">Action Sports</option>
						<option value="channel-promo">Channel Promo</option>
					</select>
					<input
						type="number"
						aria-label="Project tempo BPM"
						bind:value={newProjectBpm}
						min="60"
						max="200"
						class="studio-input w-14 py-1 text-center font-mono tabular-nums"
					/>
				</div>
				<button
					type="button"
					disabled={creatingProject || !newProjectTitle.trim()}
					onclick={onCreateProject}
					data-testid="create-project-btn"
					class="studio-btn studio-btn-sm studio-btn-primary w-full"
				>
					{creatingProject ? 'Creating…' : 'Create Project'}
				</button>
			</div>
		{:else}
			<select
				aria-label="Active project"
				data-oaei-target="project-selector"
				value={selectedProjectId}
				onchange={(e) => onSwitchProject((e.currentTarget as HTMLSelectElement).value)}
				class="studio-select w-full"
			>
				{#each projects as p (p.id)}
					<option value={p.id}>{p.title}</option>
				{/each}
			</select>
		{/if}
	</div>

	{#if activeProject}
		<div class="flex-1 space-y-1.5 overflow-y-auto p-2">
			{#if isProjectScopedStation}
				<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] px-2 py-1.5 text-[10px] text-[var(--ink-label)]">
					{activeStation === 'splits' ? 'Splits' : 'OCME Cloud'} applies to the whole project.
				</div>
			{/if}
			{#each activeProject.scenes as sc (sc.id)}
				{const selected = $derived(selectedSceneId === sc.id)}
				<button
					type="button"
					aria-current={selected ? 'true' : undefined}
					onclick={() => onSelectScene(sc.id)}
					class="w-full rounded-[6px] border p-2 text-left transition-colors {selected
						? 'border-[var(--accent-primary-border)] bg-[var(--state-active)]'
						: 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:border-[var(--border-panel)]'} {isProjectScopedStation
						? 'opacity-70'
						: ''}"
				>
					<div class="flex items-center justify-between font-mono text-[10px]">
						<span class="text-[var(--accent-primary-ink)]">
							0{sc.index + 1} · {sc.bpm} BPM
						</span>
						<span class="text-[var(--ink-label)]">{sc.musicalKey}</span>
					</div>
					<div class="mt-0.5 text-[11px] font-semibold text-[var(--ink-bright)]">{sc.title}</div>
					<div class="mt-0.5 text-[10px] text-[var(--ink-label)]">{sc.genre} · {sc.paletteId}</div>
					<div class="mt-1.5 flex items-center justify-between gap-2">
						<div class="flex gap-1">
							{#each sc.paletteAnchors as hex}
								<span class="h-1.5 w-3 rounded-sm" style="background: {hex}"></span>
							{/each}
						</div>
						{#if sc.renderedVisualPath}
							<span class="font-mono text-[9px] text-[var(--accent-ready-ink)]">READY</span>
						{/if}
					</div>
				</button>
			{/each}
		</div>
	{/if}

	<div class="border-t border-[var(--border-subtle)] p-2.5 font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
		<div>Host: {hostPlatform}/{hostArch} · {hwEncoder}</div>
		<div class="mt-0.5">
			Project: <span class="text-[var(--accent-primary-ink)]">{projectAssetCount} takes</span> · {projectReceiptCount} renders
		</div>
	</div>
</aside>

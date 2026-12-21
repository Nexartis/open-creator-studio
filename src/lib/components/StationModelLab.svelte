<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import StationHeader from '$lib/components/ui/StationHeader.svelte';
	import AssetTakeBin from '$lib/components/AssetTakeBin.svelte';
	import AethrMusicDeck from '$lib/components/AethrMusicDeck.svelte';
	import SystemSpeechPanel from './SystemSpeechPanel.svelte';
	import CloudVideoPanel from '$lib/components/CloudVideoPanel.svelte';
	import OcmeRemixSearchPanel from '$lib/components/OcmeRemixSearchPanel.svelte';
	import { DEFAULT_CUBI_SITE_URL } from '$lib/studio/config';
	import type {
		CreatorProject,
		LocalAssetRecord,
		OpenToolboxStatus,
		PalettePreset,
		StudioScene
	} from '$lib/studio/types';

	let {
		activeProject,
		activeScene,
		toolbox,
		projectAssets,
		palettes,
		labRemixSearchOpen = $bindable(false),
		preferOpenModel = $bindable(false),
		genPrompt = $bindable(''),
		editCaption = $bindable(''),
		editBpm = $bindable(118),
		generatingImage,
		generatingAudio,
		generatingVoice,
		scanningAssets,
		refiningPrompt,
		animatingAssetId,
		onToast,
		onReloadAll,
		onAssetCreated,
		onFileImport,
		onGenerateImage,
		onGenerateAudio,
		onGenerateVoice,
		onScanAssets,
		onRefineWithOllama,
		onToggleAssetHeart,
		onAddAssetToTimeline,
		onAnimateStill,
		onSaveSceneEdits,
		onApplyPalette
	}: {
		activeProject: CreatorProject | null;
		activeScene: StudioScene;
		toolbox: OpenToolboxStatus | null;
		projectAssets: LocalAssetRecord[];
		palettes: PalettePreset[];
		labRemixSearchOpen?: boolean;
		preferOpenModel?: boolean;
		genPrompt?: string;
		editCaption?: string;
		editBpm?: number;
		generatingImage: boolean;
		generatingAudio: boolean;
		generatingVoice: boolean;
		scanningAssets: boolean;
		refiningPrompt: boolean;
		animatingAssetId: string | null;
		onToast: (msg: string) => void;
		onReloadAll: () => Promise<void>;
		onAssetCreated: (asset: LocalAssetRecord) => void;
		onFileImport: (event: Event) => Promise<void>;
		onGenerateImage: () => Promise<void>;
		onGenerateAudio: () => Promise<void>;
		onGenerateVoice: () => Promise<void>;
		onScanAssets: () => Promise<void>;
		onRefineWithOllama: () => Promise<void>;
		onToggleAssetHeart: (asset: LocalAssetRecord) => Promise<void>;
		onAddAssetToTimeline: (asset: LocalAssetRecord, busOverride?: 'music' | 'voice' | 'sfx') => Promise<void>;
		onAnimateStill: (asset: LocalAssetRecord) => Promise<void>;
		onSaveSceneEdits: () => Promise<void>;
		onApplyPalette: (preset: PalettePreset) => Promise<void>;
	} = $props();

	const speech = $derived(toolbox?.capabilities.find((cap) => cap.id === 'macos-say'));
	let readinessCollapsed = $state(false);
	let registryCollapsed = $state(true);
	let registryModality = $state<string>('all');
	let refreshingToolbox = $state(false);
	let sceneSettingsCollapsed = $state(false);

	let curatedModels = $derived(toolbox?.modelRegistry?.curated ?? []);
	let declarativeEngines = $derived(toolbox?.modelRegistry?.declarativeEngines ?? []);
	let filteredCurated = $derived(
		registryModality === 'all'
			? curatedModels
			: curatedModels.filter((m) =>
					registryModality === 'post'
						? ['stems', 'upscale-audio', 'enhance-video', 'audio-qa', 'llm'].includes(m.modality)
						: m.modality === registryModality
				)
	);

	async function handleRefreshToolbox() {
		refreshingToolbox = true;
		try {
			await onReloadAll();
			onToast('Refreshed local model & service readiness.');
		} finally {
			refreshingToolbox = false;
		}
	}
</script>

<div class="space-y-4">
	<StationHeader
		title="Station 1 · Open Model Lab & Media Ingest"
		subtitle="Start with a local song, generate images, voice and motion, or connect a cloud provider. Check each engine before you generate."
	>
		{#snippet actions()}
			<button
				type="button"
				data-testid="lab-remix-search-toggle"
				data-oaei-target="ocme-remix-search"
				aria-expanded={labRemixSearchOpen}
				onclick={() => (labRemixSearchOpen = !labRemixSearchOpen)}
				class="studio-btn {labRemixSearchOpen ? 'studio-btn-accent' : ''}"
			>
				<svg
					class="h-3.5 w-3.5"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="1.8"
					stroke-linecap="round"
					stroke-linejoin="round"
					aria-hidden="true"
				>
					<circle cx="11" cy="11" r="7" />
					<path d="m20 20-3.5-3.5" />
					<path d="M11 8v6M8 11h6" />
				</svg>
				<span>{labRemixSearchOpen ? 'Hide OCME Remix Search' : 'OCME Remix Search'}</span>
			</button>
			<label
				class="studio-btn cursor-pointer focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-[var(--accent-primary)]"
				data-oaei-target="import-local-media"
			>
				<svg
					class="h-3.5 w-3.5"
					viewBox="0 0 16 16"
					fill="none"
					stroke="currentColor"
					stroke-width="1.6"
					stroke-linecap="round"
					stroke-linejoin="round"
					aria-hidden="true"
				>
					<path d="M8 3v10M3 8h10" />
				</svg>
				<span>Import Local Media</span>
				<input
					type="file"
					accept=".png,.jpg,.jpeg,.webp,.mp4,.webm,.mov,.wav,.m4a,.mp3,.flac"
					onchange={onFileImport}
					class="sr-only"
				/>
			</label>
		{/snippet}
	</StationHeader>

	{#if labRemixSearchOpen}
		<div data-oaei-target="ocme-remix-panel">
			<OcmeRemixSearchPanel
				projectId={activeProject?.id ?? null}
				sceneId={activeScene.id}
				cubiSiteUrl={activeProject?.cubiSiteUrl || DEFAULT_CUBI_SITE_URL}
				{onToast}
				onImported={onReloadAll}
			/>
		</div>
	{/if}

	<!-- Full-Song Music Deck (AethrMusik MCP + Local ACE-Step 1.5) -->
	{#if activeProject}
		{#key activeProject.id}
		<AethrMusicDeck
			{activeProject}
			{activeScene}
			{toolbox}
			{onAssetCreated}
			{onToast}
		/>
		{/key}
	{/if}

	<!-- Cloud Video (creator's own fal key, @open-creator-studio/media-generation package) -->
	{#key activeProject?.id}
 <CloudVideoPanel projectId={activeProject?.id??null} sceneId={activeScene?.id??null} {projectAssets} {onReloadAll} />
 {/key}

	<!-- Visual & Beat Loop Generator Bar -->
	<div class="studio-panel" data-oaei-target="model-lab-generator">
		<div class="studio-panel-head">
			<div>
				<div class="studio-panel-title">Generate Local Take (Zero Cloud Lock-In)</div>
				<div class="studio-panel-sub">
					Generates keyframes, Ken Burns motion clips, or beat-locked WAV loops into your local Take Bin.
				</div>
			</div>
			<label class="flex cursor-pointer items-center gap-1.5 text-[10px] text-[var(--ink-muted)]">
				<input type="checkbox" bind:checked={preferOpenModel} />
				<span>Prefer local GGUF model (sd-cli / sa3) if installed</span>
			</label>
		</div>
		<div class="space-y-3 p-3.5">
			<textarea
				aria-label="Generation prompt"
				bind:value={genPrompt}
				rows="2"
				placeholder="Describe your keyframe, video motion, or audio loop…"
				class="studio-input resize-none font-mono"
			></textarea>
			<div class="flex flex-wrap items-center gap-2">
				<button
					type="button"
					data-oaei-target="generate-keyframe"
					disabled={generatingImage}
					onclick={onGenerateImage}
					class="studio-btn studio-btn-primary"
				>
					{generatingImage ? 'Generating Keyframe…' : 'Generate 16:9 Keyframe ($0)'}
				</button>
				<button
					type="button"
					data-oaei-target="generate-audio"
					disabled={generatingAudio}
					onclick={onGenerateAudio}
					class="studio-btn studio-btn-accent"
				>
					{generatingAudio ? 'Generating Audio…' : `Generate 5s Audio Loop (${activeScene.bpm} BPM)`}
				</button>
				<button
					type="button"
					data-testid="generate-voice-btn"
					disabled={generatingVoice}
					onclick={onGenerateVoice}
					class="studio-btn"
				>
					{generatingVoice ? 'Synthesizing Voice…' : 'Generate Voice Cue (Kokoro $0)'}
				</button>
				<button
					type="button"
					data-testid="scan-assets-btn"
					disabled={scanningAssets}
					onclick={onScanAssets}
					class="studio-btn"
				>
					{scanningAssets ? 'Scanning…' : 'Rescan Project Folder'}
				</button>
				{#if toolbox?.capabilities.find((c) => c.id === 'ollama')?.ready}
					<button
						type="button"
						disabled={refiningPrompt}
						onclick={onRefineWithOllama}
						class="studio-btn"
					>
						{refiningPrompt ? 'Refining…' : 'Refine with Local Ollama'}
					</button>
				{/if}
			</div>
		</div>
	</div>

	{#if activeProject && activeScene && speech}
		{#key activeScene.id}
			<SystemSpeechPanel projectId={activeProject.id} sceneId={activeScene.id} capability={speech} {onAssetCreated} />
		{/key}
	{/if}

	<!-- Asset Take Bin -->
	<AssetTakeBin
		assets={projectAssets}
		{animatingAssetId}
		onToggleHeart={onToggleAssetHeart}
		onAddToTimeline={onAddAssetToTimeline}
		onAnimateStill={onAnimateStill}
	/>

	<!-- Open-Model Local Engine Readiness Grid -->
	{#if toolbox}
		<div class="studio-panel">
			<div class="studio-panel-head">
				<div>
					<div class="studio-panel-title">
						Open-Source Local Model &amp; Tool Readiness ({toolbox.readyCount}/{toolbox.totalCount} Ready)
					</div>
					<div class="studio-panel-sub">
						Auto-discovered on macOS Apple Silicon (Metal/VideoToolbox), Linux (Vulkan/VA-API), &amp; Windows 11.
					</div>
				</div>
				<div class="flex items-center gap-2">
					<span class="hidden font-mono text-[10px] text-[var(--ink-label)] @lg:inline">
						Models: {toolbox.modelsRoot}
					</span>
					<button
						type="button"
						data-testid="refresh-toolbox-btn"
						disabled={refreshingToolbox}
						onclick={handleRefreshToolbox}
						class="studio-btn studio-btn-sm"
					>
						{refreshingToolbox ? 'Probing…' : 'Refresh Probe'}
					</button>
					<button
						type="button"
						aria-expanded={!readinessCollapsed}
						onclick={() => (readinessCollapsed = !readinessCollapsed)}
						class="studio-btn studio-btn-sm"
					>
						{readinessCollapsed ? 'Expand' : 'Collapse'}
					</button>
				</div>
			</div>
			{#if !readinessCollapsed}
				<div class="space-y-3 p-3">
					<div class="grid gap-2.5 @md:grid-cols-2 @3xl:grid-cols-3">
						{#each toolbox.capabilities as cap (cap.id)}
							<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
								<div class="flex items-center justify-between gap-2">
									<span class="text-[11px] font-semibold text-[var(--ink-bright)]">{cap.name}</span>
									<span class="studio-pill {cap.ready ? 'studio-pill-ready' : ''}">
										{cap.ready ? 'READY' : cap.binaryReady && !cap.modelsReady ? 'NO WEIGHTS' : 'OPTIONAL'}
									</span>
								</div>
								<div class="mt-1 font-mono text-[9px] text-[var(--accent-primary-ink)]">
									{cap.backend} · {cap.license}
								</div>
								<p class="mt-1.5 text-[10px] text-[var(--ink-muted)]">{cap.notes}</p>
								{#if !cap.ready && cap.installHint}
									<p class="mt-1 font-mono text-[9px] text-[var(--ink-label)]">Hint: {cap.installHint}</p>
								{/if}
							</div>
						{/each}
					</div>

					{#if toolbox.modelRegistry}
						<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2.5">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<div class="text-[11px] font-semibold text-[var(--ink-bright)]">
									Local model catalog ({toolbox.modelRegistry.readyCurated}/{toolbox.modelRegistry.totalCurated} detected · {declarativeEngines.length} engines.d)
								</div>
								<div class="flex flex-wrap items-center gap-1.5">
									{#each ['all', 'music', 'video', 'image', 'voice', 'dialogue', 'sfx', 'post'] as mod (mod)}
										<button
											type="button"
											onclick={() => {
												registryModality = mod;
												registryCollapsed = false;
											}}
											class="studio-btn studio-btn-sm {registryModality === mod && !registryCollapsed ? 'studio-btn-accent' : ''}"
										>
											{mod.toUpperCase()}
										</button>
									{/each}
									<button
										type="button"
										onclick={() => (registryCollapsed = !registryCollapsed)}
										class="studio-btn studio-btn-sm"
									>
										{registryCollapsed ? 'Show Catalog' : 'Hide Catalog'}
									</button>
								</div>
							</div>

							{#if !registryCollapsed}
								<div class="mt-2.5 grid gap-2 @md:grid-cols-2 @3xl:grid-cols-3">
									{#each filteredCurated as model (model.id)}
										<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
											<div class="flex items-center justify-between gap-1.5">
												<span class="text-[10px] font-semibold text-[var(--ink-bright)]">{model.name}</span>
												<span class="studio-pill {model.ready ? 'studio-pill-ready' : ''}">
													{!model.mcpTool ? 'Catalog only' : model.ready ? 'Detected' : model.runtime === 'http-loopback' ? 'Check service' : 'Setup needed'}
												</span>
											</div>
											<div class="mt-1 font-mono text-[9px] text-[var(--ink-label)]">
												{model.modality} · {model.runtime} · ~{model.vramFootprintGb} GB VRAM
												{#if model.mcpTool} · MCP: <code>{model.mcpTool}</code>{/if}
											</div>
											<div class="mt-1 flex flex-wrap gap-1">
												{#each model.capabilities as c (c)}
													<span class="rounded bg-black/30 px-1.5 py-0.5 font-mono text-[8px] text-[var(--ink-muted)]">{c}</span>
												{/each}
											</div>
											<details class="mt-2 text-[11px] leading-relaxed text-[var(--ink-label)]">
												<summary class="cursor-pointer text-[var(--ink-bright)]">{model.ready ? 'Engine details' : 'What’s needed'}</summary>
												<p class="mt-1">{model.notes}</p>
												{#if !model.mcpTool}
													<p>There is no registered Collab tool for this model.</p>
												{:else if model.runtime === 'http-loopback'}
													<p>Check the local service or command-line runtime using Refresh Probe.</p>
												{:else}
													<p>Runtime {model.binaryReady ? 'detected' : 'missing'} · Model files {model.modelsReady ? 'detected' : 'missing'}</p>
												{/if}
												{#if !model.ready && model.installHint}<p class="break-words">{model.installHint}</p>{/if}
												<p>License · {model.license}</p>
											</details>
										</div>
									{/each}
									{#each declarativeEngines as eng (eng.manifest.id)}
										<div class="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
											<div class="flex items-center justify-between gap-1.5">
												<span class="text-[10px] font-semibold text-[var(--ink-bright)]">{eng.manifest.displayName} (engines.d)</span>
												<span class="studio-pill {eng.ready ? 'studio-pill-ready' : ''}">{eng.ready ? 'Detected' : 'Setup needed'}</span>
											</div>
											<div class="mt-1 font-mono text-[9px] text-[var(--ink-label)]">
												{eng.manifest.category} · {eng.manifest.transport.type} · {eng.manifest.parameters.length} params
											</div>
										</div>
									{/each}
								</div>
							{/if}
						</div>
					{/if}
				</div>
			{/if}
		</div>
	{/if}

	<!-- Scene Properties & Palette Presets -->
	<div class="studio-panel" data-oaei-target="scene-inspector">
		<div class="studio-panel-head">
			<div class="studio-panel-title">Scene Settings &amp; Palette Presets · {activeScene.title}</div>
			<div class="flex items-center gap-1.5">
				<button type="button" onclick={onSaveSceneEdits} class="studio-btn studio-btn-sm studio-btn-primary">
					Save Scene
				</button>
				<button
					type="button"
					aria-expanded={!sceneSettingsCollapsed}
					onclick={() => (sceneSettingsCollapsed = !sceneSettingsCollapsed)}
					class="studio-btn studio-btn-sm"
				>
					{sceneSettingsCollapsed ? 'Expand' : 'Collapse'}
				</button>
			</div>
		</div>
		{#if !sceneSettingsCollapsed}
			<div class="space-y-3 p-3.5">
				<div class="grid gap-3 @md:grid-cols-3">
					<label class="block @md:col-span-2">
						<span class="studio-field-label">On-Screen Caption Cue</span>
						<input type="text" bind:value={editCaption} class="studio-input mt-1" />
					</label>
					<label class="block">
						<span class="studio-field-label">Tempo (BPM)</span>
						<input
							type="number"
							min="60"
							max="200"
							bind:value={editBpm}
							class="studio-input mt-1 font-mono tabular-nums"
						/>
					</label>
				</div>
				<div class="grid gap-2 @sm:grid-cols-2 @xl:grid-cols-5">
					{#each palettes as preset (preset.id)}
						<button
							type="button"
							onclick={() => onApplyPalette(preset)}
							class="rounded-[6px] border p-2 text-left transition-colors {activeScene.paletteId === preset.id
								? 'border-[var(--accent-primary-border)] bg-[var(--state-active)]'
								: 'border-[var(--border-subtle)] bg-[var(--bg-toolbar)] hover:border-[var(--border-panel)]'}"
						>
							<div class="text-[11px] font-semibold text-[var(--ink-bright)]">{preset.name}</div>
							<div class="mt-1.5 flex gap-1">
								{#each preset.anchors as hex}
									<span class="h-3 flex-1 rounded-sm border border-white/10" style="background-color: {hex}"></span>
								{/each}
							</div>
						</button>
					{/each}
				</div>
			</div>
		{/if}
	</div>
</div>

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import BeatCanvasPreview from '$lib/components/BeatCanvasPreview.svelte';
	import type {
		CreatorProject,
		PalettePreset,
		RenderReceipt,
		SplitCollaborator
	} from '$lib/studio/types';

	type StationId = 'project' | 'editor' | 'audio' | 'splits' | 'publish';

	const STATIONS: Array<{ id: StationId; label: string; key: string; hint: string }> = [
		{ id: 'project', label: 'Project Lab', key: 'Alt+1', hint: 'Scenes, Prompts & Media Root' },
		{ id: 'editor', label: 'Beat-Grid Editor', key: 'Alt+2', hint: 'Visualizer & $0 BT.709 Proof' },
		{ id: 'audio', label: 'Audio & Loudness', key: 'Alt+3', hint: 'LUFS, AAC Proxy & Peaks' },
		{ id: 'splits', label: 'Splits & Rights', key: 'Alt+4', hint: 'Exact 10,000-bps Hamilton' },
		{ id: 'publish', label: 'Publish to Cubi v2', key: 'Alt+5', hint: 'MCP & Rendition Upload' }
	];

	let activeStation = $state<StationId>('editor');
	let health = $state<Record<string, any> | null>(null);
	let projects = $state<CreatorProject[]>([]);
	let palettes = $state<PalettePreset[]>([]);
	let receipts = $state<RenderReceipt[]>([]);
	let genModels = $state<Array<Record<string, any>>>([]);
	let selectedSceneId = $state<string>('sc-01-music-video');

	// Scene editor inputs
	let editCaption = $state('');
	let editBpm = $state(118);

	// Render state
	let renderingProof = $state(false);
	let renderError = $state<string | null>(null);
	let statusToast = $state<string | null>(null);
	let peaksPreview = $state<number[]>([]);

	// Splits state
	let splitDrafts = $state<SplitCollaborator[]>([]);
	let splitAllocations = $state<Array<{ id: string; label?: string; did?: string; basisPoints: number; percentage: number }>>([]);
	let splitError = $state<string | null>(null);

	// Creator Cubi v2 Publish Station state
	let cubiSiteUrl = $state('https://dev.creatorcubi.link');
	let cubiTokenInput = $state('');
	let cubiProbing = $state(false);
	let cubiProbeResult = $state<Record<string, any> | null>(null);
	let cubiContentDid = $state('');
	let cubiUploading = $state(false);
	let cubiUploadResult = $state<Record<string, any> | null>(null);

	let activeProject = $derived(projects[0] ?? null);
	let activeScene = $derived(
		activeProject?.scenes.find((s) => s.id === selectedSceneId) ?? activeProject?.scenes[0] ?? null
	);

	function showToast(msg: string) {
		statusToast = msg;
		setTimeout(() => {
			if (statusToast === msg) statusToast = null;
		}, 3800);
	}

	function syncInputsFromSelection() {
		if (activeScene) {
			editCaption = activeScene.captionCue;
			editBpm = activeScene.bpm;
			if (activeScene.peaksPath) {
				void loadPeaks(activeScene.peaksPath);
			} else {
				peaksPreview = [];
			}
		}
		if (activeProject) {
			cubiSiteUrl = activeProject.cubiSiteUrl || 'https://dev.creatorcubi.link';
			splitDrafts = activeProject.splits.map((s) => ({ ...s }));
			void recalculateSplits(splitDrafts);
		}
	}

	async function loadPeaks(peaksPath: string) {
		try {
			const res = await fetch(`/api/media?path=${encodeURIComponent(peaksPath)}`);
			if (res.ok) {
				const data = (await res.json()) as { peaks?: number[] };
				peaksPreview = data.peaks ?? [];
			}
		} catch {
			peaksPreview = [];
		}
	}

	async function loadAll() {
		const [hRes, pRes] = await Promise.all([
			fetch('/api/health').then((r) => r.json()),
			fetch('/api/projects').then((r) => r.json())
		]);
		health = hRes;
		projects = pRes.projects ?? [];
		palettes = pRes.palettes ?? [];
		receipts = pRes.receipts ?? [];
		genModels = pRes.generationModels ?? [];
		syncInputsFromSelection();
	}

	async function applyPaletteToScene(preset: PalettePreset) {
		if (!activeProject || !activeScene) return;
		const res = await fetch('/api/projects', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				projectId: activeProject.id,
				sceneId: activeScene.id,
				expectedRevision: activeProject.revision,
				patch: {
					paletteId: preset.id,
					paletteAnchors: [...preset.anchors]
				}
			})
		}).then((r) => r.json());
		if (res.ok && res.project) {
			projects = projects.map((p) => (p.id === res.project.id ? res.project : p));
			showToast(`Applied ${preset.name} to "${activeScene.title}" (rev ${res.project.revision})`);
		} else {
			showToast(`Update refused: ${res.error}`);
		}
	}

	async function saveSceneEdits() {
		if (!activeProject || !activeScene) return;
		const res = await fetch('/api/projects', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				projectId: activeProject.id,
				sceneId: activeScene.id,
				expectedRevision: activeProject.revision,
				patch: {
					captionCue: editCaption.trim(),
					bpm: Math.max(60, Math.min(200, Number(editBpm) || activeScene.bpm))
				}
			})
		}).then((r) => r.json());
		if (res.ok && res.project) {
			projects = projects.map((p) => (p.id === res.project.id ? res.project : p));
			showToast(`Saved scene "${activeScene.title}" (rev ${res.project.revision})`);
		} else {
			showToast(`Save refused: ${res.error}`);
		}
	}

	async function triggerProofRender() {
		if (!activeProject || !activeScene) return;
		renderingProof = true;
		renderError = null;
		try {
			const res = await fetch('/api/render/proof', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId: activeProject.id,
					sceneId: activeScene.id,
					durationSeconds: 5
				})
			}).then((r) => r.json());
			if (!res.ok) {
				renderError = res.error ?? 'render_failed';
			} else {
				showToast(
					`Rendered 5s BT.709 proof + .m4a + peaks.json (${res.receipt.elapsedSeconds}s · ${res.receipt.encoder})`
				);
				await loadAll();
			}
		} finally {
			renderingProof = false;
		}
	}

	async function recalculateSplits(list: SplitCollaborator[]) {
		splitError = null;
		try {
			const res = await fetch('/api/splits/allocate', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					participants: list.map((s) => ({
						id: s.id,
						label: s.label,
						did: s.did || undefined,
						weight: Number(s.weight) || 0
					}))
				})
			}).then((r) => r.json());
			if (res.ok) {
				splitAllocations = res.allocations;
			} else {
				splitError = res.error ?? 'split_error';
			}
		} catch (err) {
			splitError = err instanceof Error ? err.message : String(err);
		}
	}

	function addCollaborator() {
		const idx = splitDrafts.length + 1;
		splitDrafts = [
			...splitDrafts,
			{ id: `collab-${idx}`, label: `Collaborator ${idx}`, role: 'Contributor', weight: 10 }
		];
		void recalculateSplits(splitDrafts);
	}

	async function saveSplitsToProject() {
		if (!activeProject) return;
		await recalculateSplits(splitDrafts);
		if (splitError) return;
		const res = await fetch('/api/projects', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				projectId: activeProject.id,
				expectedRevision: activeProject.revision,
				patch: { splits: splitDrafts }
			})
		}).then((r) => r.json());
		if (res.ok && res.project) {
			projects = projects.map((p) => (p.id === res.project.id ? res.project : p));
			showToast(`Saved 10,000-bps split sheet (rev ${res.project.revision})`);
		} else {
			showToast(`Split save failed: ${res.error}`);
		}
	}

	async function probeCubi() {
		cubiProbing = true;
		cubiProbeResult = null;
		try {
			if (activeProject && activeProject.cubiSiteUrl !== cubiSiteUrl.trim()) {
				const saved = await fetch('/api/projects', {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						projectId: activeProject.id,
						expectedRevision: activeProject.revision,
						patch: { cubiSiteUrl: cubiSiteUrl.trim() }
					})
				}).then((r) => r.json());
				if (saved.ok && saved.project) {
					projects = projects.map((p) => (p.id === saved.project.id ? saved.project : p));
				}
			}
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'probe', siteUrl: cubiSiteUrl.trim() })
			}).then((r) => r.json());
			cubiProbeResult = res;
			showToast(
				res.ok
					? `Connected to ${res.origin} (${res.mcpTools?.length ?? 0} MCP tools)`
					: `Probe failed: ${res.error ?? 'unreachable'}`
			);
		} finally {
			cubiProbing = false;
		}
	}

	async function saveCubiToken() {
		if (!cubiTokenInput.trim()) return;
		const res = await fetch('/api/publish/cubi', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'save_token', token: cubiTokenInput })
		}).then((r) => r.json());
		cubiTokenInput = '';
		showToast(res.ok ? `Sentinel token stored in ${res.backend}` : `Keyring save failed: ${res.error}`);
		await loadAll();
	}

	async function uploadRendition(
		localFilePath: string,
		hint: 'video_proxy' | 'audio_proxy' | 'peaks_json',
		fileHash?: string
	) {
		if (!cubiContentDid.trim()) {
			showToast('Enter a Content DID from your Creator Cubi v2 release first.');
			return;
		}
		cubiUploading = true;
		cubiUploadResult = null;
		try {
			const res = await fetch('/api/publish/cubi', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'upload_rendition',
					siteUrl: cubiSiteUrl.trim(),
					localFilePath,
					hint,
					contentDid: cubiContentDid.trim(),
					fileHash
				})
			}).then((r) => r.json());
			cubiUploadResult = res;
			showToast(res.ok ? `Uploaded ${hint} to Creator Cubi v2!` : `Upload returned HTTP ${res.status ?? 400}`);
		} finally {
			cubiUploading = false;
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.altKey && !e.ctrlKey && !e.metaKey) {
			const idx = Number(e.key) - 1;
			if (idx >= 0 && idx < STATIONS.length) {
				e.preventDefault();
				activeStation = STATIONS[idx].id;
			}
		}
	}

	onMount(() => {
		const params = new URLSearchParams(window.location.search);
		const st = params.get('station') as StationId | null;
		if (st && STATIONS.some((s) => s.id === st)) activeStation = st;
		void loadAll();
	});
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="flex h-screen w-screen flex-col bg-[var(--studio-canvas)] text-[var(--studio-ink)]">
	<!-- Top Studio Navigation Dock (single-line responsive for tiled Hyprland & widescreen macOS) -->
	<header
		data-testid="studio-header"
		class="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--studio-border)] bg-[var(--studio-surface)] px-3 py-2"
	>
		<div class="flex shrink-0 items-center gap-2.5">
			<div
				class="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--studio-gold)]/45 bg-[var(--studio-gold-soft)] text-[11px] font-bold tracking-wider text-[var(--studio-gold)]"
			>
				OC
			</div>
			<div class="min-w-0">
				<div class="truncate text-xs font-semibold tracking-tight whitespace-nowrap">Open Creator Studio</div>
				<div class="hidden truncate text-[10px] text-[var(--studio-ink-muted)] xl:block">
					{activeProject ? `${activeProject.title} · MIT · rev ${activeProject.revision}` : 'Cross-Platform Creator Studio'}
				</div>
			</div>
		</div>

		<nav class="flex min-w-0 items-center gap-1 overflow-x-auto" aria-label="Studio stations">
			{#each STATIONS as st (st.id)}
				<button
					type="button"
					data-testid={`station-tab-${st.id}`}
					onclick={() => (activeStation = st.id)}
					class="shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors {activeStation === st.id
						? 'bg-[var(--studio-raised)] text-[var(--studio-ink)] ring-1 ring-[var(--studio-gold)]/55'
						: 'text-[var(--studio-ink-muted)] hover:bg-[var(--studio-card)] hover:text-[var(--studio-ink-soft)]'}"
					title={`${st.hint} (${st.key})`}
				>
					<span>{st.label}</span>
					<span class="ml-1 text-[10px] opacity-45">{st.key.replace('Alt+', '')}</span>
				</button>
			{/each}
		</nav>

		<div class="hidden shrink-0 items-center gap-1.5 text-[10px] lg:flex">
			{#if health}
				<span
					class="rounded-full border border-[var(--studio-border)] bg-[var(--studio-card)] px-2 py-0.5 whitespace-nowrap text-[var(--studio-ink-soft)]"
				>
					{health.platform}/{health.arch} · {health.hardwareAcceleration}
				</span>
				<span
					class="rounded-full border px-2 py-0.5 whitespace-nowrap {health.cubiAuth?.configured
						? 'border-[var(--studio-emerald)]/40 bg-[var(--studio-emerald-soft)] text-[var(--studio-emerald)]'
						: 'border-[var(--studio-sky)]/40 bg-[var(--studio-sky-soft)] text-[var(--studio-sky)]'}"
				>
					{health.cubiAuth?.configured ? `Cubi Auth (${health.cubiAuth.source})` : 'MIT Open Source'}
				</span>
			{/if}
		</div>
	</header>

	{#if statusToast}
		<div
			class="fixed right-5 bottom-5 z-50 rounded-lg border border-[var(--studio-gold)]/45 bg-[var(--studio-raised)] px-4 py-2.5 text-xs font-medium text-[var(--studio-ink)] shadow-xl"
		>
			{statusToast}
		</div>
	{/if}

	<!-- Main Workspace Body -->
	<div class="flex min-h-0 flex-1">
		<!-- Left Scene Rail -->
		<aside
			class="flex w-56 shrink-0 flex-col border-r border-[var(--studio-border)] bg-[var(--studio-surface)]/70 lg:w-68"
		>
			<div class="border-b border-[var(--studio-border)] px-3.5 py-3">
				<div class="text-[11px] font-semibold tracking-wider text-[var(--studio-ink-muted)] uppercase">
					Session Scenes
				</div>
				<div class="mt-0.5 text-xs text-[var(--studio-ink-soft)]">
					{activeProject?.title ?? 'Loading…'}
				</div>
			</div>
			<div class="flex-1 space-y-2 overflow-y-auto p-3">
				{#if activeProject}
					{#each activeProject.scenes as sc (sc.id)}
						<button
							type="button"
							onclick={() => {
								selectedSceneId = sc.id;
								syncInputsFromSelection();
							}}
							class="w-full rounded-lg border p-3 text-left transition-all {selectedSceneId === sc.id
								? 'border-[var(--studio-gold)]/65 bg-[var(--studio-raised)]'
								: 'border-[var(--studio-border)] bg-[var(--studio-card)] hover:border-[var(--studio-border-strong)]'}"
						>
							<div class="flex items-center justify-between">
								<span class="font-mono text-[11px] text-[var(--studio-gold)]">
									0{sc.index + 1} · {sc.bpm} BPM
								</span>
								<span class="text-[10px] text-[var(--studio-ink-muted)]">{sc.musicalKey}</span>
							</div>
							<div class="mt-1 text-sm font-medium text-[var(--studio-ink)]">{sc.title}</div>
							<div class="mt-0.5 text-[11px] text-[var(--studio-ink-muted)]">
								{sc.genre} · {sc.paletteId}
							</div>
							<div class="mt-2 flex items-center gap-1">
								{#each sc.paletteAnchors as hex}
									<span
										class="h-2.5 w-5 rounded-sm border border-white/10"
										style="background-color: {hex}"
										title={hex}
									></span>
								{/each}
								{#if sc.renderedVisualPath}
									<span class="ml-auto text-[10px] text-[var(--studio-emerald)]">Proof Ready</span>
								{/if}
							</div>
						</button>
					{/each}
				{/if}
			</div>
			<div class="border-t border-[var(--studio-border)] p-3 text-[11px] text-[var(--studio-ink-muted)]">
				<div class="truncate">
					Media Root: <span class="font-mono text-[var(--studio-ink-soft)]">{health?.mediaRoot?.path ?? '~/Media/open-creator-studio'}</span>
				</div>
				<div class="mt-1">
					Models Catalog: <span class="text-[var(--studio-sky)]">{genModels.length} profiles</span>
				</div>
			</div>
		</aside>

		<!-- Right Active Station Surface -->
		<main class="min-w-0 flex-1 overflow-y-auto p-6">
			{#if activeStation === 'project' && activeScene}
				<div class="mx-auto max-w-5xl space-y-5">
					<div>
						<h1 class="text-xl font-semibold">Station 1 · Project &amp; Media Lab</h1>
						<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">
							Local-first SQLite project state with optimistic revision fencing (<code>409</code>) — edit scene tempo, captions, and palette themes.
						</p>
					</div>

					<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-5">
						<div class="font-mono text-xs text-[var(--studio-gold)]">
							SCENE 0{activeScene.index + 1} · {activeScene.category.toUpperCase()} · {activeScene.musicalKey}
						</div>
						<h2 class="mt-1 text-lg font-semibold">{activeScene.title}</h2>

						<div class="mt-4 grid gap-4 md:grid-cols-3">
							<label class="block md:col-span-2">
								<span class="text-[11px] font-semibold text-[var(--studio-ink-muted)] uppercase">On-Screen Caption Cue</span>
								<input
									type="text"
									bind:value={editCaption}
									data-testid="scene-caption-input"
									class="mt-1.5 w-full rounded-md border border-[var(--studio-border-strong)] bg-[var(--studio-inset)] px-3 py-2 text-xs text-[var(--studio-ink)]"
								/>
							</label>
							<label class="block">
								<span class="text-[11px] font-semibold text-[var(--studio-ink-muted)] uppercase">Tempo (BPM)</span>
								<input
									type="number"
									min="60"
									max="200"
									bind:value={editBpm}
									data-testid="scene-bpm-input"
									class="mt-1.5 w-full rounded-md border border-[var(--studio-border-strong)] bg-[var(--studio-inset)] px-3 py-2 font-mono text-xs text-[var(--studio-ink)]"
								/>
							</label>
						</div>

						<div class="mt-4 flex items-center justify-between">
							<p class="text-xs text-[var(--studio-ink-muted)]">{activeScene.productionNotes}</p>
							<button
								type="button"
								onclick={saveSceneEdits}
								class="rounded-md bg-[var(--studio-gold)] px-4 py-1.5 text-xs font-semibold text-black hover:brightness-110"
							>
								Save Scene Changes
							</button>
						</div>
					</div>

					<div class="space-y-3">
						<div class="text-xs font-semibold tracking-wider text-[var(--studio-ink-muted)] uppercase">
							Visual Palette Presets
						</div>
						<div class="grid gap-3 md:grid-cols-3 lg:grid-cols-5">
							{#each palettes as preset (preset.id)}
								<div
									class="flex flex-col justify-between rounded-xl border p-3.5 {activeScene.paletteId === preset.id
										? 'border-[var(--studio-gold)] bg-[var(--studio-raised)]'
										: 'border-[var(--studio-border)] bg-[var(--studio-card)]'}"
								>
									<div>
										<div class="text-xs font-semibold">{preset.name}</div>
										<div class="mt-1 text-[11px] text-[var(--studio-ink-muted)]">{preset.mood}</div>
										<div class="mt-2.5 flex gap-1">
											{#each preset.anchors as hex}
												<span class="h-4 flex-1 rounded-sm border border-white/10" style="background-color: {hex}"></span>
											{/each}
										</div>
									</div>
									<button
										type="button"
										onclick={() => applyPaletteToScene(preset)}
										class="mt-3 w-full rounded-md border border-[var(--studio-border-strong)] bg-[var(--studio-surface)] py-1 text-[11px] font-medium hover:border-[var(--studio-gold)] hover:text-[var(--studio-gold)]"
									>
										Apply {preset.name}
									</button>
								</div>
							{/each}
						</div>
					</div>
				</div>

			{:else if activeStation === 'editor' && activeProject && activeScene}
				<div class="mx-auto max-w-6xl space-y-5">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div>
							<h1 class="text-xl font-semibold">Station 2 · Beat-Grid &amp; Visual Editor</h1>
							<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">
								Live beat-locked visualizer and $0 local BT.709 H.264 MP4 + <code>.m4a</code> audio proxy + <code>peaks.json</code> renderer.
							</p>
						</div>
						<button
							type="button"
							disabled={renderingProof}
							onclick={triggerProofRender}
							class="rounded-lg bg-[var(--studio-gold)] px-4 py-2 text-xs font-semibold text-black shadow hover:brightness-110 disabled:opacity-40"
						>
							{renderingProof ? 'Rendering 5s BT.709 Proof…' : 'Render 5s BT.709 Proof + Audio Proxy ($0)'}
						</button>
					</div>

					{#if renderError}
						<div class="rounded-lg border border-[var(--studio-coral)]/50 bg-[var(--studio-coral-soft)] p-3 text-xs text-[var(--studio-coral)]">
							Render Error: {renderError}
						</div>
					{/if}

					<div class="grid gap-5 lg:grid-cols-12">
						<div class="space-y-3 lg:col-span-7">
							<BeatCanvasPreview scene={activeScene} projectTitle={activeProject.title} />

							<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-3.5">
								<div class="mb-2 flex items-center justify-between text-[11px] text-[var(--studio-ink-muted)]">
									<span class="font-semibold uppercase">Master Scene Beat-Grid</span>
									<span class="font-mono">{activeProject.bpmRange} · {activeProject.scenes.length} Scenes</span>
								</div>
								<div class="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
									{#each activeProject.scenes as sc}
										<button
											type="button"
											onclick={() => {
												selectedSceneId = sc.id;
												syncInputsFromSelection();
											}}
											class="rounded-md border p-2 text-left transition-all {selectedSceneId === sc.id
												? 'border-[var(--studio-gold)] ring-1 ring-[var(--studio-gold)]/50'
												: 'border-white/10 opacity-75 hover:opacity-100'}"
											style="background: linear-gradient(135deg, {sc.paletteAnchors[0] ?? '#111'}dd, {sc.paletteAnchors[2] ?? '#333'}44)"
										>
											<div class="font-mono text-[10px] text-white/80">0{sc.index + 1} · {sc.bpm} BPM</div>
											<div class="truncate text-xs font-semibold text-white">{sc.title}</div>
										</button>
									{/each}
								</div>
							</div>
						</div>

						<div class="space-y-4 lg:col-span-5">
							<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-4">
								<div class="font-mono text-[11px] text-[var(--studio-gold)]">
									ACTIVE SCENE · {activeScene.paletteId.toUpperCase()}
								</div>
								<div class="mt-1 text-base font-semibold">{activeScene.title}</div>
								<p class="mt-1.5 text-xs italic text-[var(--studio-ink-soft)]">
									“{activeScene.captionCue}”
								</p>
								<div class="mt-3 space-y-1.5 text-xs text-[var(--studio-ink-muted)]">
									<div><strong class="text-[var(--studio-ink-soft)]">Category:</strong> {activeScene.category}</div>
									<div><strong class="text-[var(--studio-ink-soft)]">Notes:</strong> {activeScene.productionNotes}</div>
								</div>
							</div>

							{#if activeScene.renderedVisualPath}
								<div class="rounded-xl border border-[var(--studio-emerald)]/35 bg-[var(--studio-card)] p-4">
									<div class="mb-2 flex items-center justify-between text-xs">
										<span class="font-semibold text-[var(--studio-emerald)]">Verified BT.709 Proof Clip</span>
										<span class="font-mono text-[10px] text-[var(--studio-ink-muted)]">48 kHz AAC + Peaks</span>
									</div>
									<video
										controls
										loop
										preload="metadata"
										src={`/api/media?path=${encodeURIComponent(activeScene.renderedVisualPath)}`}
										class="aspect-video w-full rounded-lg border border-white/10 bg-black"
									>
										<track kind="captions" />
									</video>
								</div>
							{/if}
						</div>
					</div>
				</div>

			{:else if activeStation === 'audio' && activeProject && activeScene}
				<div class="mx-auto max-w-5xl space-y-5">
					<div>
						<h1 class="text-xl font-semibold">Station 3 · Audio, Loudness &amp; Waveform Peaks</h1>
						<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">
							Creator Cubi v2 audio-ready exports: <code>.m4a</code> AAC 256k proxy + normalized <code>peaks.json</code> waveform + EBU R128 loudness targets.
						</p>
					</div>

					<div class="grid gap-4 md:grid-cols-3">
						<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-4">
							<div class="text-xs font-semibold text-[var(--studio-gold)] uppercase">Web Target</div>
							<div class="mt-2 font-mono text-lg font-semibold">{activeProject.targetLufs} LUFS</div>
							<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">Creator Cubi v2 streaming &amp; Bandcamp-grade loudness.</p>
						</div>
						<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-4">
							<div class="text-xs font-semibold text-[var(--studio-sky)] uppercase">Broadcast TV Target</div>
							<div class="mt-2 font-mono text-lg font-semibold">-23.0 LUFS</div>
							<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">EBU R128 linear broadcast delivery for Broadcaster Cubi v2.</p>
						</div>
						<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-4">
							<div class="text-xs font-semibold text-[var(--studio-emerald)] uppercase">Audio Proxy Status</div>
							<div class="mt-2 text-sm font-semibold">
								{activeScene.audioProxyPath ? 'AAC .m4a + peaks.json Ready' : 'Render a Proof in Station 2'}
							</div>
							<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">Ready for <code>PUT /api/workspace/renditions</code>.</p>
						</div>
					</div>

					{#if activeScene.audioProxyPath}
						<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-5 space-y-4">
							<div class="flex items-center justify-between text-xs">
								<span class="font-semibold text-[var(--studio-emerald)]">Companion Audio Proxy ({activeScene.title})</span>
								<span class="font-mono text-[10px] text-[var(--studio-ink-muted)]">AAC 256 kbps · 48 kHz</span>
							</div>
							<audio
								controls
								src={`/api/media?path=${encodeURIComponent(activeScene.audioProxyPath)}`}
								class="w-full"
							></audio>
							{#if peaksPreview.length > 0}
								<div>
									<div class="mb-2 text-[11px] text-[var(--studio-ink-muted)] uppercase">
										Normalized Waveform (<code>peaks.json</code> · {peaksPreview.length} bins)
									</div>
									<div class="flex h-20 items-end gap-[2px] rounded-lg border border-[var(--studio-border)] bg-[var(--studio-inset)] p-2">
										{#each peaksPreview.slice(0, 120) as p}
											<div
												class="flex-1 rounded-t-sm bg-[var(--studio-sky)]/80"
												style="height: {Math.max(8, Math.round(p * 100))}%"
											></div>
										{/each}
									</div>
								</div>
							{/if}
						</div>
					{/if}
				</div>

			{:else if activeStation === 'splits' && activeProject}
				<div class="mx-auto max-w-5xl space-y-5">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div>
							<h1 class="text-xl font-semibold">Station 4 · Exact 10,000-bps Split Sheet</h1>
							<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">
								Hamilton largest-remainder integer allocator (<code>@open-creator-studio/platform-ports</code>) guaranteeing exact <code>10,000 bps</code> (100.00%) for Creator Cubi v2 Stripe payouts &amp; Showrunner settlement.
							</p>
						</div>
						<div class="flex gap-2">
							<button
								type="button"
								onclick={addCollaborator}
								class="rounded-md border border-[var(--studio-border-strong)] bg-[var(--studio-card)] px-3 py-1.5 text-xs font-medium hover:border-[var(--studio-gold)]"
							>
								+ Add Collaborator
							</button>
							<button
								type="button"
								onclick={saveSplitsToProject}
								class="rounded-md bg-[var(--studio-gold)] px-4 py-1.5 text-xs font-semibold text-black hover:brightness-110"
							>
								Save Split Sheet
							</button>
						</div>
					</div>

					{#if splitError}
						<div class="rounded-lg border border-[var(--studio-coral)]/40 bg-[var(--studio-coral-soft)] p-3 text-xs text-[var(--studio-coral)]">
							{splitError}
						</div>
					{/if}

					<div class="overflow-hidden rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)]">
						<table class="w-full text-left text-xs">
							<thead class="border-b border-[var(--studio-border)] bg-[var(--studio-surface)] text-[11px] text-[var(--studio-ink-muted)] uppercase">
								<tr>
									<th class="px-4 py-2.5">Collaborator</th>
									<th class="px-4 py-2.5">Role</th>
									<th class="px-4 py-2.5">WebVH / OCME DID (optional)</th>
									<th class="px-4 py-2.5">Weight</th>
									<th class="px-4 py-2.5 text-right">Exact Allocation</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-[var(--studio-border)]">
								{#each splitDrafts as row, idx (row.id)}
									{@const alloc = splitAllocations.find((a) => a.id === row.id)}
									<tr>
										<td class="px-4 py-2.5">
											<input
												type="text"
												bind:value={row.label}
												oninput={() => recalculateSplits(splitDrafts)}
												class="w-full rounded border border-[var(--studio-border)] bg-[var(--studio-inset)] px-2 py-1 text-xs"
											/>
										</td>
										<td class="px-4 py-2.5">
											<input
												type="text"
												bind:value={row.role}
												class="w-full rounded border border-[var(--studio-border)] bg-[var(--studio-inset)] px-2 py-1 text-xs"
											/>
										</td>
										<td class="px-4 py-2.5">
											<input
												type="text"
												bind:value={row.did}
												placeholder="did:webvh:..."
												class="w-full rounded border border-[var(--studio-border)] bg-[var(--studio-inset)] px-2 py-1 font-mono text-[11px]"
											/>
										</td>
										<td class="px-4 py-2.5 w-28">
											<input
												type="number"
												min="1"
												bind:value={row.weight}
												oninput={() => recalculateSplits(splitDrafts)}
												class="w-full rounded border border-[var(--studio-border)] bg-[var(--studio-inset)] px-2 py-1 font-mono text-xs"
											/>
										</td>
										<td class="px-4 py-2.5 text-right font-mono text-[var(--studio-emerald)]">
											{alloc ? `${alloc.basisPoints} bps (${alloc.percentage.toFixed(2)}%)` : '—'}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				</div>

			{:else if activeStation === 'publish'}
				<div class="mx-auto max-w-5xl space-y-5">
					<div>
						<h1 class="text-xl font-semibold">Station 5 · Publish to Creator Cubi v2</h1>
						<p class="mt-1 text-xs text-[var(--studio-ink-muted)]">
							Connect to your Creator Cubi v2 instance via <code>/.well-known/mcp.json</code> + Sentinel Bearer JWT (OS keyring or <code>cubi-bridge</code> session) and upload renditions directly to <code>PUT /api/workspace/renditions</code>.
						</p>
					</div>

					<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-5 space-y-4">
						<div class="flex flex-wrap items-end gap-3">
							<label class="min-w-[260px] flex-1">
								<span class="text-[11px] font-semibold text-[var(--studio-ink-muted)] uppercase">Creator Cubi v2 Origin URL</span>
								<input
									type="url"
									bind:value={cubiSiteUrl}
									placeholder="https://dev.creatorcubi.link"
									class="mt-1.5 w-full rounded-md border border-[var(--studio-border-strong)] bg-[var(--studio-inset)] px-3 py-2 font-mono text-xs"
								/>
							</label>
							<button
								type="button"
								disabled={cubiProbing}
								onclick={probeCubi}
								class="rounded-md bg-[var(--studio-sky)] px-4 py-2 text-xs font-semibold text-black hover:brightness-110 disabled:opacity-40"
							>
								{cubiProbing ? 'Probing…' : 'Probe Creator Cubi v2'}
							</button>
						</div>

						{#if !health?.cubiAuth?.configured}
							<div class="rounded-lg border border-[var(--studio-amber)]/35 bg-[var(--studio-inset)] p-3.5 space-y-2">
								<div class="text-xs font-medium text-[var(--studio-amber)]">
									Optional: Store Sentinel Bearer Token in OS Keyring (or run <code>cubi-bridge login</code>)
								</div>
								<div class="flex gap-2">
									<input
										type="password"
										bind:value={cubiTokenInput}
										placeholder="Paste Sentinel JWT…"
										class="flex-1 rounded-md border border-[var(--studio-border-strong)] bg-black/50 px-3 py-1.5 font-mono text-xs"
									/>
									<button
										type="button"
										onclick={saveCubiToken}
										class="rounded-md border border-[var(--studio-gold)]/50 bg-[var(--studio-gold-soft)] px-3 py-1.5 text-xs font-medium text-[var(--studio-gold)]"
									>
										Save to Keyring
									</button>
								</div>
							</div>
						{/if}

						{#if cubiProbeResult}
							<div class="rounded-lg border border-[var(--studio-border)] bg-[var(--studio-inset)] p-3.5 text-xs">
								<div class="flex items-center justify-between">
									<span class="font-semibold {cubiProbeResult.ok ? 'text-[var(--studio-emerald)]' : 'text-[var(--studio-coral)]'}">
										{cubiProbeResult.ok ? `Connected · ${cubiProbeResult.origin}` : `Connection Failed · ${cubiProbeResult.error ?? 'error'}`}
									</span>
									<span class="font-mono text-[10px] text-[var(--studio-ink-muted)]">
										Auth: {cubiProbeResult.auth?.source ?? 'none'} · MCP Tools: {cubiProbeResult.mcpTools?.length ?? 0}
									</span>
								</div>
								{#if cubiProbeResult.mcpTools?.length > 0}
									<div class="mt-2 flex flex-wrap gap-1.5">
										{#each cubiProbeResult.mcpTools.slice(0, 12) as tool}
											<span class="rounded border border-[var(--studio-border)] bg-[var(--studio-card)] px-2 py-0.5 font-mono text-[10px] text-[var(--studio-sky)]">
												{tool.name}
											</span>
										{/each}
									</div>
								{/if}
							</div>
						{/if}
					</div>

					<div class="rounded-xl border border-[var(--studio-border)] bg-[var(--studio-card)] p-5 space-y-4">
						<div class="flex flex-wrap items-end justify-between gap-3">
							<div>
								<h2 class="text-sm font-semibold">Verified Local Render Receipts ({receipts.length})</h2>
								<p class="text-[11px] text-[var(--studio-ink-muted)]">
									Enter your release Content DID to push <code>.mp4</code>, <code>.m4a</code>, or <code>peaks.json</code> straight to Creator Cubi v2.
								</p>
							</div>
							<input
								type="text"
								bind:value={cubiContentDid}
								placeholder="did:webvh:...:content:..."
								class="w-72 rounded-md border border-[var(--studio-border-strong)] bg-[var(--studio-inset)] px-3 py-1.5 font-mono text-[11px]"
							/>
						</div>

						{#if receipts.length === 0}
							<div class="rounded-lg border border-[var(--studio-border)] bg-[var(--studio-inset)] p-5 text-center text-xs text-[var(--studio-ink-muted)]">
								No renders recorded yet. Open <strong>Station 2 (Beat-Grid Editor)</strong> and click <strong>Render 5s BT.709 Proof + Audio Proxy ($0)</strong>.
							</div>
						{:else}
							<div class="space-y-3">
								{#each receipts as r (r.id)}
									<div class="rounded-lg border border-[var(--studio-border)] bg-[var(--studio-inset)] p-4 text-xs">
										<div class="flex flex-wrap items-center justify-between gap-2">
											<span class="font-mono font-semibold text-[var(--studio-emerald)]">{r.kind} · {r.encoder}</span>
											<span class="font-mono text-[var(--studio-ink-muted)]">{r.elapsedSeconds}s render · {r.durationSeconds}s clip</span>
										</div>
										<div class="mt-1 truncate font-mono text-[11px] text-[var(--studio-ink-soft)]">{r.outputPath}</div>
										<div class="mt-1 flex flex-wrap gap-3 font-mono text-[10px] text-[var(--studio-ink-muted)]">
											<span>Color: {r.colorMeta}</span>
											<span>SHA-256: {r.sha256.slice(0, 16)}…</span>
										</div>
										<div class="mt-3 flex flex-wrap gap-2">
											<button
												type="button"
												disabled={cubiUploading}
												onclick={() => uploadRendition(r.outputPath, 'video_proxy', r.sha256)}
												class="rounded border border-[var(--studio-sky)]/40 bg-[var(--studio-sky-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--studio-sky)] disabled:opacity-40"
											>
												Upload MP4 Proxy
											</button>
											{#if r.audioProxyPath}
												<button
													type="button"
													disabled={cubiUploading}
													onclick={() => uploadRendition(r.audioProxyPath!, 'audio_proxy', r.sha256)}
													class="rounded border border-[var(--studio-emerald)]/40 bg-[var(--studio-emerald-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--studio-emerald)] disabled:opacity-40"
												>
													Upload M4A Audio
												</button>
											{/if}
											{#if r.peaksPath}
												<button
													type="button"
													disabled={cubiUploading}
													onclick={() => uploadRendition(r.peaksPath!, 'peaks_json', r.sha256)}
													class="rounded border border-[var(--studio-gold)]/40 bg-[var(--studio-gold-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--studio-gold)] disabled:opacity-40"
												>
													Upload peaks.json
												</button>
											{/if}
										</div>
									</div>
								{/each}
							</div>
						{/if}

						{#if cubiUploadResult}
							<pre class="overflow-x-auto rounded-lg border border-[var(--studio-border)] bg-black/60 p-3 font-mono text-[11px] text-[var(--studio-ink-soft)]">{JSON.stringify(cubiUploadResult, null, 2)}</pre>
						{/if}
					</div>
				</div>
			{/if}
		</main>
	</div>
</div>

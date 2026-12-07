<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import StudioHeader from '$lib/components/StudioHeader.svelte';
	import CommandPalette from '$lib/components/CommandPalette.svelte';
	import BeatCanvasPreview from '$lib/components/BeatCanvasPreview.svelte';
	import AssetTakeBin from '$lib/components/AssetTakeBin.svelte';
	import TimelineWorkbench from '$lib/components/TimelineWorkbench.svelte';
	import {
		STATIONS,
		type CreatorProject,
		type LocalAssetRecord,
		type OpenToolboxStatus,
		type PalettePreset,
		type RenderReceipt,
		type SplitCollaborator,
		type StationId,
		type StudioSkinId,
		type StudioTimeline
	} from '$lib/studio/types';

	let activeStation = $state<StationId>('editor');
	let skinId = $state<StudioSkinId>('studio-obsidian');
	let focusMode = $state(false);
	let paletteOpen = $state(false);

	let health = $state<Record<string, any> | null>(null);
	let toolbox = $state<OpenToolboxStatus | null>(null);
	let projects = $state<CreatorProject[]>([]);
	let palettes = $state<PalettePreset[]>([]);
	let receipts = $state<RenderReceipt[]>([]);
	let assets = $state<LocalAssetRecord[]>([]);
	let timeline = $state<StudioTimeline | null>(null);
	let selectedSceneId = $state<string>('sc-01-music-video');

	// Scene & Open Model Lab state
	let editCaption = $state('');
	let editBpm = $state(118);
	let genPrompt = $state('Obsidian broadcast stage, dramatic rim light, kinetic geometric horizon');
	let preferOpenModel = $state(false);
	let generatingImage = $state(false);
	let generatingAudio = $state(false);
	let refiningPrompt = $state(false);
	let animatingAssetId = $state<string | null>(null);

	// Render & Timeline state
	let renderingProof = $state(false);
	let renderingTimeline = $state(false);
	let renderError = $state<string | null>(null);
	let statusToast = $state<string | null>(null);
	let peaksPreview = $state<number[]>([]);

	// Splits state
	let splitDrafts = $state<SplitCollaborator[]>([]);
	let splitAllocations = $state<
		Array<{ id: string; label?: string; did?: string; basisPoints: number; percentage: number }>
	>([]);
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
	let latestVideoPath = $derived(timeline?.lastMasterPath ?? activeScene?.renderedVisualPath ?? null);

	function showToast(msg: string) {
		statusToast = msg;
		setTimeout(() => {
			if (statusToast === msg) statusToast = null;
		}, 4000);
	}

	function applySkin(next: StudioSkinId) {
		skinId = next;
		if (typeof document !== 'undefined') {
			document.documentElement.setAttribute('data-skin', next);
			try {
				localStorage.setItem('open-creator-studio:skin', next);
			} catch {
				// ignore storage restriction
			}
		}
	}

	function syncInputsFromSelection() {
		if (activeScene) {
			editCaption = activeScene.captionCue;
			editBpm = activeScene.bpm;
			if (!genPrompt.trim()) genPrompt = activeScene.audioPrompt;
			if (activeScene.peaksPath) {
				void loadPeaks(activeScene.peaksPath);
			} else if (receipts[0]?.peaksPath) {
				void loadPeaks(receipts[0].peaksPath);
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
		const [hRes, pRes, tRes, aRes] = await Promise.all([
			fetch('/api/health').then((r) => r.json()),
			fetch('/api/projects').then((r) => r.json()),
			fetch('/api/toolbox').then((r) => r.json()),
			fetch('/api/assets').then((r) => r.json())
		]);
		health = hRes;
		projects = pRes.projects ?? [];
		palettes = pRes.palettes ?? [];
		receipts = pRes.receipts ?? [];
		toolbox = tRes;
		assets = aRes.assets ?? [];

		const pid = projects[0]?.id ?? 'proj-creator-launch';
		const tlRes = await fetch(`/api/timeline?projectId=${encodeURIComponent(pid)}`).then((r) => r.json());
		if (tlRes.ok) timeline = tlRes.timeline;

		syncInputsFromSelection();
	}

	async function generateImageTake() {
		if (!activeProject || !activeScene) return;
		generatingImage = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'generate_image',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					prompt: genPrompt.trim() || activeScene.title,
					preferOpenModel
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				assets = [res.asset, ...assets];
				showToast(`Generated 16:9 keyframe (${res.asset.engine} · ${res.asset.elapsedSeconds}s)`);
			} else {
				showToast(`Image generation failed: ${res.error}`);
			}
		} finally {
			generatingImage = false;
		}
	}

	async function generateAudioTake() {
		if (!activeProject || !activeScene) return;
		generatingAudio = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'generate_audio',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					prompt: genPrompt.trim() || activeScene.audioPrompt,
					bpm: activeScene.bpm,
					durationSeconds: 5,
					preferOpenModel
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				assets = [res.asset, ...assets];
				showToast(`Generated ${res.asset.durationSeconds}s audio take (${res.asset.engine})`);
			} else {
				showToast(`Audio generation failed: ${res.error}`);
			}
		} finally {
			generatingAudio = false;
		}
	}

	async function animateStillTake(asset: LocalAssetRecord) {
		if (!activeProject || !activeScene) return;
		animatingAssetId = asset.id;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'animate_still',
					projectId: activeProject.id,
					sceneId: activeScene.id,
					imagePath: asset.outputPath,
					durationSeconds: 3,
					zoomEnd: 1.14
				})
			}).then((r) => r.json());
			if (res.ok && res.asset) {
				assets = [res.asset, ...assets];
				showToast(`Animated still → ${res.asset.durationSeconds}s BT.709 motion clip`);
			} else {
				showToast(`Animate failed: ${res.error}`);
			}
		} finally {
			animatingAssetId = null;
		}
	}

	async function refineWithOllama() {
		refiningPrompt = true;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'refine_prompt', prompt: genPrompt, goal: 'video' })
			}).then((r) => r.json());
			if (res.ok && res.refined) {
				genPrompt = res.refined;
				showToast(`Refined prompt locally via Ollama (${res.model})`);
			} else {
				showToast(`Ollama unavailable: ${res.error}`);
			}
		} finally {
			refiningPrompt = false;
		}
	}

	async function handleFileImport(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file || !activeProject) return;
		const fd = new FormData();
		fd.set('file', file);
		fd.set('projectId', activeProject.id);
		if (activeScene) fd.set('sceneId', activeScene.id);
		const res = await fetch('/api/assets', { method: 'POST', body: fd }).then((r) => r.json());
		input.value = '';
		if (res.ok && res.asset) {
			assets = [res.asset, ...assets];
			showToast(`Imported ${file.name} into Take Bin`);
		} else {
			showToast(`Import failed: ${res.error}`);
		}
	}

	async function toggleAssetHeart(asset: LocalAssetRecord) {
		const next = !asset.hearted;
		assets = assets.map((a) => (a.id === asset.id ? { ...a, hearted: next } : a));
		const res = await fetch('/api/assets', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'heart', assetId: asset.id, hearted: next })
		}).then((r) => r.json());
		if (!res.ok) {
			assets = assets.map((a) => (a.id === asset.id ? { ...a, hearted: !next } : a));
		}
	}

	async function saveTimeline(next: StudioTimeline) {
		timeline = next;
		const res = await fetch('/api/timeline', {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ timeline: next })
		}).then((r) => r.json());
		if (res.ok && res.timeline) timeline = res.timeline;
	}

	async function addAssetToTimeline(asset: LocalAssetRecord) {
		if (!timeline) return;
		let next: StudioTimeline;
		if (asset.kind === 'video' || asset.kind === 'image') {
			const clip = {
				id: `v-${Date.now().toString(36)}`,
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				kind: asset.kind,
				startSeconds: timeline.videoClips.reduce((acc, c) => acc + c.durationSeconds, 0),
				durationSeconds: asset.durationSeconds > 0.5 ? Math.min(5, asset.durationSeconds) : 3,
				transitionIn: (timeline.videoClips.length === 0 ? 'cut' : 'fade') as 'cut' | 'fade',
				caption: ''
			};
			next = { ...timeline, videoClips: [...timeline.videoClips, clip] };
		} else {
			const clip = {
				id: `a-${Date.now().toString(36)}`,
				bus: (asset.kind === 'voice' ? 'voice' : 'music') as 'music' | 'voice' | 'sfx',
				label: asset.prompt.slice(0, 28) || asset.engine,
				sourcePath: asset.outputPath,
				startSeconds: 0,
				durationSeconds: Math.max(2, asset.durationSeconds || 5),
				gainDb: 0,
				muted: false
			};
			next = { ...timeline, audioClips: [...timeline.audioClips, clip] };
		}
		await saveTimeline(next);
		showToast(`Added "${asset.engine}" take to Timeline`);
	}

	async function renderTimelineMaster(tl: StudioTimeline) {
		renderingTimeline = true;
		renderError = null;
		try {
			const res = await fetch('/api/timeline', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ projectId: tl.projectId, timeline: tl })
			}).then((r) => r.json());
			if (!res.ok) {
				renderError = res.error ?? 'timeline_render_failed';
			} else {
				timeline = res.timeline;
				showToast(
					`Mastered ${res.receipt.durationSeconds}s BT.709 timeline (${res.receipt.elapsedSeconds}s · ${tl.targetLufs} LUFS)`
				);
				await loadAll();
			}
		} finally {
			renderingTimeline = false;
		}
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
			if (res.ok) splitAllocations = res.allocations;
			else splitError = res.error ?? 'split_error';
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
		const target = e.target as HTMLElement | null;
		const typing = target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);

		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
			e.preventDefault();
			paletteOpen = !paletteOpen;
			return;
		}
		if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'f') {
			e.preventDefault();
			focusMode = !focusMode;
			return;
		}
		if ((e.altKey || e.ctrlKey) && !e.metaKey) {
			const idx = Number(e.key) - 1;
			if (idx >= 0 && idx < STATIONS.length) {
				e.preventDefault();
				activeStation = STATIONS[idx].id;
				return;
			}
		}
		if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
			e.preventDefault();
			const cur = STATIONS.findIndex((s) => s.id === activeStation);
			const delta = e.key === 'ArrowRight' ? 1 : -1;
			activeStation = STATIONS[(cur + delta + STATIONS.length) % STATIONS.length].id;
		}
	}

	onMount(() => {
		try {
			const savedSkin = localStorage.getItem('open-creator-studio:skin') as StudioSkinId | null;
			if (savedSkin === 'studio-obsidian' || savedSkin === 'warm-analog') applySkin(savedSkin);
		} catch {
			// ignore
		}
		const params = new URLSearchParams(window.location.search);
		const st = params.get('station') as StationId | null;
		if (st && STATIONS.some((s) => s.id === st)) activeStation = st;
		void loadAll();
	});
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="flex h-screen w-screen flex-col bg-[var(--bg-body)] text-[var(--ink-main)]">
	{#if !focusMode}
		<StudioHeader
			{activeStation}
			onSelectStation={(id) => (activeStation = id)}
			{skinId}
			onSelectSkin={applySkin}
			{activeProject}
			{toolbox}
			{focusMode}
			onToggleFocus={() => (focusMode = !focusMode)}
			onOpenPalette={() => (paletteOpen = true)}
		/>
	{:else}
		<div class="fixed top-3 right-3 z-40">
			<button
				type="button"
				onclick={() => (focusMode = false)}
				class="studio-btn studio-btn-sm shadow-lg"
			>
				Exit Focus Stage (F)
			</button>
		</div>
	{/if}

	<CommandPalette
		open={paletteOpen}
		{skinId}
		{activeProject}
		{focusMode}
		onClose={() => (paletteOpen = false)}
		onSelectStation={(id) => (activeStation = id)}
		onSelectScene={(id) => {
			selectedSceneId = id;
			syncInputsFromSelection();
		}}
		onSelectSkin={applySkin}
		onToggleFocus={() => (focusMode = !focusMode)}
		onGenerateImage={generateImageTake}
		onTriggerProof={triggerProofRender}
	/>

	{#if statusToast}
		<div
			class="fixed right-4 bottom-4 z-50 rounded-[6px] border border-[var(--accent-primary-border)] bg-[var(--bg-titlebar)] px-3.5 py-2 text-[11px] font-medium text-[var(--ink-bright)] shadow-xl"
		>
			{statusToast}
		</div>
	{/if}

	<!-- Main Workspace Body -->
	<div class="flex min-h-0 flex-1">
		{#if !focusMode}
			<!-- Left Scene Rail -->
			<aside
				class="hidden w-56 shrink-0 flex-col border-r border-[var(--border-panel)] bg-[var(--bg-sidebar)] md:flex lg:w-64"
			>
				<div class="border-b border-[var(--border-subtle)] px-3 py-2.5">
					<div class="text-[10px] font-bold tracking-wider text-[var(--ink-label)] uppercase">
						Session Scenes
					</div>
					<div class="mt-0.5 truncate text-[11px] text-[var(--ink-bright)]">
						{activeProject?.title ?? 'Loading…'}
					</div>
				</div>
				<div class="flex-1 space-y-1.5 overflow-y-auto p-2.5">
					{#if activeProject}
						{#each activeProject.scenes as sc (sc.id)}
							<button
								type="button"
								onclick={() => {
									selectedSceneId = sc.id;
									syncInputsFromSelection();
								}}
								class="w-full rounded-[6px] border p-2.5 text-left transition-colors {selectedSceneId === sc.id
									? 'border-[var(--accent-primary-border)] bg-[var(--state-active)]'
									: 'border-[var(--border-subtle)] bg-[var(--bg-card)] hover:border-[var(--border-panel)]'}"
							>
								<div class="flex items-center justify-between font-mono text-[10px]">
									<span class="text-[var(--accent-primary-ink)]">0{sc.index + 1} · {sc.bpm} BPM</span>
									<span class="text-[var(--ink-label)]">{sc.musicalKey}</span>
								</div>
								<div class="mt-1 text-[12px] font-semibold text-[var(--ink-bright)]">{sc.title}</div>
								<div class="mt-0.5 text-[10px] text-[var(--ink-label)]">
									{sc.genre} · {sc.paletteId}
								</div>
								<div class="mt-2 flex items-center gap-1">
									{#each sc.paletteAnchors as hex}
										<span
											class="h-2 w-4 rounded-sm border border-white/10"
											style="background-color: {hex}"
										></span>
									{/each}
									{#if sc.renderedVisualPath}
										<span class="ml-auto font-mono text-[9px] text-[var(--accent-ready-ink)]">READY</span>
									{/if}
								</div>
							</button>
						{/each}
					{/if}
				</div>
				<div class="border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2 text-[10px] text-[var(--ink-label)]">
					<div class="truncate">
						Host: <span class="font-mono text-[var(--ink-main)]">{health?.platform}/{health?.arch} · {health?.hardwareAcceleration}</span>
					</div>
					<div class="mt-0.5 truncate">
						Assets: <span class="font-mono text-[var(--accent-primary-ink)]">{assets.length} takes</span> · <span class="font-mono">{receipts.length} renders</span>
					</div>
				</div>
			</aside>
		{/if}

		<!-- Right Active Station Surface -->
		<main class="min-w-0 flex-1 overflow-y-auto p-4 lg:p-5">
			{#if activeStation === 'lab' && activeScene}
				<div class="mx-auto max-w-6xl space-y-4">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div>
							<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 1 · Open Model Lab &amp; Media Ingest</h1>
							<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
								Run open-source local models (sd.cpp, Wan2.2, ACE-Step, SA3, Kokoro, ComfyUI, Ollama) or zero-download built-in FFmpeg/Sharp generators.
							</p>
						</div>
						<label class="studio-btn cursor-pointer">
							<span>+ Import Local Media</span>
							<input
								type="file"
								accept=".png,.jpg,.jpeg,.webp,.mp4,.webm,.mov,.wav,.m4a,.mp3,.flac"
								onchange={handleFileImport}
								class="hidden"
							/>
						</label>
					</div>

					<!-- Generator Bar -->
					<div class="studio-panel">
						<div class="studio-panel-head">
							<div>
								<div class="studio-panel-title">Generate Local Take (Zero Cloud Lock-In)</div>
								<div class="studio-panel-sub">Generates keyframes, Ken Burns motion clips, or beat-locked WAV loops into your local Take Bin.</div>
							</div>
							<label class="flex items-center gap-1.5 text-[10px] text-[var(--ink-muted)] cursor-pointer">
								<input type="checkbox" bind:checked={preferOpenModel} />
								<span>Prefer local GGUF model (sd-cli / sa3) if installed</span>
							</label>
						</div>
						<div class="space-y-3 p-3.5">
							<textarea
								bind:value={genPrompt}
								rows="2"
								placeholder="Describe your keyframe, video motion, or audio loop…"
								class="studio-input resize-none font-mono"
							></textarea>
							<div class="flex flex-wrap items-center gap-2">
								<button
									type="button"
									disabled={generatingImage}
									onclick={generateImageTake}
									class="studio-btn studio-btn-primary"
								>
									{generatingImage ? 'Generating Keyframe…' : 'Generate 16:9 Keyframe ($0)'}
								</button>
								<button
									type="button"
									disabled={generatingAudio}
									onclick={generateAudioTake}
									class="studio-btn studio-btn-accent"
								>
									{generatingAudio ? 'Generating Audio…' : `Generate 5s Audio Loop (${activeScene.bpm} BPM)`}
								</button>
								{#if toolbox?.capabilities.find((c) => c.id === 'ollama')?.ready}
									<button
										type="button"
										disabled={refiningPrompt}
										onclick={refineWithOllama}
										class="studio-btn"
									>
										{refiningPrompt ? 'Refining…' : 'Refine with Local Ollama'}
									</button>
								{/if}
							</div>
						</div>
					</div>

					<!-- Asset Take Bin -->
					<AssetTakeBin
						{assets}
						{animatingAssetId}
						onToggleHeart={toggleAssetHeart}
						onAddToTimeline={addAssetToTimeline}
						onAnimateStill={animateStillTake}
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
										Auto-discovered on macOS Apple Silicon (Metal/VideoToolbox) &amp; Linux Omarchy (Vulkan/VA-API).
									</div>
								</div>
								<span class="font-mono text-[10px] text-[var(--ink-label)]">
									Models: {toolbox.modelsRoot}
								</span>
							</div>
							<div class="grid gap-2.5 p-3 md:grid-cols-2 lg:grid-cols-3">
								{#each toolbox.capabilities as cap (cap.id)}
									<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
										<div class="flex items-center justify-between gap-2">
											<span class="text-[11px] font-semibold text-[var(--ink-bright)]">{cap.name}</span>
											<span class="studio-pill {cap.ready ? 'studio-pill-ready' : ''}">
												{cap.ready ? 'READY' : 'OPTIONAL'}
											</span>
										</div>
										<div class="mt-1 font-mono text-[9px] text-[var(--accent-primary-ink)]">
											{cap.backend} · {cap.license}
										</div>
										<p class="mt-1.5 text-[10px] text-[var(--ink-muted)]">{cap.notes}</p>
									</div>
								{/each}
							</div>
						</div>
					{/if}

					<!-- Scene Properties & Palette Presets -->
					<div class="studio-panel">
						<div class="studio-panel-head">
							<div class="studio-panel-title">Scene Settings &amp; Palette Presets · {activeScene.title}</div>
							<button type="button" onclick={saveSceneEdits} class="studio-btn studio-btn-sm studio-btn-primary">
								Save Scene
							</button>
						</div>
						<div class="space-y-3 p-3.5">
							<div class="grid gap-3 md:grid-cols-3">
								<label class="block md:col-span-2">
									<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">On-Screen Caption Cue</span>
									<input type="text" bind:value={editCaption} class="studio-input mt-1" />
								</label>
								<label class="block">
									<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Tempo (BPM)</span>
									<input type="number" min="60" max="200" bind:value={editBpm} class="studio-input mt-1 font-mono" />
								</label>
							</div>
							<div class="grid gap-2 md:grid-cols-5">
								{#each palettes as preset (preset.id)}
									<button
										type="button"
										onclick={() => applyPaletteToScene(preset)}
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
					</div>
				</div>

			{:else if activeStation === 'editor' && activeProject && activeScene}
				<div class="mx-auto max-w-6xl space-y-4">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div>
							<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 2 · Timeline &amp; Visual Editor</h1>
							<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
								Beat-locked live stage, multitrack NLE assembly, and $0 local BT.709 H.264 MP4 + <code>.m4a</code> + <code>peaks.json</code> renderer.
							</p>
						</div>
						<div class="flex items-center gap-2">
							<button
								type="button"
								onclick={() => (activeStation = 'lab')}
								class="studio-btn"
							>
								Open Model Lab →
							</button>
							<button
								type="button"
								disabled={renderingProof}
								onclick={triggerProofRender}
								class="studio-btn studio-btn-primary"
							>
								{renderingProof ? 'Rendering 5s BT.709 Proof…' : 'Render 5s BT.709 Proof + Audio Proxy ($0)'}
							</button>
						</div>
					</div>

					{#if renderError}
						<div class="rounded-[6px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] p-3 text-[11px] text-[var(--accent-danger-ink)]">
							Render Error: {renderError}
						</div>
					{/if}

					<div class="grid gap-4 lg:grid-cols-12">
						<div class="lg:col-span-7">
							<BeatCanvasPreview scene={activeScene} projectTitle={activeProject.title} />
						</div>

						<div class="space-y-3 lg:col-span-5">
							<div class="studio-panel">
								<div class="studio-panel-head">
									<div class="studio-panel-title">Active Scene · {activeScene.title}</div>
									<span class="studio-pill studio-pill-accent">{activeScene.bpm} BPM · {activeScene.musicalKey}</span>
								</div>
								<div class="space-y-2 p-3 text-[11px]">
									<p class="italic text-[var(--ink-bright)]">“{activeScene.captionCue}”</p>
									<p class="text-[var(--ink-muted)]">{activeScene.productionNotes}</p>
								</div>
							</div>

							{#if latestVideoPath}
								<div class="studio-panel">
									<div class="studio-panel-head">
										<div class="studio-panel-title text-[var(--accent-ready-ink)]">Verified BT.709 Output</div>
										<span class="studio-pill studio-pill-ready">48 kHz AAC + Peaks</span>
									</div>
									<div class="p-2.5">
										<video
											controls
											loop
											preload="metadata"
											src={`/api/media?path=${encodeURIComponent(latestVideoPath)}`}
											class="aspect-video w-full rounded-[5px] border border-[var(--border-subtle)] bg-black"
										>
											<track kind="captions" />
										</video>
									</div>
								</div>
							{/if}
						</div>
					</div>

					<!-- Multitrack NLE Timeline Workbench -->
					<TimelineWorkbench
						{timeline}
						{assets}
						rendering={renderingTimeline}
						onSaveTimeline={saveTimeline}
						onRenderTimeline={renderTimelineMaster}
					/>
				</div>

			{:else if activeStation === 'audio' && activeProject && activeScene}
				<div class="mx-auto max-w-5xl space-y-4">
					<div>
						<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 3 · Audio, Loudness &amp; Waveform Peaks</h1>
						<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
							Creator Cubi v2 audio-ready exports: <code>.m4a</code> AAC 256k proxy + normalized <code>peaks.json</code> waveform + EBU R128 loudness targets.
						</p>
					</div>

					<div class="grid gap-3 md:grid-cols-3">
						<div class="studio-panel p-3.5">
							<div class="font-mono text-[10px] text-[var(--accent-primary-ink)] uppercase">Web Target</div>
							<div class="mt-1 font-mono text-lg font-bold text-[var(--ink-bright)]">{activeProject.targetLufs} LUFS</div>
							<p class="mt-1 text-[11px] text-[var(--ink-label)]">Creator Cubi v2 streaming &amp; lossless audio storefronts.</p>
						</div>
						<div class="studio-panel p-3.5">
							<div class="font-mono text-[10px] text-[var(--accent-ready-ink)] uppercase">Broadcast TV Target</div>
							<div class="mt-1 font-mono text-lg font-bold text-[var(--ink-bright)]">-23.0 LUFS</div>
							<p class="mt-1 text-[11px] text-[var(--ink-label)]">EBU R128 linear broadcast delivery for Broadcaster Cubi v2.</p>
						</div>
						<div class="studio-panel p-3.5">
							<div class="font-mono text-[10px] text-[var(--ink-label)] uppercase">Audio Proxy Status</div>
							<div class="mt-1 text-[13px] font-semibold text-[var(--ink-bright)]">
								{activeScene.audioProxyPath || receipts[0]?.audioProxyPath ? 'AAC .m4a + peaks.json Ready' : 'Render a Proof or Timeline'}
							</div>
							<p class="mt-1 text-[11px] text-[var(--ink-label)]">Ready for <code>PUT /api/workspace/renditions</code>.</p>
						</div>
					</div>

					{#if activeScene.audioProxyPath || receipts[0]?.audioProxyPath}
						{@const proxyPath = activeScene.audioProxyPath || receipts[0]?.audioProxyPath}
						<div class="studio-panel p-4 space-y-3">
							<div class="flex items-center justify-between text-[11px]">
								<span class="font-semibold text-[var(--accent-ready-ink)]">Companion Audio Proxy</span>
								<span class="font-mono text-[10px] text-[var(--ink-label)]">AAC 256 kbps · 48 kHz Stereo</span>
							</div>
							<audio controls src={`/api/media?path=${encodeURIComponent(proxyPath!)}`} class="w-full"></audio>
							{#if peaksPreview.length > 0}
								<div>
									<div class="mb-1.5 text-[10px] text-[var(--ink-label)] uppercase">
										Normalized Waveform (<code>peaks.json</code> · {peaksPreview.length} bins)
									</div>
									<div class="flex h-20 items-end gap-[2px] rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-2">
										{#each peaksPreview.slice(0, 120) as p}
											<div
												class="flex-1 rounded-t-sm bg-[var(--accent-primary)]/80"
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
				<div class="mx-auto max-w-5xl space-y-4">
					<div class="flex flex-wrap items-center justify-between gap-3">
						<div>
							<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 4 · Exact 10,000-bps Split Sheet</h1>
							<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
								Hamilton largest-remainder integer allocator (<code>@open-creator-studio/platform-ports</code>) guaranteeing exact <code>10,000 bps</code> for Stripe payouts &amp; Showrunner settlement.
							</p>
						</div>
						<div class="flex gap-2">
							<button type="button" onclick={addCollaborator} class="studio-btn">
								+ Add Collaborator
							</button>
							<button type="button" onclick={saveSplitsToProject} class="studio-btn studio-btn-primary">
								Save Split Sheet
							</button>
						</div>
					</div>

					{#if splitError}
						<div class="rounded-[6px] border border-[var(--accent-danger-border)] bg-[var(--accent-danger-soft)] p-3 text-[11px] text-[var(--accent-danger-ink)]">
							{splitError}
						</div>
					{/if}

					<div class="studio-panel overflow-x-auto">
						<table class="w-full text-left text-[11px]">
							<thead class="border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10px] text-[var(--ink-label)] uppercase">
								<tr>
									<th class="px-3.5 py-2">Collaborator</th>
									<th class="px-3.5 py-2">Role</th>
									<th class="px-3.5 py-2">WebVH / OCME DID (optional)</th>
									<th class="px-3.5 py-2">Weight</th>
									<th class="px-3.5 py-2 text-right">Exact Allocation</th>
								</tr>
							</thead>
							<tbody class="divide-y divide-[var(--border-subtle)]">
								{#each splitDrafts as row (row.id)}
									{@const alloc = splitAllocations.find((a) => a.id === row.id)}
									<tr>
										<td class="px-3.5 py-2">
											<input type="text" bind:value={row.label} oninput={() => recalculateSplits(splitDrafts)} class="studio-input" />
										</td>
										<td class="px-3.5 py-2">
											<input type="text" bind:value={row.role} class="studio-input" />
										</td>
										<td class="px-3.5 py-2">
											<input type="text" bind:value={row.did} placeholder="did:webvh:..." class="studio-input font-mono" />
										</td>
										<td class="w-24 px-3.5 py-2">
											<input type="number" min="1" bind:value={row.weight} oninput={() => recalculateSplits(splitDrafts)} class="studio-input font-mono" />
										</td>
										<td class="px-3.5 py-2 text-right font-mono text-[var(--accent-ready-ink)]">
											{alloc ? `${alloc.basisPoints} bps (${alloc.percentage.toFixed(2)}%)` : '—'}
										</td>
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				</div>

			{:else if activeStation === 'publish'}
				<div class="mx-auto max-w-5xl space-y-4">
					<div>
						<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">Station 5 · Publish to Creator Cubi v2</h1>
						<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">
							Connect to your Creator Cubi v2 instance via <code>/.well-known/mcp.json</code> + Sentinel Bearer JWT (OS keyring or <code>cubi-bridge</code> session) and upload renditions straight to <code>PUT /api/workspace/renditions</code>.
						</p>
					</div>

					<div class="studio-panel p-4 space-y-3">
						<div class="flex flex-wrap items-end gap-2.5">
							<label class="min-w-[260px] flex-1">
								<span class="text-[10px] font-semibold text-[var(--ink-label)] uppercase">Creator Cubi v2 Origin URL</span>
								<input type="url" bind:value={cubiSiteUrl} placeholder="https://dev.creatorcubi.link" class="studio-input mt-1 font-mono" />
							</label>
							<button type="button" disabled={cubiProbing} onclick={probeCubi} class="studio-btn studio-btn-primary">
								{cubiProbing ? 'Probing…' : 'Probe Creator Cubi v2'}
							</button>
						</div>

						{#if !health?.cubiAuth?.configured}
							<div class="rounded-[6px] border border-[var(--accent-warn-border)] bg-[var(--bg-inspector)] p-3 space-y-2">
								<div class="text-[11px] font-medium text-[var(--accent-warn-ink)]">
									Optional: Store Sentinel Bearer Token in OS Keyring (or run <code>cubi-bridge login</code>)
								</div>
								<div class="flex gap-2">
									<input type="password" bind:value={cubiTokenInput} placeholder="Paste Sentinel JWT…" class="studio-input flex-1 font-mono" />
									<button type="button" onclick={saveCubiToken} class="studio-btn studio-btn-accent">
										Save to Keyring
									</button>
								</div>
							</div>
						{/if}

						{#if cubiProbeResult}
							<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 text-[11px]">
								<div class="flex items-center justify-between">
									<span class="font-semibold {cubiProbeResult.ok ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-danger-ink)]'}">
										{cubiProbeResult.ok ? `Connected · ${cubiProbeResult.origin}` : `Connection Failed · ${cubiProbeResult.error ?? 'error'}`}
									</span>
									<span class="font-mono text-[10px] text-[var(--ink-label)]">
										Auth: {cubiProbeResult.auth?.source ?? 'none'} · MCP Tools: {cubiProbeResult.mcpTools?.length ?? 0}
									</span>
								</div>
								{#if cubiProbeResult.mcpTools?.length > 0}
									<div class="mt-2 flex flex-wrap gap-1.5">
										{#each cubiProbeResult.mcpTools.slice(0, 14) as tool}
											<span class="studio-pill studio-pill-accent">{tool.name}</span>
										{/each}
									</div>
								{/if}
							</div>
						{/if}
					</div>

					<div class="studio-panel p-4 space-y-3">
						<div class="flex flex-wrap items-end justify-between gap-3">
							<div>
								<div class="studio-panel-title">Verified Local Render Receipts ({receipts.length})</div>
								<div class="studio-panel-sub">Enter your release Content DID to push <code>.mp4</code>, <code>.m4a</code>, or <code>peaks.json</code> straight to Creator Cubi v2.</div>
							</div>
							<input type="text" bind:value={cubiContentDid} placeholder="did:webvh:...:content:..." class="studio-input w-72 font-mono" />
						</div>

						{#if receipts.length === 0}
							<div class="rounded-[6px] border border-dashed border-[var(--border-panel)] bg-[var(--bg-inspector)] p-5 text-center text-[11px] text-[var(--ink-label)]">
								No renders recorded yet. Open <strong>Station 2 (Timeline &amp; Visuals)</strong> and render a proof or timeline master.
							</div>
						{:else}
							<div class="space-y-2.5">
								{#each receipts as r (r.id)}
									<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 text-[11px]">
										<div class="flex flex-wrap items-center justify-between gap-2">
											<span class="font-mono font-semibold text-[var(--accent-ready-ink)]">{r.kind} · {r.encoder}</span>
											<span class="font-mono text-[10px] text-[var(--ink-label)]">{r.elapsedSeconds}s render · {r.durationSeconds}s clip</span>
										</div>
										<div class="mt-1 truncate font-mono text-[10px] text-[var(--ink-muted)]">{r.outputPath}</div>
										<div class="mt-1 flex flex-wrap gap-3 font-mono text-[10px] text-[var(--ink-label)]">
											<span>Color: {r.colorMeta}</span>
											<span>SHA-256: {r.sha256.slice(0, 16)}…</span>
										</div>
										<div class="mt-2.5 flex flex-wrap gap-1.5">
											<button type="button" disabled={cubiUploading} onclick={() => uploadRendition(r.outputPath, 'video_proxy', r.sha256)} class="studio-btn studio-btn-sm studio-btn-accent">
												Upload MP4 Proxy
											</button>
											{#if r.audioProxyPath}
												<button type="button" disabled={cubiUploading} onclick={() => uploadRendition(r.audioProxyPath!, 'audio_proxy', r.sha256)} class="studio-btn studio-btn-sm">
													Upload M4A Audio
												</button>
											{/if}
											{#if r.peaksPath}
												<button type="button" disabled={cubiUploading} onclick={() => uploadRendition(r.peaksPath!, 'peaks_json', r.sha256)} class="studio-btn studio-btn-sm">
													Upload peaks.json
												</button>
											{/if}
										</div>
									</div>
								{/each}
							</div>
						{/if}

						{#if cubiUploadResult}
							<pre class="overflow-x-auto rounded-[6px] border border-[var(--border-subtle)] bg-black/60 p-3 font-mono text-[10px] text-[var(--ink-muted)]">{JSON.stringify(cubiUploadResult, null, 2)}</pre>
						{/if}
					</div>
				</div>
			{/if}
		</main>
	</div>
</div>

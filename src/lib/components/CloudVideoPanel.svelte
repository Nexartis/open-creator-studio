<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type { CreatorProject, LocalAssetRecord, StudioScene } from '$lib/studio/types';

	interface CloudModel {
		id: string;
		label: string;
		notes: string;
		durations: number[];
		resolutions: string[];
		aspects: string[];
		audioOut: boolean;
		usdPerSecondHint: number;
	}

	interface CloudJob {
		id: string;
		modelLabel: string;
		prompt: string;
		durationSeconds: number;
		estimatedUsd: number;
		status: 'queued' | 'running' | 'downloading' | 'succeeded' | 'failed';
		createdAt: string;
		assetId?: string;
		error?: string;
	}

	let {
		activeProject,
		activeScene,
		projectAssets = [],
		onToast,
		onReloadAll
	}: {
		activeProject: CreatorProject | null;
		activeScene: StudioScene | null;
		projectAssets?: LocalAssetRecord[];
		onToast: (msg: string) => void;
		onReloadAll: () => Promise<void>;
	} = $props();

	let collapsed = $state(false);
	let loading = $state(true);
	let keyConfigured = $state(false);
	let keySource = $state<'keychain' | 'env' | 'none'>('none');
	let keyInput = $state('');
	let savingKey = $state(false);
	let spentToday = $state(0);
	let ceiling = $state(25);
	let ceilingInput = $state(25);
	let models = $state<CloudModel[]>([]);
	let jobs = $state<CloudJob[]>([]);

	let modelId = $state('');
	let customFalEndpoint = $state('');
	let startAssetId = $state('');
	let prompt = $state('');
	let duration = $state(0);
	let aspect = $state('16:9');
	let resolution = $state('');
	let submitting = $state(false);
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	let seenSucceeded = new Set<string>();

	let imageAssets = $derived(projectAssets.filter((a) => a.kind === 'image'));
	let model = $derived(models.find((m) => m.id === modelId) ?? null);
	let estimate = $derived(model ? Math.round(model.usdPerSecondHint * (duration || 0) * 100) / 100 : 0);
	let activeJobs = $derived(jobs.filter((j) => j.status !== 'succeeded' && j.status !== 'failed'));
	let overCap = $derived(spentToday + estimate > ceiling);

	function fileName(path: string): string {
		return path.split(/[\\/]/).pop() || path;
	}

	async function refresh() {
		try {
			const pid = activeProject?.id ? `?projectId=${encodeURIComponent(activeProject.id)}` : '';
			const res = await fetch(`/api/cloud-clips${pid}`).then((r) => r.json());
			if (!res.ok) return;
			keyConfigured = Boolean(res.key?.configured);
			keySource = res.key?.source ?? 'none';
			spentToday = Number(res.spentTodayUsd ?? 0);
			ceiling = Number(res.dailyCeilingUsd ?? 25);
			models = res.models ?? [];
			const nextJobs: CloudJob[] = res.jobs ?? [];
			for (const j of nextJobs) {
				if (j.status === 'succeeded' && !seenSucceeded.has(j.id)) {
					seenSucceeded.add(j.id);
					if (!loading) {
						onToast(`Cloud clip ready · added to Assets (${j.modelLabel})`);
						void onReloadAll();
					}
				}
			}
			jobs = nextJobs;
			if (!modelId && models.length > 0) selectModel(models[0].id);
		} finally {
			loading = false;
		}
	}

	function selectModel(id: string) {
		modelId = id;
		const m = models.find((x) => x.id === id);
		if (!m) return;
		duration = m.durations.includes(5) ? 5 : m.durations[0];
		aspect = m.aspects.includes('16:9') ? '16:9' : m.aspects[0];
		resolution = m.resolutions.includes('720p') ? '720p' : m.resolutions[0];
	}

	async function post(body: Record<string, unknown>) {
		const res = await fetch('/api/cloud-clips', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
		return (await res.json().catch(() => ({}))) as Record<string, any>;
	}

	async function saveKey() {
		if (!keyInput.trim()) return;
		savingKey = true;
		try {
			const res = await post({ action: 'save_key', key: keyInput });
			if (res.ok) {
				keyInput = '';
				onToast('fal key saved to your keychain');
				await refresh();
			} else {
				onToast(res.error ?? 'Could not save key');
			}
		} finally {
			savingKey = false;
		}
	}

	async function removeKey() {
		await post({ action: 'clear_key' });
		onToast('fal key removed from keychain');
		await refresh();
	}

	async function saveCeiling() {
		const res = await post({ action: 'set_ceiling', ceilingUsd: Number(ceilingInput) });
		if (res.ok) {
			onToast(`Daily cloud cap set to $${res.ceilingUsd}`);
			await refresh();
		} else {
			onToast(res.error ?? 'Could not update cap');
		}
	}

	async function generate() {
		if (!activeProject || !model || !startAssetId || !prompt.trim()) return;
		if (modelId === 'fal-custom' && !customFalEndpoint.trim()) return;
		submitting = true;
		try {
			const res = await post({
				action: 'submit',
				projectId: activeProject.id,
				sceneId: activeScene?.id ?? null,
				modelId: model.id,
				...(modelId === 'fal-custom' ? { customFalEndpoint: customFalEndpoint.trim() } : {}),
				prompt,
				startAssetId,
				durationSeconds: duration,
				aspect,
				resolution
			});
			if (res.ok) {
				onToast(`Sent to ${model.label} · est. $${Number(res.estimatedUsd ?? 0).toFixed(2)}`);
				await refresh();
			} else {
				onToast(res.error ?? 'Cloud clip failed to start');
			}
		} finally {
			submitting = false;
		}
	}

	$effect(() => {
		if (!startAssetId && imageAssets.length > 0) startAssetId = imageAssets[0].id;
	});

	$effect(() => {
		ceilingInput = ceiling;
	});

	onMount(() => {
		void refresh();
		pollTimer = setInterval(() => {
			if (activeJobs.length > 0) void refresh();
		}, 4000);
	});

	onDestroy(() => {
		if (pollTimer) clearInterval(pollTimer);
	});
</script>

<div class="studio-panel" data-testid="cloud-video-panel" data-oaei-target="cloud-video">
	<div class="studio-panel-head">
		<div>
			<div class="studio-panel-title">Cloud Video (Your fal Key)</div>
			<div class="studio-panel-sub">
				Animate a keyframe into a video clip in the cloud — no GPU needed. Uses your own fal account;
				finished clips land in Assets.
			</div>
		</div>
		<div class="flex items-center gap-2">
			<span class="studio-pill {keyConfigured ? 'studio-pill-ready' : ''}">
				{keyConfigured ? `KEY · ${keySource === 'env' ? 'ENV' : 'KEYCHAIN'}` : 'NO KEY'}
			</span>
			<button
				type="button"
				aria-expanded={!collapsed}
				onclick={() => (collapsed = !collapsed)}
				class="studio-btn studio-btn-sm"
			>
				{collapsed ? 'Expand' : 'Collapse'}
			</button>
		</div>
	</div>

	{#if !collapsed}
		<div class="space-y-3 p-3.5">
			{#if loading}
				<p class="font-mono text-[11px] text-[var(--ink-label)]">Loading cloud models…</p>
			{:else if !keyConfigured}
				<div class="space-y-2">
					<p class="text-[11px] text-[var(--ink-muted)]">
						Paste your fal API key (from fal.ai → Keys). It's stored in your OS keychain and never
						shown again.
					</p>
					<div class="flex gap-2">
						<input
							type="password"
							bind:value={keyInput}
							placeholder="fal key…"
							aria-label="fal API key"
							data-testid="cloud-video-key-input"
							class="studio-input flex-1 font-mono"
						/>
						<button
							type="button"
							disabled={savingKey || !keyInput.trim()}
							onclick={saveKey}
							class="studio-btn studio-btn-primary"
						>
							{savingKey ? 'Saving…' : 'Save to Keychain'}
						</button>
					</div>
				</div>
			{:else}
				<div class="grid gap-3 @md:grid-cols-2">
					<label class="block">
						<span class="studio-field-label">Model</span>
						<select
							class="studio-input mt-1"
							value={modelId}
							onchange={(e) => selectModel((e.currentTarget as HTMLSelectElement).value)}
						>
							{#each models as m (m.id)}
								<option value={m.id}>{m.label}{m.audioOut ? ' · audio' : ''}</option>
							{/each}
						</select>
						{#if modelId === 'fal-custom'}
							<input
								type="text"
								bind:value={customFalEndpoint}
								placeholder="fal-ai/kling-video/v2.1/pro/image-to-video"
								aria-label="Custom fal.ai model endpoint"
								class="studio-input mt-2 font-mono text-[11px]"
							/>
						{/if}
						{#if model?.notes}
							<span class="mt-1 block text-[10px] text-[var(--ink-label)]">{model.notes}</span>
						{/if}
					</label>
					<label class="block">
						<span class="studio-field-label">Start Keyframe</span>
						{#if imageAssets.length > 0}
							<select bind:value={startAssetId} class="studio-input mt-1 font-mono">
								{#each imageAssets as a (a.id)}
									<option value={a.id}>{fileName(a.outputPath)}</option>
								{/each}
							</select>
						{:else}
							<span class="mt-1 block text-[11px] text-[var(--ink-muted)]">
								No images yet — generate a free keyframe below or add an image in Assets.
							</span>
						{/if}
					</label>
				</div>

				<textarea
					bind:value={prompt}
					rows="2"
					aria-label="Motion prompt"
					placeholder="Describe the motion: slow push-in, neon rain, camera orbits the singer…"
					class="studio-input resize-none font-mono"
				></textarea>

				{#if model}
					<div class="grid gap-3 @md:grid-cols-3">
						<label class="block">
							<span class="studio-field-label">Length</span>
							<select bind:value={duration} class="studio-input mt-1">
								{#each model.durations as d (d)}
									<option value={d}>{d}s</option>
								{/each}
							</select>
						</label>
						<label class="block">
							<span class="studio-field-label">Shape</span>
							<select bind:value={aspect} class="studio-input mt-1">
								{#each model.aspects as a (a)}
									<option value={a}>{a}</option>
								{/each}
							</select>
						</label>
						<label class="block">
							<span class="studio-field-label">Quality</span>
							<select bind:value={resolution} class="studio-input mt-1">
								{#each model.resolutions as r (r)}
									<option value={r}>{r}</option>
								{/each}
							</select>
						</label>
					</div>
				{/if}

				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
						Est. ${estimate.toFixed(2)} · Today ${spentToday.toFixed(2)} of ${ceiling.toFixed(2)} cap
						{#if overCap}
							<span class="text-[var(--accent-danger-ink)]"> · over today's cap</span>
						{/if}
					</div>
					<button
						type="button"
						data-testid="cloud-video-generate-btn"
						disabled={submitting || !model || !startAssetId || !prompt.trim() || overCap}
						onclick={generate}
						class="studio-btn studio-btn-primary"
					>
						{submitting ? 'Sending…' : `Generate Cloud Clip (~$${estimate.toFixed(2)})`}
					</button>
				</div>

				{#if jobs.length > 0}
					<div class="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
						{#each jobs as j (j.id)}
							<div class="flex items-center justify-between gap-2 text-[11px]">
								<span class="min-w-0 truncate text-[var(--ink-bright)]" title={j.prompt}>
									{j.modelLabel} · {j.durationSeconds}s · {j.prompt}
								</span>
								<span
									class="studio-pill shrink-0 {j.status === 'succeeded'
										? 'studio-pill-ready'
										: j.status === 'failed'
											? 'studio-pill-warn'
											: ''}"
									title={j.error ?? ''}
								>
									{j.status === 'succeeded'
										? 'IN ASSETS'
										: j.status === 'failed'
											? 'FAILED'
											: j.status.toUpperCase()}
								</span>
							</div>
							{#if j.status === 'failed' && j.error}
								<p class="font-mono text-[10px] text-[var(--accent-danger-ink)]">{j.error}</p>
							{/if}
						{/each}
					</div>
				{/if}

				<div class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
					<div class="flex items-center gap-1.5">
						<span class="studio-field-label">Daily cap $</span>
						<input
							type="number"
							min="1"
							max="1000"
							step="1"
							bind:value={ceilingInput}
							aria-label="Daily cloud spend cap in USD"
							class="studio-input w-20 font-mono"
						/>
						<button type="button" onclick={saveCeiling} class="studio-btn studio-btn-sm">Save</button>
					</div>
					{#if keySource === 'keychain'}
						<button type="button" onclick={removeKey} class="studio-btn studio-btn-sm studio-btn-ghost">
							Remove fal Key
						</button>
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</div>

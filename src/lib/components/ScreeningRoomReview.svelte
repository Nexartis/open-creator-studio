<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { RenderReceipt } from '$lib/studio/types';
	import { postJson } from '$lib/studio/api';
	import { isInteractiveControlTarget, mediaUrl, shortHash } from '$lib/studio/format';

	let {
		receipts
	}: {
		receipts: RenderReceipt[];
	} = $props();

	let videoReceipts = $derived(
		receipts.filter((r) => r.kind === 'timeline-master' || r.kind === 'video-proof')
	);

	let collapsed = $state(false);
	let selectedId = $state<string | null>(null);
	let diffOpen = $state(false);
	let baselineOverride = $state<string | null>(null);
	let candidateOverride = $state<string | null>(null);
	let comparing = $state(false);
	let compareError = $state<string | null>(null);
	let compareResult = $state<{
		picture: { state: string; windows: Array<{ startSeconds: number; endSeconds: number }> };
		sound: string;
		chapters: string;
		elapsedSeconds: number;
	} | null>(null);
	let videoEl = $state<HTMLVideoElement | undefined>(undefined);

	let activeReceipt = $derived.by(() => {
		if (selectedId) {
			const hit = videoReceipts.find((r) => r.id === selectedId);
			if (hit) return hit;
		}
		return videoReceipts[0] ?? null;
	});

	let candidateId = $derived(
		candidateOverride && videoReceipts.some((r) => r.id === candidateOverride)
			? candidateOverride
			: (videoReceipts[0]?.id ?? '')
	);
	let baselineId = $derived(
		baselineOverride && videoReceipts.some((r) => r.id === baselineOverride)
			? baselineOverride
			: (videoReceipts[1]?.id ?? videoReceipts[0]?.id ?? '')
	);

	function onKeydown(event: KeyboardEvent) {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		if (isInteractiveControlTarget(event.target)) return;
		if (!videoReceipts.length) return;

		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			const idx = activeReceipt ? videoReceipts.findIndex((r) => r.id === activeReceipt.id) : 0;
			const next =
				event.key === 'ArrowDown'
					? Math.min(videoReceipts.length - 1, idx + 1)
					: Math.max(0, idx - 1);
			selectedId = videoReceipts[next].id;
		} else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && videoEl) {
			event.preventDefault();
			const delta = event.key === 'ArrowRight' ? 5 : -5;
			videoEl.currentTime = Math.max(0, Math.min(videoEl.duration || 9999, videoEl.currentTime + delta));
		} else if (event.key === ' ' && videoEl) {
			event.preventDefault();
			if (videoEl.paused) void videoEl.play();
			else videoEl.pause();
		}
	}

	async function runLayerDiff() {
		const base = videoReceipts.find((r) => r.id === baselineId);
		const cand = videoReceipts.find((r) => r.id === candidateId);
		if (!base || !cand) return;

		comparing = true;
		compareError = null;
		compareResult = null;
		try {
			const data = await postJson<{
				review?: {
					picture: { state: string; windows: Array<{ startSeconds: number; endSeconds: number }> };
					sound: string;
					chapters: string;
					elapsedSeconds: number;
				};
			}>('/api/review-layers', {
				baseline: { filePath: base.outputPath, sha256: base.sha256 },
				candidate: { filePath: cand.outputPath, sha256: cand.sha256 }
			});
			if (!data.ok || !data.review) {
				compareError = data.error || 'Packet-exact layer diff failed.';
				return;
			}
			compareResult = data.review;
		} finally {
			comparing = false;
		}
	}
</script>

{#if videoReceipts.length > 0 && activeReceipt}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<section
		aria-label="Screening Room and Packet-Exact Layer Review"
		tabindex="0"
		onkeydown={onKeydown}
		class="studio-panel focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
		data-testid="screening-room-panel"
	>
		<div class="studio-panel-head">
			<div class="flex min-w-0 flex-wrap items-center gap-2">
				<h2 class="studio-panel-title">
					Screening Room &amp; Render Receipts ({videoReceipts.length})
				</h2>
				<span class="font-mono text-[10px] text-[var(--ink-label)]">
					↑/↓ Takes · ←/→ ±5s · Space Play
				</span>
			</div>
			<div class="flex items-center gap-1.5">
				{#if videoReceipts.length >= 2 && !collapsed}
					<button
						type="button"
						aria-expanded={diffOpen}
						onclick={() => (diffOpen = !diffOpen)}
						class="studio-btn studio-btn-sm"
						data-testid="toggle-layer-diff-btn"
					>
						{diffOpen ? 'Hide Layer Diff' : 'Packet-Exact Layer Diff'}
					</button>
				{/if}
				<button
					type="button"
					aria-expanded={!collapsed}
					onclick={() => (collapsed = !collapsed)}
					class="studio-btn studio-btn-sm studio-btn-ghost"
				>
					{collapsed ? 'Expand' : 'Hide'}
				</button>
			</div>
		</div>

		{#if !collapsed}
			<div class="space-y-3 p-3.5">
				<div class="grid gap-3 @2xl:grid-cols-12">
					<div class="space-y-2 @2xl:col-span-8">
						<div class="overflow-hidden rounded-[6px] border border-[var(--border-subtle)] bg-black">
							<video
								bind:this={videoEl}
								controls
								playsinline
								preload="metadata"
								src={mediaUrl(activeReceipt.outputPath)}
								class="aspect-video w-full"
							>
								<track kind="captions" />
							</video>
						</div>
						<div class="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
							<span class="studio-pill studio-pill-accent">{activeReceipt.kind}</span>
							<span>{activeReceipt.durationSeconds.toFixed(1)}s</span>
							<span>{activeReceipt.encoder}</span>
							<span>{activeReceipt.colorMeta}</span>
							<span>SHA {shortHash(activeReceipt.sha256, 12)}</span>
						</div>
					</div>

					<div class="max-h-72 space-y-1.5 overflow-y-auto @2xl:col-span-4">
						{#each videoReceipts as r, idx (r.id)}
							{const isSelected = $derived(r.id === activeReceipt.id)}
							<button
								type="button"
								aria-pressed={isSelected}
								onclick={() => (selectedId = r.id)}
								class="w-full rounded-[5px] border px-2.5 py-2 text-left transition-colors {isSelected
									? 'border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)]'
									: 'border-[var(--border-subtle)] bg-[var(--bg-inspector)] hover:border-[var(--border-panel)]'}"
							>
								<div class="flex items-center justify-between gap-2">
									<span class="font-mono text-[10px] font-semibold text-[var(--ink-bright)]">
										#{videoReceipts.length - idx} · {r.kind === 'timeline-master' ? 'Timeline Master' : 'BT.709 Proof'}
									</span>
									<span class="font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
										{r.durationSeconds.toFixed(1)}s
									</span>
								</div>
								<div class="mt-0.5 truncate font-mono text-[9px] text-[var(--ink-label)]">
									{shortHash(r.sha256, 16)} · {r.createdAt.slice(0, 19).replace('T', ' ')}
								</div>
							</button>
						{/each}
					</div>
				</div>

				{#if diffOpen && videoReceipts.length >= 2}
					<div class="space-y-2.5 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3">
						<div class="flex flex-wrap items-center gap-2">
							<label class="flex items-center gap-1.5 text-[11px] text-[var(--ink-label)]">
								Baseline
								<select
									value={baselineId}
									onchange={(e) => (baselineOverride = (e.currentTarget as HTMLSelectElement).value)}
									class="studio-select font-mono text-[10px]"
								>
									{#each videoReceipts as r, idx (r.id)}
										<option value={r.id}>#{videoReceipts.length - idx} · {r.kind} ({shortHash(r.sha256, 8)})</option>
									{/each}
								</select>
							</label>
							<label class="flex items-center gap-1.5 text-[11px] text-[var(--ink-label)]">
								Candidate
								<select
									value={candidateId}
									onchange={(e) => (candidateOverride = (e.currentTarget as HTMLSelectElement).value)}
									class="studio-select font-mono text-[10px]"
								>
									{#each videoReceipts as r, idx (r.id)}
										<option value={r.id}>#{videoReceipts.length - idx} · {r.kind} ({shortHash(r.sha256, 8)})</option>
									{/each}
								</select>
							</label>
							<button
								type="button"
								disabled={comparing || !baselineId || !candidateId}
								onclick={runLayerDiff}
								class="studio-btn studio-btn-sm studio-btn-primary"
								data-testid="run-layer-diff-btn"
							>
								{comparing ? 'Inspecting Packets…' : 'Compare Layers (ffprobe)'}
							</button>
						</div>

						{#if compareError}
							<div class="studio-alert studio-alert-danger">{compareError}</div>
						{/if}

						{#if compareResult}
							<div class="grid gap-2 font-mono text-[11px] @md:grid-cols-3">
								<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2">
									<div class="text-[9px] text-[var(--ink-label)] uppercase">Picture</div>
									<div class="mt-0.5 font-bold {compareResult.picture.state === 'identical' ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-primary-ink)]'}">
										{compareResult.picture.state.toUpperCase()}
									</div>
									{#if compareResult.picture.windows.length > 0}
										<div class="mt-0.5 text-[9px] text-[var(--ink-label)]">
											{compareResult.picture.windows.length} changed window(s)
										</div>
									{/if}
								</div>
								<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2">
									<div class="text-[9px] text-[var(--ink-label)] uppercase">Sound</div>
									<div class="mt-0.5 font-bold {compareResult.sound === 'identical' ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-primary-ink)]'}">
										{compareResult.sound.toUpperCase()}
									</div>
								</div>
								<div class="rounded border border-[var(--border-subtle)] bg-[var(--bg-card)] p-2">
									<div class="text-[9px] text-[var(--ink-label)] uppercase">Chapters</div>
									<div class="mt-0.5 font-bold {compareResult.chapters === 'identical' ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-primary-ink)]'}">
										{compareResult.chapters.toUpperCase()} · {compareResult.elapsedSeconds.toFixed(2)}s
									</div>
								</div>
							</div>
						{/if}
					</div>
				{/if}
			</div>
		{/if}
	</section>
{/if}

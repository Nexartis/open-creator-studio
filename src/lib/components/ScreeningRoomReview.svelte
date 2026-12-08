<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { RenderReceipt } from '$lib/studio/types';

	let {
		receipts
	}: {
		receipts: RenderReceipt[];
	} = $props();

	let videoReceipts = $derived(
		receipts.filter((r) => r.kind === 'timeline-master' || r.kind === 'video-proof')
	);

	let selectedId = $state<string | null>(null);
	let diffOpen = $state(false);
	let baselineId = $state<string>('');
	let candidateId = $state<string>('');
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

	$effect(() => {
		if (videoReceipts.length >= 2) {
			if (!candidateId || !videoReceipts.some((r) => r.id === candidateId)) {
				candidateId = videoReceipts[0].id;
			}
			if (!baselineId || !videoReceipts.some((r) => r.id === baselineId)) {
				baselineId = videoReceipts[1].id;
			}
		}
	});

	function onKeydown(event: KeyboardEvent) {
		const target = event.target as HTMLElement | null;
		if (
			target &&
			(target.tagName === 'INPUT' ||
				target.tagName === 'TEXTAREA' ||
				target.tagName === 'SELECT' ||
				target.isContentEditable)
		) {
			return;
		}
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
			const res = await fetch('/api/review-layers', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					baseline: { filePath: base.outputPath, sha256: base.sha256 },
					candidate: { filePath: cand.outputPath, sha256: cand.sha256 }
				})
			});
			const data = await res.json();
			if (!res.ok || !data.ok) {
				compareError = data.error || 'Packet-exact layer diff failed.';
				return;
			}
			compareResult = data.review;
		} catch (err) {
			compareError = err instanceof Error ? err.message : String(err);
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
		class="studio-panel p-4 space-y-3 focus:outline-none focus:ring-1 focus:ring-[var(--accent-primary)]"
		data-testid="screening-room-panel"
	>
		<div class="flex flex-wrap items-center justify-between gap-2">
			<div>
				<div class="flex items-center gap-2">
					<h2 class="text-[13px] font-bold text-[var(--ink-bright)]">
						Screening Room &amp; Render Receipts ({videoReceipts.length})
					</h2>
					<span class="font-mono text-[10px] text-[var(--ink-label)]">
						↑/↓ Takes · ←/→ ±5s · Space Play
					</span>
				</div>
			</div>
			{#if videoReceipts.length >= 2}
				<button
					type="button"
					onclick={() => (diffOpen = !diffOpen)}
					class="studio-btn studio-btn-sm"
					data-testid="toggle-layer-diff-btn"
				>
					{diffOpen ? 'Hide Layer Diff' : 'Packet-Exact Layer Diff'}
				</button>
			{/if}
		</div>

		<div class="grid gap-3 lg:grid-cols-12">
			<div class="lg:col-span-8 space-y-2">
				<div class="overflow-hidden rounded-[6px] border border-[var(--border-subtle)] bg-black">
					<video
						bind:this={videoEl}
						controls
						playsinline
						preload="metadata"
						src={`/api/media?path=${encodeURIComponent(activeReceipt.outputPath)}`}
						class="aspect-video w-full"
					>
						<track kind="captions" />
					</video>
				</div>
				<div class="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
					<span class="rounded bg-[var(--bg-inspector)] px-2 py-0.5 text-[var(--ink-bright)]">
						{activeReceipt.kind}
					</span>
					<span>{activeReceipt.durationSeconds.toFixed(1)}s</span>
					<span>{activeReceipt.encoder}</span>
					<span>{activeReceipt.colorMeta}</span>
					<span>SHA {activeReceipt.sha256.slice(0, 12)}</span>
				</div>
			</div>

			<div class="lg:col-span-4 space-y-1.5 max-h-72 overflow-y-auto">
				{#each videoReceipts as r, idx (r.id)}
					{@const isSelected = r.id === activeReceipt.id}
					<button
						type="button"
						onclick={() => (selectedId = r.id)}
						class="w-full rounded-[5px] border px-2.5 py-2 text-left transition-colors {isSelected
							? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/12'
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
							{r.sha256.slice(0, 16)} · {r.createdAt.slice(0, 19).replace('T', ' ')}
						</div>
					</button>
				{/each}
			</div>
		</div>

		{#if diffOpen && videoReceipts.length >= 2}
			<div class="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-inspector)] p-3 space-y-2.5">
				<div class="flex flex-wrap items-center gap-2">
					<label class="flex items-center gap-1.5 text-[11px] text-[var(--ink-label)]">
						Baseline
						<select bind:value={baselineId} class="studio-select font-mono text-[10px]">
							{#each videoReceipts as r, idx (r.id)}
								<option value={r.id}>#{videoReceipts.length - idx} · {r.kind} ({r.sha256.slice(0, 8)})</option>
							{/each}
						</select>
					</label>
					<label class="flex items-center gap-1.5 text-[11px] text-[var(--ink-label)]">
						Candidate
						<select bind:value={candidateId} class="studio-select font-mono text-[10px]">
							{#each videoReceipts as r, idx (r.id)}
								<option value={r.id}>#{videoReceipts.length - idx} · {r.kind} ({r.sha256.slice(0, 8)})</option>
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
					<div class="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
						{compareError}
					</div>
				{/if}

				{#if compareResult}
					<div class="grid gap-2 sm:grid-cols-3 font-mono text-[11px]">
						<div class="rounded border border-[var(--border-subtle)] bg-black/30 p-2">
							<div class="text-[9px] uppercase text-[var(--ink-label)]">Picture</div>
							<div class="mt-0.5 font-bold {compareResult.picture.state === 'identical' ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-primary-ink)]'}">
								{compareResult.picture.state.toUpperCase()}
							</div>
							{#if compareResult.picture.windows.length > 0}
								<div class="mt-0.5 text-[9px] text-[var(--ink-label)]">
									{compareResult.picture.windows.length} changed window(s)
								</div>
							{/if}
						</div>
						<div class="rounded border border-[var(--border-subtle)] bg-black/30 p-2">
							<div class="text-[9px] uppercase text-[var(--ink-label)]">Sound</div>
							<div class="mt-0.5 font-bold {compareResult.sound === 'identical' ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-primary-ink)]'}">
								{compareResult.sound.toUpperCase()}
							</div>
						</div>
						<div class="rounded border border-[var(--border-subtle)] bg-black/30 p-2">
							<div class="text-[9px] uppercase text-[var(--ink-label)]">Chapters</div>
							<div class="mt-0.5 font-bold {compareResult.chapters === 'identical' ? 'text-[var(--accent-ready-ink)]' : 'text-[var(--accent-primary-ink)]'}">
								{compareResult.chapters.toUpperCase()} · {compareResult.elapsedSeconds.toFixed(2)}s
							</div>
						</div>
					</div>
				{/if}
			</div>
		{/if}
	</section>
{/if}

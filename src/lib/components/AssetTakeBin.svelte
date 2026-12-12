<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { LocalAssetRecord } from '$lib/studio/types';

	let {
		assets,
		animatingAssetId = null,
		onToggleHeart,
		onAddToTimeline,
		onAnimateStill
	}: {
		assets: LocalAssetRecord[];
		animatingAssetId?: string | null;
		onToggleHeart: (asset: LocalAssetRecord) => void;
		onAddToTimeline: (asset: LocalAssetRecord, busOverride?: 'music' | 'voice' | 'sfx') => void;
		onAnimateStill: (asset: LocalAssetRecord) => void;
	} = $props();

	const COMPACT_LIMIT = 3;
	let showAll = $state(false);
	let heartedOnly = $state(false);
	let kindFilter = $state<'all' | 'video' | 'image' | 'audio' | 'voice'>('all');
	let heartedCount = $derived(assets.filter((a) => a.hearted).length);
	let visible = $derived(
		assets.filter((a) => {
			if (heartedOnly && !a.hearted) return false;
			if (kindFilter !== 'all' && a.kind !== kindFilter) return false;
			return true;
		})
	);
	let displayed = $derived(showAll ? visible : visible.slice(0, COMPACT_LIMIT));
</script>

<div class="studio-panel">
	<div class="studio-panel-head">
		<div>
			<div class="studio-panel-title">
				Recent Takes ({displayed.length} / {visible.length})
			</div>
			<div class="studio-panel-sub">
				Showing your latest takes here — browse your full library anytime in the Assets tray (top-right).
			</div>
		</div>
		<div class="flex flex-wrap items-center gap-1.5">
			{#if visible.length > COMPACT_LIMIT}
				<button
					type="button"
					onclick={() => (showAll = !showAll)}
					class="studio-btn studio-btn-sm"
				>
					{showAll ? 'Show Latest 3' : `Show All (${visible.length})`}
				</button>
			{/if}
			{#each ['all', 'video', 'image', 'audio', 'voice'] as const as k (k)}
				<button
					type="button"
					onclick={() => (kindFilter = k)}
					class="studio-btn studio-btn-sm {kindFilter === k ? 'studio-btn-accent' : ''}"
				>
					{k === 'all' ? 'All' : k.toUpperCase()}
				</button>
			{/each}
			<button
				type="button"
				onclick={() => (heartedOnly = !heartedOnly)}
				class="studio-btn studio-btn-sm {heartedOnly ? 'studio-btn-accent' : ''}"
			>
				★ {heartedOnly ? `Hearted (${heartedCount})` : `Filter Hearted (${heartedCount})`}
			</button>
		</div>
	</div>

	<div class="p-3">
		{#if visible.length === 0}
			<div class="rounded-[6px] border border-dashed border-[var(--border-panel)] bg-[var(--bg-inspector)] px-4 py-6 text-center text-[11px] text-[var(--ink-label)]">
				{assets.length === 0
					? 'No local takes yet. Generate a Keyframe, Audio Loop, or Import a local file above.'
					: heartedOnly
						? 'No hearted takes yet — click ★ on any take to favorite it.'
						: `No ${kindFilter} takes match this filter.`}
			</div>
		{:else}
			<div class="grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-3">
				{#each displayed as asset (`${asset.id}:${asset.sha256}`)}
					<div class="flex flex-col justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
						<div class="space-y-1.5">
							<div class="flex items-center justify-between gap-1.5">
								<span class="studio-pill">{asset.engine}</span>
								<div class="flex items-center gap-1.5">
									<span class="font-mono text-[10px] text-[var(--ink-label)] tabular-nums">
										{asset.durationSeconds > 0 ? `${asset.durationSeconds.toFixed(1)}s · ` : ''}{asset.elapsedSeconds > 0 ? `${asset.elapsedSeconds}s` : 'local'}
									</span>
									<button
										type="button"
										aria-label={asset.hearted ? 'Remove heart' : 'Heart take'}
										onclick={() => onToggleHeart(asset)}
										class="inline-flex h-6 w-6 items-center justify-center rounded-[4px] border text-[11px] transition-colors {asset.hearted
											? 'border-[var(--accent-primary-border)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary-ink)]'
											: 'border-transparent text-[var(--ink-dim)] hover:border-[var(--border-panel)] hover:text-[var(--ink-bright)]'}"
									>
										{asset.hearted ? '★' : '☆'}
									</button>
								</div>
							</div>
							<p class="line-clamp-2 text-[11px] text-[var(--ink-muted)]" title={asset.prompt}>
								{asset.prompt}
							</p>
							{#if asset.meta?.bpm || asset.meta?.keyscale || asset.meta?.scorePath}
								<div class="flex flex-wrap gap-1 font-mono text-[9px] text-[var(--ink-label)]">
									{#if asset.meta?.bpm}
										<span class="rounded bg-black/30 px-1.5 py-0.5">{asset.meta.bpm} BPM</span>
									{/if}
									{#if asset.meta?.keyscale}
										<span class="rounded bg-black/30 px-1.5 py-0.5">{asset.meta.keyscale}</span>
									{/if}
									{#if asset.meta?.scorePath}
										<span class="rounded bg-black/30 px-1.5 py-0.5 text-[var(--accent-primary-ink)]">ABC Score</span>
									{/if}
								</div>
							{/if}
						</div>

						<div>
							{#if asset.kind === 'image'}
								<img
									src={`/api/media?path=${encodeURIComponent(asset.outputPath)}`}
									alt={asset.prompt}
									class="aspect-video w-full rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-preview)] object-cover"
								/>
							{:else if asset.kind === 'video'}
								<video
									controls
									loop
									muted
									preload="metadata"
									src={`/api/media?path=${encodeURIComponent(asset.outputPath)}`}
									class="aspect-video w-full rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-preview)]"
								>
									<track kind="captions" />
								</video>
							{:else}
								<audio
									controls
									preload="metadata"
									src={`/api/media?path=${encodeURIComponent(asset.outputPath)}`}
									class="w-full"
								></audio>
							{/if}
						</div>

						<div class="flex flex-wrap gap-1.5 pt-1">
							{#if asset.kind === 'audio' || asset.kind === 'voice'}
								<button
									type="button"
									onclick={() => onAddToTimeline(asset)}
									class="studio-btn studio-btn-sm studio-btn-accent flex-1"
								>
									+ Timeline
								</button>
								<button
									type="button"
									onclick={() => onAddToTimeline(asset, 'music')}
									class="studio-btn studio-btn-sm"
									title="Place on Music bus"
								>
									+Music
								</button>
								<button
									type="button"
									onclick={() => onAddToTimeline(asset, 'sfx')}
									class="studio-btn studio-btn-sm"
									title="Place on SFX bus"
								>
									+SFX
								</button>
								<button
									type="button"
									onclick={() => onAddToTimeline(asset, 'voice')}
									class="studio-btn studio-btn-sm"
									title="Place on Voice bus"
								>
									+Voice
								</button>
							{:else}
								<button
									type="button"
									onclick={() => onAddToTimeline(asset)}
									class="studio-btn studio-btn-sm studio-btn-accent flex-1"
								>
									+ Timeline
								</button>
							{/if}
							{#if asset.kind === 'image'}
								<button
									type="button"
									disabled={animatingAssetId === asset.id}
									onclick={() => onAnimateStill(asset)}
									class="studio-btn studio-btn-sm flex-1"
								>
									{animatingAssetId === asset.id ? 'Animating…' : 'Animate Motion'}
								</button>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</div>
</div>

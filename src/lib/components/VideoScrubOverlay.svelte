<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy } from 'svelte';

	const HOVER_REVEAL_DELAY_MS = 1050;

	let {
		currentTime = 0,
		duration = 0,
		bufferedEnd = 0,
		ariaLabel = 'Video timeline scrubber',
		onSeek
	}: {
		currentTime: number;
		duration: number;
		bufferedEnd?: number;
		ariaLabel?: string;
		onSeek: (seconds: number) => void;
	} = $props();

	let trackEl = $state<HTMLDivElement | null>(null);
	let dragging = $state(false);
	let hoverTimecodeVisible = $state(false);
	let hoverSeconds = $state<number | null>(null);
	let hoverRatio = $state(0);
	let hoverTimer: ReturnType<typeof setTimeout> | null = null;

	function clamp(val: number, min: number, max: number): number {
		return Math.min(max, Math.max(min, val));
	}

	function formatTimecode(seconds: number): string {
		const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
		const mins = Math.floor(safe / 60);
		const secs = Math.floor(safe % 60);
		const tenths = Math.floor((safe - Math.floor(safe)) * 10);
		return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
	}

	function ratioFromClientX(clientX: number): number {
		if (!trackEl) return 0;
		const box = trackEl.getBoundingClientRect();
		if (box.width <= 0) return 0;
		return clamp((clientX - box.left) / box.width, 0, 1);
	}

	function clearHoverTimer() {
		if (hoverTimer !== null) {
			clearTimeout(hoverTimer);
			hoverTimer = null;
		}
	}

	function onPointerEnter(e: PointerEvent) {
		const ratio = ratioFromClientX(e.clientX);
		hoverRatio = ratio;
		hoverSeconds = ratio * Math.max(0, duration);
		clearHoverTimer();
		hoverTimer = setTimeout(() => {
			hoverTimecodeVisible = true;
		}, HOVER_REVEAL_DELAY_MS);
	}

	function onPointerMove(e: PointerEvent) {
		const ratio = ratioFromClientX(e.clientX);
		hoverRatio = ratio;
		hoverSeconds = ratio * Math.max(0, duration);
		if (dragging && duration > 0) {
			onSeek(ratio * duration);
		}
	}

	function onPointerLeave() {
		clearHoverTimer();
		if (!dragging) {
			hoverTimecodeVisible = false;
			hoverSeconds = null;
		}
	}

	function onPointerDown(e: PointerEvent) {
		if (duration <= 0) return;
		dragging = true;
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		const ratio = ratioFromClientX(e.clientX);
		hoverRatio = ratio;
		hoverSeconds = ratio * duration;
		onSeek(ratio * duration);
	}

	function onPointerUp(e: PointerEvent) {
		if (!dragging) return;
		dragging = false;
		try {
			(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
		} catch {
			// pointer capture already released
		}
	}

	function onKeydown(e: KeyboardEvent) {
		if (duration <= 0) return;
		const step = e.shiftKey ? 5 : 1;
		if (e.key === 'ArrowLeft') {
			e.preventDefault();
			onSeek(clamp(currentTime - step, 0, duration));
		} else if (e.key === 'ArrowRight') {
			e.preventDefault();
			onSeek(clamp(currentTime + step, 0, duration));
		} else if (e.key === 'Home') {
			e.preventDefault();
			onSeek(0);
		} else if (e.key === 'End') {
			e.preventDefault();
			onSeek(duration);
		}
	}

	onDestroy(() => clearHoverTimer());

	let playedPct = $derived(duration > 0 ? clamp((currentTime / duration) * 100, 0, 100) : 0);
	let bufferedPct = $derived(duration > 0 ? clamp((bufferedEnd / duration) * 100, 0, 100) : 0);
	let showTimecode = $derived(dragging || hoverTimecodeVisible);
	let displaySeconds = $derived(dragging ? currentTime : (hoverSeconds ?? currentTime));
	let pillLeftPct = $derived(dragging ? playedPct : clamp(hoverRatio * 100, 4, 96));
</script>

<div
	bind:this={trackEl}
	data-testid="video-scrub-overlay"
	role="slider"
	tabindex="0"
	aria-label={ariaLabel}
	aria-valuemin={0}
	aria-valuemax={Number(Math.max(0, duration).toFixed(2))}
	aria-valuenow={Number(clamp(currentTime, 0, Math.max(0, duration)).toFixed(2))}
	aria-valuetext={`${formatTimecode(currentTime)} of ${formatTimecode(duration)}`}
	onpointerenter={onPointerEnter}
	onpointermove={onPointerMove}
	onpointerleave={onPointerLeave}
	onpointerdown={onPointerDown}
	onpointerup={onPointerUp}
	onpointercancel={onPointerUp}
	onkeydown={onKeydown}
	class="group relative flex h-5 w-full cursor-pointer items-end select-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
>
	{#if showTimecode && duration > 0}
		<div
			data-testid="scrub-timecode-pill"
			class="pointer-events-none absolute -top-6 -translate-x-1/2 rounded bg-[#050505]/85 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[var(--ink-bright)] ring-1 ring-[var(--border-panel)]"
			style="left: {pillLeftPct}%;"
		>
			{formatTimecode(displaySeconds)} / {formatTimecode(duration)}
		</div>
	{/if}

	<!-- Translucent hairline track -->
	<div
		class="relative w-full overflow-hidden rounded-full bg-white/15 backdrop-blur-[1px] transition-all duration-150 {dragging
			? 'h-[4px]'
			: 'h-[2px] group-hover:h-[3px]'}"
	>
		<div
			class="absolute inset-y-0 left-0 bg-white/25"
			style="width: {bufferedPct}%;"
		></div>
		<div
			class="absolute inset-y-0 left-0 bg-[var(--accent-primary)]"
			style="width: {playedPct}%;"
		></div>
	</div>
</div>

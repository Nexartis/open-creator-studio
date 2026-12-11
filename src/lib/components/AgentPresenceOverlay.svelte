<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { AgentPresence } from '@open-creator-studio/agent-os/types';

	let {
		presence = null
	}: {
		presence?: AgentPresence | null;
	} = $props();

	let rect = $state<{ left: number; top: number; width: number; height: number } | null>(null);
	let lastScrolledKey = '';

	function clamp(val: number, min: number, max: number): number {
		return Math.min(max, Math.max(min, val));
	}

	function resolveTargetRect(allowScroll = false): boolean {
		if (typeof document === 'undefined' || !presence?.spotlight?.active) {
			rect = null;
			return false;
		}
		const { target, itemId, x, y } = presence.spotlight;
		let el: Element | null = null;
		if (target && itemId) {
			el = document.querySelector(
				`[data-oaei-target="${CSS.escape(target)}"][data-oaei-item-id="${CSS.escape(itemId)}"]`
			);
		}
		if (!el && itemId) {
			el = document.querySelector(`[data-oaei-item-id="${CSS.escape(itemId)}"]`);
		}
		if (!el && target) {
			el = document.querySelector(`[data-oaei-target="${CSS.escape(target)}"]`);
		}
		if (el) {
			const key = `${target ?? ''}:${itemId ?? ''}`;
			if (allowScroll && key !== lastScrolledKey && typeof el.scrollIntoView === 'function') {
				lastScrolledKey = key;
				const boxBefore = el.getBoundingClientRect();
				const outOfView =
					boxBefore.top < 0 ||
					boxBefore.bottom > window.innerHeight ||
					boxBefore.left < 0 ||
					boxBefore.right > window.innerWidth;
				if (outOfView) {
					el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
				}
			}
			const box = el.getBoundingClientRect();
			if (box.width > 0 || box.height > 0) {
				rect = {
					left: Math.round(box.left),
					top: Math.round(box.top),
					width: Math.round(box.width),
					height: Math.round(box.height)
				};
				return true;
			}
		}
		if (typeof x === 'number' && typeof y === 'number') {
			rect = { left: x - 18, top: y - 18, width: 36, height: 36 };
			return true;
		}
		rect = null;
		return false;
	}

	// 12-frame rAF retry loop handles station switches & lazy DOM mounts smoothly
	$effect(() => {
		const active = presence?.spotlight?.active;
		const _t = presence?.spotlight?.target;
		const _i = presence?.spotlight?.itemId;
		void _t;
		void _i;

		if (!active || typeof window === 'undefined') {
			rect = null;
			lastScrolledKey = '';
			return;
		}

		let rafId = 0;
		let attempts = 0;
		const maxFrames = 12;

		const pollFrame = () => {
			const found = resolveTargetRect(attempts === 0);
			attempts += 1;
			if (!found && attempts < maxFrames) {
				rafId = window.requestAnimationFrame(pollFrame);
			}
		};

		pollFrame();

		const onReflow = () => {
			resolveTargetRect(false);
		};
		window.addEventListener('resize', onReflow, { passive: true });
		window.addEventListener('scroll', onReflow, { passive: true, capture: true });
		return () => {
			if (rafId) window.cancelAnimationFrame(rafId);
			window.removeEventListener('resize', onReflow);
			window.removeEventListener('scroll', onReflow, true);
		};
	});

	let announcement = $derived(
		presence?.spotlight?.active
			? `${presence.name} highlighting ${presence.spotlight.label ?? presence.spotlight.target ?? 'studio control'}`
			: ''
	);

	let clampedBox = $derived.by(() => {
		if (!rect || typeof window === 'undefined') return null;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const left = clamp(rect.left - 3, 4, Math.max(4, vw - 44));
		const top = clamp(rect.top - 3, 4, Math.max(4, vh - 32));
		const width = Math.min(rect.width + 6, Math.max(24, vw - left - 4));
		const height = Math.min(rect.height + 6, Math.max(24, vh - top - 4));
		return { left, top, width, height, placeBelow: top < 34 };
	});
</script>

<div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
	{announcement}
</div>

{#if presence?.spotlight?.active && clampedBox}
	<div
		data-oaei-ignore="true"
		data-testid="agent-presence-overlay"
		aria-hidden="true"
		class="pointer-events-none fixed inset-0 z-40"
	>
		<div
			class="fixed rounded-[6px] border-2 border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] transition-all duration-200 ease-out motion-reduce:transition-none"
			style="left: {clampedBox.left}px; top: {clampedBox.top}px; width: {clampedBox.width}px; height: {clampedBox.height}px;"
		>
			<div
				class="absolute left-0 inline-flex max-w-[240px] items-center gap-1.5 truncate rounded bg-[var(--bg-titlebar)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary-ink)] shadow-md ring-1 ring-[var(--accent-primary-border)] {clampedBox.placeBelow
					? '-bottom-6'
					: '-top-6'}"
			>
				<span class="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]"></span>
				<span class="truncate">{presence.spotlight.label ?? presence.name}</span>
			</div>
		</div>
	</div>
{/if}

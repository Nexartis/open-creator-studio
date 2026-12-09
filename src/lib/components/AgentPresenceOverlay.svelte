<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { AgentPresence } from '@open-creator-studio/agent-os/types';

	let {
		presence = null
	}: {
		presence?: AgentPresence | null;
	} = $props();

	let rect = $state<{ left: number; top: number; width: number; height: number } | null>(null);

	function resolveTargetRect() {
		if (typeof document === 'undefined' || !presence?.spotlight?.active) {
			rect = null;
			return;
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
			const box = el.getBoundingClientRect();
			rect = {
				left: Math.round(box.left),
				top: Math.round(box.top),
				width: Math.round(box.width),
				height: Math.round(box.height)
			};
			return;
		}
		if (typeof x === 'number' && typeof y === 'number') {
			rect = { left: x - 18, top: y - 18, width: 36, height: 36 };
			return;
		}
		rect = null;
	}

	$effect(() => {
		const active = presence?.spotlight?.active;
		const _t = presence?.spotlight?.target;
		const _i = presence?.spotlight?.itemId;
		void _t;
		void _i;
		resolveTargetRect();
		if (!active || typeof window === 'undefined') return;
		const onReflow = () => resolveTargetRect();
		window.addEventListener('resize', onReflow, { passive: true });
		window.addEventListener('scroll', onReflow, { passive: true, capture: true });
		return () => {
			window.removeEventListener('resize', onReflow);
			window.removeEventListener('scroll', onReflow, true);
		};
	});
</script>

{#if presence?.spotlight?.active && rect}
	<div
		data-oaei-ignore="true"
		data-testid="agent-presence-overlay"
		aria-hidden="true"
		class="pointer-events-none fixed inset-0 z-40"
	>
		<div
			class="fixed rounded-[6px] border-2 border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] transition-all duration-200 ease-out motion-reduce:transition-none"
			style="left: {rect.left - 3}px; top: {rect.top - 3}px; width: {rect.width + 6}px; height: {rect.height + 6}px;"
		>
			<div
				class="absolute left-0 inline-flex items-center gap-1.5 rounded bg-[var(--bg-titlebar)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent-primary-ink)] shadow-md ring-1 ring-[var(--accent-primary-border)] {rect.top < 28 ? '-bottom-6' : '-top-6'}"
			>
				<span class="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]"></span>
				<span>{presence.spotlight.label ?? presence.name}</span>
			</div>
		</div>
	</div>
{/if}

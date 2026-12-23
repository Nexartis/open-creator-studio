<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		title,
		subtitle,
		badges,
		actions
	}: {
		title: string;
		subtitle?: string;
		badges?: Snippet;
		actions?: Snippet;
	} = $props();
</script>

<div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
	<div class="min-w-0 flex-1">
		<div class="flex flex-wrap items-center gap-2">
			<h1 class="text-[16px] font-bold tracking-[-0.015em] text-[var(--ink-bright)]">{title}</h1>
			{#if badges}
				{@render badges()}
			{/if}
		</div>
		{#if subtitle}
			<p class="mt-0.5 text-[11px] text-[var(--ink-label)]">{subtitle}</p>
		{/if}
	</div>
	{#if actions}
		<div class="flex max-w-full flex-wrap items-center gap-2">
			{@render actions()}
		</div>
	{/if}
</div>

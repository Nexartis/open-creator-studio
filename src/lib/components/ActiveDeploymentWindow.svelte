<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { ApprovalScopeGrant } from '@open-creator-studio/agent-os/types';
	import { formatRemainingMinutes } from '$lib/studio/format';

	const { scope }: { scope: ApprovalScopeGrant } = $props();
	let now = $state(Date.now());
	onMount(() => {
		const timer = setInterval(() => { now = Date.now(); }, 15_000);
		return () => clearInterval(timer);
	});
</script>

{#if scope.deploymentWindow}
	{const ids = $derived(scope.deploymentWindow.domainIds)}
	<details class="min-w-0 text-[11px] leading-relaxed">
		<summary class="cursor-pointer">
			<strong>{scope.deploymentWindow.controlPlaneUrl === 'https://cubicube.com' ? 'Production' : 'Development'}</strong>
			· {ids.length} {ids.length === 1 ? 'site' : 'sites'}
		</summary>
		<ul class="max-h-28 overflow-y-auto py-1">
			{#each ids as id (id)}<li class="break-all"><code>{id}</code></li>{/each}
		</ul>
	</details>
	<div class="font-mono text-[10px]">
		{scope.usedCalls}/{scope.maxCalls} calls · {scope.usedCalls >= scope.maxCalls ? 'Limit reached' : formatRemainingMinutes(scope.expiresAt, now)}
	</div>
{/if}

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { DeploymentWindow as WindowSpec } from '@open-creator-studio/agent-os/types';
	import type { CubiCubeFleetState } from '@open-creator-studio/addon-cubicube-manager/types';

	const { window: spec, maxCalls }: { window: WindowSpec; maxCalls: number } = $props();
	let names = $state<Record<string, string>>({});

	// Labels are hints from the local control-plane inventory. IDs remain visible and authoritative.
	onMount(() => {
		const controller = new AbortController();
		void fetch('/api/plugins/cubicube-manager/state', { signal: controller.signal })
			.then(async res => {
				if (!res.ok) return;
				const {state} = (await res.json()) as {state?: CubiCubeFleetState};
				if (state?.controlPlaneUrl !== spec.controlPlaneUrl) return;
				names = Object.fromEntries(state.cubicubes
					.filter(site => site.source === 'control-plane' && site.domainId && site.domainName)
					.map(site => [site.domainId, site.domainName]));
			}).catch(() => {});
		return () => controller.abort();
	});
</script>

<section class="grid min-w-0 gap-1.5 text-[11px] leading-relaxed text-[var(--ink-main)]" aria-label="Pegasus deployment window">
	<strong class="text-[var(--ink-bright)]">{spec.controlPlaneUrl === 'https://cubicube.com' ? 'Production' : 'Development'} · Pegasus</strong>
	<span>{spec.domainIds.length} {spec.domainIds.length === 1 ? 'site' : 'sites'} · Up to {maxCalls} {maxCalls === 1 ? 'deployment' : 'deployments'} total</span>
	<ul class="max-h-28 overflow-auto rounded border border-[var(--border-panel)] bg-[var(--bg-inspector)] px-2 py-1">
		{#each spec.domainIds as id (id)}
			<li class="break-all py-0.5">
				{#if Object.hasOwn(names, id)}<span class="block font-sans">{names[id]}</span>{/if}
				<code>{id}</code>
			</li>
		{/each}
	</ul>
	<span class="font-sans">Updates keep the installed Core and add-ons. Prompts and new installations are allowed. Replacements require separate approval. Revoke anytime.</span>
</section>

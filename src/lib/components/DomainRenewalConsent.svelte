<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	let {
		args,
		checked = $bindable()
	}: { args: Record<string, unknown>; checked?: boolean } = $props();
	const terms = $derived(args.renewalTerms as { version?: string; domain?: string; years?: number } | undefined);
</script>

{#if terms?.version === 'domain-renewal-v1' && terms.domain === String(args.domain).trim().toLowerCase() && terms.years && args.mode !== 'preview'}
	<div class="my-3 space-y-2 text-sm leading-5">
		<label class="flex items-center gap-2">
			<input type="checkbox" bind:checked autocomplete="off" />
			<span>Allow automatic renewal for <bdi>{terms.domain}</bdi></span>
		</label>
		<p>I authorize CubiCube to save my payment method and charge me without further action every {terms.years === 1 ? 'year' : terms.years + ' years'}, starting up to 24 hours before each expiry. The price is the then-current renewal rate for this extension plus tax, less eligible credits. I can turn this off in Account → Domains before the charge starts.</p>
		<p>{checked ? 'Approval includes automatic renewal.' : 'Approval covers this order only.'}</p>
	</div>
{:else if args.mode !== 'preview'}
	<p class="my-2 text-sm">One-time registration. You can enable automatic renewal later in CubiCube under Account → Domains.</p>
{/if}

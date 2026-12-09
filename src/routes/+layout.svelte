<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { registerStudioWebMcpTools } from '$lib/webmcp/register';
	import '../app.css';
	let { children } = $props();

	onMount(() => registerStudioWebMcpTools());
</script>

{@render children()}

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { STUDIO_DISPLAY_NAME } from '$lib/studio/brand';
	import { page } from '$app/state';
</script>

<div class="flex min-h-screen items-center justify-center bg-[var(--bg-body)] p-6 text-[var(--ink-main)]">
	<div class="studio-panel w-full max-w-md space-y-4 p-6">
		<div class="flex items-center justify-between gap-2">
			<span class="font-mono text-[11px] font-semibold text-[var(--accent-danger-ink)] uppercase">
				Studio Error · {page.status}
			</span>
			{#if page.error?.requestId}
				<span class="font-mono text-[10px] text-[var(--ink-label)]">{page.error.requestId}</span>
			{/if}
		</div>
		<h1 class="text-[16px] font-bold text-[var(--ink-bright)]">
			{page.error?.message || `Something went wrong in ${STUDIO_DISPLAY_NAME}.`}
		</h1>
		<p class="text-[11px] text-[var(--ink-label)]">
			Your local projects and SQLite database are safe. Reload the workspace to recover cleanly.
		</p>
		<div class="flex items-center gap-2 pt-1">
			<a href="/" class="studio-btn studio-btn-primary">Return to Studio</a>
			<button type="button" onclick={() => window.location.reload()} class="studio-btn">
				Reload
			</button>
		</div>
	</div>
</div>

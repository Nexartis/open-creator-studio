<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import type { LocalAssetRecord, OpenToolCapability } from '$lib/studio/types';

	let {
		projectId,
		sceneId,
		capability,
		onAssetCreated
	}: {
		projectId: string;
		sceneId: string;
		capability: OpenToolCapability;
		onAssetCreated: (asset: LocalAssetRecord) => void;
	} = $props();

	let script = $state('');
	let rate = $state(170);
	let busy = $state(false);
	let result = $state<LocalAssetRecord | null>(null);
	let error = $state('');
	const lines = $derived(
		script
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean)
	);
	const invalid = $derived(
		lines.length > 12 || lines.some((line) => line.length > 200)
			? 'Use up to 12 lines with at most 200 characters each.'
			: lines.some((line) => /[\p{Cc}\p{Zl}\p{Zp}\[\]]/u.test(line))
				? 'Use plain text without brackets or control characters.'
				: ''
	);

	async function render() {
		if (busy || invalid || !lines.length || !capability.ready) return;
		busy = true;
		error = '';
		result = null;
		try {
			const res = await fetch('/api/toolbox', {
				method: 'POST',
				redirect: 'error',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'generate_system_speech', projectId, sceneId, lines, rate })
			});
			const data = await res.json();
			if (!res.ok || !data.ok || !data.asset) {
				error =
					'Could not render the voice take. Check local speech and FFmpeg readiness or try a shorter script.';
				return;
			}
			result = data.asset;
			onAssetCreated(data.asset);
		} catch {
			error = 'Could not confirm the render. Check your Take Bin before retrying.';
		} finally {
			busy = false;
		}
	}
</script>

<details class="studio-panel" data-testid="system-speech">
	<summary class="cursor-pointer p-3.5 font-semibold">
		Voice &amp; dialogue · macOS speech
		<span class="ml-2 font-normal text-[var(--ink-muted)]"
			>{capability.ready ? 'Local WAV' : 'Setup needed'}</span
		>
	</summary>
	<div class="space-y-3 px-3.5 pb-3.5">
		<p>{capability.notes}</p>
		{#if capability.ready}
			<label class="block">
				One speaker turn per line. Two voices alternate when available.
				<textarea
					aria-label="Voice and dialogue script"
					bind:value={script}
					rows={3}
					maxlength={2411}
					disabled={busy}
					class="studio-input mt-1.5 resize-y"
					placeholder={'Where are we headed?\nToward the sunrise.'}
				></textarea>
			</label>
			<div class="flex flex-wrap items-center gap-3">
				<label class="flex items-center gap-2">
					Speed
					<input type="range" min={100} max={250} step={5} bind:value={rate} disabled={busy} />
					{rate} words/min
				</label>
				<button
					type="button"
					class="studio-btn studio-btn-accent"
					disabled={busy || !!invalid || !lines.length}
					onclick={render}>{busy ? 'Rendering voice…' : 'Render voice take'}</button
				>
			</div>
			<p class="text-[var(--ink-muted)]">Studio saves your script with the take on this computer.</p>
			{#if invalid || error}<p role="alert">{invalid || error}</p>{/if}
			{#if result}
				<p role="status">
					Saved {result.durationSeconds.toFixed(1)}s to the Take Bin. Choose +Voice there to add it to your
					timeline.
				</p>
				<audio
					controls
					class="w-full"
					aria-label="Voice take preview"
					src={'/api/media?path=' + encodeURIComponent(result.outputPath)}
				></audio>
			{/if}
		{:else}
			<p>{capability.installHint}</p>
		{/if}
	</div>
</details>

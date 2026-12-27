<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import CueRightsReview from './CueRightsReview.svelte';
	import { BRIEF_CUTS, type BriefCut } from '$lib/studio/local-project-brief';
	import { compareSponsorCheck, inspectSuppliedMaster } from '$lib/studio/supplied-master';

	let { cut }: { cut: BriefCut } = $props();
	let videoPicker = $state<HTMLInputElement>();
	let checkPicker = $state<HTMLInputElement>();
	let selected = $state.raw<Awaited<ReturnType<typeof inspectSuppliedMaster>> | null>(null);
	let version = $state('');
	let checking = $state(false);
	let error = $state('');
	let comparison = $state<Awaited<ReturnType<typeof compareSponsorCheck>> | null>(null);
	let task: AbortController | undefined;
	const versionNumber = $derived(/^[1-9]\d{0,8}$/.test(version) ? Number(version) : null);
	const canReview = $derived(!checking && (!comparison || comparison === 'match'));

	function reset() {
		task?.abort();
		task = undefined;
		checking = false;
		error = '';
		comparison = null;
		version = '';
		if (selected) URL.revokeObjectURL(selected.url);
		selected = null;
	}
	onDestroy(reset);

	async function openVideo(input: HTMLInputElement) {
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		reset();
		const request = new AbortController();
		task = request;
		checking = true;
		try {
			const snapshot = await inspectSuppliedMaster(file, cut, request.signal);
			if (request.signal.aborted) URL.revokeObjectURL(snapshot.url);
			else selected = snapshot;
		} catch (err) {
			if (request.signal.aborted) return;
			const code = err instanceof Error ? err.message : '';
			error = code === 'wrong_duration'
				? `Choose a ${BRIEF_CUTS[cut].seconds}-second file for this cut.`
				: code === 'video_size_or_type'
					? 'Choose a non-empty MP4 or WebM up to 64 MiB.'
					: 'Studio could not read this video. Try a supported MP4 or WebM export.';
		} finally {
			if (!request.signal.aborted) checking = false;
		}
	}

	async function openCheck(input: HTMLInputElement) {
		const check = input.files?.[0];
		input.value = '';
		if (!check || !selected) return;
		task?.abort();
		const request = new AbortController();
		task = request;
		checking = true;
		comparison = null;
		const result = await compareSponsorCheck(check, cut, selected.file);
		if (request.signal.aborted) return;
		comparison = result;
		checking = false;
	}
</script>

<section class="supplied" aria-label="Finished master" data-testid="supplied-master" data-oaei-ignore="true">
	<p>Check the finished file on this device. Choose an MP4 or WebM up to 64 MiB. The file stays out of the project. Closing Sponsor brief clears the preview and notes.</p>
	<div class="actions">
		<input hidden type="file" accept="video/mp4,video/webm" bind:this={videoPicker} onchange={(event) => openVideo(event.currentTarget)} />
		<button type="button" disabled={checking} onclick={() => videoPicker?.click()}>{selected ? 'Replace video' : 'Choose video'}</button>
		{#if selected}
			<input hidden type="file" accept=".json,application/json" bind:this={checkPicker} onchange={(event) => openCheck(event.currentTarget)} />
			<button type="button" disabled={checking} onclick={() => checkPicker?.click()}>Compare Sponsor check</button>
		{/if}
		{#if selected || checking || error}
			<button type="button" class="clear" onclick={reset}>{checking ? 'Cancel and clear' : 'Clear file'}</button>
		{/if}
	</div>
	<p role="status" class={{ issue: error || (comparison && comparison !== 'match') }}>
		{#if checking}
			Checking on this device…
		{:else if error}
			{error}
		{:else if comparison === 'invalid'}
			Choose the JSON from Sponsor Studio’s Save local check, up to 16 KiB. Briefs and sidecars are separate files.
		{:else if comparison === 'different-cut'}
			This report belongs to a different cut. Choose the matching Sponsor check.
		{:else if comparison === 'different-file'}
			The file and report differ. Check the export and choose the matching pair.
		{:else if comparison === 'match'}
			The cut, video bytes, dimensions and duration match the Sponsor check. It cannot confirm the version or permissions.
		{:else if selected}
			Duration matches. Compare a saved Sponsor check if you have one.
		{/if}
	</p>
	{#if selected}
		<div class="preview">
			<video {@attach (video) => () => video.pause()} src={selected.url} aria-label="Private master preview" controls muted playsinline disablepictureinpicture disableremoteplayback preload="metadata"></video>
			<div>
				<strong>{selected.file.width} × {selected.file.height} · {selected.file.durationMs / 1000} s</strong>
				<p>{selected.file.sizeBytes.toLocaleString()} bytes</p>
				<details>
					<summary>SHA-256 · {selected.file.sha256.slice(0, 12)}</summary>
					<code>{selected.file.sha256}</code>
				</details>
				<p>Unmute for the spoken disclosure. Enter the version to check levels, captions and permissions.</p>
			</div>
		</div>
		{#if canReview}
			<label>Supplier version
				<input type="text" inputmode="numeric" autocomplete="off" spellcheck="false" aria-invalid={Boolean(version) && !versionNumber} bind:value={version} placeholder="Version number" />
			</label>
			<p>Confirm the current version with the supplier. Changing the number, video or report clears your notes.</p>
			{#if versionNumber}
				{#key versionNumber}
					<CueRightsReview sheet={{ cut, version: versionNumber, file: selected.file }} />
				{/key}
			{:else if version}
				<p class="issue" role="alert">Enter one to nine digits without a leading zero.</p>
			{/if}
		{/if}
		<p>Private review only. Nothing here grants permission or sends the file.</p>
	{/if}
</section>

<style>
	.supplied { container-type: inline-size; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; border-top: 1px solid var(--line); margin-top: 16px; padding-top: 16px; }
	p { margin: 0; max-width: 70ch; color: #c4c6d0; }
	p:empty { display: none; }
	.issue { color: #ffc098; }
	.actions, label { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
	button, input { min-height: 44px; border: 1px solid #626672; border-radius: 7px; padding: 8px 12px; color: inherit; }
	button { cursor: pointer; font-weight: 600; }
	button:disabled { opacity: 0.6; cursor: wait; }
	button:hover, summary:hover { color: var(--accent); }
	.clear { border-color: transparent; text-decoration: underline; text-underline-offset: 3px; }
	input[type='text'] { background: var(--bg-inspector); font-size: 16px; width: 11rem; max-width: 100%; }
	button:focus-visible, summary:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
	.preview { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; align-items: center; }
	video { display: block; width: 100%; max-height: 19rem; background: #000; }
	summary { cursor: pointer; padding-block: 10px; }
	code { display: block; overflow-wrap: anywhere; margin-bottom: 10px; }
	@container (min-width: 580px) { .preview { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
</style>

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import { SPOKEN_EDU_PROFILE as profile } from '@open-creator-studio/media-engine/loudness';
	import { BRIEF_CUTS, type BriefCut } from '$lib/studio/local-project-brief';
	import type { ReviewSubject } from '$lib/studio/rights-review';
	import { assessMaster, readMeasurement, type ReadMeasurement } from '$lib/studio/sponsor-measurement';

	let { sheet, playback = $bindable(), rightsComplete, onChange }: {
		sheet: ReviewSubject;
		playback: string[];
		rightsComplete: boolean;
		onChange: () => void;
	} = $props();

	let destination = $state<BriefCut | ''>('');
	let picker = $state<HTMLInputElement>();
	let pending = $state(false);
	let imported = $state.raw<ReadMeasurement | null>(null);
	let request = 0;
	onDestroy(() => { request++; });

	const cut = $derived('cues' in sheet ? destination : sheet.cut);
	const report = $derived('cues' in sheet ? sheet.measurement : imported?.status === 'match' ? imported.report : undefined);
	const check = $derived(assessMaster(sheet, cut, report));
	const prompts = [
		'I heard the paid sponsorship disclosure.',
		'I saw the sponsorship label.',
		'I checked the captions against the dialogue.'
	];
	const complete = $derived(check.inRange && playback.length === prompts.length && rightsComplete);

	async function load(input: HTMLInputElement) {
		const file = input.files?.[0];
		input.value = '';
		if (!file || 'cues' in sheet) return;
		const id = ++request;
		if (imported) onChange();
		imported = null;
		pending = true;
		const result = await readMeasurement(file, sheet.file);
		if (id !== request) return;
		imported = result;
		pending = false;
	}

	function save() {
		if (!report || !('cues' in sheet)) return;
		const url = URL.createObjectURL(new Blob([JSON.stringify(report)], { type: 'application/json' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = `studio-levels-${sheet.sha256.slice(0,12)}.json`;
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
</script>

<details class="checks" data-testid="sponsor-check" data-oaei-ignore="true">
	<summary>Check master <span>· {complete ? 'Local checks complete' : 'Private review'}</span></summary>
	<div class="body">
		{#if 'cues' in sheet}
			<label>CH01 placement
				<select bind:value={destination} onchange={onChange}>
					<option value="">Choose a cut</option>
					{#each Object.entries(BRIEF_CUTS) as [id, preset] (id)}
						<option value={id}>{preset.title} · {preset.seconds} s</option>
					{/each}
				</select>
			</label>
			<p>Cut {sheet.inputRevision} · Changing the cut clears playback and rights entries.</p>
		{:else}
			<p>{BRIEF_CUTS[sheet.cut].title} · Version {sheet.version} · {sheet.file.durationMs / 1000} s</p>
		{/if}
		{#if cut && !check.timing}
			<p class="issue">This cut needs exactly {BRIEF_CUTS[cut].seconds} seconds. Check the edit, picture and sound lengths.</p>
		{/if}
		<div class="levels">
			<div>
				<strong>Integrated loudness</strong>
				<p class={{ issue: check.loudness !== null && !check.loudnessOk }}>{check.loudness === null ? 'Unknown' : `${check.loudness} LUFS`}
					{check.loudness === null ? '' : check.loudnessOk ? ' · In range' : ' · Out of range'}</p>
				<span>Target {profile.targetLufs} LUFS ±{profile.toleranceLu} LU</span>
			</div>
			<div>
				<strong>True peak</strong>
				<p class={{ issue: check.peak !== null && !check.peakOk }}>{check.peak === null ? 'Unknown' : `${check.peak} dBTP`}
					{check.peak === null ? '' : check.peakOk ? ' · In range' : ' · Too high'}</p>
				<span>Maximum {profile.maxTruePeakDbtp} dBTP</span>
			</div>
		</div>
		{#if 'cues' in sheet}
			{#if report}
				<p>Studio measured this export. Saving a local copy includes its digest, size, duration, dimensions and levels.</p>
				<button type="button" onclick={save}>Save measurements</button>
			{:else}
				<p>For a measurement, select the CH01 sponsor loudness target and render a 6 or 15 second cut. Both streams must match and the file must be at most 64 MiB.</p>
			{/if}
		{:else}
			<p>Choose a JSON from Studio’s Save measurements or the local measurement tool. A Sponsor check is a separate file. Replacing measurements clears playback and rights entries.</p>
			<input hidden type="file" accept=".json,application/json" bind:this={picker} onchange={(event) => load(event.currentTarget)} />
			<button type="button" disabled={pending} onclick={() => picker?.click()}>{pending ? 'Reading…' : imported ? 'Replace measurements' : 'Open measurements'}</button>
			<p role="status" class={{ issue: imported && imported.status !== 'match' }}>
				{#if imported?.status === 'invalid'}
					Choose a Studio measurement file up to 16 KiB.
				{:else if imported?.status === 'different-file'}
					These measurements belong to another file. Measure this video again.
				{:else if imported?.status === 'match'}
					File details match. These are reported levels. Verify them independently.
				{/if}
			</p>
		{/if}
		{#if report && (check.loudness === null || check.peak === null)}
			<p class="issue">Missing readings. Check for silent or missing audio and measure again.</p>
		{:else if report && (!check.loudnessOk || !check.peakOk)}
			<p class="issue">Adjust the mix and measure the new export.</p>
		{/if}
		<fieldset>
			<legend>Play the whole cut with sound</legend>
			{#each prompts as prompt (prompt)}
				<label><input type="checkbox" value={prompt} bind:group={playback} />{prompt}</label>
			{/each}
		</fieldset>
		<p role="status">{#if complete}Local checks complete. Independent review is still required.{:else if !cut}Choose the intended CH01 placement.{:else if !check.inRange}Check timing and audio before independent review.{:else if playback.length < prompts.length}Finish the playback checks.{:else}Complete the rights worksheet below.{/if} Nothing is approved or sent.</p>
	</div>
</details>

<style>
	.checks { border-top: 1px solid var(--border-panel); }
	summary { cursor: pointer; padding: 12px 0; font-weight: 600; }
	.body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding-bottom: 14px; }
	.levels { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(205px, 100%), 1fr)); gap: 12px; font-variant-numeric: tabular-nums; }
	.levels > div { border-left: 2px solid var(--ink-muted); padding-left: 12px; }
	span { color: #c4c6d0; font-weight: 400; }
	p { margin: 0; max-width: 68ch; }
	p:empty { display: none; }
	.issue { color: #ffc098; }
	button, select { justify-self: start; background: var(--bg-inspector); border: 1px solid var(--ink-muted); border-radius: 6px; padding: 8px 12px; color: inherit; cursor: pointer; min-height: 44px; max-width: 100%; }
	select { font-size: 16px; }
	button:hover, summary:hover { color: var(--accent); }
	button:disabled { cursor: wait; opacity: 0.65; }
	fieldset { min-width: 0; padding: 0; border: none; margin: 0; }
	label { display: flex; align-items: center; gap: 10px; min-height: 44px; }
	.body > label { flex-wrap: wrap; }
	legend { font-weight: 600; }
	input:focus-visible, button:focus-visible, select:focus-visible, summary:focus-visible { outline: 2px solid var(--ink-bright); outline-offset: 3px; }
</style>

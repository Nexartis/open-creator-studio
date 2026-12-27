<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import SponsorMasterCheck from './SponsorMasterCheck.svelte';
	import { REVIEW_LIMITS, coversEnd, evidenceRows, type ReviewSubject, reviewProgress, scopeComplete, type EvidenceNote, type ReviewScope } from '$lib/studio/rights-review';

	let { sheet }: { sheet: ReviewSubject } = $props();
	let scope = $state<ReviewScope>({ client: '', platform: '', territory: '', from: '', until: '' });
	let notes = $state<Record<string, EvidenceNote>>({});
	let playback = $state<string[]>([]);
	let edits = $state(false);
	let cleared = $state(false);
	const utcDay = () => new Date().toISOString().slice(0, 10);
	let today = $state(utcDay());
	const validScope = $derived(scopeComplete(scope, today));
	onMount(() => {
		let timer: ReturnType<typeof setTimeout>;
		function refresh() {
			clearTimeout(timer);
			today = utcDay();
			const midnight = new Date();
			midnight.setUTCHours(24, 0, 0, 0);
			timer = setTimeout(refresh, Math.max(1, midnight.getTime() - Date.now()));
		}
		refresh();
		document.addEventListener('visibilitychange', refresh);
		return () => {
			clearTimeout(timer);
			document.removeEventListener('visibilitychange', refresh);
		};
	});
	const rows = $derived(evidenceRows(sheet));
	const progress = $derived(reviewProgress(sheet, notes, scope, edits, today));
	const seconds = (ms: number) => (ms / 1000).toFixed(3);
	const blank = (): EvidenceNote => ({ reference: '', credit: '', through: '', noExpiry: false, withdrawn: false });

	function resetNotes() {
		cleared = edits || Object.keys(notes).length > 0 || cleared;
		playback = [];
		notes = {};
		edits = false;
	}

	function update(key: string, changes: Partial<EvidenceNote>) {
		edits = false;
		notes[key] = { ...(notes[key] ?? blank()), ...changes };
		cleared = false;
	}

	function changeScope(field: 'client' | 'platform' | 'territory', value: string) {
		scope[field] = value;
		resetNotes();
	}
</script>

{#snippet textField(label: string, field: keyof typeof REVIEW_LIMITS, value: string, change: (value: string) => void, disabled = false)}
	{const limit = $derived(REVIEW_LIMITS[field])}
	{const tooLong = $derived(value.length > limit)}
	<label>
		{label}
		<input autocomplete="off" spellcheck="false" {disabled} {value} aria-invalid={tooLong} oninput={(event) => change(event.currentTarget.value)} />
		{#if tooLong}
			<span class="issue" role="alert">
				{#if field === 'reference'}
					Use a local reference of up to {limit} characters. Keep the full identifier with your evidence.
				{:else}
					Use up to {limit} characters.
				{/if}
			</span>
		{/if}
	</label>
{/snippet}

<SponsorMasterCheck {sheet} bind:playback rightsComplete={progress.complete} onChange={resetNotes} />

<details class="worksheet" data-testid="cue-rights">
	<summary>Check evidence <span>· {progress.pending.length} of {rows.length} entries open</span></summary>
	<div class="fields">
		<p>Use short local references. Keep names, contact details and documents out of this worksheet. Changing the client, placement, territory or dates clears the entries and playback checks.</p>
		<fieldset class="scope">
			<legend>CH01 advertising · {'cues' in sheet ? `Cut ${sheet.inputRevision}` : `Version ${sheet.version}`}</legend>
			{@render textField('Client code', 'client', scope.client, (value) => changeScope('client', value))}
			{@render textField('Placement', 'platform', scope.platform, (value) => changeScope('platform', value))}
			{@render textField('Territory', 'territory', scope.territory, (value) => changeScope('territory', value))}
			<label>Start date<input type="date" bind:value={scope.from} oninput={resetNotes} /></label>
			<label>End date<input type="date" min={scope.from} bind:value={scope.until} oninput={resetNotes} /></label>
		</fieldset>
		{#if cleared}<p role="status">Use changed. Check each reference again.</p>{/if}
		{#if !validScope}
			<p>Enter the intended use and a valid date range ending today or later (UTC).</p>
		{:else}
			<p>Record each permission, credit and expiry from the rights holder’s terms. For a non-musical sound, document why composition rights do not apply. A withdrawal clears that entry.</p>
			{#if !('cues' in sheet)}
				<p>Use references covering every contributor in this file. Check any underlying material against the supplier’s cue sheet. Studio cannot identify internal edits from a finished file.</p>
			{/if}
			{#each rows as item (item.key)}
				<fieldset class="entry">
					<legend>{item.track} · {item.right} · {seconds(item.startMs)}–{seconds(item.endMs)} s</legend>
					{@render textField('Permission reference', 'reference', notes[item.key]?.reference ?? '', (reference) => update(item.key, { reference }), notes[item.key]?.withdrawn)}
					{@render textField('Credit', 'credit', notes[item.key]?.credit ?? '', (credit) => update(item.key, { credit }), notes[item.key]?.withdrawn)}
					<label>Permission through
						<input type="date" disabled={notes[item.key]?.withdrawn || notes[item.key]?.noExpiry} value={notes[item.key]?.through ?? ''} oninput={(event) => update(item.key, { through: event.currentTarget.value })} />
					</label>
					<label class="check"><input type="checkbox" disabled={notes[item.key]?.withdrawn} checked={notes[item.key]?.noExpiry ?? false} onchange={(event) => update(item.key, { through: '', noExpiry: event.currentTarget.checked })} />No expiry</label>
					<label class="check"><input type="checkbox" checked={notes[item.key]?.withdrawn ?? false} onchange={(event) => update(item.key, { ...blank(), withdrawn: event.currentTarget.checked })} />Withdrawn</label>
					{#if notes[item.key]?.withdrawn}
						<p class="issue">Permission withdrawn. Replace this material or obtain fresh permission.</p>
					{:else if notes[item.key]?.through && !coversEnd(notes[item.key], scope.until)}
						<p class="issue">Permission ends before the last day of this use.</p>
					{/if}
				</fieldset>
			{/each}
			<label class="check"><input type="checkbox" bind:checked={edits} />I checked this cut’s client, dates, territory, placement, edits, advertising use, voices, likenesses and logos against the references.</label>
			<p role="status">
				{#if progress.changed || progress.timing}
					Resolve source and timing issues before another review. Check any generated bed separately.
				{:else if progress.complete}
					Worksheet complete for independent review. No rights have been verified or granted.
				{:else if progress.pending.length}
					Next check · {progress.pending[0].track} · {progress.pending[0].right}
				{:else}
					Confirm that the permissions cover this edit and its intended use.
				{/if}
			</p>
		{/if}
		<p>Choosing {'cues' in sheet ? 'Keep private' : 'Clear file'} clears these notes. Nothing is submitted.</p>
	</div>
</details>

<style>
	.worksheet { border-block: 1px solid var(--border-panel); }
	summary { cursor: pointer; font-weight: 600; padding: 12px 0; }
	summary span { color: var(--ink-muted); }
	.fields { display: grid; gap: 14px; padding-bottom: 14px; }
	fieldset { margin: 0; padding: 0; border: none; min-width: 0; display: grid; gap: 12px; }
	.scope { grid-template-columns: repeat(auto-fit, minmax(min(145px, 100%), 1fr)); }
	.fields { container-type: inline-size; }
	.entry { grid-template-columns: repeat(2, minmax(0, 1fr)) minmax(150px, 0.7fr) auto auto; }
	.issue { grid-column: 1 / -1; color: #ffc098; }
	legend { font-weight: 600; text-transform: capitalize; padding-bottom: 6px; }
	p { margin: 0; }
	label { display: grid; min-width: 0; color: var(--ink-main); gap: 4px; }
	.check { display: flex; gap: 8px; align-items: center; align-self: end; min-height: 44px; }
	input:not([type='checkbox']) { box-sizing: border-box; border: 1px solid var(--ink-muted); border-radius: 5px; min-width: 0; width: 100%; background: var(--bg-inspector); padding: 8px; color: var(--ink-bright); font-size: 16px; }
	input:disabled { opacity: 0.5; }
	input:focus-visible, summary:focus-visible { outline: 2px solid var(--ink-bright); outline-offset: 2px; }
	@container (max-width: 760px) { .entry { grid-template-columns: minmax(0, 1fr); } }
</style>

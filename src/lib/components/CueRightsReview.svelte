<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onMount } from 'svelte';
	import type { RenderCueSheet } from '$lib/studio/types';
	import { evidenceRows, reviewProgress, scopeComplete, type EvidenceNote, type ReviewScope } from '$lib/studio/rights-review';

	let { sheet }: { sheet: RenderCueSheet } = $props();
	let scope = $state<ReviewScope>({ client: '', platform: '', territory: '', from: '', until: '' });
	let notes = $state<Record<string, EvidenceNote>>({});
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
	const blank = (): EvidenceNote => ({ reference: '', credit: '', withdrawn: false });

	function resetNotes() {
		cleared = edits || Object.keys(notes).length > 0 || cleared;
		notes = {};
		edits = false;
	}

	function update(key: string, changes: Partial<EvidenceNote>) {
		edits = false;
		notes[key] = { ...(notes[key] ?? blank()), ...changes };
		cleared = false;
	}
</script>

<details class="worksheet" data-testid="cue-rights">
	<summary>Check evidence <span>· {progress.pending.length} of {rows.length} entries open</span></summary>
	<div class="fields">
		<p>Use short local references. Keep names, contact details and documents out of this worksheet. Changing the client, placement, territory or dates clears all entries.</p>
		<fieldset class="scope">
			<legend>CH01 advertising · Cut {sheet.inputRevision}</legend>
			<label>Client code<input autocomplete="off" spellcheck="false" maxlength="60" bind:value={scope.client} oninput={resetNotes} /></label>
			<label>Placement<input autocomplete="off" spellcheck="false" maxlength="80" bind:value={scope.platform} oninput={resetNotes} /></label>
			<label>Territory<input autocomplete="off" spellcheck="false" maxlength="60" bind:value={scope.territory} oninput={resetNotes} /></label>
			<label>Start date<input type="date" bind:value={scope.from} oninput={resetNotes} /></label>
			<label>End date<input type="date" min={scope.from} bind:value={scope.until} oninput={resetNotes} /></label>
		</fieldset>
		{#if cleared}<p role="status">Use changed. Check each reference again.</p>{/if}
		{#if !validScope}
			<p>Enter the intended use and a valid date range ending today or later (UTC).</p>
		{:else}
			<p>Record a permission reference and credit for each use. For a non-musical sound, document why composition rights do not apply. A withdrawal clears that entry.</p>
			{#each rows as item (item.key)}
				<fieldset class="entry">
					<legend>{item.track} · {item.right} · {seconds(item.startMs)}–{seconds(item.endMs)} s</legend>
					<label>Permission reference
						<input autocomplete="off" spellcheck="false" maxlength="80" disabled={notes[item.key]?.withdrawn} value={notes[item.key]?.reference ?? ''} oninput={(event) => update(item.key, { reference: event.currentTarget.value })} />
					</label>
					<label>Credit
						<input autocomplete="off" spellcheck="false" maxlength="120" disabled={notes[item.key]?.withdrawn} value={notes[item.key]?.credit ?? ''} oninput={(event) => update(item.key, { credit: event.currentTarget.value })} />
					</label>
					<label class="check"><input type="checkbox" checked={notes[item.key]?.withdrawn ?? false} onchange={(event) => update(item.key, { ...blank(), withdrawn: event.currentTarget.checked })} />Withdrawn</label>
				</fieldset>
			{/each}
			<label class="check"><input type="checkbox" bind:checked={edits} />I checked this cut’s edits, advertising use, voices, likenesses and logos against the references.</label>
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
		<p>Choosing Keep private or leaving the editor clears these notes. Nothing is submitted.</p>
	</div>
</details>

<style>
	.worksheet { border-block: 1px solid var(--border-panel); }
	summary { cursor: pointer; font-weight: 600; padding: 12px 0; }
	summary span { color: var(--ink-muted); }
	.fields { display: grid; gap: 14px; padding-bottom: 14px; }
	fieldset { margin: 0; padding: 0; border: none; min-width: 0; display: grid; gap: 12px; }
	.scope { grid-template-columns: repeat(auto-fit, minmax(min(145px, 100%), 1fr)); }
	.entry { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; }
	legend { font-weight: 600; text-transform: capitalize; padding-bottom: 6px; }
	p { margin: 0; }
	label { display: grid; min-width: 0; color: var(--ink-main); gap: 4px; }
	.check { display: flex; gap: 8px; align-items: center; align-self: end; min-height: 40px; }
	input:not([type='checkbox']) { box-sizing: border-box; border: 1px solid var(--ink-muted); border-radius: 5px; min-width: 0; width: 100%; background: var(--bg-inspector); padding: 8px; color: var(--ink-bright); font-size: 16px; }
	input:disabled { opacity: 0.5; }
	input:focus-visible, summary:focus-visible { outline: 2px solid var(--ink-bright); outline-offset: 2px; }
	@media (max-width: 700px) { .entry { grid-template-columns: minmax(0, 1fr); } }
</style>

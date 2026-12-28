<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import CueRightsReview from './CueRightsReview.svelte';
	import type { RenderCue, RenderCueSheet } from '$lib/studio/types';

	let { sheet }: { sheet: RenderCueSheet } = $props();
	let use = $state<'private' | 'advertising'>('private');
	let draft = $state(false);

	const records: Record<RenderCue['sourceCheck'], string> = {
		matched: 'Import bytes match',
		changed: 'Source or record changed',
		unavailable: 'Source unavailable',
		conflict: 'Check import evidence',
		local: 'No import record',
		generated: 'Studio fallback'
	};
	const seconds = (ms: number) => (ms / 1000).toFixed(3);
	const duration = (ms: number | null) => ms === null ? 'unmeasured' : `${seconds(ms)} s`;
	const mismatch = $derived(sheet.plannedMs !== sheet.videoMs || sheet.plannedMs !== sheet.audioMs);
</script>

<details class="studio-panel" data-testid="render-cue-review" data-oaei-ignore="true">
	<summary>Review sources <span>· {sheet.cues.length} cues · Private</span></summary>
	<div class="review">
		<p>Cut {sheet.inputRevision} · Master <code>{sheet.sha256.slice(0, 12)}</code> · Picture {duration(sheet.videoMs)} · Audio {duration(sheet.audioMs)}</p>
		{#if sheet.silent}
			<strong>Silent preview. Add audio before delivery.</strong>
		{/if}
		{#if mismatch}
			<strong>Check the encoded file. Both streams must match the planned {duration(sheet.plannedMs)}.</strong>
		{/if}
		<div class="scroll" role="region" aria-label="Planned contributions">
			<table>
				<caption>Render plan in seconds · End times are exclusive</caption>
				<thead><tr><th>Track</th><th>Source</th><th>Master</th><th>Local record</th></tr></thead>
				<tbody>
					{#each sheet.cues as cue (cue.lane + '-' + cue.index)}
						<tr>
							<th scope="row">{cue.lane === 'generated' ? 'Generated bed' : `${cue.lane} ${cue.index + 1}`}</th>
							<td>{#if cue.sourceStartMs !== null && cue.sourceEndMs !== null}{seconds(cue.sourceStartMs)}–{seconds(cue.sourceEndMs)}{:else}{cue.lane === 'image' ? 'Still' : 'Generated'}{/if}</td>
							<td>{seconds(cue.startMs)}–{seconds(cue.endMs)}</td>
							<td>{records[cue.sourceCheck]}{#if cue.rangeConflict}<strong> · Check source range or loop</strong>{/if}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
		<p>Studio compares the source files before and after rendering. Check loops, actual playback and permissions separately. Matching bytes cannot establish rights.</p>
		<label>Intended use
			<select bind:value={use} onchange={() => (draft = false)}>
				<option value="private">Private review</option>
				<option value="advertising">CH01 advertising</option>
			</select>
		</label>
		{#if use === 'advertising'}
			<p><strong>Advertising rights unresolved.</strong> Check the recording and composition separately. Confirm footage, voices, likenesses, logos and edits for this client, territory and term.</p>
			<CueRightsReview {sheet} />
			<div class="actions">
				<button type="button" class="studio-btn" aria-expanded={draft} onclick={() => (draft = !draft)}>
					{draft ? 'Hide draft' : 'Draft permission request'}
				</button>
				<button type="button" class="studio-btn" onclick={() => { draft = false; use = 'private'; }}>Keep private</button>
			</div>
			{#if draft}
				<blockquote>
					<p>Local draft · Nothing sent</p>
					Please confirm which rights you control for [source and time range] in cut {sheet.inputRevision}.
					May [client] use this edit in a paid CH01 spot on [platforms] in [territory] during [dates]?
					Please specify required credits, restrictions and any additional permissions.
				</blockquote>
			{/if}
		{/if}
		<p>Replace any unresolved source in the timeline and render again. This review stays in this window. Nothing here approves or shares a master.</p>
	</div>
</details>

<style>
	summary { cursor: pointer; padding: 14px 16px; font-weight: 600; }
	summary span, caption { color: var(--ink-muted); }
	.review { padding: 0 16px 16px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; font-size: 14px; line-height: 1.55; }
	p, blockquote { margin: 0; }
	.scroll { overflow-x: auto; }
	caption, th, td { text-align: left; padding: 6px 12px 6px 0; }
	th, td { border-bottom: 1px solid var(--line); }
	th { text-transform: capitalize; }
	td { font-variant-numeric: tabular-nums; }
	td:nth-child(2), td:nth-child(3) { white-space: nowrap; }
	@media (max-width: 620px) {
		table { font-size: 12px; }
		th, td { padding-right: 5px; }
		td:nth-child(2), td:nth-child(3) { white-space: normal; }
		td:last-child { overflow-wrap: anywhere; }
	}
	table { width: 100%; }
	select { background: var(--bg-card); color: inherit; border: 1px solid var(--line); padding: 6px; border-radius: 6px; }
	.actions, label { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	blockquote { border-left: 2px solid var(--ink-muted); padding-left: 14px; }
</style>

<!-- SPDX-License-Identifier: MIT -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import SuppliedMasterReview from './SuppliedMasterReview.svelte';
	import { BRIEF_CUTS, readLocalBrief, type BriefCut } from '$lib/studio/local-project-brief';

	let {
		projectTitle,
		selected,
		onChoose,
		onEditor,
		onProjects
	}: {
		projectTitle: string | null;
		selected: BriefCut | undefined;
		onChoose: (cut: BriefCut | null) => void;
		onEditor: () => void;
		onProjects: () => void;
	} = $props();

	const cuts = Object.keys(BRIEF_CUTS) as BriefCut[];
	const preset = $derived(selected ? BRIEF_CUTS[selected] : null);
	let pending = $state(false);
	let message = $state('');
	let master = $state(false);
	let picker = $state<HTMLInputElement>();
	let generation = 0;

	onDestroy(() => {
		generation++;
	});

	// The surrounding canvas imports dropped files. A private brief only accepts deliberate picker selections.
	function blockImport(event: DragEvent) {
		event.preventDefault();
		event.stopPropagation();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
		if (event.type === 'drop') message = 'Nothing imported. Use the file buttons for a private review.';
	}

	function choose(cut: BriefCut | null) {
		generation++;
		pending = false;
		message = '';
		master = false;
		onChoose(cut);
	}

	async function openFile(input: HTMLInputElement) {
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		const request = ++generation;
		pending = true;
		message = '';
		const cut = await readLocalBrief(file);
		if (request !== generation) return;
		pending = false;
		if (cut) {
			choose(cut);
			message = 'Loaded the cut type and duration. Studio uses its own checklist and discards file text.';
		} else {
			message = 'Could not open this brief. Choose a CH01 production brief JSON up to 16 KiB or select a cut manually.';
		}
	}
</script>

<details
	data-testid="local-brief"
	data-oaei-ignore="true"
	ondragover={blockImport}
	ondrop={blockImport}
	ontoggle={(event) => {
		if (!event.currentTarget.open) master = false;
	}}
>
	<summary>
		<svg viewBox="0 0 24 24" aria-hidden="true">
			<path d="M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6 M9 16h4"/>
		</svg>
		<span>Sponsor brief</span>
		<small>{preset ? preset.title + ' · ' + preset.seconds + ' s' : 'CH01 · Local rehearsal'}</small>
		<svg class="caret" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
	</summary>
	<div class="body">
		{#if projectTitle === null}
			<p>Choose a project to start a local brief.</p>
			<button type="button" onclick={onProjects}>Choose a project</button>
		{:else}
			<div class="row">
				<h3>Choose a cut for {projectTitle}</h3>
				<input hidden type="file" accept=".json,application/json" bind:this={picker} onchange={(event) => openFile(event.currentTarget)} />
				<button type="button" onclick={() => picker?.click()} disabled={pending}>
					{pending ? 'Reading…' : 'Open brief JSON'}
				</button>
			</div>
			<p>The cut choice stays in this window until reload. Nothing is sent, booked or approved.</p>
			<div class="cuts" role="group" aria-label="CH01 cut">
				{#each cuts as cut (cut)}
					<button type="button" aria-pressed={selected === cut} onclick={() => choose(cut)}>
						{BRIEF_CUTS[cut].title} <span>{BRIEF_CUTS[cut].seconds} s</span>
					</button>
				{/each}
			</div>
			<p role="status">{message}</p>
			{#if preset}
				<section aria-label="Cut checklist">
					<h3>{preset.title} · {preset.seconds} seconds</h3>
					<p>{preset.guidance}</p>
					<p>Show and speak the paid sponsorship disclosure. Caption the dialogue and clear all music, footage and graphics for advertising.</p>
					<div class="row">
						<button type="button" class="primary" onclick={onEditor}>Open editor</button>
						<button type="button" aria-expanded={master} onclick={() => (master = !master)}>
							{master ? 'Hide master checklist' : 'I have a finished master'}
						</button>
						<button type="button" class="clear" onclick={() => choose(null)}>Clear brief</button>
					</div>
					{#if master && selected}
						{#key selected}
							<SuppliedMasterReview cut={selected} />
						{/key}
					{/if}
				</section>
			{/if}
		{/if}
	</div>
</details>

<style>
	details {
		margin-top: 12px;
		border: 1px solid var(--line);
		border-radius: 10px;
		background: #101012;
		font-size: 14px;
		line-height: 1.5;
	}
	summary, .row, .cuts, button {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 10px;
	}
	summary, button {
		cursor: pointer;
		font-weight: 600;
	}
	summary {
		list-style: none;
		padding: 15px 18px;
	}
	summary::-webkit-details-marker { display: none; }
	svg {
		width: 18px;
		height: 18px;
		fill: none;
		stroke: var(--accent);
		stroke-width: 1.6;
		stroke-linejoin: round;
		stroke-linecap: round;
	}
	.caret { margin-left: auto; }
	details[open] .caret { transform: rotate(180deg); }
	small, p, button span { color: #c4c6d0; font-weight: 400; font-size: 13px; }
	.body { padding: 0 18px 18px; overflow-wrap: anywhere; }
	h3 { font-weight: 600; margin-right: auto; }
	p:not(:empty) { margin-top: 8px; max-width: 80ch; }
	[role='status'] { color: #ffc098; }
	button {
		border: 1px solid #464951;
		border-radius: 7px;
		padding: 9px 13px;
		min-height: 42px;
		font-size: 13px;
	}
	button:hover, summary:hover { color: var(--accent); }
	button:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	button[aria-pressed='true'] { color: var(--accent); border-color: var(--accent); background: #142222; }
	.cuts, section, section .row { margin-top: 15px; }
	.cuts button { flex: 1 1 160px; justify-content: space-between; }
	section { border-top: 1px solid var(--line); padding-top: 14px; }
	.primary, .primary:hover { background: var(--accent); color: #091819; }
	.clear { border-color: transparent; text-decoration: underline; text-underline-offset: 3px; }
	@container (max-width: 420px) {
		small { order: 3; width: 100%; }
	}
</style>
